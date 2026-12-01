//! Python ワーカーの IPC・イベント（`specs/010-python-worker/contracts/ipc-and-events.md`）。
//! 状態の保持と型の変換だけを行う薄い層。ワーカーの管理の中身は `unnotator-worker` にある。
//!
//! JSON は、他の `ext_*` の IPC と同じく、文字列（JSON のテキスト）で受け渡す。
//! 拡張機能の ID は、本体が枠の経路から決めて引数に付ける（拡張機能の自己申告ではない）。

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;
use tauri::{AppHandle, Manager, State};
use tauri_specta::Event;
use unnotator_core::clock::SystemClock;
use unnotator_extensions::consent::ConsentStore;
use unnotator_extensions::gate::GateError;
use unnotator_extensions::paths::AppPaths;
use unnotator_extensions::registry::{ExtensionEntry, Registry};
use unnotator_worker::env::SearchPaths;
use unnotator_worker::error::{INVALID_PARAMS, PERMISSION_DENIED, WorkerError};
use unnotator_worker::manager::{ManagerConfig, StartPermit, WorkerManager};
use unnotator_worker::state::{WorkerReason, WorkerState};
use unnotator_worker::supervisor::{EventSink, JobPhase, Tuning, WorkerStatus};

use crate::extension_commands::{ExtensionRuntime, ProblemDto};
use crate::python_bridge::TauriBridge;

/// Python 関連の IPC の失敗。`code` は `protocol.ts` の `ErrorCodes` と同じ値（権限の失敗は -33004）。
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PythonError {
    #[specta(type = f64)]
    pub code: i64,
    pub message: String,
    /// 構造化した詳細（JSON のテキスト）。
    pub data_json: Option<String>,
}

impl From<WorkerError> for PythonError {
    fn from(error: WorkerError) -> Self {
        Self {
            code: error.code,
            message: error.message,
            data_json: error.data.map(|d| d.to_string()),
        }
    }
}

fn error(code: i64, message: &str, reason: &str) -> PythonError {
    PythonError {
        code,
        message: message.to_owned(),
        data_json: Some(serde_json::json!({ "reason": reason }).to_string()),
    }
}

/// `python.spawn` の確認。通れば、起動の許可と、登録簿の項目を返す（通らなければ、何も起動しない）。
pub fn authorize_spawn(
    registry: &Registry,
    consent: &ConsentStore,
    ext_id: &str,
) -> Result<(StartPermit, ExtensionEntry), PythonError> {
    let entry = registry
        .entry(ext_id)
        .ok_or_else(|| error(INVALID_PARAMS, "extension not found", "not_found"))?
        .clone();
    let permit = StartPermit::from_gate(consent, &entry).map_err(|e| match e {
        GateError::NeedsConsent { .. } => error(PERMISSION_DENIED, &e.to_string(), "needs_consent"),
        GateError::Disabled => error(PERMISSION_DENIED, &e.to_string(), "disabled"),
        _ => error(PERMISSION_DENIED, &e.to_string(), "denied"),
    })?;
    Ok((permit, entry))
}

// ---------------------------------------------------------------------------
// 状態・進捗・ジョブのイベント
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
pub enum WorkerStateDto {
    EnvMissing,
    Syncing,
    Stopped,
    Starting,
    Ready,
    Busy,
    Stopping,
    Crashed,
    EnvFailed,
    Disabled,
}

impl From<WorkerState> for WorkerStateDto {
    fn from(state: WorkerState) -> Self {
        match state {
            WorkerState::EnvMissing => Self::EnvMissing,
            WorkerState::Syncing => Self::Syncing,
            WorkerState::Stopped => Self::Stopped,
            WorkerState::Starting => Self::Starting,
            WorkerState::Ready => Self::Ready,
            WorkerState::Busy => Self::Busy,
            WorkerState::Stopping => Self::Stopping,
            WorkerState::Crashed => Self::Crashed,
            WorkerState::EnvFailed => Self::EnvFailed,
            WorkerState::Disabled => Self::Disabled,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct WorkerReasonDto {
    pub code: String,
    /// 構造化した詳細（JSON のテキスト）。文言は持たない（011 が i18n で作る）。
    pub detail_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct WorkerStatusDto {
    pub ext_id: String,
    pub state: WorkerStateDto,
    #[specta(type = f64)]
    pub since_ms: i64,
    pub reason: Option<WorkerReasonDto>,
    pub in_flight: u32,
    pub restarts_in_window: u32,
}

impl From<&WorkerStatus> for WorkerStatusDto {
    fn from(status: &WorkerStatus) -> Self {
        let reason = status.reason.as_ref().map(|r| WorkerReasonDto {
            code: r.code.as_str().to_owned(),
            detail_json: r.detail.to_string(),
        });
        Self {
            ext_id: status.ext_id.clone(),
            state: status.state.into(),
            since_ms: status.since_ms,
            reason,
            in_flight: status.in_flight,
            restarts_in_window: status.restarts_in_window,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct PythonStateEvent(pub WorkerStatusDto);

#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct PythonProgressEvent {
    pub ext_id: String,
    pub request_key: String,
    pub fraction: Option<f64>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Type)]
pub enum JobPhaseDto {
    Started,
    Finished,
    Failed,
    Cancelled,
}

impl From<JobPhase> for JobPhaseDto {
    fn from(phase: JobPhase) -> Self {
        match phase {
            JobPhase::Started => Self::Started,
            JobPhase::Finished => Self::Finished,
            JobPhase::Failed => Self::Failed,
            JobPhase::Cancelled => Self::Cancelled,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct PythonJobEvent {
    pub ext_id: String,
    pub request_key: String,
    pub method: String,
    pub phase: JobPhaseDto,
}

/// 監督の通知を、Tauri のイベントにする。
struct TauriSink {
    app: AppHandle,
}

impl EventSink for TauriSink {
    fn on_state(&self, status: &WorkerStatus) {
        if let Err(error) = PythonStateEvent(WorkerStatusDto::from(status)).emit(&self.app) {
            tracing::warn!(%error, "ワーカーの状態のイベントを送れませんでした");
        }
    }

    fn on_progress(&self, ext_id: &str, key: &str, fraction: Option<f64>, message: Option<&str>) {
        let event = PythonProgressEvent {
            ext_id: ext_id.to_owned(),
            request_key: key.to_owned(),
            fraction,
            message: message.map(str::to_owned),
        };
        if let Err(error) = event.emit(&self.app) {
            tracing::warn!(%error, "ワーカーの進捗のイベントを送れませんでした");
        }
    }

    fn on_job(&self, ext_id: &str, key: &str, method: &str, phase: JobPhase) {
        let event = PythonJobEvent {
            ext_id: ext_id.to_owned(),
            request_key: key.to_owned(),
            method: method.to_owned(),
            phase: phase.into(),
        };
        if let Err(error) = event.emit(&self.app) {
            tracing::warn!(%error, "ワーカーのジョブのイベントを送れませんでした");
        }
    }
}

// ---------------------------------------------------------------------------
// 状態の保持
// ---------------------------------------------------------------------------

/// Python ワーカーの管理（アプリに 1 つ）。
/// ワーカーのログの 1 行を、その拡張機能の「出力」に流す。標準エラーなどレベルの無いものは「情報」。
struct OutputTap {
    app: AppHandle,
}

impl unnotator_worker::log::LogTap for OutputTap {
    fn line(
        &self,
        ext_id: &str,
        _source: unnotator_worker::log::LogSource,
        level: Option<unnotator_worker::message::LogLevel>,
        at_ms: u64,
        text: &str,
    ) {
        use unnotator_worker::message::LogLevel;
        let level = match level {
            Some(LogLevel::Debug) => "debug",
            Some(LogLevel::Warn) => "warn",
            Some(LogLevel::Error) => "error",
            Some(LogLevel::Info) | None => "info",
        };
        crate::extension_commands::push_python_line(&self.app, ext_id, level, at_ms, text);
    }
}

pub struct PythonRuntime {
    manager: WorkerManager,
}

impl PythonRuntime {
    pub fn new(app: AppHandle, paths: AppPaths) -> Self {
        let app_for_tap = app.clone();
        let manager = WorkerManager::new(ManagerConfig {
            paths,
            bridge: Arc::new(TauriBridge::new(app.clone())),
            events: Arc::new(TauriSink { app }),
            clock: Arc::new(SystemClock),
            search: SearchPaths::from_env(),
            system_python: None,
            app_version: env!("CARGO_PKG_VERSION").to_owned(),
            locale: "ja".to_owned(),
            tuning: Tuning::default(),
        });
        // ワーカーのログ（標準エラー・`$/log`・uv の出力）を、時刻つきで「出力」にも流す。
        manager.set_log_tap(Arc::new(OutputTap { app: app_for_tap }));
        Self { manager }
    }

    pub fn manager(&self) -> &WorkerManager {
        &self.manager
    }
}

// ---------------------------------------------------------------------------
// IPC（拡張機能の経路）
// ---------------------------------------------------------------------------

/// 拡張機能の Python 要求。ワーカーが無ければ、環境を整えて起動する。結果が来るまで待つ。
///
/// `request_key` は、TS のホストが付ける一意の文字列（キャンセルと進捗の対応に使う）。
/// 結果は JSON のテキスト（`$blob` は、コアが発行した ID に置き換わっている）。
#[tauri::command]
#[specta::specta]
pub async fn ext_python_request(
    rt: State<'_, ExtensionRuntime>,
    py: State<'_, PythonRuntime>,
    ext_id: String,
    method: String,
    params_json: String,
    request_key: String,
) -> Result<String, PythonError> {
    let params: Value = serde_json::from_str(&params_json)
        .map_err(|e| error(INVALID_PARAMS, &format!("params is not JSON: {e}"), "bad_json"))?;
    let (permit, entry) = {
        let registry = rt.registry();
        let consent = rt.consent_guard().map_err(|e| PythonError {
            code: unnotator_worker::error::INTERNAL_ERROR,
            message: e.message,
            data_json: None,
        })?;
        authorize_spawn(&registry, &consent, &ext_id)?
    };
    let rx = py.manager().request(&permit, &entry, request_key, &method, params);
    // 結果が来るまで待つので、非同期の実行基盤を塞がない
    let outcome = tauri::async_runtime::spawn_blocking(move || rx.recv())
        .await
        .map_err(|e| PythonError::from(WorkerError::internal(e.to_string())))?;
    match outcome {
        Ok(Ok(value)) => Ok(value.to_string()),
        Ok(Err(error)) => Err(error.into()),
        Err(_) => Err(WorkerError::crashed("the worker supervisor has stopped").into()),
    }
}

/// 要求のキャンセル。権限が無ければ、何もしない（拒否）。存在しない・終わった要求は、何もせず成功する。
/// 取り消せるのは、同じ拡張機能が出した要求だけ（別の拡張機能の鍵は届かない）。
#[tauri::command]
#[specta::specta]
pub fn ext_python_cancel(
    rt: State<'_, ExtensionRuntime>,
    py: State<'_, PythonRuntime>,
    ext_id: String,
    request_key: String,
) -> Result<(), PythonError> {
    {
        let registry = rt.registry();
        let consent = rt.consent_guard().map_err(|e| PythonError {
            code: unnotator_worker::error::INTERNAL_ERROR,
            message: e.message,
            data_json: None,
        })?;
        authorize_spawn(&registry, &consent, &ext_id)?;
    }
    py.manager().cancel(&ext_id, &request_key);
    Ok(())
}

// ---------------------------------------------------------------------------
// 画面専用の IPC（011 が使う。拡張機能の経路ではない）
// ---------------------------------------------------------------------------

/// ログの末尾の既定と上限（バイト）。
pub const DEFAULT_LOG_TAIL_BYTES: usize = 64 * 1024;
pub const MAX_LOG_TAIL_BYTES: usize = 1024 * 1024;

pub fn clamp_tail(max_bytes: Option<f64>) -> usize {
    match max_bytes {
        Some(n) if n.is_finite() && n > 0.0 => (n as usize).min(MAX_LOG_TAIL_BYTES),
        _ => DEFAULT_LOG_TAIL_BYTES,
    }
}

/// すべてのワーカーの状態（拡張機能の管理・ジョブ・問題が使う）。
#[tauri::command]
#[specta::specta]
pub fn python_state(py: State<'_, PythonRuntime>) -> Vec<WorkerStatusDto> {
    py.manager().statuses().iter().map(WorkerStatusDto::from).collect()
}

/// 手動の再試行（`EnvFailed`・`Disabled` だけ。履歴は消える）。
#[tauri::command]
#[specta::specta]
pub fn python_retry(py: State<'_, PythonRuntime>, ext_id: String) {
    py.manager().retry(&ext_id);
}

/// 利用者の操作でワーカーを止める（次の要求で、また起動する）。
#[tauri::command]
#[specta::specta]
pub fn python_stop(py: State<'_, PythonRuntime>, ext_id: String) {
    py.manager().stop(&ext_id);
}

/// 拡張機能ごとのワーカーのログの末尾（出力ビューが使う）。
#[tauri::command]
#[specta::specta]
pub fn python_log_tail(
    py: State<'_, PythonRuntime>,
    ext_id: String,
    max_bytes: Option<f64>,
) -> Result<String, PythonError> {
    let path = py
        .manager()
        .log_path(&ext_id)
        .map_err(|e| error(INVALID_PARAMS, &e.to_string(), "invalid"))?;
    unnotator_worker::log::tail_file(&path, clamp_tail(max_bytes)).map_err(|e| PythonError {
        code: unnotator_worker::error::INTERNAL_ERROR,
        message: e.to_string(),
        data_json: None,
    })
}

/// 起動の方針（制限モードの入口。011 が、プロジェクトの信頼の判断で呼ぶ）。
/// `deny_all` にすると、新しい起動が止まり、動いているワーカーも止まる。
#[tauri::command]
#[specta::specta]
pub fn python_set_policy(py: State<'_, PythonRuntime>, deny_all: bool) {
    py.manager().set_policy(if deny_all {
        unnotator_worker::manager::StartPolicy::DenyAll
    } else {
        unnotator_worker::manager::StartPolicy::Allow
    });
}

/// 要求のキャンセル（画面用の本体）。権限の確認は通さない。存在しない・終わった要求は、何もしない。
pub fn cancel_job(manager: &WorkerManager, ext_id: &str, request_key: &str) {
    manager.cancel(ext_id, request_key);
}

/// 利用者が自分の画面（ジョブの一覧）で、実行中の要求を取り消す。
/// 拡張機能の経路（`ext_python_cancel`。`authorize_spawn` を通る）とは別。存在しない・終わった要求は、何もせず成功する。
#[tauri::command]
#[specta::specta]
pub fn python_cancel_job(py: State<'_, PythonRuntime>, ext_id: String, request_key: String) {
    cancel_job(py.manager(), &ext_id, &request_key);
}

/// 失敗したワーカーを、拡張機能の問題にする（問題ビューが表示する）。理由は、コードと詳細だけ
/// （文言は持たない。011 が i18n で作る）。状態が戻れば、問題は消える。
pub fn worker_problems(statuses: &[WorkerStatus]) -> Vec<ProblemDto> {
    statuses
        .iter()
        .filter(|s| matches!(s.state, WorkerState::EnvFailed | WorkerState::Disabled | WorkerState::Crashed))
        .filter_map(|s| {
            let reason: &WorkerReason = s.reason.as_ref()?;
            Some(ProblemDto {
                extension_id: s.ext_id.clone(),
                version: None,
                kind: "pythonWorker".to_owned(),
                pointer: "python".to_owned(),
                message: reason.code.as_str().to_owned(),
                detail: Some(reason.detail.to_string()),
            })
        })
        .collect()
}

/// マニフェストで宣言した設定のキー（`contributes.settings.properties` の名前）。
pub fn declared_setting_keys(entry: &ExtensionEntry) -> Vec<String> {
    entry
        .manifest
        .contributes
        .get("settings")
        .and_then(|settings| settings.get("properties"))
        .and_then(Value::as_object)
        .map(|properties| properties.keys().cloned().collect())
        .unwrap_or_default()
}

/// 設定の変更を伝える相手: 動いている拡張機能のうち、変わったキーを宣言しているもの。
pub fn extensions_to_notify(registry: &Registry, running: &[WorkerStatus], changed: &[String]) -> Vec<String> {
    running
        .iter()
        .filter(|s| {
            registry.entry(&s.ext_id).is_some_and(|entry| {
                declared_setting_keys(entry).iter().any(|key| changed.contains(key))
            })
        })
        .map(|s| s.ext_id.clone())
        .collect()
}

/// 設定が変わった: 宣言しているキーが変わった拡張機能のワーカーへ、`$/settingsChanged` を送る。
pub fn settings_changed(app: &AppHandle, changed: &[String]) {
    let (Some(py), Some(rt)) = (app.try_state::<PythonRuntime>(), app.try_state::<ExtensionRuntime>()) else {
        return;
    };
    let registry = rt.registry();
    for id in extensions_to_notify(&registry, &py.manager().statuses(), changed) {
        py.manager().settings_changed(&id);
    }
}

/// ブロブを 1 回に運ぶ大きさの上限（IPC の応答を大きくしすぎない。続きは `offset` を進めて読む）。
pub const MAX_BLOB_CHUNK_BYTES: usize = 4 * 1024 * 1024;

/// ブロブの 1 区間。`done` は、最後まで読んだ（ブロブは消えた）こと。
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct PythonBlobChunk {
    pub bytes: Vec<u8>,
    pub done: bool,
}

fn blob_error(error: unnotator_worker::blob::BlobError) -> PythonError {
    // 持ち主でない・存在しない・読み済み・期限切れは、区別しない（ほかの拡張機能の ID を探らせない）
    let _ = error;
    PythonError {
        code: INVALID_PARAMS,
        message: "blob not found".to_owned(),
        data_json: Some(serde_json::json!({ "reason": "not_found" }).to_string()),
    }
}

/// ブロブを範囲で読む（`python.readBlob`）。持ち主の拡張機能だけが読める。最後まで読んだら、ブロブは消える。
/// `python.spawn` が無ければ、何も読まない。
#[tauri::command]
#[specta::specta]
pub fn ext_python_read_blob(
    rt: State<'_, ExtensionRuntime>,
    py: State<'_, PythonRuntime>,
    ext_id: String,
    blob_id: String,
    offset: f64,
    length: Option<f64>,
) -> Result<PythonBlobChunk, PythonError> {
    {
        let registry = rt.registry();
        let consent = rt.consent_guard().map_err(|e| PythonError {
            code: unnotator_worker::error::INTERNAL_ERROR,
            message: e.message,
            data_json: None,
        })?;
        authorize_spawn(&registry, &consent, &ext_id)?;
    }
    let (offset, length) = clamp_range(offset, length);
    let chunk = py
        .manager()
        .read_blob(&ext_id, &blob_id, offset, length)
        .map_err(blob_error)?;
    Ok(PythonBlobChunk {
        bytes: chunk.bytes,
        done: chunk.done,
    })
}

/// IPC で受けた範囲を、安全な値にする（負・NaN は 0、長さは上限まで）。
pub fn clamp_range(offset: f64, length: Option<f64>) -> (u64, usize) {
    let offset = if offset.is_finite() && offset > 0.0 { offset as u64 } else { 0 };
    let length = match length {
        Some(l) if l.is_finite() && l > 0.0 => (l as usize).min(MAX_BLOB_CHUNK_BYTES),
        _ => MAX_BLOB_CHUNK_BYTES,
    };
    (offset, length)
}

/// 拡張機能の登録簿が変わった（導入・更新・削除・有効 / 無効）: 無効になった・消えた拡張機能の
/// ワーカーを止め、入っていない版の環境を消す。
pub fn reconcile(app: &AppHandle) {
    let (Some(py), Some(rt)) = (
        app.try_state::<PythonRuntime>(),
        app.try_state::<ExtensionRuntime>(),
    ) else {
        return;
    };
    let registry = rt.registry();
    for status in py.manager().statuses() {
        let enabled = registry
            .entry(&status.ext_id)
            .is_some_and(|e| matches!(e.status, unnotator_extensions::registry::ExtensionStatus::Enabled { .. }));
        if !enabled {
            py.manager().stop(&status.ext_id);
        }
    }
    let keep: Vec<(String, Vec<String>)> = registry
        .extensions()
        .iter()
        .map(|e| (e.id.clone(), e.installed_versions.clone()))
        .collect();
    py.manager().prune_envs(&keep);
}

/// プロジェクトを開く・閉じる・切り替えた: すべてのワーカーを止める（次の起動で、新しい情報を渡す）。
pub fn project_changed(app: &AppHandle) {
    if let Some(py) = app.try_state::<PythonRuntime>() {
        py.manager().project_changed();
    }
}

/// アプリの終了で、すべてのワーカーを止める。
pub fn stop_all(app: &AppHandle) {
    if let Some(py) = app.try_state::<PythonRuntime>() {
        py.manager().stop_all();
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use unnotator_extensions::manifest::Manifest;
    use unnotator_extensions::registry::{Origin, RawExtension, RegistryInput};
    use unnotator_extensions::state::ExtensionsState;

    use super::*;

    const ID: &str = "com.example.det";

    fn temp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("unno-pycmd-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("一時フォルダを作れる");
        dir
    }

    fn registry(permissions: &[&str], disabled: bool) -> Registry {
        let manifest = json!({
            "id": ID, "version": "1.0.0",
            "engines": {"unnotator": "^0.0.1"}, "main": "dist/index.js", "contributes": {},
            "permissions": permissions,
            "python": {"runner": "system", "module": "w"},
        });
        let raw = RawExtension::new(
            temp("ext"),
            Origin::Installed,
            Manifest::from_value(manifest).expect("マニフェストを読める"),
        );
        let mut state = ExtensionsState::default();
        if disabled {
            state.set_disabled(ID, true);
        }
        Registry::build(RegistryInput {
            installed: &[raw],
            state: &state,
            app_api_version: "0.0.1",
        })
    }

    fn consent(dir: &std::path::Path) -> ConsentStore {
        ConsentStore::open(&dir.join("permissions.json"))
    }

    fn reason(error: &PythonError) -> String {
        let data: Value = serde_json::from_str(error.data_json.as_deref().unwrap_or("{}")).unwrap_or_default();
        data["reason"].as_str().unwrap_or_default().to_owned()
    }

    #[test]
    fn spawn_is_refused_without_the_declaration_or_the_consent() {
        let dir = temp("refuse");
        // 宣言していない
        let undeclared = registry(&[], false);
        let error = authorize_spawn(&undeclared, &consent(&dir), ID).expect_err("拒否される");
        assert_eq!((error.code, reason(&error).as_str()), (PERMISSION_DENIED, "denied"));
        // 宣言したが、同意が無い
        let declared = registry(&["python.spawn"], false);
        let error = authorize_spawn(&declared, &consent(&dir), ID).expect_err("拒否される");
        assert_eq!((error.code, reason(&error).as_str()), (PERMISSION_DENIED, "needs_consent"));
        // 無い拡張機能
        let error = authorize_spawn(&declared, &consent(&dir), "com.example.none").expect_err("拒否される");
        assert_eq!((error.code, reason(&error).as_str()), (INVALID_PARAMS, "not_found"));
    }

    #[test]
    fn spawn_is_allowed_only_after_the_consent_and_never_for_a_disabled_extension() {
        let dir = temp("allow");
        let registry_on = registry(&["python.spawn"], false);
        let entry = registry_on.entry(ID).expect("ある").clone();
        let mut store = consent(&dir);
        store.grant(&entry, &["python.spawn".to_owned()]).expect("同意できる");
        let (permit, got) = authorize_spawn(&registry_on, &store, ID).expect("通る");
        assert_eq!(permit.ext_id(), ID);
        assert_eq!(got.id, ID);
        // 同意があっても、有効でない拡張機能は何も許されない
        let registry_off = registry(&["python.spawn"], true);
        let entry_off = registry_off.entry(ID).expect("ある").clone();
        store.grant(&entry_off, &["python.spawn".to_owned()]).expect("同意できる");
        let error = authorize_spawn(&registry_off, &store, ID).expect_err("拒否される");
        assert_eq!((error.code, reason(&error).as_str()), (PERMISSION_DENIED, "disabled"));
    }

    // ---- 同意が無いと何も動かない（011 T017・SC-003） ----

    use std::sync::Mutex;
    use unnotator_worker::host_bridge::{BridgeError, HostBridge};
    use unnotator_worker::message::{
        AssetRef, GetAssetParams, ListLabelsResult, QueryAnnotationsParams, QueryAnnotationsResult,
    };

    /// 呼ばれたら記録する、何も許さない橋。
    #[derive(Default)]
    struct DenyBridge {
        calls: Mutex<u32>,
    }

    impl DenyBridge {
        fn deny<T>(&self) -> Result<T, BridgeError> {
            if let Ok(mut n) = self.calls.lock() {
                *n += 1;
            }
            Err(BridgeError::PermissionDenied("none".to_owned()))
        }
    }

    impl HostBridge for DenyBridge {
        fn resolve_asset(&self, _: &str, _: GetAssetParams) -> Result<AssetRef, BridgeError> {
            self.deny()
        }
        fn get_asset(&self, _: &str, _: GetAssetParams) -> Result<AssetRef, BridgeError> {
            self.deny()
        }
        fn query_annotations(
            &self,
            _: &str,
            _: QueryAnnotationsParams,
        ) -> Result<QueryAnnotationsResult, BridgeError> {
            self.deny()
        }
        fn list_labels(&self, _: &str) -> Result<ListLabelsResult, BridgeError> {
            self.deny()
        }
        fn project_root(&self) -> Option<std::path::PathBuf> {
            None
        }
        fn settings(&self, _: &str) -> serde_json::Map<String, Value> {
            serde_json::Map::new()
        }
    }

    /// 状態の通知を数える（ワーカーが動き出せば、必ず何か通知が出る）。
    #[derive(Default)]
    struct CountSink {
        events: Mutex<u32>,
    }

    impl EventSink for CountSink {
        fn on_state(&self, _: &WorkerStatus) {
            if let Ok(mut n) = self.events.lock() {
                *n += 1;
            }
        }
        fn on_progress(&self, _: &str, _: &str, _: Option<f64>, _: Option<&str>) {}
        fn on_job(&self, _: &str, _: &str, _: &str, _: JobPhase) {}
    }

    fn copy_dir(from: &std::path::Path, to: &std::path::Path) {
        std::fs::create_dir_all(to).expect("作れる");
        for e in std::fs::read_dir(from).expect("読める").flatten() {
            if e.file_name() == "__pycache__" || e.file_name() == ".venv" {
                continue;
            }
            let target = to.join(e.file_name());
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                copy_dir(&e.path(), &target);
            } else {
                std::fs::copy(e.path(), &target).expect("写せる");
            }
        }
    }

    struct Rig {
        dir: std::path::PathBuf,
        registry: Registry,
        entry: ExtensionEntry,
        manager: WorkerManager,
        sink: Arc<CountSink>,
    }

    /// `python.spawn` を宣言した拡張機能（`echo_worker` を `python/` に写す）と、偽の橋つきの管理。
    fn rig(name: &str) -> Rig {
        let dir = temp(name);
        let ext_dir = dir.join("ext");
        copy_dir(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../crates/worker/tests/fixtures/echo_worker"),
            &ext_dir.join("python"),
        );
        std::fs::write(ext_dir.join("python/echo-config.json"), "{}").expect("書ける");
        let manifest = json!({
            "id": ID, "version": "1.0.0",
            "engines": {"unnotator": "^0.0.1"}, "main": "dist/index.js", "contributes": {},
            "permissions": ["python.spawn"],
            "python": {"runner": "system", "module": "echo_worker", "project": "python"},
        });
        let raw = RawExtension::new(
            ext_dir,
            Origin::Installed,
            Manifest::from_value(manifest).expect("マニフェストを読める"),
        );
        let registry = Registry::build(RegistryInput {
            installed: &[raw],
            state: &ExtensionsState::default(),
            app_api_version: "0.0.1",
        });
        let entry = registry.entry(ID).expect("ある").clone();
        let sink = Arc::new(CountSink::default());
        let manager = WorkerManager::new(ManagerConfig {
            paths: AppPaths::new(&dir.join("data"), &dir.join("cache")),
            bridge: Arc::new(DenyBridge::default()),
            events: sink.clone(),
            clock: Arc::new(SystemClock),
            search: SearchPaths::from_env(),
            system_python: None,
            app_version: "0.0.1".to_owned(),
            locale: "ja".to_owned(),
            tuning: Tuning::default(),
        });
        Rig { dir, registry, entry, manager, sink }
    }

    impl Rig {
        /// `ext_python_request` と同じ順序（先に `authorize_spawn`、通ったときだけ管理へ渡す）。
        fn request(&self, consent: &ConsentStore, key: &str) -> Result<Value, PythonError> {
            let (permit, entry) = authorize_spawn(&self.registry, consent, ID)?;
            let rx = self.manager.request(&permit, &entry, key.to_owned(), "echo", json!({"k": key}));
            match rx.recv_timeout(std::time::Duration::from_secs(30)) {
                Ok(Ok(value)) => Ok(value),
                Ok(Err(e)) => Err(e.into()),
                Err(e) => panic!("結果が来ない: {e}"),
            }
        }

        /// 環境も、プロセスも、通知も、何も生まれていない。
        fn assert_nothing_started(&self) {
            assert!(self.manager.statuses().is_empty(), "ワーカーが作られた");
            assert_eq!(*self.sink.events.lock().expect("ロック"), 0, "状態の通知が出た");
            assert!(!self.dir.join("data/python").exists(), "環境・ログの置き場ができた");
            assert!(!self.dir.join("cache/uv").exists());
        }
    }

    // ---- 画面用のキャンセル（011 T062） ----

    #[test]
    fn cancel_job_needs_no_consent_and_is_a_no_op_for_unknown_or_finished_requests() {
        let rig = rig("cancel-job");
        // 拡張機能の経路は、同意が無ければ拒否される（変わらない）
        let store = consent(&rig.dir);
        let error = authorize_spawn(&rig.registry, &store, ID).expect_err("拒否される");
        assert_eq!((error.code, reason(&error).as_str()), (PERMISSION_DENIED, "needs_consent"));
        // 画面用は、同意を見ない。ワーカーが無くても、鍵が無くても成功し、何も起動しない
        cancel_job(&rig.manager, ID, "no-such-key");
        cancel_job(&rig.manager, "com.example.none", "k");
        rig.assert_nothing_started();
    }

    #[test]
    fn nothing_starts_while_the_consent_is_unanswered_or_refused() {
        let rig = rig("nostart");
        // 未回答
        let store = consent(&rig.dir);
        for n in 0..3 {
            let error = rig.request(&store, &format!("k{n}")).expect_err("拒否される");
            assert_eq!((error.code, reason(&error).as_str()), (PERMISSION_DENIED, "needs_consent"));
        }
        rig.assert_nothing_started();
        // 拒否（同意の記録が無いままの再要求と同じ。何度でも拒否される）
        let refused = consent(&rig.dir);
        let error = rig.request(&refused, "again").expect_err("拒否される");
        assert_eq!(error.code, PERMISSION_DENIED);
        rig.assert_nothing_started();
    }

    #[test]
    fn a_revoked_permission_is_refused_from_the_next_request() {
        let rig = rig("revoke");
        let mut store = consent(&rig.dir);
        store.grant(&rig.entry, &["python.spawn".to_owned()]).expect("同意できる");
        // 同意のあいだは動く（比較のため）
        let value = rig.request(&store, "ok").expect("通る");
        assert_eq!(value, json!({"k": "ok"}));
        assert_eq!(rig.manager.statuses().len(), 1, "ワーカーが動いている");
        // 取り消すと、次の要求から拒否される（ワーカーが動いたままでも、新しい要求は通らない）
        store.revoke(ID, "1.0.0", &["python.spawn".to_owned()]).expect("取り消せる");
        let error = rig.request(&store, "after").expect_err("拒否される");
        assert_eq!((error.code, reason(&error).as_str()), (PERMISSION_DENIED, "needs_consent"));
        rig.manager.stop_all();
    }

    fn status(ext_id: &str, state: WorkerState, reason: Option<WorkerReason>) -> WorkerStatus {
        WorkerStatus {
            ext_id: ext_id.to_owned(),
            state,
            since_ms: 1,
            reason,
            in_flight: 0,
            restarts_in_window: 0,
        }
    }

    #[test]
    fn failed_workers_become_problems_and_healthy_ones_do_not() {
        use unnotator_worker::state::ReasonCode;
        let uv_missing = WorkerReason::new(ReasonCode::UvNotFound, json!({"searched": ["/a"]}));
        let too_many = WorkerReason::new(ReasonCode::TooManyCrashes, json!({"count": 4}));
        let crashed = WorkerReason::new(ReasonCode::Crashed, json!({"exitCode": 3}));
        let list = vec![
            status("a", WorkerState::EnvFailed, Some(uv_missing)),
            status("b", WorkerState::Disabled, Some(too_many)),
            status("c", WorkerState::Crashed, Some(crashed)),
            status("d", WorkerState::Ready, None),
            status("e", WorkerState::Busy, None),
            status("f", WorkerState::Stopped, None),
            status("g", WorkerState::Syncing, None),
        ];
        let problems = worker_problems(&list);
        let ids: Vec<&str> = problems.iter().map(|p| p.extension_id.as_str()).collect();
        assert_eq!(ids, ["a", "b", "c"], "失敗の状態だけが問題になる");
        assert!(problems.iter().all(|p| p.kind == "pythonWorker" && p.pointer == "python"));
        // 文言は持たない: message は理由のコード、detail は構造化した詳細（011 が文言を作る）
        assert_eq!(problems[0].message, "uv_not_found");
        let detail: Value = serde_json::from_str(problems[0].detail.as_deref().unwrap_or("{}")).expect("JSON");
        assert_eq!(detail["searched"], json!(["/a"]));
        assert_eq!(problems[1].message, "too_many_crashes");
    }

    fn registry_with_settings(settings: Option<Value>) -> Registry {
        let mut manifest = json!({
            "id": ID, "version": "1.0.0",
            "engines": {"unnotator": "^0.0.1"}, "main": "dist/index.js", "contributes": {},
        });
        if let Some(settings) = settings {
            manifest["contributes"]["settings"] = settings;
        }
        let raw = RawExtension::new(
            temp("settings"),
            Origin::Installed,
            Manifest::from_value(manifest).expect("マニフェストを読める"),
        );
        Registry::build(RegistryInput {
            installed: &[raw],
            state: &ExtensionsState::default(),
            app_api_version: "0.0.1",
        })
    }

    #[test]
    fn declared_setting_keys_come_from_the_manifest() {
        let with = registry_with_settings(Some(json!({"properties": {"com.example.det.t": {"type": "number"}, "com.example.det.m": {"type": "string"}}})));
        let mut keys = declared_setting_keys(with.entry(ID).expect("ある"));
        keys.sort();
        assert_eq!(keys, ["com.example.det.m", "com.example.det.t"]);
        let without = registry_with_settings(None);
        assert!(declared_setting_keys(without.entry(ID).expect("ある")).is_empty());
    }

    #[test]
    fn setting_changes_notify_only_extensions_that_declare_the_changed_keys() {
        let reg = registry_with_settings(Some(json!({"properties": {"com.example.det.t": {}}})));
        let running = vec![status(ID, WorkerState::Ready, None), status("com.example.none", WorkerState::Ready, None)];
        let changed = |keys: &[&str]| -> Vec<String> {
            let keys: Vec<String> = keys.iter().map(|k| (*k).to_owned()).collect();
            extensions_to_notify(&reg, &running, &keys)
        };
        assert_eq!(changed(&["com.example.det.t"]), [ID]);
        assert!(changed(&["ui.theme"]).is_empty(), "宣言していないキーの変更は、伝えない");
        assert_eq!(changed(&["ui.theme", "com.example.det.t"]), [ID]);
    }

    #[test]
    fn log_tail_sizes_are_clamped() {
        assert_eq!(clamp_tail(None), DEFAULT_LOG_TAIL_BYTES);
        assert_eq!(clamp_tail(Some(0.0)), DEFAULT_LOG_TAIL_BYTES);
        assert_eq!(clamp_tail(Some(f64::NAN)), DEFAULT_LOG_TAIL_BYTES);
        assert_eq!(clamp_tail(Some(100.0)), 100);
        assert_eq!(clamp_tail(Some(1e12)), MAX_LOG_TAIL_BYTES);
    }

    #[test]
    fn status_dtos_carry_state_reason_and_counts() {
        use unnotator_worker::state::ReasonCode;
        let mut s = status("a", WorkerState::Disabled, Some(WorkerReason::new(ReasonCode::TooManyCrashes, json!({"count": 4}))));
        s.in_flight = 2;
        s.restarts_in_window = 3;
        let dto = WorkerStatusDto::from(&s);
        assert_eq!(dto.state, WorkerStateDto::Disabled);
        assert_eq!((dto.in_flight, dto.restarts_in_window), (2, 3));
        let reason = dto.reason.expect("理由");
        assert_eq!(reason.code, "too_many_crashes");
        assert_eq!(serde_json::from_str::<Value>(&reason.detail_json).expect("JSON")["count"], 4);
    }

    #[test]
    fn blob_ranges_are_clamped() {
        assert_eq!(clamp_range(-5.0, None), (0, MAX_BLOB_CHUNK_BYTES));
        assert_eq!(clamp_range(f64::NAN, Some(f64::NAN)), (0, MAX_BLOB_CHUNK_BYTES));
        assert_eq!(clamp_range(10.0, Some(100.0)), (10, 100));
        assert_eq!(clamp_range(0.0, Some(1e12)), (0, MAX_BLOB_CHUNK_BYTES));
        assert_eq!(clamp_range(0.0, Some(0.0)), (0, MAX_BLOB_CHUNK_BYTES));
    }

    #[test]
    fn every_blob_failure_looks_the_same() {
        use unnotator_worker::blob::BlobError;
        for error in [BlobError::NotFound, BlobError::Invalid("x".into()), BlobError::TooLarge] {
            let e = blob_error(error);
            assert_eq!(e.code, INVALID_PARAMS);
            assert_eq!(reason(&e), "not_found");
        }
    }

    #[test]
    fn worker_errors_keep_their_contract_codes() {
        let error = PythonError::from(WorkerError::crashed("x"));
        assert_eq!(error.code, unnotator_worker::error::WORKER_CRASHED);
        let error = PythonError::from(WorkerError::new(-33100, "ext", Some(json!({"a": 1}))));
        assert_eq!(error.code, -33100, "拡張機能が定義するコードは、そのまま通す");
        assert_eq!(error.data_json.as_deref(), Some("{\"a\":1}"));
    }
}
