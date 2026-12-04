//! 拡張機能の IPC（contracts/ipc.md）。状態の保持と型の変換だけを行う薄い層。
//! 検証・解決・権限の中身は `unnotator-extensions` にある。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::Manager;
use tauri_specta::Event;
use unnotator_core::command::Command;
use unnotator_core::event::ChangeSet;
use unnotator_extensions::ExtensionError;
use unnotator_extensions::consent::{ConsentStore, PermissionVerdict};
use unnotator_extensions::gate::{self, GateError};
use unnotator_extensions::output::{
    Coalescer, Gate, MAX_LINE_CHARS, OutputBuffer, SOURCE_APP, now_ms,
};
use unnotator_extensions::package::{
    InspectContext, InspectError, InspectErrorKind, InstallOutcome, PackageSummary,
    inspect_package, install_package,
};
use unnotator_extensions::paths::AppPaths;
use unnotator_extensions::publisher::normalize_publisher;
use unnotator_extensions::registry::{
    ExtensionEntry, ExtensionStatus, Origin, Problem, Registry, RegistryInput,
};
use unnotator_extensions::state::ExtensionsState;
use unnotator_extensions::store::{cleanup_staging, remove_extension, scan_installed};

use unnotator_worker::env::remove::remove_env;

use crate::asset_commands::set_rules;
use crate::project_commands::{IpcError, ProjectState};
use crate::unno_protocol::ServeState;

/// アプリの拡張 API の版（`packages/plugin-api` と一致）。
const API_VERSION: &str = unnotator_extensions::EXTENSION_API_VERSION;

impl From<ExtensionError> for IpcError {
    fn from(error: ExtensionError) -> Self {
        let code = match &error {
            ExtensionError::Io(_) | ExtensionError::Write(_) | ExtensionError::Json(_) => "io",
            ExtensionError::Package(_) => "package",
            ExtensionError::AlreadyInstalled { .. } => "already_installed",
            ExtensionError::NotFound(_) => "not_found",
            ExtensionError::Invalid(_) => "invalid",
        };
        Self {
            code: code.to_owned(),
            message: error.to_string(),
        }
    }
}

/// 導入・検査の失敗を、利用者向けの分類にする。`IpcError` は `code` と `message` だけなので、
/// `message` は JSON のテキスト（`{ "message": 説明, ...分類ごとの詳細 }`）にする。画面が、日英の文言にする。
fn classified(code: &str, message: &str, detail: Option<&serde_json::Value>) -> IpcError {
    let mut body = serde_json::Map::new();
    body.insert(
        "message".to_owned(),
        serde_json::Value::String(message.to_owned()),
    );
    if let Some(serde_json::Value::Object(map)) = detail {
        for (k, v) in map {
            body.insert(k.clone(), v.clone());
        }
    }
    IpcError {
        code: code.to_owned(),
        message: serde_json::Value::Object(body).to_string(),
    }
}

impl From<InspectError> for IpcError {
    fn from(error: InspectError) -> Self {
        classified(error.kind.as_str(), &error.message, error.detail.as_ref())
    }
}

impl From<GateError> for IpcError {
    fn from(error: GateError) -> Self {
        let code = match &error {
            GateError::NeedsConsent { .. } => "needs_consent",
            _ => "permission_denied",
        };
        Self {
            code: code.to_owned(),
            message: error.to_string(),
        }
    }
}

// --- 拡張機能向けの IPC（contracts/host-api-gate.md） ---
//
// 拡張機能 ID は、本体が枠の経路から決めて引数に付ける（拡張機能の指定ではない）。
// どの経路も、先に門（`gate`）を通し、通らなければ何も読まず・書かない。

/// Host API のメソッドを、この拡張機能が呼んでよいか。
pub fn ext_check_method(rt: &ExtensionRuntime, ext_id: &str, method: &str) -> Result<(), IpcError> {
    let registry = rt.registry();
    let entry = find_entry(&registry, ext_id)?;
    let consent = rt.consent.lock().map_err(lock_err)?;
    gate::check_method(&consent, &entry, method).map_err(IpcError::from)
}

/// 権限を、この拡張機能が持っているか（宣言・同意）。書き出し・取り込みの IPC が、最終の門として確かめる。
pub fn ext_require_permission(
    rt: &ExtensionRuntime,
    ext_id: &str,
    permission: &str,
) -> Result<(), IpcError> {
    let registry = rt.registry();
    let entry = find_entry(&registry, ext_id)?;
    let consent = rt.consent.lock().map_err(lock_err)?;
    gate::check_permission(&consent, &entry, permission).map_err(|error| {
        IpcError::reasoned("permission_denied", "permission_denied", &error.to_string())
    })
}

/// 拡張機能から来たコマンドを検査し、`source` を拡張機能 ID に固定して返す。
/// `Transaction` は中身を 1 つずつ検査する（入れ子は開かない）。
pub fn authorize_command(
    rt: &ExtensionRuntime,
    ext_id: &str,
    mut command: Command,
) -> Result<Command, IpcError> {
    let registry = rt.registry();
    let entry = find_entry(&registry, ext_id)?;
    let consent = rt.consent.lock().map_err(lock_err)?;
    let check = |command: &Command| {
        gate::check_command(&consent, &entry, command.name()).map_err(IpcError::from)
    };
    match &mut command {
        Command::Transaction { commands } => {
            for inner in commands.iter_mut() {
                if matches!(inner, Command::Transaction { .. }) {
                    return Err(GateError::NotOpen("transaction".to_owned()).into());
                }
                check(inner)?;
                pin_source(inner, ext_id);
            }
        }
        other => {
            check(other)?;
            pin_source(other, ext_id);
        }
    }
    Ok(command)
}

/// 作成系の `source` を、拡張機能 ID に上書きする（`manual` や他の ID は名乗れない）。
fn pin_source(command: &mut Command, ext_id: &str) {
    match command {
        Command::CreateAnnotation { source, .. }
        | Command::CreateRelation { source, .. }
        | Command::CreateGroup { source, .. } => *source = Some(ext_id.to_owned()),
        // メタ情報の名前空間は、呼び出した拡張機能の ID に固定する（他の拡張機能の領域には書けない）。
        Command::SetAssetMetadata { namespace, .. }
        | Command::SetItemMetadata { namespace, .. } => {
            *namespace = ext_id.to_owned();
        }
        _ => {}
    }
}

/// 拡張機能のコマンドを適用する。`apply_command` と同じ経路（Undo・変更履歴に乗る）。
pub fn ext_apply(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    ext_id: &str,
    command: Command,
) -> Result<ChangeSet, IpcError> {
    let command = authorize_command(rt, ext_id, command)?;
    crate::project_commands::apply(project, command)
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_apply_command(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    command: Command,
) -> Result<ChangeSet, IpcError> {
    ext_apply(&rt, &project, &ext_id, command)
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_method_allowed(
    rt: tauri::State<'_, ExtensionRuntime>,
    ext_id: String,
    method: String,
) -> Result<(), IpcError> {
    ext_check_method(&rt, &ext_id, &method)
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_labels_list(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
) -> Result<Vec<unnotator_core::query::labels::LabelRow>, IpcError> {
    ext_check_method(&rt, &ext_id, "labels.list")?;
    crate::query_commands::labels(&project)
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_schemas_list(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
) -> Result<Vec<unnotator_core::query::schemas::SchemaRow>, IpcError> {
    ext_check_method(&rt, &ext_id, "labels.attributeSchema")?;
    crate::query_commands::schemas(&project)
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_asset_get(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    asset_id: String,
) -> Result<Option<unnotator_core::query::ext::ExtAsset>, IpcError> {
    ext_check_method(&rt, &ext_id, "assets.get")?;
    crate::project_commands::with_store(&project, |store| store.ext_asset(&asset_id))
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_item_get(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    asset_id: String,
    item_key: String,
) -> Result<Option<unnotator_core::query::ext::ExtItem>, IpcError> {
    ext_check_method(&rt, &ext_id, "assets.getItem")?;
    crate::project_commands::with_store(&project, |store| store.ext_item(&asset_id, &item_key))
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_annotations_query(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    filter: unnotator_core::query::ext::ExtAnnotationFilter,
) -> Result<Vec<unnotator_core::query::ext::ExtAnnotation>, IpcError> {
    ext_annotations(&rt, &project, &ext_id, &filter)
}

/// アノテーションの問い合わせ（`selector` を含む）。先に権限の門を通す。
pub fn ext_annotations(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    ext_id: &str,
    filter: &unnotator_core::query::ext::ExtAnnotationFilter,
) -> Result<Vec<unnotator_core::query::ext::ExtAnnotation>, IpcError> {
    ext_check_method(rt, ext_id, "annotations.query")?;
    crate::project_commands::with_store(project, |store| store.ext_annotations(filter))
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_relations_query(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    filter: unnotator_core::query::ext::ExtRelationFilter,
) -> Result<Vec<unnotator_core::query::ext::ExtRelation>, IpcError> {
    ext_check_method(&rt, &ext_id, "relations.query")?;
    crate::project_commands::with_store(&project, |store| store.ext_relations(&filter))
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_groups_query(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    filter: unnotator_core::query::ext::ExtGroupFilter,
) -> Result<Vec<unnotator_core::query::ext::ExtGroup>, IpcError> {
    ext_check_method(&rt, &ext_id, "groups.query")?;
    crate::project_commands::with_store(&project, |store| store.ext_groups(&filter))
}

/// 1 回に読めるバイト数の上限（IPC の応答を大きくしすぎない。続きは `offset` を進めて呼ぶ）。
pub const MAX_ASSET_READ_BYTES: u64 = 1024 * 1024;

/// アセットの実体の範囲を読む。範囲が上限を超えるときは、上限までを返す（呼び出し側が続きを読む）。
pub fn read_asset_range(
    file: &unnotator_core::serve::AssetFile,
    offset: u64,
    length: Option<u64>,
) -> Result<Vec<u8>, IpcError> {
    use std::io::{Read, Seek, SeekFrom};
    let io_err = |error: std::io::Error| IpcError {
        code: "io".to_owned(),
        message: error.to_string(),
    };
    let path = file.root.join(&file.rel_path);
    let mut handle = std::fs::File::open(path).map_err(io_err)?;
    let total = handle.metadata().map_err(io_err)?.len();
    if offset >= total {
        return Ok(Vec::new());
    }
    let wanted = length.unwrap_or(u64::MAX).min(total - offset);
    let count = wanted.min(MAX_ASSET_READ_BYTES);
    handle.seek(SeekFrom::Start(offset)).map_err(io_err)?;
    let mut buffer = Vec::new();
    handle
        .take(count)
        .read_to_end(&mut buffer)
        .map_err(io_err)?;
    Ok(buffer)
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_asset_read(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    asset_id: String,
    offset: f64,
    length: Option<f64>,
) -> Result<Vec<u8>, IpcError> {
    ext_asset_bytes(&rt, &project, &ext_id, &asset_id, offset, length)
}

/// アセットの実体の範囲（`project.read`）。先に権限の門を通す。
pub fn ext_asset_bytes(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    ext_id: &str,
    asset_id: &str,
    offset: f64,
    length: Option<f64>,
) -> Result<Vec<u8>, IpcError> {
    ext_check_method(rt, ext_id, "assets.read")?;
    let file = crate::project_commands::with_store(project, |store| {
        store
            .asset_file(asset_id)
            .map_err(|_| unnotator_core::error::StoreError::NotFound(asset_id.to_owned()))
    })?;
    // JS の number は 2^53 まで正確。負・非数は 0 として扱う。
    let to_u64 = |value: f64| {
        if value.is_finite() && value > 0.0 {
            value as u64
        } else {
            0
        }
    };
    read_asset_range(&file, to_u64(offset), length.map(to_u64))
}

/// `host.storage.get`。自分の名前空間だけを読む（`plugin_id` は `ext_id` に固定）。
pub fn ext_storage_value(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    ext_id: &str,
    scope: unnotator_core::command::PluginScope,
    scope_id: &str,
    key: &str,
) -> Result<Option<String>, IpcError> {
    ext_check_method(rt, ext_id, "storage.get")?;
    crate::project_commands::with_store(project, |store| {
        store.plugin_value(ext_id, scope, scope_id, key)
    })
}

/// `host.storage.set`。書き込みは `apply_command` の経路（Undo には積まない）。
pub fn ext_storage_write(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    ext_id: &str,
    scope: unnotator_core::command::PluginScope,
    scope_id: &str,
    key: &str,
    value_json: &str,
) -> Result<(), IpcError> {
    ext_check_method(rt, ext_id, "storage.set")?;
    crate::project_commands::apply(
        project,
        Command::SetPluginData {
            plugin_id: ext_id.to_owned(),
            scope,
            scope_id: scope_id.to_owned(),
            key: key.to_owned(),
            value_json: value_json.to_owned(),
        },
    )
    .map(|_| ())
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_storage_get(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    scope: unnotator_core::command::PluginScope,
    scope_id: String,
    key: String,
) -> Result<Option<String>, IpcError> {
    ext_storage_value(&rt, &project, &ext_id, scope, &scope_id, &key)
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_storage_set(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    scope: unnotator_core::command::PluginScope,
    scope_id: String,
    key: String,
    value_json: String,
) -> Result<(), IpcError> {
    ext_storage_write(&rt, &project, &ext_id, scope, &scope_id, &key, &value_json)
}

/// `host.projectFiles` の 1 回の書き込みの大きさの上限（バイト）。
pub const MAX_PROJECT_FILE_BYTES: usize = 16 * 1024 * 1024;

/// `.unnotator/plugins/<ext_id>/` の中の `rel_path` の場所。`..`・絶対パス・区切りの違い・空の成分は拒否する。
pub fn plugin_file_path(
    project_folder: &std::path::Path,
    ext_id: &str,
    rel_path: &str,
) -> Result<PathBuf, IpcError> {
    let bad = |message: &str| IpcError {
        code: "invalid_command".to_owned(),
        message: message.to_owned(),
    };
    if ext_id.is_empty() || ext_id.contains(['/', '\\', '\0']) || ext_id == "." || ext_id == ".." {
        return Err(bad("拡張機能 ID が使えません"));
    }
    if rel_path.is_empty()
        || rel_path.len() > 1024
        || rel_path.contains(['\\', '\0', ':'])
        || rel_path.starts_with('/')
    {
        return Err(bad("パスが使えません"));
    }
    let mut path = project_folder
        .join(".unnotator")
        .join("plugins")
        .join(ext_id);
    for part in rel_path.split('/') {
        if part.is_empty() || part == "." || part == ".." || part.len() > 255 {
            return Err(bad("パスが使えません"));
        }
        path.push(part);
    }
    Ok(path)
}

/// 書く先が、すでにある領域の外へ出ていない（シンボリックリンクで抜けない）ことを確かめる。
fn inside_plugin_dir(base: &std::path::Path, target: &std::path::Path) -> bool {
    let Ok(base) = base.canonicalize() else {
        return true; // まだ無い領域は、これから作る
    };
    let mut probe = target.to_path_buf();
    // 無いところは、いちばん近い親で確かめる。
    while !probe.exists() {
        if !probe.pop() {
            return false;
        }
    }
    probe
        .canonicalize()
        .is_ok_and(|real| real.starts_with(base))
}

pub fn ext_project_file_bytes(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    ext_id: &str,
    rel_path: &str,
) -> Result<Option<Vec<u8>>, IpcError> {
    ext_check_method(rt, ext_id, "projectFiles.read")?;
    let folder =
        crate::project_commands::with_store(project, |store| Ok(store.folder().to_path_buf()))?;
    let path = plugin_file_path(&folder, ext_id, rel_path)?;
    let base = folder.join(".unnotator").join("plugins").join(ext_id);
    if !inside_plugin_dir(&base, &path) {
        return Err(IpcError {
            code: "permission_denied".to_owned(),
            message: "領域の外です".to_owned(),
        });
    }
    match std::fs::read(&path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(IpcError {
            code: "io".to_owned(),
            message: error.to_string(),
        }),
    }
}

pub fn ext_project_file_put(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    ext_id: &str,
    rel_path: &str,
    data: &[u8],
) -> Result<(), IpcError> {
    ext_check_method(rt, ext_id, "projectFiles.write")?;
    if data.len() > MAX_PROJECT_FILE_BYTES {
        return Err(IpcError {
            code: "invalid_command".to_owned(),
            message: "ファイルが大きすぎます".to_owned(),
        });
    }
    let folder =
        crate::project_commands::with_store(project, |store| Ok(store.folder().to_path_buf()))?;
    let path = plugin_file_path(&folder, ext_id, rel_path)?;
    let base = folder.join(".unnotator").join("plugins").join(ext_id);
    if !inside_plugin_dir(&base, &path) {
        return Err(IpcError {
            code: "permission_denied".to_owned(),
            message: "領域の外です".to_owned(),
        });
    }
    unnotator_core::fsio::atomic_write(&path, data, None).map_err(IpcError::from)
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_project_file_read(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    rel_path: String,
) -> Result<Option<Vec<u8>>, IpcError> {
    ext_project_file_bytes(&rt, &project, &ext_id, &rel_path)
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_project_file_write(
    rt: tauri::State<'_, ExtensionRuntime>,
    project: tauri::State<'_, ProjectState>,
    ext_id: String,
    rel_path: String,
    data: Vec<u8>,
) -> Result<(), IpcError> {
    ext_project_file_put(&rt, &project, &ext_id, &rel_path, &data)
}

/// `host.log`。拡張機能 ID つきで `tracing` に記録し、出力のバッファにも積む。
/// 返す値は、`ExtensionOutputEvent` の扱い（同じ拡張機能は 100 ms に 1 回。窓の中の書き込みは、窓の終わりに 1 回通知する）。`now_ms` は注入できる。
pub fn ext_log_record(
    rt: &ExtensionRuntime,
    ext_id: &str,
    level: &str,
    message: &str,
    now_ms: u64,
) -> Result<Gate, IpcError> {
    ext_check_method(rt, ext_id, "log")?;
    let message: String = message.chars().take(MAX_LINE_CHARS).collect();
    match level {
        "debug" => tracing::debug!(extension = %ext_id, "{message}"),
        "warn" => tracing::warn!(extension = %ext_id, "{message}"),
        "error" => tracing::error!(extension = %ext_id, "{message}"),
        _ => tracing::info!(extension = %ext_id, "{message}"),
    }
    rt.output.push_at(ext_id, now_ms, level, &message);
    Ok(rt.output_gate.gate(ext_id, now_ms))
}

/// アプリ本体が、拡張機能について出す行（計測など）。画面から呼ぶ（拡張機能の枠からは呼べない）。
/// `tracing` にも同じレベルで記録する。レベルの絞り込みは呼ぶ側（画面の設定）が行う。
pub fn host_log_record(
    rt: &ExtensionRuntime,
    ext_id: &str,
    level: &str,
    message: &str,
    now_ms: u64,
) -> Result<Gate, IpcError> {
    if ext_id.is_empty() || ext_id.chars().count() > 128 {
        return Err(IpcError {
            code: "invalid".to_owned(),
            message: "拡張機能の ID が正しくありません".to_owned(),
        });
    }
    let level = match level {
        "debug" | "info" | "warn" | "error" => level,
        _ => "info",
    };
    let message: String = message.chars().take(MAX_LINE_CHARS).collect();
    match level {
        "debug" => tracing::debug!(extension = %ext_id, source = "app", "{message}"),
        "warn" => tracing::warn!(extension = %ext_id, source = "app", "{message}"),
        "error" => tracing::error!(extension = %ext_id, source = "app", "{message}"),
        _ => tracing::info!(extension = %ext_id, source = "app", "{message}"),
    }
    rt.output
        .push_from(ext_id, now_ms, SOURCE_APP, level, &message);
    Ok(rt.output_gate.gate(ext_id, now_ms))
}

/// 出力の末尾（古い順）。`max_lines` が無ければ全部。
pub fn ext_output_lines(
    rt: &ExtensionRuntime,
    ext_id: &str,
    max_lines: Option<u32>,
) -> Vec<OutputLineDto> {
    let max = max_lines.map_or(usize::MAX, |n| n as usize);
    // アプリ本体のログ（`tracing`）は、拡張機能の出力とは別のバッファ（`app_log`）にある。
    let buffer = if ext_id == crate::app_log::APP_LOG_ID {
        crate::app_log::buffer()
    } else {
        &rt.output
    };
    buffer
        .tail(ext_id, max)
        .into_iter()
        .map(|l| OutputLineDto {
            at_ms: l.at_ms as f64,
            level: l.level,
            text: l.text,
            source: l.source,
        })
        .collect()
}

/// 出力の 1 行。
#[derive(Debug, Clone, Serialize, Type)]
pub struct OutputLineDto {
    pub at_ms: f64,
    pub level: String,
    pub text: String,
    /// 発生元: `extension`（拡張機能の `host.log`）/ `app`（アプリ本体。拡張機能についての計測は、その拡張機能の `ext_id` で、アプリ自身のログは `@app`）/ `python`（Python ワーカーのログ）
    pub source: String,
}

/// 拡張機能の出力が増えた（100 ms にまとめる）。
#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct ExtensionOutputEvent {
    pub ext_id: String,
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_log(
    app: tauri::AppHandle,
    rt: tauri::State<'_, ExtensionRuntime>,
    ext_id: String,
    level: String,
    message: String,
) -> Result<(), IpcError> {
    match ext_log_record(&rt, &ext_id, &level, &message, now_ms())? {
        Gate::Now => emit_output(&app, ext_id),
        Gate::Trailing { after_ms } => {
            // バーストごとに短命のスレッドを 1 つ。窓が閉じたあとに、末尾の書き込みを 1 回通知する。
            let handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(after_ms));
                let rt = handle.state::<ExtensionRuntime>();
                if rt.output_flush(&ext_id, now_ms()) {
                    emit_output(&handle, ext_id);
                }
            });
        }
        Gate::Skip => {}
    }
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_host_log(
    app: tauri::AppHandle,
    rt: tauri::State<'_, ExtensionRuntime>,
    ext_id: String,
    level: String,
    message: String,
) -> Result<(), IpcError> {
    match host_log_record(&rt, &ext_id, &level, &message, now_ms())? {
        Gate::Now => emit_output(&app, ext_id),
        Gate::Trailing { after_ms } => {
            let handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(after_ms));
                let rt = handle.state::<ExtensionRuntime>();
                if rt.output_flush(&ext_id, now_ms()) {
                    emit_output(&handle, ext_id);
                }
            });
        }
        Gate::Skip => {}
    }
    Ok(())
}

/// Python ワーカーのログの 1 行を、その拡張機能の出力に積み、画面に知らせる（100 ms にまとめる）。
pub fn push_python_line(app: &tauri::AppHandle, ext_id: &str, level: &str, at_ms: u64, text: &str) {
    let Some(rt) = app.try_state::<ExtensionRuntime>() else {
        return;
    };
    let text: String = text.chars().take(MAX_LINE_CHARS).collect();
    rt.output.push_from(
        ext_id,
        at_ms,
        unnotator_extensions::output::SOURCE_PYTHON,
        level,
        &text,
    );
    match rt.output_gate.gate(ext_id, at_ms) {
        Gate::Now => emit_output(app, ext_id.to_owned()),
        Gate::Trailing { after_ms } => {
            let handle = app.clone();
            let ext_id = ext_id.to_owned();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(after_ms));
                let rt = handle.state::<ExtensionRuntime>();
                if rt.output_flush(&ext_id, now_ms()) {
                    emit_output(&handle, ext_id);
                }
            });
        }
        Gate::Skip => {}
    }
}

fn emit_output(app: &tauri::AppHandle, ext_id: String) {
    if let Err(error) = (ExtensionOutputEvent { ext_id }).emit(app) {
        tracing::warn!(%error, "extension-output を送れなかった");
    }
}

#[tauri::command(async)]
#[specta::specta]
pub fn ext_output_tail(
    rt: tauri::State<'_, ExtensionRuntime>,
    ext_id: String,
    max_lines: Option<u32>,
) -> Vec<OutputLineDto> {
    ext_output_lines(&rt, &ext_id, max_lines)
}

/// 拡張機能の状態（登録簿・利用者の状態・同意）。
pub struct ExtensionRuntime {
    paths: AppPaths,
    registry: RwLock<Arc<Registry>>,
    state: Mutex<ExtensionsState>,
    consent: Mutex<ConsentStore>,
    /// 拡張機能ごとの出力（メモリのみ）。
    output: OutputBuffer,
    output_gate: Coalescer,
}

fn lock_err<T>(_: T) -> IpcError {
    IpcError {
        code: "internal".to_owned(),
        message: "内部の状態を取れませんでした".to_owned(),
    }
}

impl ExtensionRuntime {
    /// 起動時: 作業フォルダの片付け・状態の読み込み・走査・登録簿の構築。
    pub fn new(paths: AppPaths, serve: &ServeState) -> Self {
        if let Err(error) = cleanup_staging(&paths) {
            tracing::warn!(%error, "取り込みの作業フォルダを片付けられなかった");
        }
        let state = ExtensionsState::load(&paths.state_file());
        let consent = ConsentStore::open(&paths.permissions_file());
        let runtime = Self {
            paths,
            registry: RwLock::new(Arc::new(Registry::default())),
            state: Mutex::new(state),
            consent: Mutex::new(consent),
            output: OutputBuffer::new(),
            output_gate: Coalescer::new(),
        };
        let _ = runtime.rebuild(serve);
        runtime
    }

    pub fn output(&self) -> &OutputBuffer {
        &self.output
    }

    /// 窓が閉じたあとの、末尾の通知が要るか（保留があれば真。一度だけ）。
    pub fn output_flush(&self, ext_id: &str, now_ms: u64) -> bool {
        self.output_gate.flush(ext_id, now_ms)
    }

    pub fn paths(&self) -> &AppPaths {
        &self.paths
    }

    /// 同意の保存（権限の確認用。Python ワーカーの起動の許可 `StartPermit` を作るときに使う）。
    pub(crate) fn consent_guard(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, ConsentStore>, IpcError> {
        self.consent.lock().map_err(lock_err)
    }

    pub fn registry(&self) -> Arc<Registry> {
        self.registry
            .read()
            .map(|r| Arc::clone(&r))
            .unwrap_or_default()
    }

    /// 導入済みを読み直して、登録簿を作り直し、配信の情報を入れ替える。
    pub fn rebuild(&self, serve: &ServeState) -> Result<Arc<Registry>, IpcError> {
        let state = self.state.lock().map_err(lock_err)?.clone();
        let scanned = scan_installed(&self.paths);
        let mut registry = Registry::build(RegistryInput {
            installed: &scanned.found,
            state: &state,
            app_api_version: API_VERSION,
        });
        registry.add_problems(scanned.problems);
        let registry = Arc::new(registry);
        serve.update(&registry, &state);
        *self.registry.write().map_err(lock_err)? = Arc::clone(&registry);
        self.sync_grants(serve);
        Ok(registry)
    }

    /// 導入済みの拡張機能のメディアの判定規則を、開いているプロジェクトへ流し込む。
    /// 登録簿が変わったとき（`refresh`）に加えて、プロジェクトを開いたときにも要る
    /// （開いたプロジェクトは、規則が空の状態から始まるため）。開いていなければ何もしない。
    pub fn apply_media_rules(&self, project: &ProjectState) -> Result<(), IpcError> {
        let registry = self.registry();
        let state = self.state.lock().map_err(lock_err)?.clone();
        match set_rules(project, registry.media_rules(&state)) {
            Ok(_) => Ok(()),
            Err(e) if e.code == "not_open" => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// 有効な拡張機能ごとの、宣言していて同意済みの権限を、配信の CSP の元に渡す。
    /// 登録簿の作り直し・同意・取り消しのたびに呼ぶ（未設定の間は「権限なし」で安全側）。
    pub fn sync_grants(&self, serve: &ServeState) {
        let registry = self.registry();
        let Ok(consent) = self.consent.lock() else {
            return;
        };
        let grants = registry
            .extensions()
            .iter()
            .filter(|e| matches!(e.status, ExtensionStatus::Enabled { .. }))
            .map(|e| {
                let granted = e
                    .manifest
                    .permissions
                    .iter()
                    .filter(|p| matches!(consent.check(e, p), PermissionVerdict::Allowed))
                    .cloned()
                    .collect::<Vec<_>>();
                (e.manifest.id.clone(), granted)
            })
            .collect();
        serve.set_ext_grants(grants);
    }

    /// 利用者の状態の写し（読み取り用。`trust_commands` が使う）。
    pub(crate) fn state_snapshot(&self) -> Result<ExtensionsState, IpcError> {
        Ok(self.state.lock().map_err(lock_err)?.clone())
    }

    /// 状態を書き換えて保存する。保存に失敗したら、状態は変わらず、失敗を返す。
    pub(crate) fn with_state<T>(
        &self,
        f: impl FnOnce(&mut ExtensionsState) -> Result<T, ExtensionError>,
    ) -> Result<T, IpcError> {
        let mut guard = self.state.lock().map_err(lock_err)?;
        let mut next = guard.clone();
        let value = f(&mut next)?;
        next.save(&self.paths.state_file())?;
        *guard = next;
        Ok(value)
    }
}

// ---- DTO ----

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ProblemDto {
    pub extension_id: String,
    pub version: Option<String>,
    pub kind: String,
    pub pointer: String,
    pub message: String,
    /// 構造化した詳細（JSON の文字列）。
    pub detail: Option<String>,
}

impl From<&Problem> for ProblemDto {
    fn from(p: &Problem) -> Self {
        Self {
            extension_id: p.extension_id.clone(),
            version: p.version.clone(),
            kind: serde_json::to_value(p.kind)
                .ok()
                .and_then(|v| v.as_str().map(str::to_owned))
                .unwrap_or_default(),
            pointer: p.pointer.clone(),
            message: p.message.clone(),
            detail: p.detail.as_ref().map(ToString::to_string),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ExtensionEntryDto {
    pub id: String,
    pub version: String,
    /// `installed`
    pub origin: String,
    /// `enabled` / `disabled` / `invalid`
    pub status: String,
    /// `user_disabled` / `dependency_disabled`（`status` が `disabled` のとき）
    pub disabled_reason: Option<String>,
    pub order: Option<u32>,
    pub display_name: Option<String>,
    pub installed_versions: Vec<String>,
    pub problems: Vec<ProblemDto>,
    /// 発行元（解決済みの文字。マニフェストに無ければ `None`）。
    pub publisher: Option<String>,
    /// 説明（解決済みの文字）。
    pub description: Option<String>,
    /// アイコン（マニフェストの `icon`。拡張機能のフォルダの中の相対パス。無ければ `None`）。
    /// 画面は `<img>` として読む（スクリプトは動かない）。読めなければ、画面が代わりの絵を出す。
    pub icon: Option<String>,
    /// 詳細の説明（Markdown）。拡張機能のフォルダの `README.<言語>.md`、無ければ `README.md`（64KB まで）。
    /// 契約（マニフェスト）は変えず、パッケージの中のファイルとして置く。画面が、安全な形に描く。
    pub readme: Option<String>,
    /// 更新履歴（Markdown）。`CHANGELOG.<言語>.md`、無ければ `CHANGELOG.md`。読み方は `readme` と同じ。
    pub changelog: Option<String>,
    /// 宣言した権限と、その強さ（一覧の 1 回の呼び出しで足りるようにする）。
    pub declared_permissions: Vec<PermissionInfoDto>,
    /// マニフェストの `exporters` / `importers`（契約の `porter` の写し。有効なときだけ）。
    pub porters: Vec<PorterDto>,
}

/// マニフェストの `porter` の写し（012）。`title` は解決済みの文字、`annotation_types` は完全な名前。
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PorterDto {
    /// `export` / `import`
    pub kind: String,
    pub id: String,
    pub title: String,
    pub file_extensions: Vec<String>,
    /// `file` / `folder`
    pub output: String,
    /// `annotations` / `assets`（アセットの追加）
    pub target: String,
    pub annotation_types: Option<Vec<String>>,
    /// `target` が `assets` のときの媒体種別（完全な名前。無ければすべて）。
    pub media_types: Option<Vec<String>>,
    pub includes_relations: bool,
    pub includes_groups: bool,
    /// 設定フォームの JSON Schema（JSON のテキスト。`ProblemDto.detail` と同じ扱い。無ければ `None`）。
    pub options_schema: Option<String>,
}

impl From<unnotator_extensions::registry::PorterInfo> for PorterDto {
    fn from(p: unnotator_extensions::registry::PorterInfo) -> Self {
        use unnotator_extensions::registry::PorterKind;
        Self {
            kind: match p.kind {
                PorterKind::Export => "export",
                PorterKind::Import => "import",
            }
            .to_owned(),
            id: p.id,
            title: p.title,
            file_extensions: p.file_extensions,
            output: p.output,
            target: match p.target {
                unnotator_extensions::registry::PorterTarget::Annotations => "annotations",
                unnotator_extensions::registry::PorterTarget::Assets => "assets",
            }
            .to_owned(),
            annotation_types: p.annotation_types,
            media_types: p.media_types,
            includes_relations: p.includes_relations,
            includes_groups: p.includes_groups,
            options_schema: p.options_schema.map(|v| v.to_string()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PermissionInfoDto {
    pub permission: String,
    /// `normal` / `network` / `code`（Rust の表 `strong_permissions()` が決める）
    pub risk: String,
}

fn permission_info(permission: &str) -> PermissionInfoDto {
    PermissionInfoDto {
        permission: permission.to_owned(),
        risk: unnotator_extensions::consent::risk(permission)
            .as_str()
            .to_owned(),
    }
}

fn entry_dto(registry: &Registry, e: &ExtensionEntry, language: &str) -> ExtensionEntryDto {
    use unnotator_extensions::registry::DisabledReason;
    let (status, order, reason) = match e.status {
        ExtensionStatus::Enabled { order } => ("enabled", u32::try_from(order).ok(), None),
        ExtensionStatus::Disabled(r) => (
            "disabled",
            None,
            Some(match r {
                DisabledReason::UserDisabled => "user_disabled",
                DisabledReason::DependencyDisabled => "dependency_disabled",
            }),
        ),
        ExtensionStatus::Invalid => ("invalid", None, None),
    };
    ExtensionEntryDto {
        id: e.id.clone(),
        version: e.version.clone(),
        origin: match e.origin {
            Origin::Installed => "installed",
        }
        .to_owned(),
        status: status.to_owned(),
        disabled_reason: reason.map(str::to_owned),
        order,
        display_name: e
            .manifest
            .display_name
            .as_deref()
            .map(|n| registry.text(&e.id, n, language)),
        installed_versions: e.installed_versions.clone(),
        problems: registry
            .problems()
            .iter()
            .filter(|p| p.extension_id == e.id)
            .map(ProblemDto::from)
            .collect(),
        publisher: manifest_text(registry, e, "publisher", language),
        description: manifest_text(registry, e, "description", language),
        icon: e
            .manifest
            .raw
            .get("icon")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        readme: read_doc(&e.dir, "README", language),
        changelog: read_doc(&e.dir, "CHANGELOG", language),
        declared_permissions: e
            .manifest
            .permissions
            .iter()
            .map(|p| permission_info(p))
            .collect(),
        porters: registry
            .porters(&e.id, language)
            .into_iter()
            .map(PorterDto::from)
            .collect(),
    }
}

const README_MAX_BYTES: u64 = 64 * 1024;

/// 拡張機能のフォルダの Markdown（`<名前>.<言語>.md`、無ければ `<名前>.md`）を読む。大きすぎる・文字として読めない・シンボリックリンクのものは、無いものとして扱う。
fn read_doc(dir: &std::path::Path, base: &str, language: &str) -> Option<String> {
    let lang = language
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-')
        .then(|| format!("{base}.{language}.md"));
    lang.into_iter()
        .chain(std::iter::once(format!("{base}.md")))
        .find_map(|name| {
            let path = dir.join(name);
            let meta = std::fs::symlink_metadata(&path).ok()?;
            if !meta.is_file() || meta.len() > README_MAX_BYTES {
                return None;
            }
            std::fs::read_to_string(&path).ok()
        })
}

fn manifest_text(
    registry: &Registry,
    e: &ExtensionEntry,
    key: &str,
    language: &str,
) -> Option<String> {
    e.manifest
        .raw
        .get(key)
        .and_then(serde_json::Value::as_str)
        .map(|t| registry.text(&e.id, t, language))
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ExtensionDetailDto {
    pub entry: ExtensionEntryDto,
    /// 参照を解決したマニフェスト（有効なものだけ。JSON の文字列）。
    pub manifest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PendingPermissionDto {
    pub permission: String,
    pub warning: bool,
    /// `normal` / `network` / `code`
    pub risk: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PermissionStateDto {
    pub declared: Vec<String>,
    /// `declared` と同じ順で、各権限の強さ。
    pub declared_risks: Vec<PermissionInfoDto>,
    pub pending: Vec<PendingPermissionDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PermissionVerdictDto {
    /// `allowed` / `needs_consent` / `denied`
    pub verdict: String,
    pub warning: bool,
}

/// 権限の強さ（`PermissionRisk`。見た目の区別は、この値だけで決める）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum PermissionRiskDto {
    Normal,
    Network,
    Code,
}

impl From<unnotator_extensions::consent::PermissionRisk> for PermissionRiskDto {
    fn from(risk: unnotator_extensions::consent::PermissionRisk) -> Self {
        use unnotator_extensions::consent::PermissionRisk as R;
        match risk {
            R::Normal => Self::Normal,
            R::Network => Self::Network,
            R::Code => Self::Code,
        }
    }
}

/// 導入前の検査で見える権限の 1 件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct InspectedPermissionDto {
    pub permission: String,
    pub risk: PermissionRiskDto,
    /// 導入済みの同じ ID の、現在の同意（なければ偽）。
    pub granted: bool,
}

/// `extension_inspect` の結果（`data-model.md` の `PackageSummary`。導入しない）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct PackageSummaryDto {
    pub id: String,
    pub version: String,
    pub display_name: Option<String>,
    pub description: Option<String>,
    pub publisher: Option<String>,
    pub publisher_known: bool,
    pub permissions: Vec<InspectedPermissionDto>,
    pub installed_versions: Vec<String>,
    pub already_installed: bool,
    /// 導入すると保留になる権限の名前（強さは `permissions` に）。
    pub new_permissions: Vec<String>,
    pub declaration_digest: String,
}

impl From<PackageSummary> for PackageSummaryDto {
    fn from(s: PackageSummary) -> Self {
        Self {
            id: s.id,
            version: s.version,
            display_name: s.display_name,
            description: s.description,
            publisher: s.publisher,
            publisher_known: s.publisher_known,
            permissions: s
                .permissions
                .into_iter()
                .map(|p| InspectedPermissionDto {
                    permission: p.permission,
                    risk: p.risk.into(),
                    granted: p.granted,
                })
                .collect(),
            installed_versions: s.installed_versions,
            already_installed: s.already_installed,
            new_permissions: s
                .new_permissions
                .into_iter()
                .map(|p| p.permission)
                .collect(),
            declaration_digest: s.declaration_digest,
        }
    }
}

/// `extension_set_enabled` の結果。
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct SetEnabledOutcomeDto {
    /// 無効にしたとき、Python 環境をすべて消せたか（有効にしたときは常に偽）。
    pub env_removed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct InstallOutcomeDto {
    pub id: String,
    pub version: String,
    pub already_installed: bool,
}

// ---- イベント ----

#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct ExtensionsChanged {
    /// `install` / `remove` / `state` / `startup`
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct PermissionsChanged {
    pub id: String,
}

// ---- 操作（テストできる形。Tauri に依らない） ----

/// 登録簿を作り直し、開いているプロジェクトの判定規則へ流し込む。
pub fn refresh(
    rt: &ExtensionRuntime,
    serve: &ServeState,
    project: &ProjectState,
) -> Result<Arc<Registry>, IpcError> {
    let registry = rt.rebuild(serve)?;
    let state = rt.state.lock().map_err(lock_err)?.clone();
    match set_rules(project, registry.media_rules(&state)) {
        Ok(_) => {}
        Err(e) if e.code == "not_open" => {}
        Err(e) => return Err(e),
    }
    Ok(registry)
}

fn find_entry(registry: &Registry, id: &str) -> Result<ExtensionEntry, IpcError> {
    registry
        .entry(id)
        .cloned()
        .ok_or_else(|| ExtensionError::NotFound(id.to_owned()).into())
}

/// 導入前の検査（読み取り専用。ディスクに書かない）。
pub fn inspect(
    rt: &ExtensionRuntime,
    language: &str,
    path: &str,
) -> Result<PackageSummaryDto, IpcError> {
    let known = rt
        .state
        .lock()
        .map_err(lock_err)?
        .known_publishers()
        .to_vec();
    let consent = rt.consent.lock().map_err(lock_err)?;
    let summary = inspect_package(
        &InspectContext {
            paths: rt.paths(),
            consent: &consent,
            known_publishers: &known,
            language,
        },
        std::path::Path::new(path),
    )?;
    Ok(summary.into())
}

/// 検査から導入までの差し替えを防ぐため、選ばれたファイルを 1 回だけ作業フォルダへ写し、
/// 検査も導入も、その写しのバイト列に対して行う。消えるときに写しも消す。
struct PackageCopy {
    file: PathBuf,
    /// 写しのために作った（空になれば消す）フォルダ。深いほうが先。
    created: Vec<PathBuf>,
}

impl PackageCopy {
    fn make(paths: &AppPaths, source: &std::path::Path) -> Result<Self, std::io::Error> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let mut reader = std::fs::File::open(source)?;
        let staging = paths.staging_dir();
        let created: Vec<PathBuf> = staging
            .ancestors()
            .take(2)
            .filter(|dir| !dir.exists())
            .map(std::path::Path::to_path_buf)
            .collect();
        std::fs::create_dir_all(&staging)?;
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let file = staging.join(format!("pkg-{}-{n}.unnoplugin", std::process::id()));
        let this = Self { file, created };
        // 失敗しても `this` が落ちるときに、写しの残りを消す
        let mut writer = std::fs::File::create(&this.file)?;
        std::io::copy(&mut reader, &mut writer)?;
        Ok(this)
    }
}

impl Drop for PackageCopy {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.file);
        for dir in &self.created {
            // 空のときだけ消える
            let _ = std::fs::remove_dir(dir);
        }
    }
}

/// 導入する。パッケージを読み直して、検査したときの宣言（`expected_digest`）と一致しなければ拒む。
/// 発行元が未知（書かれていないものを含む）で `confirmed_publisher` が偽なら、何も導入せず拒む。
/// 成功したら発行元を記録して保存する（保存できなければ、導入を取り消して失敗にする）。
/// 権限の同意は記録しない。
pub fn install(
    rt: &ExtensionRuntime,
    serve: &ServeState,
    project: &ProjectState,
    path: &str,
    expected_digest: &str,
    confirmed_publisher: bool,
) -> Result<InstallOutcomeDto, IpcError> {
    let copy = PackageCopy::make(rt.paths(), std::path::Path::new(path)).map_err(|e| {
        classified(
            InspectErrorKind::IoFailed.as_str(),
            &format!("開けません: {e}"),
            None,
        )
    })?;
    let summary = {
        let known = rt
            .state
            .lock()
            .map_err(lock_err)?
            .known_publishers()
            .to_vec();
        let consent = rt.consent.lock().map_err(lock_err)?;
        inspect_package(
            &InspectContext {
                paths: rt.paths(),
                consent: &consent,
                known_publishers: &known,
                language: "en",
            },
            &copy.file,
        )?
    };
    if summary.declaration_digest != expected_digest {
        return Err(classified(
            "changed_since_inspect",
            "the package changed after it was inspected",
            None,
        ));
    }
    if !summary.publisher_known && !confirmed_publisher {
        return Err(classified(
            "publisher_unconfirmed",
            "the publisher has not been confirmed",
            None,
        ));
    }
    let outcome = install_package(rt.paths(), &copy.file).map_err(|e| {
        let kind = match e {
            ExtensionError::Package(_) => InspectErrorKind::InvalidPackage,
            _ => InspectErrorKind::IoFailed,
        };
        classified(kind.as_str(), &e.to_string(), None)
    })?;
    if let InstallOutcome::Installed { id, version } = &outcome
        && let Some(publisher) = normalize_publisher(summary.publisher.as_deref())
        && let Err(error) = rt.with_state(|s| s.add_publisher(&publisher))
    {
        // 「確認した」と見せて保存されていない状態を作らない。導入も取り消す
        if let Err(undo) = remove_extension(rt.paths(), id, Some(version)) {
            tracing::warn!(%undo, id, version, "発行元を保存できず、導入も取り消せなかった");
        }
        let _ = refresh(rt, serve, project);
        return Err(error);
    }
    refresh(rt, serve, project)?;
    Ok(match outcome {
        InstallOutcome::Installed { id, version } => InstallOutcomeDto {
            id,
            version,
            already_installed: false,
        },
        InstallOutcome::AlreadyInstalled { id, version } => InstallOutcomeDto {
            id,
            version,
            already_installed: true,
        },
    })
}

/// `id` の導入済みの版すべてについて、Python 環境を消す。1 つでも失敗すれば偽（残りは続ける）。
fn remove_envs(rt: &ExtensionRuntime, id: &str, versions: &[String]) -> bool {
    let mut all = true;
    for version in versions {
        if let Err(error) = remove_env(rt.paths(), id, version) {
            tracing::warn!(%error, id, version, "Python の環境を削除できなかった");
            all = false;
        }
    }
    all
}

/// 拡張機能（または 1 つの版）を消す。`remove_python_env` が真なら、先にワーカーを止めて、環境も消す。
/// 環境の削除の失敗は、削除そのものを失敗にしない（警告のみ。環境は再作成できる）。
/// 触れるのは、拡張機能の本体・環境・（全部削除のとき）同意の記録だけ。
pub fn remove(
    rt: &ExtensionRuntime,
    serve: &ServeState,
    project: &ProjectState,
    id: &str,
    version: Option<&str>,
    remove_python_env: bool,
    stop_worker: &dyn Fn(&str),
) -> Result<(), IpcError> {
    let versions: Vec<String> = match version {
        Some(v) => vec![v.to_owned()],
        None => rt
            .registry()
            .entry(id)
            .map(|e| e.installed_versions.clone())
            .unwrap_or_default(),
    };
    remove_extension(rt.paths(), id, version)?;
    // 最後の版が消えたとき（全部削除でも、最後の 1 つを版指定で消しても）、同意の記録も消す。
    // 残さないと、同じ拡張機能を導入し直したとき、前の同意が（利用者が拒否しても）流用される。
    // 別の版が残るあいだは、残す（古い版だけを消す更新の後始末）。
    let last_gone = version.is_none()
        || !scan_installed(rt.paths())
            .found
            .iter()
            .any(|e| e.manifest.id == id);
    if last_gone {
        rt.consent.lock().map_err(lock_err)?.forget(id)?;
        rt.output.clear(id);
        rt.output_gate.forget(id);
    }
    if remove_python_env {
        stop_worker(id);
        remove_envs(rt, id, &versions);
    }
    refresh(rt, serve, project)?;
    Ok(())
}

pub fn list(rt: &ExtensionRuntime, language: &str) -> Vec<ExtensionEntryDto> {
    let registry = rt.registry();
    registry
        .extensions()
        .iter()
        .map(|e| entry_dto(&registry, e, language))
        .collect()
}

pub fn problems(rt: &ExtensionRuntime) -> Vec<ProblemDto> {
    rt.registry()
        .problems()
        .iter()
        .map(ProblemDto::from)
        .collect()
}

pub fn detail(
    rt: &ExtensionRuntime,
    id: &str,
    language: &str,
) -> Result<ExtensionDetailDto, IpcError> {
    let registry = rt.registry();
    let entry = find_entry(&registry, id)?;
    Ok(ExtensionDetailDto {
        entry: entry_dto(&registry, &entry, language),
        manifest: registry.resolved_manifest(id).map(ToString::to_string),
    })
}

/// 有効・無効を切り替える。無効にするときは、先に状態を保存して新しい起動を止め、
/// ワーカーを止めてから、導入済みの全部の版の Python 環境を消す。
/// 環境を消せなくても無効にはする（警告と `env_removed == false`）。再び有効にしたときは、
/// 環境が無いところから 010 の `EnvMissing` が作り直す。
pub fn set_enabled(
    rt: &ExtensionRuntime,
    serve: &ServeState,
    project: &ProjectState,
    id: &str,
    enabled: bool,
    stop_worker: &dyn Fn(&str),
) -> Result<SetEnabledOutcomeDto, IpcError> {
    rt.with_state(|s| {
        s.set_disabled(id, !enabled);
        Ok(())
    })?;
    let versions = rt
        .registry()
        .entry(id)
        .map(|e| e.installed_versions.clone())
        .unwrap_or_default();
    refresh(rt, serve, project)?;
    if enabled {
        return Ok(SetEnabledOutcomeDto { env_removed: false });
    }
    stop_worker(id);
    Ok(SetEnabledOutcomeDto {
        env_removed: remove_envs(rt, id, &versions),
    })
}

pub fn pin(
    rt: &ExtensionRuntime,
    serve: &ServeState,
    project: &ProjectState,
    id: &str,
    version: Option<&str>,
) -> Result<(), IpcError> {
    rt.with_state(|s| s.pin(id, version))?;
    refresh(rt, serve, project)?;
    Ok(())
}

pub fn permissions(rt: &ExtensionRuntime, id: &str) -> Result<PermissionStateDto, IpcError> {
    let registry = rt.registry();
    let entry = find_entry(&registry, id)?;
    let consent = rt.consent.lock().map_err(lock_err)?;
    Ok(PermissionStateDto {
        declared: entry.manifest.permissions.clone(),
        declared_risks: entry
            .manifest
            .permissions
            .iter()
            .map(|p| permission_info(p))
            .collect(),
        pending: consent
            .pending(&entry)
            .into_iter()
            .map(|p| PendingPermissionDto {
                permission: p.permission,
                warning: p.warning,
                risk: p.risk.as_str().to_owned(),
            })
            .collect(),
    })
}

pub fn consent(
    rt: &ExtensionRuntime,
    serve: &ServeState,
    id: &str,
    permissions: &[String],
) -> Result<(), IpcError> {
    let registry = rt.registry();
    let entry = find_entry(&registry, id)?;
    rt.consent
        .lock()
        .map_err(lock_err)?
        .grant(&entry, permissions)?;
    rt.sync_grants(serve);
    Ok(())
}

pub fn revoke(
    rt: &ExtensionRuntime,
    serve: &ServeState,
    id: &str,
    permissions: &[String],
) -> Result<(), IpcError> {
    let registry = rt.registry();
    let entry = find_entry(&registry, id)?;
    rt.consent
        .lock()
        .map_err(lock_err)?
        .revoke(id, &entry.version, permissions)?;
    rt.sync_grants(serve);
    Ok(())
}

pub fn check_permission(
    rt: &ExtensionRuntime,
    id: &str,
    permission: &str,
) -> Result<PermissionVerdictDto, IpcError> {
    let registry = rt.registry();
    let entry = find_entry(&registry, id)?;
    // 有効でない拡張機能は、何も許可されない
    if !matches!(entry.status, ExtensionStatus::Enabled { .. }) {
        return Ok(PermissionVerdictDto {
            verdict: "denied".to_owned(),
            warning: false,
        });
    }
    let verdict = rt
        .consent
        .lock()
        .map_err(lock_err)?
        .check(&entry, permission);
    Ok(match verdict {
        PermissionVerdict::Allowed => PermissionVerdictDto {
            verdict: "allowed".to_owned(),
            warning: false,
        },
        PermissionVerdict::NeedsConsent { warning } => PermissionVerdictDto {
            verdict: "needs_consent".to_owned(),
            warning,
        },
        PermissionVerdict::Denied => PermissionVerdictDto {
            verdict: "denied".to_owned(),
            warning: false,
        },
    })
}

pub fn override_media_type(
    rt: &ExtensionRuntime,
    serve: &ServeState,
    project: &ProjectState,
    extension: &str,
    media_type: Option<&str>,
) -> Result<(), IpcError> {
    rt.with_state(|s| s.set_media_override(extension, media_type))?;
    refresh(rt, serve, project)?;
    Ok(())
}

// ---- コマンド ----

fn changed(app: &tauri::AppHandle, reason: &str) {
    // 無効になった・消えた拡張機能の Python ワーカーを止める
    crate::python_commands::reconcile(app);
    if let Err(error) = (ExtensionsChanged {
        reason: reason.to_owned(),
    })
    .emit(app)
    {
        tracing::warn!(%error, "extensions-changed を送れなかった");
    }
}

macro_rules! ctx {
    ($app:expr) => {{
        let rt = $app.state::<ExtensionRuntime>();
        let serve = $app.state::<ServeState>();
        let project = $app.state::<ProjectState>();
        (rt, serve, project)
    }};
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_install(
    app: tauri::AppHandle,
    path: String,
    expected_digest: String,
    confirmed_publisher: bool,
) -> Result<InstallOutcomeDto, IpcError> {
    let (rt, serve, project) = ctx!(app);
    let out = install(
        &rt,
        &serve,
        &project,
        &path,
        &expected_digest,
        confirmed_publisher,
    )?;
    changed(&app, "install");
    Ok(out)
}

/// 導入前の検査（読み取り専用）。
#[tauri::command(async)]
#[specta::specta]
pub fn extension_inspect(
    rt: tauri::State<'_, ExtensionRuntime>,
    path: String,
    language: Option<String>,
) -> Result<PackageSummaryDto, IpcError> {
    inspect(&rt, language.as_deref().unwrap_or("en"), &path)
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_remove(
    app: tauri::AppHandle,
    py: tauri::State<'_, crate::python_commands::PythonRuntime>,
    id: String,
    version: Option<String>,
    remove_python_env: bool,
) -> Result<(), IpcError> {
    let (rt, serve, project) = ctx!(app);
    remove(
        &rt,
        &serve,
        &project,
        &id,
        version.as_deref(),
        remove_python_env,
        &|ext_id| py.manager().stop(ext_id),
    )?;
    changed(&app, "remove");
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_list(
    rt: tauri::State<'_, ExtensionRuntime>,
    language: Option<String>,
) -> Vec<ExtensionEntryDto> {
    list(&rt, language.as_deref().unwrap_or("en"))
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_problems(
    rt: tauri::State<'_, ExtensionRuntime>,
    py: tauri::State<'_, crate::python_commands::PythonRuntime>,
) -> Vec<ProblemDto> {
    let mut list = problems(&rt);
    // 失敗した Python ワーカー（環境の構築の失敗・無効・異常終了）も、拡張機能の問題として出す
    list.extend(crate::python_commands::worker_problems(
        &py.manager().statuses(),
    ));
    list
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_get(
    rt: tauri::State<'_, ExtensionRuntime>,
    id: String,
    language: Option<String>,
) -> Result<ExtensionDetailDto, IpcError> {
    detail(&rt, &id, language.as_deref().unwrap_or("en"))
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_set_enabled(
    app: tauri::AppHandle,
    py: tauri::State<'_, crate::python_commands::PythonRuntime>,
    id: String,
    enabled: bool,
) -> Result<SetEnabledOutcomeDto, IpcError> {
    let (rt, serve, project) = ctx!(app);
    let out = set_enabled(&rt, &serve, &project, &id, enabled, &|ext_id| {
        py.manager().stop(ext_id)
    })?;
    changed(&app, "state");
    Ok(out)
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_pin(
    app: tauri::AppHandle,
    id: String,
    version: Option<String>,
) -> Result<(), IpcError> {
    let (rt, serve, project) = ctx!(app);
    pin(&rt, &serve, &project, &id, version.as_deref())?;
    changed(&app, "state");
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_permissions(
    rt: tauri::State<'_, ExtensionRuntime>,
    id: String,
) -> Result<PermissionStateDto, IpcError> {
    permissions(&rt, &id)
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_consent(
    app: tauri::AppHandle,
    id: String,
    permissions: Vec<String>,
) -> Result<(), IpcError> {
    let rt = app.state::<ExtensionRuntime>();
    let serve = app.state::<ServeState>();
    consent(&rt, &serve, &id, &permissions)?;
    let _ = PermissionsChanged { id }.emit(&app);
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_revoke(
    app: tauri::AppHandle,
    id: String,
    permissions: Vec<String>,
) -> Result<(), IpcError> {
    let rt = app.state::<ExtensionRuntime>();
    let serve = app.state::<ServeState>();
    revoke(&rt, &serve, &id, &permissions)?;
    let _ = PermissionsChanged { id }.emit(&app);
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub fn extension_check_permission(
    rt: tauri::State<'_, ExtensionRuntime>,
    id: String,
    permission: String,
) -> Result<PermissionVerdictDto, IpcError> {
    check_permission(&rt, &id, &permission)
}

#[tauri::command(async)]
#[specta::specta]
pub fn media_rules_override(
    app: tauri::AppHandle,
    extension: String,
    media_type: Option<String>,
) -> Result<(), IpcError> {
    let (rt, serve, project) = ctx!(app);
    override_media_type(&rt, &serve, &project, &extension, media_type.as_deref())?;
    changed(&app, "state");
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub fn blob_dir(serve: tauri::State<'_, ServeState>) -> String {
    serve.blobs.dir().to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    #[test]
    fn porter_dto_carries_the_target_and_media_types() {
        use unnotator_extensions::registry::{PorterInfo, PorterKind, PorterTarget};
        let info = |target, media_types: Option<Vec<String>>| PorterInfo {
            kind: PorterKind::Import,
            id: "p".to_owned(),
            title: "T".to_owned(),
            file_extensions: vec![],
            output: "folder".to_owned(),
            target,
            annotation_types: None,
            media_types,
            includes_relations: false,
            includes_groups: false,
            options_schema: None,
        };
        let assets = PorterDto::from(info(
            PorterTarget::Assets,
            Some(vec!["com.example.m/image".to_owned()]),
        ));
        assert_eq!(assets.target, "assets");
        assert_eq!(
            assets.media_types,
            Some(vec!["com.example.m/image".to_owned()])
        );
        let annotations = PorterDto::from(info(PorterTarget::Annotations, None));
        assert_eq!(annotations.target, "annotations");
        assert_eq!(annotations.media_types, None);
    }

    use super::*;
    use crate::asset_commands::{list as list_assets, scan};
    use crate::project_commands::{Hooks, open_project};
    use crate::unno_protocol::{UnnoRequest, handle};
    use unnotator_core::assets::scan::ScanScope;
    use unnotator_core::assets::{AssetFilter, Page};
    use unnotator_core::serve::{BlobStore, PreviewCache};

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let path = std::env::temp_dir().join(format!(
                "unnotator-extipc-{}-{}-{n}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(path.join("project")).expect("作れる");
            std::fs::create_dir_all(path.join("data")).expect("作れる");
            std::fs::create_dir_all(path.join("cache")).expect("作れる");
            Self(path)
        }
        fn paths(&self) -> AppPaths {
            AppPaths::new(&self.0.join("data"), &self.0.join("cache"))
        }
        fn install_text_extension(&self, version: &str, permissions: &[&str]) {
            let dir = self
                .paths()
                .extension_dir("com.example.text", version)
                .expect("パス");
            std::fs::create_dir_all(dir.join("dist")).expect("作れる");
            let manifest = serde_json::json!({
                "id": "com.example.text", "version": version,
                "engines": { "unnotator": "^0.0.1" }, "main": "dist/index.js",
                "permissions": permissions,
                "contributes": { "mediaTypes": [
                    { "id": "text", "title": "t", "extensions": [".txt"], "mimeTypes": ["text/plain"] }
                ] }
            });
            std::fs::write(dir.join("unnotator-plugin.json"), manifest.to_string())
                .expect("書ける");
            std::fs::write(dir.join("dist/index.js"), "export {}").expect("書ける");
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn parts(temp: &Temp) -> (ExtensionRuntime, ServeState, ProjectState) {
        let serve = ServeState::new(
            BlobStore::open(temp.0.join("data/blobs")).expect("開ける"),
            PreviewCache::new(temp.0.join("cache/previews")),
        );
        let rt = ExtensionRuntime::new(temp.paths(), &serve);
        (rt, serve, ProjectState::new(temp.0.join("recovery")))
    }

    #[test]
    fn list_carries_publisher_description_and_declared_permission_risks() {
        let temp = Temp::new();
        let dir = temp
            .paths()
            .extension_dir("com.example.rich", "1.0.0")
            .expect("パス");
        std::fs::create_dir_all(dir.join("dist")).expect("作れる");
        let manifest = serde_json::json!({
            "id": "com.example.rich", "version": "1.0.0",
            "engines": { "unnotator": "^0.0.1" }, "main": "dist/index.js",
            "publisher": "Example Inc.", "description": "説明です",
            "icon": "assets/icon.svg",
            "permissions": ["project.read", "python.spawn", "network"],
        });
        std::fs::write(dir.join("unnotator-plugin.json"), manifest.to_string()).expect("書ける");
        std::fs::write(dir.join("dist/index.js"), "export {}").expect("書ける");
        std::fs::write(dir.join("README.md"), "# 説明\n\n本文").expect("書ける");
        std::fs::write(dir.join("CHANGELOG.md"), "## 1.0.0\n- 初版").expect("書ける");
        temp.install_text_extension("1.0.0", &[]);
        let (rt, serve, project) = parts(&temp);
        refresh(&rt, &serve, &project).expect("更新できる");
        let rows = list(&rt, "ja");
        let rich = rows
            .iter()
            .find(|r| r.id == "com.example.rich")
            .expect("ある");
        assert_eq!(rich.publisher.as_deref(), Some("Example Inc."));
        assert_eq!(rich.description.as_deref(), Some("説明です"));
        assert_eq!(rich.icon.as_deref(), Some("assets/icon.svg"));
        assert_eq!(rich.readme.as_deref(), Some("# 説明\n\n本文"));
        assert_eq!(rich.changelog.as_deref(), Some("## 1.0.0\n- 初版"));
        let got: Vec<(&str, &str)> = rich
            .declared_permissions
            .iter()
            .map(|p| (p.permission.as_str(), p.risk.as_str()))
            .collect();
        assert_eq!(
            got,
            [
                ("project.read", "normal"),
                ("python.spawn", "code"),
                ("network", "network")
            ]
        );
        let plain = rows
            .iter()
            .find(|r| r.id == "com.example.text")
            .expect("ある");
        assert_eq!(plain.publisher, None);
        assert_eq!(plain.description, None);
        assert_eq!(plain.icon, None);
        assert!(plain.declared_permissions.is_empty());
    }

    #[test]
    fn permission_dtos_carry_risk_matching_warning() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &["project.read", "python.spawn", "network"]);
        let (rt, serve, project) = parts(&temp);
        refresh(&rt, &serve, &project).expect("更新できる");
        let state = permissions(&rt, "com.example.text").expect("読める");
        assert_eq!(state.pending.len(), 3);
        for p in &state.pending {
            assert_eq!(p.warning, p.risk != "normal", "{}", p.permission);
        }
        let risk_of = |name: &str| {
            state
                .pending
                .iter()
                .find(|p| p.permission == name)
                .map(|p| p.risk.clone())
        };
        assert_eq!(risk_of("python.spawn").as_deref(), Some("code"));
        assert_eq!(risk_of("network").as_deref(), Some("network"));
        assert_eq!(risk_of("project.read").as_deref(), Some("normal"));
        assert_eq!(state.declared_risks.len(), 3);
    }

    #[test]
    fn opening_a_project_applies_the_installed_media_rules_without_a_registry_refresh() {
        // 判定規則は、登録簿の変更（`refresh`）だけでなく、プロジェクトを開いたときにも流し込む。
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &["project.read"]);
        std::fs::write(temp.0.join("project/a.txt"), b"hello").expect("書ける");
        let (rt, _serve, project) = parts(&temp);
        open_project(&project, &temp.0.join("project"), true, Hooks::default()).expect("開ける");
        rt.apply_media_rules(&project).expect("流し込める");
        scan(&project, ScanScope::Full, &|_| {}).expect("走査できる");
        let page = list_assets(&project, &AssetFilter::default(), &Page::first(10)).expect("一覧");
        assert_eq!(
            page.items[0].media_type.as_deref(),
            Some("com.example.text/text")
        );
    }

    #[test]
    fn startup_finds_installed_extensions_and_feeds_the_open_project() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &["project.read"]);
        std::fs::write(temp.0.join("project/a.txt"), b"hello").expect("書ける");
        let (rt, serve, project) = parts(&temp);
        let entries = list(&rt, "en");
        assert_eq!(entries.len(), 1);
        assert_eq!(
            (entries[0].status.as_str(), entries[0].origin.as_str()),
            ("enabled", "installed")
        );

        open_project(&project, &temp.0.join("project"), true, Hooks::default()).expect("開ける");
        refresh(&rt, &serve, &project).expect("流し込める");
        scan(&project, ScanScope::Full, &|_| {}).expect("走査できる");
        let page = list_assets(&project, &AssetFilter::default(), &Page::first(10)).expect("一覧");
        assert_eq!(
            page.items[0].media_type.as_deref(),
            Some("com.example.text/text")
        );

        // 配信にも、宣言の Content-Type が使われる
        let path = format!("/asset/{}", page.items[0].id);
        let r = handle(
            &project,
            &serve,
            &UnnoRequest {
                method: "GET",
                path: &path,
                range: None,
                if_none_match: None,
            },
        );
        assert_eq!(r.header("content-type"), Some("text/plain"));

        // 無効にすると、不明に戻る。有効にすると、また付く
        set_enabled(&rt, &serve, &project, "com.example.text", false, &|_| {})
            .expect("無効にできる");
        let page = list_assets(&project, &AssetFilter::default(), &Page::first(10)).expect("一覧");
        assert_eq!(page.items[0].media_type, None);
        assert_eq!(
            list(&rt, "en")[0].disabled_reason.as_deref(),
            Some("user_disabled")
        );
        set_enabled(&rt, &serve, &project, "com.example.text", true, &|_| {})
            .expect("有効にできる");
        let page = list_assets(&project, &AssetFilter::default(), &Page::first(10)).expect("一覧");
        assert!(page.items[0].media_type.is_some());
    }

    #[test]
    fn consent_and_revoke_update_the_granted_permissions_used_for_the_frame_csp() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &["project.read", "network"]);
        let (rt, serve, _project) = parts(&temp);
        assert!(
            serve.ext_grants_of("com.example.text").is_empty(),
            "同意前は権限なし"
        );
        consent(&rt, &serve, "com.example.text", &["project.read".to_owned()]).expect("同意できる");
        assert_eq!(serve.ext_grants_of("com.example.text"), vec!["project.read"]);
        revoke(&rt, &serve, "com.example.text", &["project.read".to_owned()]).expect("取り消せる");
        assert!(
            serve.ext_grants_of("com.example.text").is_empty(),
            "取り消し後は権限なし"
        );
    }

    #[test]
    fn consent_is_checked_per_extension_and_survives_a_restart() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &["project.read", "network"]);
        let (rt, serve, _project) = parts(&temp);
        let state = permissions(&rt, "com.example.text").expect("取れる");
        assert_eq!(state.pending.len(), 2);
        assert!(
            state
                .pending
                .iter()
                .any(|p| p.permission == "network" && p.warning)
        );
        assert_eq!(
            check_permission(&rt, "com.example.text", "project.read")
                .expect("判定")
                .verdict,
            "needs_consent"
        );
        assert_eq!(
            check_permission(&rt, "com.example.text", "project.write")
                .expect("判定")
                .verdict,
            "denied"
        );
        consent(&rt, &serve, "com.example.text", &["project.read".to_owned()]).expect("同意できる");
        assert!(
            consent(
                &rt,
                &serve,
                "com.example.text",
                &["project.write".to_owned()]
            )
            .is_err(),
            "宣言に無い権限"
        );
        drop(rt);
        let (rt, _serve, _project) = parts(&temp);
        assert_eq!(
            check_permission(&rt, "com.example.text", "project.read")
                .expect("判定")
                .verdict,
            "allowed"
        );
        assert!(check_permission(&rt, "com.example.ghost", "project.read").is_err());
    }

    #[test]
    fn removing_an_extension_forgets_its_consent_and_old_staging_is_cleared() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &["project.read"]);
        std::fs::create_dir_all(temp.paths().staging_dir().join("half")).expect("作れる");
        let (rt, serve, project) = parts(&temp);
        assert_eq!(
            std::fs::read_dir(temp.paths().staging_dir())
                .expect("ある")
                .count(),
            0,
            "起動時に片付く"
        );
        consent(&rt, &serve, "com.example.text", &["project.read".to_owned()]).expect("同意");
        remove(
            &rt,
            &serve,
            &project,
            "com.example.text",
            None,
            true,
            &|_| {},
        )
        .expect("消せる");
        assert!(list(&rt, "en").is_empty());
        temp.install_text_extension("1.0.0", &["project.read"]);
        refresh(&rt, &serve, &project).expect("読み直せる");
        assert_eq!(
            permissions(&rt, "com.example.text")
                .expect("取れる")
                .pending
                .len(),
            1,
            "古い同意は戻らない"
        );
    }

    #[test]
    fn install_reports_bad_packages() {
        let temp = Temp::new();
        let (rt, serve, project) = parts(&temp);
        assert_eq!(
            install(&rt, &serve, &project, "/nowhere.unnoplugin", "x", false)
                .unwrap_err()
                .code,
            "io_failed"
        );
        let bad = temp.0.join("bad.unnoplugin");
        std::fs::write(&bad, b"not a zip").expect("書ける");
        assert_eq!(
            install(&rt, &serve, &project, &bad.to_string_lossy(), "x", false)
                .unwrap_err()
                .code,
            "invalid_package"
        );
    }

    // --- 導入の失敗の分類（T016） ---

    fn fixture(name: &str) -> String {
        format!(
            "{}/../crates/extensions/tests/fixtures/packages/{name}.unnoplugin",
            env!("CARGO_MANIFEST_DIR")
        )
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = !0_u32;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = (crc >> 1) ^ (0xEDB8_8320 & (!(crc & 1)).wrapping_add(1));
            }
        }
        !crc
    }

    /// 保存（無圧縮）の zip を書く。
    fn write_zip(path: &std::path::Path, files: &[(&str, &[u8])]) {
        let (mut out, mut central) = (Vec::new(), Vec::new());
        for (name, data) in files {
            let offset = u32::try_from(out.len()).expect("小さい");
            let (crc, size) = (crc32(data), u32::try_from(data.len()).expect("小さい"));
            let name_len = u16::try_from(name.len()).expect("短い");
            let mut head = Vec::new();
            head.extend_from_slice(&[20, 0, 0, 0, 0, 0, 0, 0, 0x21, 0]);
            head.extend_from_slice(&crc.to_le_bytes());
            head.extend_from_slice(&size.to_le_bytes());
            head.extend_from_slice(&size.to_le_bytes());
            head.extend_from_slice(&name_len.to_le_bytes());
            head.extend_from_slice(&[0, 0]);
            out.extend_from_slice(&0x0403_4b50_u32.to_le_bytes());
            out.extend_from_slice(&head);
            out.extend_from_slice(name.as_bytes());
            out.extend_from_slice(data);
            central.extend_from_slice(&0x0201_4b50_u32.to_le_bytes());
            central.extend_from_slice(&[20, 3]);
            central.extend_from_slice(&head);
            central.extend_from_slice(&[0; 6]);
            central.extend_from_slice(&(0o100_644_u32 << 16).to_le_bytes());
            central.extend_from_slice(&offset.to_le_bytes());
            central.extend_from_slice(name.as_bytes());
        }
        let (count, size, at) = (
            u16::try_from(files.len()).expect("少ない"),
            u32::try_from(central.len()).expect("小さい"),
            u32::try_from(out.len()).expect("小さい"),
        );
        out.extend_from_slice(&central);
        out.extend_from_slice(&0x0605_4b50_u32.to_le_bytes());
        out.extend_from_slice(&[0; 4]);
        out.extend_from_slice(&count.to_le_bytes());
        out.extend_from_slice(&count.to_le_bytes());
        out.extend_from_slice(&size.to_le_bytes());
        out.extend_from_slice(&at.to_le_bytes());
        out.extend_from_slice(&[0, 0]);
        std::fs::write(path, out).expect("書ける");
    }

    fn listing(dir: &std::path::Path) -> Vec<String> {
        fn walk(dir: &std::path::Path, out: &mut Vec<String>) {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return;
            };
            for e in entries.flatten() {
                out.push(e.path().display().to_string());
                if e.path().is_dir() {
                    walk(&e.path(), out);
                }
            }
        }
        let mut out = Vec::new();
        walk(dir, &mut out);
        out.sort();
        out
    }

    /// 失敗の `message` は、画面が読む JSON（`message` と分類ごとの `detail`）。
    fn detail_of(error: &IpcError) -> serde_json::Value {
        serde_json::from_str(&error.message).expect("message は JSON")
    }

    #[test]
    fn install_failures_are_classified_and_leave_the_data_folder_untouched() {
        let temp = Temp::new();
        let (rt, serve, project) = parts(&temp);
        let manifest_bad = temp.0.join("manifest-bad.unnoplugin");
        write_zip(
            &manifest_bad,
            &[(
                "unnotator-plugin.json",
                br#"{"id":"com.example.x","version":"1.0.0","engines":{"unnotator":"^0.0.1"},"main":"dist/index.js","permissions":"x"}"#,
            )],
        );
        let reserved = temp.0.join("reserved.unnoplugin");
        write_zip(
            &reserved,
            &[
                (
                    "unnotator-plugin.json",
                    br#"{"id":"core.thing","version":"1.0.0","engines":{"unnotator":"^0.0.1"},"main":"dist/index.js"}"#,
                ),
                ("dist/index.js", b"export {}"),
            ],
        );
        let before = listing(&temp.0.join("data"));
        let cases: Vec<(String, &str)> = vec![
            (fixture("ext-broken"), "invalid_package"),
            (fixture("ext-engine"), "engine_mismatch"),
            (manifest_bad.display().to_string(), "manifest_invalid"),
            (reserved.display().to_string(), "id_reserved"),
            (
                temp.0.join("nowhere.unnoplugin").display().to_string(),
                "io_failed",
            ),
        ];
        for (path, code) in cases {
            let error = install(&rt, &serve, &project, &path, "whatever", true).unwrap_err();
            assert_eq!(error.code, code, "{path}: {}", error.message);
            let detail = detail_of(&error);
            assert!(detail["message"].is_string(), "{code}: {detail}");
            if code == "manifest_invalid" {
                assert!(
                    detail["pointer"]
                        .as_str()
                        .is_some_and(|p| p.starts_with("/permissions"))
                );
            }
            if code == "engine_mismatch" {
                assert_eq!(detail["required"], "^9.0.0");
            }
            assert_eq!(
                listing(&temp.0.join("data")),
                before,
                "{code}: 何も残らない"
            );
        }
    }

    #[test]
    fn inspect_returns_the_summary_dto_with_risks_and_does_not_install() {
        let temp = Temp::new();
        let (rt, _serve, _project) = parts(&temp);
        let before = listing(&temp.0.join("data"));
        let s = inspect(&rt, "en", &fixture("ext-py")).expect("検査できる");
        assert_eq!(s.id, "com.unitos.ext-py");
        assert!(
            s.permissions
                .iter()
                .any(|p| p.permission == "python.spawn" && p.risk == PermissionRiskDto::Code)
        );
        assert!(!s.already_installed);
        assert_eq!(listing(&temp.0.join("data")), before);
        assert_eq!(
            inspect(&rt, "en", &fixture("ext-broken")).unwrap_err().code,
            "invalid_package"
        );
    }

    #[test]
    fn install_requires_the_digest_that_inspect_returned() {
        let temp = Temp::new();
        let (rt, serve, project) = parts(&temp);
        let path = fixture("ext-plain");
        let summary = inspect(&rt, "en", &path).expect("検査できる");
        let before = listing(&temp.0.join("data"));
        let error = install(&rt, &serve, &project, &path, "stale", true).unwrap_err();
        assert_eq!(error.code, "changed_since_inspect");
        assert_eq!(listing(&temp.0.join("data")), before, "何も導入されない");
        // 一致すれば導入できる。権限の同意は記録されない
        let out = install(
            &rt,
            &serve,
            &project,
            &path,
            &summary.declaration_digest,
            true,
        )
        .expect("導入できる");
        assert!(!out.already_installed);
        assert_eq!(list(&rt, "en").len(), 1);
        let pending = permissions(&rt, &summary.id).expect("読める");
        assert_eq!(pending.pending.len(), summary.permissions.len());
        // 導入後の作業フォルダは空
        let staging = rt.paths().staging_dir();
        assert!(std::fs::read_dir(staging).map_or(true, |mut d| d.next().is_none()));
        // 同じものをもう一度: 成功の一種として扱う
        let again = install(
            &rt,
            &serve,
            &project,
            &path,
            &summary.declaration_digest,
            false,
        )
        .expect("導入できる");
        assert!(again.already_installed);
    }

    fn saved_publishers(temp: &Temp) -> Vec<String> {
        ExtensionsState::load(&temp.paths().state_file())
            .known_publishers()
            .to_vec()
    }

    fn digest_of(rt: &ExtensionRuntime, path: &str) -> String {
        inspect(rt, "en", path)
            .expect("検査できる")
            .declaration_digest
    }

    #[test]
    fn an_unknown_publisher_must_be_confirmed_and_nothing_is_installed_otherwise() {
        let temp = Temp::new();
        let (rt, serve, project) = parts(&temp);
        let path = fixture("ext-plain");
        let digest = digest_of(&rt, &path);
        let before = listing(&temp.0.join("data"));
        let error = install(&rt, &serve, &project, &path, &digest, false).unwrap_err();
        assert_eq!(error.code, "publisher_unconfirmed", "{}", error.message);
        assert_eq!(listing(&temp.0.join("data")), before, "何も導入されない");
        assert!(saved_publishers(&temp).is_empty());
        assert!(list(&rt, "en").is_empty());
    }

    #[test]
    fn a_confirmed_install_records_the_publisher_and_a_second_one_passes_unconfirmed() {
        let temp = Temp::new();
        let (rt, serve, project) = parts(&temp);
        let plain = fixture("ext-plain");
        let digest = digest_of(&rt, &plain);
        let out = install(&rt, &serve, &project, &plain, &digest, true).expect("導入できる");
        assert!(!out.already_installed);
        // 保存されている（作り直しても残る）
        assert_eq!(saved_publishers(&temp), ["unitos"]);
        assert_eq!(
            rt.state.lock().expect("ロック").known_publishers(),
            ["unitos"]
        );
        // 権限の同意は記録されない
        let pending = permissions(&rt, &out.id).expect("読める");
        assert_eq!(pending.pending.len(), 1);
        // 同じ発行元の 2 つ目は、確認なしで通る（SC-006）
        let py = fixture("ext-py");
        let digest = digest_of(&rt, &py);
        install(&rt, &serve, &project, &py, &digest, false).expect("確認なしで通る");
        assert_eq!(list(&rt, "en").len(), 2);
        assert_eq!(saved_publishers(&temp), ["unitos"], "重複しない");
    }

    #[test]
    fn a_package_without_a_publisher_is_refused_at_inspect_and_install_and_leaves_nothing() {
        let temp = Temp::new();
        let (rt, serve, project) = parts(&temp);
        let path = fixture("ext-nopub");
        let error = inspect(&rt, "en", &path).unwrap_err();
        assert_eq!(error.code, "publisher_missing");
        // 確認の有無にかかわらず、導入できない（検査の結果を持たない呼び出しでも）
        for confirmed in [false, true] {
            let error = install(&rt, &serve, &project, &path, "sha256:any", confirmed).unwrap_err();
            assert_eq!(error.code, "publisher_missing");
        }
        assert!(list(&rt, "en").is_empty());
        assert!(saved_publishers(&temp).is_empty(), "記録しない");
    }

    #[test]
    fn a_package_swapped_after_inspect_is_refused_as_changed() {
        let temp = Temp::new();
        let (rt, serve, project) = parts(&temp);
        let path = temp.0.join("swap.unnoplugin");
        std::fs::copy(fixture("ext-plain"), &path).expect("写せる");
        let digest = digest_of(&rt, &path.display().to_string());
        // 検査のあとに、別の宣言（強い権限つき）の同じ名前のファイルへ差し替える
        std::fs::copy(fixture("ext-py"), &path).expect("写せる");
        let before = listing(&temp.0.join("data"));
        let error = install(
            &rt,
            &serve,
            &project,
            &path.display().to_string(),
            &digest,
            true,
        )
        .unwrap_err();
        assert_eq!(error.code, "changed_since_inspect");
        assert_eq!(listing(&temp.0.join("data")), before);
        assert!(saved_publishers(&temp).is_empty());
    }

    #[test]
    fn a_failed_publisher_save_fails_the_install_and_leaves_nothing() {
        let temp = Temp::new();
        let (rt, serve, project) = parts(&temp);
        let path = fixture("ext-plain");
        let digest = digest_of(&rt, &path);
        // 状態の保存先をフォルダにして、書けなくする
        std::fs::create_dir_all(temp.paths().state_file()).expect("作れる");
        let error = install(&rt, &serve, &project, &path, &digest, true).unwrap_err();
        assert_eq!(error.code, "io", "{}", error.message);
        assert!(list(&rt, "en").is_empty(), "導入は取り消される");
        assert!(
            rt.state
                .lock()
                .expect("ロック")
                .known_publishers()
                .is_empty()
        );
        assert!(
            !temp
                .paths()
                .extensions_dir()
                .join("com.unitos.ext-plain")
                .exists()
        );
    }

    // --- 無効・削除と Python 環境（T031） ---

    use std::cell::RefCell;

    const TEXT_ID: &str = "com.example.text";

    fn make_env(temp: &Temp, id: &str, version: &str) -> PathBuf {
        let dir = temp.paths().python_env_dir(id, version).expect("パス");
        std::fs::create_dir_all(dir.join("lib")).expect("作れる");
        std::fs::write(dir.join("lib/x.py"), "x").expect("書ける");
        dir
    }

    #[test]
    fn disabling_stops_the_worker_before_removing_every_version_env() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &[]);
        temp.install_text_extension("2.0.0", &[]);
        let env1 = make_env(&temp, TEXT_ID, "1.0.0");
        let env2 = make_env(&temp, TEXT_ID, "2.0.0");
        let other = make_env(&temp, "com.example.other", "1.0.0");
        let uv_cache = temp.0.join("cache/uv");
        std::fs::create_dir_all(&uv_cache).expect("作れる");
        let (rt, serve, project) = parts(&temp);
        let log: RefCell<Vec<String>> = RefCell::new(Vec::new());
        let stop = |id: &str| {
            // 止める時点では、環境はまだある
            log.borrow_mut().push(format!(
                "stop {id} env_present={}",
                env1.exists() && env2.exists()
            ));
        };
        let out = set_enabled(&rt, &serve, &project, TEXT_ID, false, &stop).expect("無効にできる");
        assert!(out.env_removed);
        assert_eq!(*log.borrow(), [format!("stop {TEXT_ID} env_present=true")]);
        assert!(!env1.exists() && !env2.exists());
        assert!(other.exists(), "ほかの拡張機能の環境は残る");
        assert!(uv_cache.exists(), "uv のキャッシュは残る");
        let entry = list(&rt, "en")
            .into_iter()
            .find(|e| e.id == TEXT_ID)
            .expect("ある");
        assert_eq!(entry.status, "disabled");
    }

    #[cfg(unix)]
    #[test]
    fn disabling_still_disables_when_the_env_cannot_be_removed() {
        use std::os::unix::fs::PermissionsExt;
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &[]);
        let env = make_env(&temp, TEXT_ID, "1.0.0");
        let id_dir = env.parent().expect("親").to_path_buf();
        std::fs::set_permissions(&id_dir, std::fs::Permissions::from_mode(0o555))
            .expect("変えられる");
        let (rt, serve, project) = parts(&temp);
        let result = set_enabled(&rt, &serve, &project, TEXT_ID, false, &|_| {});
        std::fs::set_permissions(&id_dir, std::fs::Permissions::from_mode(0o755)).expect("戻せる");
        let out = result.expect("無効にはなる");
        assert!(!out.env_removed);
        assert!(env.exists(), "消せなかった");
        let entry = list(&rt, "en")
            .into_iter()
            .find(|e| e.id == TEXT_ID)
            .expect("ある");
        assert_eq!(entry.status, "disabled");
    }

    #[test]
    fn enabling_stops_nothing_removes_nothing_and_a_missing_env_stays_rebuildable() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &[]);
        let (rt, serve, project) = parts(&temp);
        let stopped = RefCell::new(0);
        let stop = |_: &str| *stopped.borrow_mut() += 1;
        // 無効（環境は最初から無い。環境が無いことは失敗ではない）
        let out = set_enabled(&rt, &serve, &project, TEXT_ID, false, &stop).expect("無効にできる");
        assert!(out.env_removed);
        assert_eq!(*stopped.borrow(), 1);
        // 再び有効: 止めない・消さない。環境が無いまま（010 の EnvMissing から作り直す）
        let out = set_enabled(&rt, &serve, &project, TEXT_ID, true, &stop).expect("有効にできる");
        assert!(!out.env_removed);
        assert_eq!(*stopped.borrow(), 1);
        let entry = list(&rt, "en")
            .into_iter()
            .find(|e| e.id == TEXT_ID)
            .expect("ある");
        assert_eq!(entry.status, "enabled");
        assert!(
            !temp
                .paths()
                .python_env_dir(TEXT_ID, "1.0.0")
                .expect("パス")
                .exists()
        );
    }

    #[test]
    fn remove_deletes_the_env_only_when_asked_and_only_for_that_version() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &[]);
        temp.install_text_extension("2.0.0", &[]);
        let env1 = make_env(&temp, TEXT_ID, "1.0.0");
        let env2 = make_env(&temp, TEXT_ID, "2.0.0");
        let (rt, serve, project) = parts(&temp);
        let stopped = RefCell::new(Vec::<String>::new());
        let stop = |id: &str| stopped.borrow_mut().push(id.to_owned());
        // 偽: 版を消しても環境は残る
        remove(&rt, &serve, &project, TEXT_ID, Some("1.0.0"), false, &stop).expect("消せる");
        assert!(env1.exists() && env2.exists());
        assert!(stopped.borrow().is_empty());
        // 真: その版の環境だけ消える
        remove(&rt, &serve, &project, TEXT_ID, Some("2.0.0"), true, &stop).expect("消せる");
        assert!(!env2.exists());
        assert!(env1.exists(), "別の版の環境は残る");
        assert_eq!(*stopped.borrow(), [TEXT_ID]);
    }

    #[test]
    fn remove_all_versions_forgets_consent_and_removes_every_env_but_nothing_else() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &["project.read"]);
        temp.install_text_extension("2.0.0", &["project.read"]);
        let env1 = make_env(&temp, TEXT_ID, "1.0.0");
        let env2 = make_env(&temp, TEXT_ID, "2.0.0");
        let other = make_env(&temp, "com.example.other", "1.0.0");
        std::fs::write(temp.0.join("project/a.txt"), b"hello").expect("書ける");
        let (rt, serve, project) = parts(&temp);
        consent(&rt, &serve, TEXT_ID, &["project.read".to_owned()]).expect("同意できる");
        rt.with_state(|s| s.add_publisher("Acme"))
            .expect("記録できる");
        let state_before = std::fs::read(temp.paths().state_file()).expect("読める");
        remove(&rt, &serve, &project, TEXT_ID, None, true, &|_| {}).expect("消せる");
        assert!(!env1.exists() && !env2.exists());
        assert!(other.exists());
        assert!(
            temp.0.join("project/a.txt").exists(),
            "プロジェクトのフォルダには触れない"
        );
        assert_eq!(
            std::fs::read(temp.paths().state_file()).expect("読める"),
            state_before,
            "利用者の状態（発行元など）は変わらない"
        );
        assert!(list(&rt, "en").is_empty());
        let declared = ["project.read".to_owned()];
        assert!(
            rt.consent
                .lock()
                .expect("ロック")
                .effective_for(TEXT_ID, "1.0.0", &declared)
                .is_empty(),
            "同意の記録も消えた"
        );
        // 別の版が残るあいだ、版を指定した削除は、同意の記録を残す
        temp.install_text_extension("1.0.0", &["project.read"]);
        temp.install_text_extension("2.0.0", &["project.read"]);
        refresh(&rt, &serve, &project).expect("更新できる");
        consent(&rt, &serve, TEXT_ID, &["project.read".to_owned()]).expect("同意できる");
        remove(
            &rt,
            &serve,
            &project,
            TEXT_ID,
            Some("1.0.0"),
            false,
            &|_| {},
        )
        .expect("消せる");
        assert!(
            !rt.consent
                .lock()
                .expect("ロック")
                .effective_for(TEXT_ID, "2.0.0", &declared)
                .is_empty(),
            "別の版が残るときは、同意を残す"
        );
        // 最後の 1 つを版指定で消したときは、同意の記録も消える（導入し直しに流用されない）
        remove(
            &rt,
            &serve,
            &project,
            TEXT_ID,
            Some("2.0.0"),
            false,
            &|_| {},
        )
        .expect("消せる");
        assert!(
            rt.consent
                .lock()
                .expect("ロック")
                .effective_for(TEXT_ID, "2.0.0", &declared)
                .is_empty(),
            "最後の版を消したら、同意の記録も消える"
        );
        assert!(list(&rt, "en").is_empty());
    }

    // --- 拡張機能向けの IPC（T014。権限の門と `source` の固定） ---

    fn create_annotation(asset_id: &str, source: Option<&str>) -> Command {
        Command::CreateAnnotation {
            id: None,
            target: unnotator_core::command::Target {
                asset_id: asset_id.to_owned(),
                item: None,
            },
            annotation_type: "com.example.text/span".to_owned(),
            type_version: None,
            selector_json: "{}".to_owned(),
            label_id: None,
            attributes_json: None,
            summary: None,
            z_order: None,
            source: source.map(str::to_owned),
        }
    }

    fn create_label(name: &str) -> Command {
        Command::CreateLabel {
            id: None,
            name: name.to_owned(),
            name_i18n_json: None,
            color: "#112233".to_owned(),
            hotkey: None,
            sort_order: None,
            hidden: None,
            applies_to_json: None,
        }
    }

    /// 宣言と同意を整えた状態で、拡張機能・開いたプロジェクト・アセットを返す。
    fn ready(
        temp: &Temp,
        declared: &[&str],
        granted: &[&str],
    ) -> (ExtensionRuntime, ProjectState, String) {
        temp.install_text_extension("1.0.0", declared);
        std::fs::write(temp.0.join("project/a.txt"), b"hello").expect("書ける");
        let (rt, serve, project) = parts(temp);
        let granted: Vec<String> = granted.iter().map(|p| (*p).to_owned()).collect();
        consent(&rt, &serve, "com.example.text", &granted).expect("同意できる");
        open_project(&project, &temp.0.join("project"), true, Hooks::default()).expect("開ける");
        refresh(&rt, &serve, &project).expect("流し込める");
        scan(&project, ScanScope::Full, &|_| {}).expect("走査できる");
        let page = list_assets(&project, &AssetFilter::default(), &Page::first(10)).expect("一覧");
        (rt, project, page.items[0].id.clone())
    }

    #[test]
    fn ext_commands_are_refused_without_declaration_or_consent() {
        let temp = Temp::new();
        // 宣言していて同意が無い
        let (rt, project, asset) = ready(&temp, &["project.write"], &[]);
        assert_eq!(
            ext_apply(&rt, &project, "com.example.text", create_annotation(&asset, None))
                .unwrap_err()
                .code,
            "needs_consent"
        );
        // 同意のある権限は通る
        let temp = Temp::new();
        let (rt, project, asset) = ready(&temp, &["project.write"], &["project.write"]);
        ext_apply(
            &rt,
            &project,
            "com.example.text",
            create_annotation(&asset, None),
        )
        .expect("通る");
        // 知らない拡張機能
        assert_eq!(
            ext_apply(&rt, &project, "com.example.ghost", create_label("b"))
                .unwrap_err()
                .code,
            "not_found"
        );
        // 宣言していない（読み取りだけ宣言した拡張機能は、書き込めない）
        let temp = Temp::new();
        let (rt, project, asset) = ready(&temp, &["project.read"], &["project.read"]);
        let status = Command::SetAssetStatus {
            asset_id: asset.clone(),
            status: unnotator_core::command::Status::Done,
        };
        assert_eq!(
            ext_apply(&rt, &project, "com.example.text", status)
                .unwrap_err()
                .code,
            "permission_denied"
        );
        // 読み取りの宣言が無ければ、読み取りのメソッドも拒否される
        let temp = Temp::new();
        let (rt, _project, _asset) = ready(&temp, &["project.write"], &["project.write"]);
        assert_eq!(
            ext_check_method(&rt, "com.example.text", "labels.list")
                .unwrap_err()
                .code,
            "permission_denied"
        );
    }

    #[test]
    fn ext_commands_never_open_core_only_commands() {
        let temp = Temp::new();
        let all = ["project.write"];
        let (rt, project, asset) = ready(&temp, &all, &all);
        for command in [
            Command::DeleteAsset {
                asset_id: asset.clone(),
            },
            Command::RelinkAsset {
                asset_id: asset.clone(),
                root_key: "r".to_owned(),
                rel_path: "p".to_owned(),
            },
            Command::SyncAssets {
                added: vec![],
                updated: vec![],
                went_missing: vec![],
                restored: vec![],
                reclassified: vec![],
            },
        ] {
            assert_eq!(
                ext_apply(&rt, &project, "com.example.text", command)
                    .unwrap_err()
                    .code,
                "permission_denied"
            );
        }
        // メモ・属性の設定は、project.write で通る（012 の決定。取り込みが使う）
        ext_apply(
            &rt,
            &project,
            "com.example.text",
            Command::SetAssetNote {
                asset_id: asset.clone(),
                note: Some("memo".to_owned()),
            },
        )
        .expect("メモは設定できる");
        // 入れ子の Transaction も開かない
        let nested = Command::Transaction {
            commands: vec![Command::Transaction { commands: vec![] }],
        };
        assert_eq!(
            ext_apply(&rt, &project, "com.example.text", nested)
                .unwrap_err()
                .code,
            "permission_denied"
        );
        // Transaction の中の 1 つでも通らなければ、全体を書かない
        let mixed = Command::Transaction {
            commands: vec![create_label("ok"), Command::DeleteAsset { asset_id: asset }],
        };
        assert!(ext_apply(&rt, &project, "com.example.text", mixed).is_err());
        assert!(
            crate::query_commands::labels(&project)
                .expect("一覧")
                .is_empty()
        );
    }

    #[test]
    fn ext_commands_pin_the_source_to_the_extension_id() {
        for requested in [None, Some("manual"), Some("com.example.other")] {
            let temp = Temp::new();
            let (rt, _project, asset) =
                ready(&temp, &["project.write"], &["project.write"]);
            let fixed = authorize_command(
                &rt,
                "com.example.text",
                create_annotation(&asset, requested),
            )
            .expect("通る");
            assert_eq!(fixed.source(), Some("com.example.text"), "{requested:?}");
        }
        // Transaction の中の作成も固定する
        let temp = Temp::new();
        let (rt, _project, asset) = ready(&temp, &["project.write"], &["project.write"]);
        let tx = Command::Transaction {
            commands: vec![
                create_annotation(&asset, Some("manual")),
                create_annotation(&asset, None),
            ],
        };
        let Command::Transaction { commands } =
            authorize_command(&rt, "com.example.text", tx).expect("通る")
        else {
            panic!("Transaction のまま");
        };
        assert!(
            commands
                .iter()
                .all(|c| c.source() == Some("com.example.text"))
        );
    }

    #[test]
    fn ext_writes_go_through_apply_and_round_trip_with_undo_and_redo() {
        let temp = Temp::new();
        let (rt, project, asset) = ready(&temp, &["project.write"], &["project.write"]);
        let page = |project: &ProjectState| {
            crate::query_commands::page(project, &asset, None, None)
                .expect("一覧")
                .rows
        };
        // 拡張機能が `manual` を名乗っても、`source` は ID になる
        ext_apply(
            &rt,
            &project,
            "com.example.text",
            create_annotation(&asset, Some("manual")),
        )
        .expect("作れる");
        let created = page(&project);
        assert_eq!(created.len(), 1);
        assert_eq!(created[0].source, "com.example.text");
        // apply → undo → redo で一致する
        crate::project_commands::undo_project(&project).expect("戻せる");
        assert!(page(&project).is_empty());
        crate::project_commands::redo_project(&project).expect("やり直せる");
        assert_eq!(page(&project), created);
    }

    #[test]
    fn ext_reads_are_gated_and_return_selector_and_bytes() {
        let temp = Temp::new();
        let (rt, project, asset) = ready(
            &temp,
            &["project.write", "project.read"],
            &["project.write", "project.read"],
        );
        let id = "com.example.text";
        ext_apply(&rt, &project, id, create_annotation(&asset, None)).expect("作れる");
        let filter = unnotator_core::query::ext::ExtAnnotationFilter::default();
        let rows = ext_annotations(&rt, &project, id, &filter).expect("読める");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].source, id);
        assert!(!rows[0].selector_json.is_empty());
        // 同意の無い読み取りは、何も返さない（書き込みだけ同意した拡張機能）
        let temp = Temp::new();
        let (rt, project, asset) = ready(
            &temp,
            &["project.write", "project.read"],
            &["project.write"],
        );
        assert_eq!(
            ext_asset_bytes(&rt, &project, id, &asset, 0.0, None)
                .unwrap_err()
                .code,
            "needs_consent"
        );
        // 宣言の無い拡張機能は、読み取りも拒否される
        assert_eq!(
            ext_annotations(&rt, &project, "com.example.ghost", &filter)
                .unwrap_err()
                .code,
            "not_found"
        );
    }

    #[test]
    fn asset_bytes_respect_range_and_the_per_call_cap() {
        let temp = Temp::new();
        let (rt, project, asset) = ready(&temp, &["project.read"], &["project.read"]);
        let id = "com.example.text";
        let all = ext_asset_bytes(&rt, &project, id, &asset, 0.0, None).expect("読める");
        assert_eq!(all, b"hello");
        let middle = ext_asset_bytes(&rt, &project, id, &asset, 1.0, Some(3.0)).expect("読める");
        assert_eq!(middle, b"ell");
        // 終わりを超える範囲は、あるところまで。始めが終わりを超えれば空
        let tail = ext_asset_bytes(&rt, &project, id, &asset, 3.0, Some(100.0)).expect("読める");
        assert_eq!(tail, b"lo");
        assert!(
            ext_asset_bytes(&rt, &project, id, &asset, 99.0, None)
                .expect("読める")
                .is_empty()
        );
        // 負・非数は 0 として扱う
        assert_eq!(
            ext_asset_bytes(&rt, &project, id, &asset, -5.0, Some(f64::NAN)).expect("読める"),
            b""
        );
        // 1 回の上限
        let big = temp.0.join("project/big.bin");
        std::fs::write(&big, vec![7u8; (MAX_ASSET_READ_BYTES as usize) + 10]).expect("書ける");
        let file = unnotator_core::serve::AssetFile {
            root: temp.0.join("project"),
            rel_path: "big.bin".to_owned(),
            size: 0,
            mtime_ms: 0,
        };
        let chunk = read_asset_range(&file, 0, None).expect("読める");
        assert_eq!(chunk.len() as u64, MAX_ASSET_READ_BYTES);
    }

    fn metadata_of(project: &ProjectState, asset: &str) -> serde_json::Value {
        let row = crate::project_commands::with_store(project, |store| store.ext_asset(asset))
            .expect("読める")
            .expect("ある");
        serde_json::from_str(&row.metadata_json).expect("JSON")
    }

    #[test]
    fn ext_metadata_is_pinned_to_the_extension_namespace_and_round_trips() {
        let temp = Temp::new();
        let (rt, project, asset) = ready(&temp, &["project.write"], &["project.write"]);
        let id = "com.example.text";
        // 他の拡張機能の名前空間を名乗っても、自分の名前空間に書かれる
        ext_apply(
            &rt,
            &project,
            id,
            Command::SetAssetMetadata {
                asset_id: asset.clone(),
                namespace: "com.example.other".to_owned(),
                metadata_json: r#"{"w":1}"#.to_owned(),
            },
        )
        .expect("書ける");
        assert_eq!(
            metadata_of(&project, &asset),
            serde_json::json!({"com.example.text": {"w": 1}})
        );
        // apply → undo → redo で一致する
        crate::project_commands::undo_project(&project).expect("戻せる");
        assert_eq!(metadata_of(&project, &asset), serde_json::json!({}));
        crate::project_commands::redo_project(&project).expect("やり直せる");
        assert_eq!(
            metadata_of(&project, &asset),
            serde_json::json!({"com.example.text": {"w": 1}})
        );
    }

    #[test]
    fn ext_transaction_is_one_undo_and_a_failure_leaves_nothing() {
        let temp = Temp::new();
        let (rt, project, asset) = ready(
            &temp,
            &["project.write", "project.read"],
            &["project.write", "project.read"],
        );
        let id = "com.example.text";
        let count = |project: &ProjectState| {
            ext_annotations(
                &rt,
                project,
                id,
                &unnotator_core::query::ext::ExtAnnotationFilter::default(),
            )
            .expect("読める")
            .len()
        };
        let metadata = |value: &str| Command::SetAssetMetadata {
            asset_id: asset.clone(),
            namespace: id.to_owned(),
            metadata_json: value.to_owned(),
        };
        // 成功: 3 つの操作が 1 回の Undo になる
        ext_apply(
            &rt,
            &project,
            id,
            Command::Transaction {
                commands: vec![
                    create_annotation(&asset, None),
                    create_annotation(&asset, Some("manual")),
                    metadata(r#"{"k":1}"#),
                ],
            },
        )
        .expect("通る");
        assert_eq!(count(&project), 2);
        crate::project_commands::undo_project(&project).expect("戻せる");
        assert_eq!(count(&project), 0);
        assert_eq!(metadata_of(&project, &asset), serde_json::json!({}));
        crate::project_commands::redo_project(&project).expect("やり直せる");
        assert_eq!(count(&project), 2);
        // 途中の失敗（存在しないアセット）では、何も残さない
        let failing = ext_apply(
            &rt,
            &project,
            id,
            Command::Transaction {
                commands: vec![
                    create_annotation(&asset, None),
                    create_annotation("no-such-asset", None),
                ],
            },
        );
        assert!(failing.is_err());
        assert_eq!(count(&project), 2);
        // 入れ子は開かない
        let nested = ext_apply(
            &rt,
            &project,
            id,
            Command::Transaction {
                commands: vec![Command::Transaction { commands: vec![] }],
            },
        );
        assert!(nested.is_err());
    }

    #[test]
    fn ext_storage_is_scoped_to_the_extension_and_counts_as_unsaved() {
        use unnotator_core::command::PluginScope;
        let temp = Temp::new();
        let (rt, project, _asset) = ready(&temp, &[], &[]);
        let id = "com.example.text";
        ext_storage_write(
            &rt,
            &project,
            id,
            PluginScope::Project,
            "",
            "k",
            "{\"a\":1}",
        )
        .expect("書ける");
        assert_eq!(
            ext_storage_value(&rt, &project, id, PluginScope::Project, "", "k").expect("読める"),
            Some("{\"a\":1}".to_owned())
        );
        // 保存の対象になる
        let state =
            crate::project_commands::with_store(&project, |s| Ok(s.save_state())).expect("状態");
        assert!(state.dirty);
        // 知らない拡張機能は読み書きできない
        assert_eq!(
            ext_storage_write(
                &rt,
                &project,
                "com.example.ghost",
                PluginScope::Project,
                "",
                "k",
                "1"
            )
            .unwrap_err()
            .code,
            "not_found"
        );
        // ext_apply_command からは書けない（専用の IPC だけ）
        let direct = Command::SetPluginData {
            plugin_id: "com.example.other".to_owned(),
            scope: PluginScope::Project,
            scope_id: String::new(),
            key: "k".to_owned(),
            value_json: "1".to_owned(),
        };
        assert_eq!(
            ext_apply(&rt, &project, id, direct).unwrap_err().code,
            "permission_denied"
        );
    }

    #[test]
    fn project_files_stay_inside_the_extension_directory() {
        let temp = Temp::new();
        let (rt, project, _asset) = ready(&temp, &["project.read", "project.write"], &["project.read", "project.write"]);
        let id = "com.example.text";
        ext_project_file_put(&rt, &project, id, "notes/a.txt", b"hello").expect("書ける");
        assert_eq!(
            ext_project_file_bytes(&rt, &project, id, "notes/a.txt").expect("読める"),
            Some(b"hello".to_vec())
        );
        assert_eq!(
            ext_project_file_bytes(&rt, &project, id, "none.txt").expect("読める"),
            None
        );
        for bad in [
            "../x",
            "/abs",
            "a/../../b",
            "a//b",
            "",
            "C:/x",
            "a\\b",
            "./a",
        ] {
            assert!(
                ext_project_file_put(&rt, &project, id, bad, b"x").is_err(),
                "{bad}"
            );
            assert!(
                ext_project_file_bytes(&rt, &project, id, bad).is_err(),
                "{bad}"
            );
        }
        // 他の拡張機能の領域には、書いた場所が入らない
        let other = temp
            .0
            .join("project/.unnotator/plugins/com.example.other/notes/a.txt");
        assert!(!other.exists());
        assert!(
            temp.0
                .join("project/.unnotator/plugins/com.example.text/notes/a.txt")
                .exists()
        );
    }

    #[test]
    fn project_files_need_the_permission() {
        let temp = Temp::new();
        let (rt, project, _asset) = ready(&temp, &["project.write"], &[]);
        assert_eq!(
            ext_project_file_put(&rt, &project, "com.example.text", "a.txt", b"x")
                .unwrap_err()
                .code,
            "needs_consent"
        );
    }

    #[test]
    fn project_file_paths_are_resolved_without_touching_the_disk() {
        let base = std::path::Path::new("/p");
        let ok = plugin_file_path(base, "com.example.text", "a/b.txt").expect("通る");
        assert!(ok.ends_with("plugins/com.example.text/a/b.txt"));
        assert!(plugin_file_path(base, "../evil", "a").is_err());
        assert!(plugin_file_path(base, "a/b", "a").is_err());
    }

    #[test]
    fn ext_log_pushes_into_the_buffer_per_extension() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &[]);
        let (rt, _serve, _project) = parts(&temp);
        ext_log_record(&rt, TEXT_ID, "warn", "hello", 1000).expect("積める");
        ext_log_record(&rt, TEXT_ID, "info", &"x".repeat(3000), 1000).expect("積める");
        let lines = ext_output_lines(&rt, TEXT_ID, Some(10));
        assert_eq!(lines.len(), 2);
        assert_eq!(
            (lines[0].level.as_str(), lines[0].text.as_str()),
            ("warn", "hello")
        );
        assert_eq!(lines[1].text.chars().count(), 2000);
        assert!(ext_output_lines(&rt, "com.example.other", None).is_empty());
        assert_eq!(ext_output_lines(&rt, TEXT_ID, Some(1)).len(), 1);
    }

    #[test]
    fn app_lines_about_an_extension_carry_the_app_source_and_sit_with_its_own_lines() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &[]);
        let (rt, _serve, _project) = parts(&temp);
        ext_log_record(&rt, TEXT_ID, "info", "mine", 1000).expect("積める");
        host_log_record(&rt, TEXT_ID, "debug", "activated in 12 ms", 1001).expect("積める");
        host_log_record(&rt, TEXT_ID, "nonsense", "x", 1002).expect("積める");
        let lines = ext_output_lines(&rt, TEXT_ID, None);
        let got: Vec<(&str, &str, &str)> = lines
            .iter()
            .map(|l| (l.source.as_str(), l.level.as_str(), l.text.as_str()))
            .collect();
        assert_eq!(
            got,
            [
                ("extension", "info", "mine"),
                ("app", "debug", "activated in 12 ms"),
                ("app", "info", "x"),
            ]
        );
        // 拡張機能の枠からは呼べない経路なので、ID の形だけを検査する（空・長すぎる ID は拒む）
        assert!(host_log_record(&rt, "", "info", "x", 1).is_err());
        assert!(host_log_record(&rt, &"a".repeat(200), "info", "x", 1).is_err());
    }

    #[test]
    fn ext_log_is_refused_for_unknown_extensions_and_leaves_no_line() {
        let temp = Temp::new();
        let (rt, _serve, _project) = parts(&temp);
        assert!(ext_log_record(&rt, "com.example.ghost", "info", "x", 1).is_err());
        assert!(ext_output_lines(&rt, "com.example.ghost", None).is_empty());
    }

    #[test]
    fn ext_log_asks_for_an_event_per_100ms_and_a_trailing_one() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &[]);
        let (rt, _serve, _project) = parts(&temp);
        let sent: Vec<Gate> = [1000, 1010, 1099, 1100]
            .iter()
            .map(|t| ext_log_record(&rt, TEXT_ID, "info", "x", *t).expect("積める"))
            .collect();
        assert_eq!(
            sent,
            [
                Gate::Now,
                Gate::Trailing { after_ms: 90 },
                Gate::Skip,
                Gate::Now
            ]
        );
    }

    #[test]
    fn removing_everything_clears_the_output_but_one_version_does_not() {
        let temp = Temp::new();
        temp.install_text_extension("1.0.0", &[]);
        temp.install_text_extension("2.0.0", &[]);
        let (rt, serve, project) = parts(&temp);
        ext_log_record(&rt, TEXT_ID, "info", "x", 1).expect("積める");
        rt.output().push("com.example.other", "info", "keep");
        remove(
            &rt,
            &serve,
            &project,
            TEXT_ID,
            Some("1.0.0"),
            false,
            &|_| {},
        )
        .expect("消せる");
        assert_eq!(ext_output_lines(&rt, TEXT_ID, None).len(), 1);
        remove(&rt, &serve, &project, TEXT_ID, None, false, &|_| {}).expect("消せる");
        assert!(ext_output_lines(&rt, TEXT_ID, None).is_empty());
        assert_eq!(ext_output_lines(&rt, "com.example.other", None).len(), 1);
    }
}
