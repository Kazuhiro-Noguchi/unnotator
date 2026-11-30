//! `.unnoplugin`（zip）の検査と、安全な展開（research.md R1）。
//!
//! 全エントリを先に検査し、作業フォルダ（`extensions/.staging/<一意>/`）に展開し、マニフェストを検証してから、
//! `extensions/<id>/<version>/` へ `rename` する。失敗・中断では、何も残さない（残った作業フォルダは起動時に消す）。

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Value, json};
use thiserror::Error;
use unnotator_core::assets::path::nfc;
use unnotator_core::extensions_list::version_satisfies;

use crate::consent::{ConsentStore, PendingPermission, PermissionRisk, risk};
use crate::error::ExtensionError;
use crate::limits::{
    MAX_COMPONENT_BYTES, MAX_ENTRIES, MAX_FILE_BYTES, MAX_PATH_BYTES, MAX_RATIO, MAX_TOTAL_BYTES,
    RATIO_FLOOR_BYTES,
};
use crate::manifest::parse_manifest;
use crate::manifest::text::Locales;
use crate::paths::{AppPaths, check_id, check_version};
use crate::resolve::newest_first;
use crate::store::{MANIFEST_FILE, read_extension_dir};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallOutcome {
    Installed { id: String, version: String },
    AlreadyInstalled { id: String, version: String },
}

/// テスト用: この段階の直後でプロセスを強制終了する。
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrashPoint {
    /// 最初のファイルを書いた後。
    DuringExtract,
    /// 名前の置き換えの直前。
    BeforeRename,
}

fn refuse<T>(why: impl Into<String>) -> Result<T, ExtensionError> {
    Err(ExtensionError::Package(why.into()))
}

/// 展開後の大きさが、圧縮後の大きさに比べて大きすぎるか（小さなファイルは見ない）。
pub fn exceeds_ratio(compressed: u64, actual: u64) -> bool {
    actual > RATIO_FLOOR_BYTES && actual / compressed.max(1) > MAX_RATIO
}

const RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// エントリの名前を検査し、`/` で分けた成分を返す（ディレクトリの末尾の `/` は除く）。
fn check_name(name: &str) -> Result<Vec<String>, ExtensionError> {
    if name.len() > MAX_PATH_BYTES {
        return refuse("パスが長すぎます");
    }
    let trimmed = name.strip_suffix('/').unwrap_or(name);
    let mut components = Vec::new();
    for part in trimmed.split('/') {
        let stem = part
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_uppercase();
        let bad = part.is_empty()
            || part == "."
            || part == ".."
            || part.len() > MAX_COMPONENT_BYTES
            || part
                .chars()
                .any(|c| matches!(c, '\\' | ':') || c.is_control())
            || part.ends_with('.')
            || part.ends_with(' ')
            || RESERVED.contains(&stem.as_str());
        if bad {
            return refuse(format!("使えない名前です: {name:?}"));
        }
        components.push(part.to_owned());
    }
    Ok(components)
}

struct Planned {
    index: usize,
    components: Vec<String>,
    is_dir: bool,
    declared: u64,
}

fn unique_staging(paths: &AppPaths) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    paths
        .staging_dir()
        .join(format!("{}-{nanos}-{n}", std::process::id()))
}

pub fn install_package(paths: &AppPaths, package: &Path) -> Result<InstallOutcome, ExtensionError> {
    install_package_with_crash(paths, package, None)
}

#[doc(hidden)]
pub fn install_package_with_crash(
    paths: &AppPaths,
    package: &Path,
    crash: Option<CrashPoint>,
) -> Result<InstallOutcome, ExtensionError> {
    let file = std::fs::File::open(package)?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| ExtensionError::Package(format!("zip として読めません: {e}")))?;
    // zip クレートは、同じ名前のエントリを 1 つにまとめてしまう。数が合わなければ、重複がある
    if let Some(declared) = declared_entry_count(package)
        && declared != archive.len()
    {
        return refuse("同じ名前のエントリがあります（または、壊れています）");
    }
    let plan = inspect(&mut archive)?;

    let staging = unique_staging(paths);
    std::fs::create_dir_all(&staging)?;
    let result = (|| {
        extract(&mut archive, &plan, &staging, crash)?;
        let raw = read_extension_dir(&staging, crate::registry::Origin::Installed).map_err(
            |problems| {
                ExtensionError::Package(
                    problems
                        .iter()
                        .map(|p| format!("{} {}", p.pointer, p.message))
                        .collect::<Vec<_>>()
                        .join("; "),
                )
            },
        )?;
        let (id, version) = (raw.id.clone(), raw.version.clone());
        check_id(&id)?;
        check_version(&version)?;
        let dest = paths.extension_dir(&id, &version)?;
        if dest.exists() {
            return Ok(InstallOutcome::AlreadyInstalled { id, version });
        }
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if crash == Some(CrashPoint::BeforeRename) {
            std::process::abort();
        }
        std::fs::rename(&staging, &dest)?;
        // フォルダの fsync はしない: 電源断で名前の置き換えが失われても、拡張機能が入っていないだけで、
        // 利用者のデータは失われない（取り込み直せる）。100 件の取り込みの時間（SC-001）にも効く。
        Ok(InstallOutcome::Installed { id, version })
    })();
    // 置き換えられなかった（失敗・既にある）作業フォルダは消す
    if staging.exists() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    result
}

/// 全エントリを、展開せずに検査する。
fn inspect(archive: &mut zip::ZipArchive<std::fs::File>) -> Result<Vec<Planned>, ExtensionError> {
    if archive.len() > MAX_ENTRIES {
        return refuse("エントリが多すぎます");
    }
    let mut plan = Vec::with_capacity(archive.len());
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut file_keys: Vec<String> = Vec::new();
    let mut total = 0u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index_raw(index)
            .map_err(|e| ExtensionError::Package(format!("エントリを読めません: {e}")))?;
        let name = entry
            .name()
            .map_err(|e| ExtensionError::Package(format!("名前を読めません: {e}")))?
            .into_owned();
        let components = check_name(&name)?;
        if let Some(mode) = entry.unix_mode() {
            let kind = mode & 0o170_000;
            if kind != 0 && kind != 0o100_000 && kind != 0o040_000 {
                return refuse(format!(
                    "通常のファイルでもフォルダでもありません: {name:?}"
                ));
            }
        }
        if entry.is_symlink() {
            return refuse(format!("シンボリックリンクは取り込めません: {name:?}"));
        }
        let is_dir = entry.is_dir();
        // NFC にして、大文字小文字を畳んだ形で、衝突を見る（重複・正規化・大文字小文字）
        let key = components
            .iter()
            .map(|c| nfc(c).to_lowercase())
            .collect::<Vec<_>>()
            .join("/");
        if !seen.insert(key.clone()) {
            return refuse(format!("同じ名前のエントリがあります: {name:?}"));
        }
        let declared = entry.size();
        if !is_dir {
            if declared > MAX_FILE_BYTES {
                return refuse(format!("ファイルが大きすぎます: {name:?}"));
            }
            total = total.saturating_add(declared);
            if total > MAX_TOTAL_BYTES {
                return refuse("展開後の合計が大きすぎます");
            }
            if exceeds_ratio(entry.compressed_size(), declared) {
                return refuse(format!("圧縮率が高すぎます: {name:?}"));
            }
            file_keys.push(key);
        }
        plan.push(Planned {
            index,
            components,
            is_dir,
            declared,
        });
    }
    // ファイルと同じ名前のフォルダ（または、その下）があってはならない
    for file in &file_keys {
        let prefix = format!("{file}/");
        if seen.iter().any(|k| k.starts_with(&prefix)) {
            return refuse("ファイルとフォルダが同じ名前です");
        }
    }
    Ok(plan)
}

/// 1 つのエントリの中身を、宣言を信用せずに、実際に出てきたバイト数を数えながら `sink` へ渡す
/// （上限 + 1 で打ち切る。宣言された大きさと違えば拒む）。導入（`extract`）と検査（`inspect_package`）で共有する。
fn copy_entry(
    entry: &mut impl Read,
    declared: u64,
    total: &mut u64,
    mut sink: impl FnMut(&[u8]) -> Result<(), ExtensionError>,
) -> Result<(), ExtensionError> {
    let mut buf = [0u8; 64 * 1024];
    let mut written = 0u64;
    loop {
        let n = entry
            .by_ref()
            .take(MAX_FILE_BYTES + 1 - written.min(MAX_FILE_BYTES + 1))
            .read(&mut buf)
            .map_err(|e| ExtensionError::Package(format!("展開できません: {e}")))?;
        if n == 0 {
            break;
        }
        written += n as u64;
        *total += n as u64;
        if written > MAX_FILE_BYTES {
            return refuse("ファイルが大きすぎます");
        }
        if *total > MAX_TOTAL_BYTES {
            return refuse("展開後の合計が大きすぎます");
        }
        sink(&buf[..n])?;
    }
    if written != declared {
        return refuse("宣言された大きさと、展開された大きさが違います");
    }
    Ok(())
}

fn extract(
    archive: &mut zip::ZipArchive<std::fs::File>,
    plan: &[Planned],
    staging: &Path,
    crash: Option<CrashPoint>,
) -> Result<(), ExtensionError> {
    let mut total = 0u64;
    let mut wrote_first = false;
    for item in plan {
        let mut target = staging.to_path_buf();
        for c in &item.components {
            target.push(c);
        }
        if item.is_dir {
            std::fs::create_dir_all(&target)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut entry = archive
            .by_index(item.index)
            .map_err(|e| ExtensionError::Package(format!("展開できません: {e}")))?;
        let mut out = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)?;
        copy_entry(&mut entry, item.declared, &mut total, |chunk| {
            out.write_all(chunk).map_err(ExtensionError::from)
        })?;
        if !wrote_first && crash == Some(CrashPoint::DuringExtract) {
            std::process::abort();
        }
        wrote_first = true;
    }
    Ok(())
}

/// 終端のレコード（EOCD）に書かれたエントリの数。
fn declared_entry_count(package: &Path) -> Option<usize> {
    use std::io::{Seek, SeekFrom};
    let mut file = std::fs::File::open(package).ok()?;
    let len = file.metadata().ok()?.len();
    let tail = len.min(22 + 65_535);
    file.seek(SeekFrom::Start(len - tail)).ok()?;
    let mut buf = vec![0u8; usize::try_from(tail).ok()?];
    file.read_exact(&mut buf).ok()?;
    let pos = buf
        .windows(4)
        .rposition(|w| w == [0x50, 0x4b, 0x05, 0x06])?;
    let count = buf.get(pos + 10..pos + 12)?;
    Some(usize::from(u16::from_le_bytes([count[0], count[1]])))
}

// ---------------------------------------------------------------------------
// 導入前の検査（011 research.md R5）。ディスクに何も書かない。
// ---------------------------------------------------------------------------

/// 検査の失敗の分類（利用者向け。文言は画面が決める）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InspectErrorKind {
    /// 壊れた zip・上限超過・展開比・危ない名前など。
    InvalidPackage,
    /// マニフェストが無い・JSON でない・スキーマ違反（`detail` に位置）。
    ManifestInvalid,
    /// `engines.unnotator` が、アプリの拡張 API の版を満たさない。
    EngineMismatch,
    /// 予約された ID。
    IdReserved,
    /// 発行元が書かれていない（空・空白だけを含む）。発行元の無い拡張機能は導入できない。
    PublisherMissing,
    /// 読めない・開けない。
    IoFailed,
}

impl InspectErrorKind {
    /// `IpcError.code` に使う安定した識別子。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidPackage => "invalid_package",
            Self::ManifestInvalid => "manifest_invalid",
            Self::EngineMismatch => "engine_mismatch",
            Self::IdReserved => "id_reserved",
            Self::PublisherMissing => "publisher_missing",
            Self::IoFailed => "io_failed",
        }
    }
}

/// 検査の失敗。`detail` は、分類ごとの構造化した詳細（画面の文言に使う）。
///
/// - `manifest_invalid`: `{ "pointer": 最初の位置, "problems": [{ "pointer", "message" }] }`
/// - `engine_mismatch`: `{ "required": 必要な範囲, "current": アプリの拡張 API の版 }`
/// - `id_reserved`: `{ "id": ID }`
/// - `publisher_missing`: `{ "id": ID }`
#[derive(Debug, Clone, Error)]
#[error("{message}")]
pub struct InspectError {
    pub kind: InspectErrorKind,
    pub message: String,
    pub detail: Option<Value>,
}

impl InspectError {
    fn new(kind: InspectErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            detail: None,
        }
    }

    fn with_detail(mut self, detail: Value) -> Self {
        self.detail = Some(detail);
        self
    }
}

impl From<ExtensionError> for InspectError {
    fn from(error: ExtensionError) -> Self {
        let kind = match &error {
            ExtensionError::Package(_) => InspectErrorKind::InvalidPackage,
            _ => InspectErrorKind::IoFailed,
        };
        Self::new(kind, error.to_string())
    }
}

/// 導入前の検査が見るもの（読むだけ）。
pub struct InspectContext<'a> {
    pub paths: &'a AppPaths,
    pub consent: &'a ConsentStore,
    /// 確認済みの発行元（`ExtensionsState::known_publishers`）。
    pub known_publishers: &'a [String],
    /// 表示名・説明の翻訳に使う言語。
    pub language: &'a str,
}

/// 導入前の権限の 1 件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionInfo {
    pub permission: String,
    pub risk: PermissionRisk,
    /// 導入済みの同じ ID の、最新の版での現在の同意。
    pub granted: bool,
}

/// `inspect_package` の結果（導入しない）。
#[derive(Debug, Clone, PartialEq)]
pub struct PackageSummary {
    pub id: String,
    pub version: String,
    pub display_name: Option<String>,
    pub description: Option<String>,
    pub publisher: Option<String>,
    pub publisher_known: bool,
    pub permissions: Vec<PermissionInfo>,
    /// 導入済みの版（新しい順）。
    pub installed_versions: Vec<String>,
    pub already_installed: bool,
    /// 導入すると保留になる権限（`ConsentStore::pending_for` と同じ規則）。
    pub new_permissions: Vec<PendingPermission>,
    pub declaration_digest: String,
}

/// 予約された ID か（`registry` の確認と同じ規則: `unnotator`・`core` とその下）。
fn is_reserved_id(id: &str) -> bool {
    ["unnotator", "core"]
        .iter()
        .any(|r| id == *r || id.starts_with(&format!("{r}.")))
}

/// 発行元の比較の形（前後の空白を除き、NFC。大文字小文字は区別する）。
pub fn normalize_publisher(publisher: &str) -> String {
    nfc(publisher.trim())
}

/// 宣言の一致を確かめるための文字列（id・版・発行元・権限）。
pub fn declaration_digest(
    id: &str,
    version: &str,
    publisher: Option<&str>,
    permissions: &[String],
) -> String {
    json!([id, version, publisher, permissions]).to_string()
}

/// マニフェストと翻訳表の大きさの上限（メモリに読むので小さく）。
const MAX_TEXT_FILE_BYTES: u64 = 1024 * 1024;

fn parse_locale_table(bytes: &[u8]) -> Option<BTreeMap<String, String>> {
    let map: BTreeMap<String, Value> = serde_json::from_slice(bytes).ok()?;
    Some(
        map.into_iter()
            .filter_map(|(k, v)| v.as_str().map(|v| (k, v.to_owned())))
            .collect(),
    )
}

/// `.unnoplugin` を、導入せずに検査する。導入と同じ検査（上限・展開比・名前・マニフェスト・API の版・ID）を、
/// 中身を読み捨てながら行い、ディスクには何も書かない（作業フォルダも作らない）。
pub fn inspect_package(
    ctx: &InspectContext<'_>,
    package: &Path,
) -> Result<PackageSummary, InspectError> {
    let file = std::fs::File::open(package)
        .map_err(|e| InspectError::new(InspectErrorKind::IoFailed, format!("開けません: {e}")))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| {
        InspectError::new(
            InspectErrorKind::InvalidPackage,
            format!("zip として読めません: {e}"),
        )
    })?;
    if let Some(declared) = declared_entry_count(package)
        && declared != archive.len()
    {
        return Err(InspectError::new(
            InspectErrorKind::InvalidPackage,
            "同じ名前のエントリがあります（または、壊れています）",
        ));
    }
    let plan = inspect(&mut archive)?;

    // 全エントリを読み捨てて、大きさ・CRC を確かめる。マニフェストと翻訳表だけは、メモリに取る
    let mut manifest_bytes: Option<Vec<u8>> = None;
    let mut locales = Locales::new();
    let mut total = 0u64;
    for item in plan.iter().filter(|i| !i.is_dir) {
        let keep = match item.components.as_slice() {
            [name] if name == MANIFEST_FILE => Some(None),
            [dir, name] if dir == "locales" && name.ends_with(".json") => {
                Some(name.strip_suffix(".json").map(str::to_owned))
            }
            _ => None,
        }
        .filter(|_| item.declared <= MAX_TEXT_FILE_BYTES);
        let mut entry = archive
            .by_index(item.index)
            .map_err(|e| ExtensionError::Package(format!("展開できません: {e}")))?;
        let mut kept = Vec::new();
        copy_entry(&mut entry, item.declared, &mut total, |chunk| {
            if keep.is_some() {
                kept.extend_from_slice(chunk);
            }
            Ok(())
        })?;
        match keep {
            Some(None) => manifest_bytes = Some(kept),
            Some(Some(language)) => {
                if let Some(table) = parse_locale_table(&kept) {
                    locales.insert(&language, table);
                }
            }
            None => {}
        }
    }
    let bytes = manifest_bytes.ok_or_else(|| {
        InspectError::new(
            InspectErrorKind::ManifestInvalid,
            format!("{MANIFEST_FILE} がありません"),
        )
        .with_detail(
            json!({ "pointer": "", "problems": [{ "pointer": "", "message": "missing" }] }),
        )
    })?;

    // 予約 ID は、スキーマの違反より先に分ける（利用者に分かる理由で返す）
    if let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(&bytes)
        && let Some(id) = map.get("id").and_then(Value::as_str)
        && is_reserved_id(id)
    {
        return Err(InspectError::new(
            InspectErrorKind::IdReserved,
            format!("予約された ID は使えません: {id}"),
        )
        .with_detail(json!({ "id": id })));
    }
    let manifest = parse_manifest(&bytes).map_err(|problems| {
        let list: Vec<Value> = problems
            .iter()
            .map(|p| json!({ "pointer": p.pointer, "message": p.message }))
            .collect();
        let first = problems
            .first()
            .map(|p| p.pointer.clone())
            .unwrap_or_default();
        let message = problems
            .iter()
            .map(|p| format!("{} {}", p.pointer, p.message))
            .collect::<Vec<_>>()
            .join("; ");
        InspectError::new(InspectErrorKind::ManifestInvalid, message)
            .with_detail(json!({ "pointer": first, "problems": list }))
    })?;
    let bad_name = |pointer: &str, why: ExtensionError| {
        InspectError::new(InspectErrorKind::ManifestInvalid, why.to_string())
            .with_detail(json!({ "pointer": pointer, "problems": [{ "pointer": pointer, "message": why.to_string() }] }))
    };
    check_id(&manifest.id).map_err(|e| bad_name("/id", e))?;
    check_version(&manifest.version).map_err(|e| bad_name("/version", e))?;
    if version_satisfies(&manifest.engine_range, crate::EXTENSION_API_VERSION) != Some(true) {
        return Err(InspectError::new(
            InspectErrorKind::EngineMismatch,
            format!(
                "この拡張機能は拡張 API {} を必要とします（アプリは {}）",
                manifest.engine_range,
                crate::EXTENSION_API_VERSION
            ),
        )
        .with_detail(json!({
            "required": manifest.engine_range,
            "current": crate::EXTENSION_API_VERSION,
        })));
    }

    let installed_versions = installed_versions(ctx.paths, &manifest.id);
    let newest_installed = installed_versions.first();
    let granted = newest_installed
        .map(|v| {
            ctx.consent
                .effective_for(&manifest.id, v, &manifest.permissions)
        })
        .unwrap_or_default();
    let publisher = manifest
        .raw
        .get("publisher")
        .and_then(Value::as_str)
        .map(str::to_owned);
    // 発行元が無い拡張機能は、導入できない（確認で通すこともできない）。
    if publisher
        .as_deref()
        .is_none_or(|p| normalize_publisher(p).is_empty())
    {
        return Err(InspectError::new(
            InspectErrorKind::PublisherMissing,
            "発行元（publisher）が書かれていません",
        )
        .with_detail(json!({ "id": manifest.id })));
    }
    let publisher_known = publisher.as_deref().is_some_and(|p| {
        let wanted = normalize_publisher(p);
        !wanted.is_empty()
            && ctx
                .known_publishers
                .iter()
                .any(|k| normalize_publisher(k) == wanted)
    });
    let text = |key: &str| {
        manifest
            .raw
            .get(key)
            .and_then(Value::as_str)
            .map(|t| locales.resolve(t, ctx.language))
    };
    Ok(PackageSummary {
        display_name: text("displayName"),
        description: text("description"),
        permissions: manifest
            .permissions
            .iter()
            .map(|p| PermissionInfo {
                permission: p.clone(),
                risk: risk(p),
                granted: granted.contains(p),
            })
            .collect(),
        already_installed: installed_versions.contains(&manifest.version),
        new_permissions: ctx.consent.pending_for(
            &manifest.id,
            &manifest.version,
            &manifest.permissions,
        ),
        declaration_digest: declaration_digest(
            &manifest.id,
            &manifest.version,
            publisher.as_deref(),
            &manifest.permissions,
        ),
        publisher_known,
        publisher,
        installed_versions,
        id: manifest.id,
        version: manifest.version,
    })
}

/// 導入済みの版（新しい順）。読むだけ。
fn installed_versions(paths: &AppPaths, id: &str) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(paths.extensions_dir().join(id)) else {
        return Vec::new();
    };
    let mut versions: Vec<String> = entries
        .flatten()
        .filter(|e| e.path().join(MANIFEST_FILE).is_file())
        .filter_map(|e| e.file_name().to_str().map(str::to_owned))
        .filter(|name| !name.starts_with('.'))
        .collect();
    newest_first(&mut versions);
    versions
}
