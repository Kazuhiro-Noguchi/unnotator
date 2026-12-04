//! 書き出し・取り込みの IPC（012。`specs/012-import-export/contracts/ipc-additions.md`）。
//!
//! 拡張機能 ID（`ext_id`）は、本体が枠の経路から決めて渡す。ここは最終の門として、権限を毎回確かめる。
//! 書き出しのセッションは、開いたときの `ext_id` を持ち主にして `TransferState` に持つ（以後の呼び出しは、
//! セッション ID だけで、持ち主の権限を確かめ直す）。取り込みの作業場は `ProjectStore` が持つ（持ち主は `EditLock`）。
//!
//! エラーは `IpcError`。`code` は系統（`busy`・`staging_limit`・`size_limit`・`path_rejected`・`exists`・
//! `permission_denied`・`not_open`…）、`message` は JSON `{ message, reason }`（`reason` が理由コード。
//! 例: `import_in_progress`・`path_rejected:absolute`）。
//!
//! Tauri のコマンド（IPC 名と同じ関数名）は `ipc` モジュールに置き、中身はこのモジュールの関数（Tauri に依らない）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri_specta::Event;
use unnotator_core::command::Command;
use unnotator_core::error::StoreError;
use unnotator_core::event::ChangeSet;
use unnotator_extensions::transfer::{
    ExportForm, ExportStage, ImportForm, ImportSession, PathReason, TransferError,
};

use crate::extension_commands::{ExtensionRuntime, authorize_command, ext_require_permission};
use crate::project_commands::{IpcError, ProjectState, with_store};

/// 同時に開ける書き出しのセッション数。
const MAX_EXPORT_SESSIONS: usize = 16;
/// 同時に開ける取り込みの入力の数。
const MAX_IMPORT_SESSIONS: usize = 16;

fn lock_err<T>(_: T) -> IpcError {
    IpcError::reasoned("internal", "internal", "内部の状態を取れませんでした")
}

fn not_open_session() -> IpcError {
    IpcError::reasoned("not_open", "not_open", "セッションが開いていません")
}

impl From<TransferError> for IpcError {
    fn from(error: TransferError) -> Self {
        let message = error.to_string();
        match &error {
            TransferError::Path(reason) => Self::reasoned(
                "path_rejected",
                &format!("path_rejected:{}", reason.code()),
                &message,
            ),
            TransferError::Exists => Self::reasoned("exists", "exists", &message),
            TransferError::LimitExceeded(_) => Self::reasoned("size_limit", "size_limit", &message),
            TransferError::InvalidSession => Self::reasoned("not_open", "not_open", &message),
            TransferError::NothingWritten => {
                Self::reasoned("nothing_written", "nothing_written", &message)
            }
            TransferError::Io(_) | TransferError::Write(_) => Self::reasoned("io", "io", &message),
            TransferError::Cancelled => Self::reasoned("cancelled", "cancelled", &message),
        }
    }
}

/// 書き出しの形。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum ExportOutput {
    File,
    Folder,
}

/// 取り込みの形。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum ImportInput {
    File,
    Folder,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ExportOpened {
    pub session: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ExportDone {
    pub files: u32,
    pub bytes: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ImportOpened {
    pub session: String,
    pub entries: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct StageBegun {
    pub stage: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct Staged {
    pub staged: u32,
}

/// 編集の抑止の変化。画面が `transferRunning` を更新する。
#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
#[tauri_specta(event_name = "transfer://lock")]
pub struct TransferLock {
    pub locked: bool,
    pub owner: Option<String>,
}

/// 失敗の理由コード（`message` の JSON の `reason`。読めなければ `code`）。
fn reason_of(error: &IpcError) -> String {
    serde_json::from_str::<serde_json::Value>(&error.message)
        .ok()
        .and_then(|v| v.get("reason").and_then(|r| r.as_str()).map(str::to_owned))
        .unwrap_or_else(|| error.code.clone())
}

/// 失敗を debug で残す。拡張機能・porter・セッションと、理由コード・所要時間だけ（中身・パスは出さない）。
/// `permission_denied` のときは、どの権限かも付ける。
#[allow(clippy::too_many_arguments)]
fn log_failure(
    op: &'static str,
    ext_id: &str,
    porter: &str,
    session: &str,
    permission: &str,
    started: Instant,
    error: &IpcError,
) {
    let elapsed_ms = started.elapsed().as_millis();
    let reason = reason_of(error);
    if error.code == "permission_denied" {
        tracing::debug!(extension = %ext_id, porter = %porter, session = %session, op, code = %error.code, reason = %reason, permission = %permission, elapsed_ms, "権限がなく拒否した");
    } else {
        tracing::debug!(extension = %ext_id, porter = %porter, session = %session, op, code = %error.code, reason = %reason, elapsed_ms, "失敗した");
    }
}

struct ExportSession {
    owner: String,
    porter: String,
    stage: ExportStage,
    replace: bool,
}

type SessionSlot = Arc<Mutex<Option<ExportSession>>>;

struct ImportInputSession {
    owner: String,
    porter: String,
    input: ImportSession,
}

type ImportSlot = Arc<Mutex<Option<ImportInputSession>>>;

/// 書き出しのセッションの置き場。
#[derive(Default)]
pub struct TransferState {
    exports: Mutex<HashMap<String, SessionSlot>>,
    imports: Mutex<HashMap<String, ImportSlot>>,
}

fn next_export_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    format!("exp-{}", COUNTER.fetch_add(1, Ordering::Relaxed))
}

fn next_import_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    format!("imp-{}", COUNTER.fetch_add(1, Ordering::Relaxed))
}

/// 呼んだ拡張機能がセッションの持ち主か確かめる。違えば、セッションの存在を漏らさず `not_open`。
fn require_owner(owner: &str, ext_id: &str) -> Result<(), IpcError> {
    if owner == ext_id {
        Ok(())
    } else {
        tracing::debug!(extension = %ext_id, owner = %owner, "持ち主でない呼び出しを not_open で拒否した");
        Err(not_open_session())
    }
}

impl TransferState {
    fn slot(&self, session: &str) -> Result<SessionSlot, IpcError> {
        self.exports
            .lock()
            .map_err(lock_err)?
            .get(session)
            .cloned()
            .ok_or_else(not_open_session)
    }

    /// 書き出しの一時の場所を作る。`location` は出力先（ファイル形式はファイル、フォルダ形式はフォルダ）。
    pub fn export_open(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        porter_id: &str,
        location: &str,
        output: ExportOutput,
        overwrite_confirmed: bool,
    ) -> Result<String, IpcError> {
        let started = Instant::now();
        let result =
            self.export_open_inner(rt, ext_id, porter_id, location, output, overwrite_confirmed);
        match &result {
            Ok(id) => {
                tracing::debug!(extension = %ext_id, porter = %porter_id, session = %id, op = "export_open", replace = overwrite_confirmed, elapsed_ms = started.elapsed().as_millis(), "書き出しを開く処理が成功した")
            }
            Err(e) => log_failure(
                "export_open",
                ext_id,
                porter_id,
                "-",
                "fs.export",
                started,
                e,
            ),
        }
        result
    }

    fn export_open_inner(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        porter_id: &str,
        location: &str,
        output: ExportOutput,
        overwrite_confirmed: bool,
    ) -> Result<String, IpcError> {
        ext_require_permission(rt, ext_id, "fs.export")?;
        let dest = PathBuf::from(location);
        let parent_ok = dest
            .parent()
            .is_some_and(|parent| !parent.as_os_str().is_empty() && parent.is_dir());
        if !parent_ok {
            return Err(TransferError::Path(PathReason::OutsideRoot).into());
        }
        if std::fs::symlink_metadata(&dest).is_ok() && !overwrite_confirmed {
            return Err(TransferError::Exists.into());
        }
        let mut sessions = self.exports.lock().map_err(lock_err)?;
        if sessions.len() >= MAX_EXPORT_SESSIONS {
            return Err(TransferError::LimitExceeded("開いている書き出しの数").into());
        }
        let id = next_export_id();
        let form = match output {
            ExportOutput::File => ExportForm::File,
            ExportOutput::Folder => ExportForm::Folder,
        };
        let stage = ExportStage::begin(&dest, form, &id)?;
        tracing::info!(extension = %ext_id, porter = %porter_id, session = %id, "書き出しを開いた");
        sessions.insert(
            id.clone(),
            Arc::new(Mutex::new(Some(ExportSession {
                owner: ext_id.to_owned(),
                porter: porter_id.to_owned(),
                stage,
                replace: overwrite_confirmed,
            }))),
        );
        Ok(id)
    }

    /// 一時の場所へ書く。持ち主の権限を毎回確かめる。
    pub fn export_write_file(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        session: &str,
        rel_path: &str,
        bytes: &[u8],
    ) -> Result<(), IpcError> {
        let started = Instant::now();
        let mut porter = String::from("-");
        let result =
            self.export_write_file_inner(rt, ext_id, session, rel_path, bytes, &mut porter);
        match &result {
            Ok(()) => {
                tracing::trace!(extension = %ext_id, porter = %porter, session = %session, op = "export_write_file", bytes = bytes.len(), elapsed_ms = started.elapsed().as_millis(), "書き出しの 1 ファイルを書いた")
            }
            Err(e) => log_failure(
                "export_write_file",
                ext_id,
                &porter,
                session,
                "fs.export",
                started,
                e,
            ),
        }
        result
    }

    fn export_write_file_inner(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        session: &str,
        rel_path: &str,
        bytes: &[u8],
        porter: &mut String,
    ) -> Result<(), IpcError> {
        let slot = self.slot(session)?;
        let mut guard = slot.lock().map_err(lock_err)?;
        let s = guard.as_mut().ok_or_else(not_open_session)?;
        porter.clone_from(&s.porter);
        require_owner(&s.owner, ext_id)?;
        ext_require_permission(rt, &s.owner, "fs.export")?;
        s.stage.write_file(rel_path, bytes)?;
        Ok(())
    }

    /// 出力先へ確定する。成否によらず、セッションと一時の場所は消える。
    pub fn export_finish(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        session: &str,
    ) -> Result<ExportDone, IpcError> {
        let started = Instant::now();
        let mut porter = String::from("-");
        let result = self.export_finish_inner(rt, ext_id, session, &mut porter);
        match &result {
            Ok(done) => {
                tracing::debug!(extension = %ext_id, porter = %porter, session = %session, op = "export_finish", files = done.files, bytes = done.bytes, elapsed_ms = started.elapsed().as_millis(), "書き出しを確定した")
            }
            Err(e) => {
                log_failure(
                    "export_finish",
                    ext_id,
                    &porter,
                    session,
                    "fs.export",
                    started,
                    e,
                );
                tracing::debug!(extension = %ext_id, porter = %porter, session = %session, "書き出しの一時の場所を捨てた（確定に失敗）");
            }
        }
        result
    }

    fn export_finish_inner(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        session: &str,
        porter: &mut String,
    ) -> Result<ExportDone, IpcError> {
        let slot = self.slot(session)?;
        let taken = {
            let mut guard = slot.lock().map_err(lock_err)?;
            // 持ち主でない呼び出しは、セッションに触れずに拒否する
            let owned = guard.as_ref().ok_or_else(not_open_session)?;
            porter.clone_from(&owned.porter);
            require_owner(&owned.owner, ext_id)?;
            guard.take()
        };
        self.exports.lock().map_err(lock_err)?.remove(session);
        let s = taken.ok_or_else(not_open_session)?;
        // 権限が外れていたら、確定せずに捨てる（`stage` は Drop で一時の場所を消す）
        ext_require_permission(rt, &s.owner, "fs.export")?;
        let done = ExportDone {
            files: u32::try_from(s.stage.files()).unwrap_or(u32::MAX),
            bytes: s.stage.bytes() as f64,
        };
        s.stage.commit(s.replace)?;
        Ok(done)
    }

    /// 一時の場所を消す。持ち主だけが中止できる（持ち主でなければ `not_open`、何も消さない）。
    /// 持ち主が中止し直しても、開いていなければ `not_open` になる。
    pub fn export_abort(&self, ext_id: &str, session: &str) -> Result<(), IpcError> {
        let started = Instant::now();
        let mut porter = String::from("-");
        let result = self.export_abort_inner(ext_id, session, &mut porter);
        match &result {
            Ok(()) => {
                tracing::debug!(extension = %ext_id, porter = %porter, session = %session, op = "export_abort", elapsed_ms = started.elapsed().as_millis(), "書き出しを中止した")
            }
            Err(e) => log_failure(
                "export_abort",
                ext_id,
                &porter,
                session,
                "fs.export",
                started,
                e,
            ),
        }
        result
    }

    fn export_abort_inner(
        &self,
        ext_id: &str,
        session: &str,
        porter: &mut String,
    ) -> Result<(), IpcError> {
        let slot = self.slot(session)?;
        let mut guard = slot.lock().map_err(lock_err)?;
        let owned = guard.as_ref().ok_or_else(not_open_session)?;
        porter.clone_from(&owned.porter);
        require_owner(&owned.owner, ext_id)?;
        guard.take(); // Drop が一時の場所を消す
        drop(guard);
        self.exports.lock().map_err(lock_err)?.remove(session);
        Ok(())
    }

    fn import_slot(&self, session: &str) -> Result<ImportSlot, IpcError> {
        self.imports
            .lock()
            .map_err(lock_err)?
            .get(session)
            .cloned()
            .ok_or_else(not_open_session)
    }

    /// 取り込みの入力セッションの持ち主（無ければ `None`）。
    pub(crate) fn import_owner(&self, session: &str) -> Option<String> {
        let slot = self.import_slot(session).ok()?;
        let guard = slot.lock().ok()?;
        guard.as_ref().map(|s| s.owner.clone())
    }

    /// 取り込みの入力を開く。権限 `fs.import` を確かめる。`location` は、ファイル形式ならファイル、
    /// フォルダ形式ならフォルダ。戻り値は、セッション ID と、読める相対パスの一覧。
    pub fn import_open(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        porter_id: &str,
        location: &str,
        input: ImportInput,
    ) -> Result<ImportOpened, IpcError> {
        let started = Instant::now();
        let result = self.import_open_inner(rt, ext_id, porter_id, location, input);
        match &result {
            Ok(opened) => {
                tracing::debug!(extension = %ext_id, porter = %porter_id, session = %opened.session, op = "import_open", entries = opened.entries.len(), elapsed_ms = started.elapsed().as_millis(), "取り込みの入力を開く処理が成功した")
            }
            Err(e) => log_failure(
                "import_open",
                ext_id,
                porter_id,
                "-",
                "fs.import",
                started,
                e,
            ),
        }
        result
    }

    fn import_open_inner(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        porter_id: &str,
        location: &str,
        input: ImportInput,
    ) -> Result<ImportOpened, IpcError> {
        ext_require_permission(rt, ext_id, "fs.import")?;
        let form = match input {
            ImportInput::File => ImportForm::File,
            ImportInput::Folder => ImportForm::Folder,
        };
        let mut sessions = self.imports.lock().map_err(lock_err)?;
        if sessions.len() >= MAX_IMPORT_SESSIONS {
            return Err(TransferError::LimitExceeded("開いている取り込みの数").into());
        }
        let session = ImportSession::open(&PathBuf::from(location), form)?;
        let entries = session.entries().to_vec();
        let id = next_import_id();
        tracing::info!(extension = %ext_id, porter = %porter_id, session = %id, "取り込みを開いた");
        sessions.insert(
            id.clone(),
            Arc::new(Mutex::new(Some(ImportInputSession {
                owner: ext_id.to_owned(),
                porter: porter_id.to_owned(),
                input: session,
            }))),
        );
        Ok(ImportOpened {
            session: id,
            entries,
        })
    }

    /// 読む。持ち主の権限を毎回確かめる。`rel_path` を省くのは、ファイル形式の入力そのもの。
    pub fn import_read_file(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        session: &str,
        rel_path: Option<&str>,
    ) -> Result<Vec<u8>, IpcError> {
        let started = Instant::now();
        let mut porter = String::from("-");
        let result = self.import_read_file_inner(rt, ext_id, session, rel_path, &mut porter);
        match &result {
            Ok(data) => {
                tracing::trace!(extension = %ext_id, porter = %porter, session = %session, op = "import_read_file", bytes = data.len(), elapsed_ms = started.elapsed().as_millis(), "取り込みの入力を読んだ")
            }
            Err(e) => log_failure(
                "import_read_file",
                ext_id,
                &porter,
                session,
                "fs.import",
                started,
                e,
            ),
        }
        result
    }

    fn import_read_file_inner(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        session: &str,
        rel_path: Option<&str>,
        porter: &mut String,
    ) -> Result<Vec<u8>, IpcError> {
        let slot = self.import_slot(session)?;
        let mut guard = slot.lock().map_err(lock_err)?;
        let s = guard.as_mut().ok_or_else(not_open_session)?;
        porter.clone_from(&s.porter);
        require_owner(&s.owner, ext_id)?;
        ext_require_permission(rt, &s.owner, "fs.import")?;
        Ok(s.input.read_file(rel_path)?)
    }

    /// 入力を閉じる。持ち主だけが閉じられる（持ち主でなければ `not_open`、何も閉じない）。
    pub fn import_close(&self, ext_id: &str, session: &str) -> Result<(), IpcError> {
        let started = Instant::now();
        let mut porter = String::from("-");
        let result = self.import_close_inner(ext_id, session, &mut porter);
        match &result {
            Ok(()) => {
                tracing::debug!(extension = %ext_id, porter = %porter, session = %session, op = "import_close", elapsed_ms = started.elapsed().as_millis(), "取り込みの入力を閉じた")
            }
            Err(e) => log_failure(
                "import_close",
                ext_id,
                &porter,
                session,
                "fs.import",
                started,
                e,
            ),
        }
        result
    }

    fn import_close_inner(
        &self,
        ext_id: &str,
        session: &str,
        porter: &mut String,
    ) -> Result<(), IpcError> {
        let slot = self.import_slot(session)?;
        let mut guard = slot.lock().map_err(lock_err)?;
        let owned = guard.as_ref().ok_or_else(not_open_session)?;
        porter.clone_from(&owned.porter);
        require_owner(&owned.owner, ext_id)?;
        guard.take();
        drop(guard);
        self.imports.lock().map_err(lock_err)?.remove(session);
        Ok(())
    }
}

// ---- 取り込みの作業場（`project.write`） ----

/// 編集の抑止の持ち主（無ければ `None`）。
pub fn current_lock(project: &ProjectState) -> Option<String> {
    with_store(project, |store| {
        Ok(store.edit_lock().map(|l| l.owner.clone()))
    })
    .ok()
    .flatten()
}

fn stage_owner(project: &ProjectState) -> Result<String, IpcError> {
    with_store(project, |store| {
        store
            .edit_lock()
            .map(|l| l.owner.clone())
            .ok_or_else(|| StoreError::NotFound("取り込みの作業場がありません".to_owned()))
    })
}

pub fn import_stage_begin(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    ext_id: &str,
    label: &str,
) -> Result<String, IpcError> {
    let started = Instant::now();
    let result = ext_require_permission(rt, ext_id, "project.write")
        .and_then(|()| with_store(project, |store| store.begin_import(ext_id, label)));
    match &result {
        Ok(stage) => {
            tracing::debug!(extension = %ext_id, porter = "-", session = %stage, op = "import_stage_begin", elapsed_ms = started.elapsed().as_millis(), "取り込みの作業場を開いた")
        }
        Err(e) => log_failure(
            "import_stage_begin",
            ext_id,
            "-",
            "-",
            "project.write",
            started,
            e,
        ),
    }
    result
}

pub fn import_stage_append(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    stage: &str,
    commands: Vec<Command>,
) -> Result<usize, IpcError> {
    let started = Instant::now();
    let count = commands.len();
    let mut owner = String::from("-");
    let result = (|| {
        owner = stage_owner(project)?;
        ext_require_permission(rt, &owner, "project.write")?;
        // 1 件ずつ門を通し、`source` を持ち主の ID に固定する
        let mut checked = Vec::with_capacity(commands.len());
        for command in commands {
            checked.push(authorize_command(rt, &owner, command)?);
        }
        with_store(project, |store| store.append_import(stage, checked))
    })();
    match &result {
        Ok(total) => {
            tracing::debug!(extension = %owner, porter = "-", session = %stage, op = "import_stage_append", appended = count, staged = *total, elapsed_ms = started.elapsed().as_millis(), "作業場へコマンドを足した")
        }
        Err(e) => {
            log_failure(
                "import_stage_append",
                &owner,
                "-",
                stage,
                "project.write",
                started,
                e,
            );
            tracing::debug!(extension = %owner, session = %stage, appended = count, "足そうとした件数（失敗）");
        }
    }
    result
}

pub fn import_stage_commit(
    rt: &ExtensionRuntime,
    project: &ProjectState,
    stage: &str,
) -> Result<ChangeSet, IpcError> {
    let started = Instant::now();
    let mut owner = String::from("-");
    let result = (|| {
        owner = stage_owner(project)?;
        ext_require_permission(rt, &owner, "project.write")?;
        with_store(project, |store| store.commit_import(stage))
    })();
    match &result {
        Ok(changes) => {
            tracing::debug!(extension = %owner, porter = "-", session = %stage, op = "import_stage_commit", changes = changes.changes.len(), assets = changes.asset_ids.len(), elapsed_ms = started.elapsed().as_millis(), "取り込みを確定した")
        }
        Err(e) => {
            log_failure(
                "import_stage_commit",
                &owner,
                "-",
                stage,
                "project.write",
                started,
                e,
            );
            tracing::debug!(extension = %owner, session = %stage, "確定に失敗した。作業場は捨てられる");
        }
    }
    result
}

/// 捨てる。冪等。捨てる側は、権限が外れていても通す（後片付けを止めない）。
pub fn import_stage_abort(
    _rt: &ExtensionRuntime,
    project: &ProjectState,
    stage: &str,
) -> Result<(), IpcError> {
    let started = Instant::now();
    let owner = current_lock(project).unwrap_or_else(|| "-".to_owned());
    let result = match with_store(project, |store| {
        store.abort_import(stage);
        Ok(())
    }) {
        Err(error) if error.code == "not_open" => Ok(()),
        other => other,
    };
    match &result {
        Ok(()) => {
            tracing::debug!(extension = %owner, porter = "-", session = %stage, op = "import_stage_abort", elapsed_ms = started.elapsed().as_millis(), "取り込みの作業場を捨てた")
        }
        Err(e) => log_failure(
            "import_stage_abort",
            &owner,
            "-",
            stage,
            "project.write",
            started,
            e,
        ),
    }
    result
}

/// Tauri のコマンド。
pub mod ipc {
    use unnotator_core::command::Command;
    use unnotator_core::event::ChangeSet;
    use unnotator_core::transfer::scope::{ResolvedScope, TransferScope, TypeCount};

    use super::{
        ExportDone, ExportOpened, ExportOutput, ImportInput, ImportOpened, StageBegun, Staged,
        TransferLock, TransferState, current_lock,
    };
    use crate::extension_commands::ExtensionRuntime;
    use crate::project_commands::{IpcError, ProjectState, with_store};
    use tauri_specta::Event;

    /// 編集の抑止の変化を画面へ伝える。
    fn emit_lock(app: &tauri::AppHandle, project: &ProjectState) {
        let owner = current_lock(project);
        tracing::debug!(locked = owner.is_some(), extension = %owner.as_deref().unwrap_or("-"), "編集の抑止が変わった");
        let event = TransferLock {
            locked: owner.is_some(),
            owner,
        };
        if let Err(error) = event.emit(app) {
            tracing::warn!(%error, "transfer://lock を送れなかった");
        }
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn transfer_resolve_scope(
        project: tauri::State<'_, ProjectState>,
        scope: TransferScope,
    ) -> Result<ResolvedScope, IpcError> {
        let started = std::time::Instant::now();
        let result = with_store(&project, |store| store.resolve_scope(&scope));
        match &result {
            Ok(r) => tracing::debug!(
                op = "transfer_resolve_scope",
                assets = r.asset_ids.len(),
                truncated = r.truncated,
                elapsed_ms = started.elapsed().as_millis(),
                "対象の範囲を解いた"
            ),
            Err(e) => {
                tracing::debug!(op = "transfer_resolve_scope", code = %e.code, reason = %super::reason_of(e), elapsed_ms = started.elapsed().as_millis(), "対象の範囲を解けなかった")
            }
        }
        result
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn transfer_type_counts(
        project: tauri::State<'_, ProjectState>,
        scope: TransferScope,
    ) -> Result<Vec<TypeCount>, IpcError> {
        let started = std::time::Instant::now();
        let result = with_store(&project, |store| store.type_counts(&scope));
        match &result {
            Ok(r) => tracing::debug!(
                op = "transfer_type_counts",
                types = r.len(),
                elapsed_ms = started.elapsed().as_millis(),
                "種別ごとの件数を数えた"
            ),
            Err(e) => {
                tracing::debug!(op = "transfer_type_counts", code = %e.code, reason = %super::reason_of(e), elapsed_ms = started.elapsed().as_millis(), "種別ごとの件数を数えられなかった")
            }
        }
        result
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn export_open(
        rt: tauri::State<'_, ExtensionRuntime>,
        state: tauri::State<'_, TransferState>,
        ext_id: String,
        porter_id: String,
        location: String,
        output: ExportOutput,
        overwrite_confirmed: bool,
    ) -> Result<ExportOpened, IpcError> {
        let session = state.export_open(
            &rt,
            &ext_id,
            &porter_id,
            &location,
            output,
            overwrite_confirmed,
        )?;
        Ok(ExportOpened { session })
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn export_write_file(
        rt: tauri::State<'_, ExtensionRuntime>,
        state: tauri::State<'_, TransferState>,
        ext_id: String,
        session: String,
        rel_path: String,
        data: Vec<u8>,
    ) -> Result<(), IpcError> {
        state.export_write_file(&rt, &ext_id, &session, &rel_path, &data)
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn export_finish(
        rt: tauri::State<'_, ExtensionRuntime>,
        state: tauri::State<'_, TransferState>,
        ext_id: String,
        session: String,
    ) -> Result<ExportDone, IpcError> {
        state.export_finish(&rt, &ext_id, &session)
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn export_abort(
        state: tauri::State<'_, TransferState>,
        ext_id: String,
        session: String,
    ) -> Result<(), IpcError> {
        state.export_abort(&ext_id, &session)
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn import_open(
        rt: tauri::State<'_, ExtensionRuntime>,
        state: tauri::State<'_, TransferState>,
        ext_id: String,
        porter_id: String,
        location: String,
        input: ImportInput,
    ) -> Result<ImportOpened, IpcError> {
        state.import_open(&rt, &ext_id, &porter_id, &location, input)
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn import_read_file(
        rt: tauri::State<'_, ExtensionRuntime>,
        state: tauri::State<'_, TransferState>,
        ext_id: String,
        session: String,
        rel_path: Option<String>,
    ) -> Result<Vec<u8>, IpcError> {
        state.import_read_file(&rt, &ext_id, &session, rel_path.as_deref())
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn import_close(
        state: tauri::State<'_, TransferState>,
        sinks: tauri::State<'_, crate::asset_import_commands::AssetSinkState>,
        ext_id: String,
        session: String,
    ) -> Result<(), IpcError> {
        state.import_close(&ext_id, &session)?;
        sinks.discard(&ext_id, &session);
        Ok(())
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn import_stage_begin(
        app: tauri::AppHandle,
        rt: tauri::State<'_, ExtensionRuntime>,
        project: tauri::State<'_, ProjectState>,
        ext_id: String,
        label: String,
    ) -> Result<StageBegun, IpcError> {
        let stage = super::import_stage_begin(&rt, &project, &ext_id, &label)?;
        emit_lock(&app, &project);
        Ok(StageBegun { stage })
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn import_stage_append(
        rt: tauri::State<'_, ExtensionRuntime>,
        project: tauri::State<'_, ProjectState>,
        stage: String,
        commands: Vec<Command>,
    ) -> Result<Staged, IpcError> {
        let total = super::import_stage_append(&rt, &project, &stage, commands)?;
        Ok(Staged {
            staged: u32::try_from(total).unwrap_or(u32::MAX),
        })
    }

    /// 確定。成功なら `project://changed`（`ProjectChanged`）は、ストアの購読者が出す。失敗でも、作業場は捨てられる。
    #[tauri::command(async)]
    #[specta::specta]
    pub fn import_stage_commit(
        app: tauri::AppHandle,
        rt: tauri::State<'_, ExtensionRuntime>,
        project: tauri::State<'_, ProjectState>,
        stage: String,
    ) -> Result<ChangeSet, IpcError> {
        let result = super::import_stage_commit(&rt, &project, &stage);
        emit_lock(&app, &project);
        result
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn import_stage_abort(
        app: tauri::AppHandle,
        rt: tauri::State<'_, ExtensionRuntime>,
        project: tauri::State<'_, ProjectState>,
        stage: String,
    ) -> Result<(), IpcError> {
        let result = super::import_stage_abort(&rt, &project, &stage);
        emit_lock(&app, &project);
        result
    }
}

#[cfg(test)]
pub(crate) mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]
    use super::*;
    use crate::extension_commands::{ExtensionRuntime, consent, refresh};
    use crate::project_commands::{Hooks, IpcError, ProjectState, close_project, open_project};
    use crate::unno_protocol::ServeState;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use unnotator_core::command::Command;
    use unnotator_core::serve::{BlobStore, PreviewCache};
    use unnotator_extensions::paths::AppPaths;

    pub(crate) const EXT: &str = "com.example.porter";

    pub(crate) struct Temp(pub(crate) PathBuf);
    impl Temp {
        fn new() -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let path =
                std::env::temp_dir().join(format!("unnotator-transfer-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            for sub in ["project", "data", "cache", "out"] {
                std::fs::create_dir_all(path.join(sub)).expect("作れる");
            }
            Self(path)
        }
        fn paths(&self) -> AppPaths {
            AppPaths::new(&self.0.join("data"), &self.0.join("cache"))
        }
        fn install(&self, permissions: &[&str]) {
            let dir = self.paths().extension_dir(EXT, "1.0.0").expect("パス");
            std::fs::create_dir_all(dir.join("dist")).expect("作れる");
            let manifest = serde_json::json!({
                "id": EXT, "version": "1.0.0",
                "engines": { "unnotator": "^0.0.1" }, "main": "dist/index.js",
                "permissions": permissions,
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

    pub(crate) struct Env {
        pub(crate) rt: ExtensionRuntime,
        pub(crate) project: ProjectState,
        pub(crate) transfer: TransferState,
        pub(crate) _temp: Temp,
        pub(crate) out: PathBuf,
    }

    pub(crate) fn env(permissions: &[&str], grant: bool) -> Env {
        let temp = Temp::new();
        temp.install(permissions);
        let serve = ServeState::new(
            BlobStore::open(temp.0.join("data/blobs")).expect("開ける"),
            PreviewCache::new(temp.0.join("cache/previews")),
        );
        let rt = ExtensionRuntime::new(temp.paths(), &serve);
        let project = ProjectState::new(temp.0.join("recovery"));
        refresh(&rt, &serve, &project).expect("更新できる");
        if grant {
            let list: Vec<String> = permissions.iter().map(|p| (*p).to_owned()).collect();
            consent(&rt, &serve, EXT, &list).expect("同意できる");
        }
        let out = temp.0.join("out");
        Env {
            rt,
            project,
            transfer: TransferState::default(),
            out,
            _temp: temp,
        }
    }

    pub(crate) fn open_proj(env: &Env) {
        open_project(
            &env.project,
            &env._temp.0.join("project"),
            true,
            Hooks::default(),
        )
        .expect("開ける");
    }

    fn code(e: &IpcError) -> &str {
        &e.code
    }

    fn leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("読める")
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".unno-"))
            .collect()
    }

    // ---- 書き出し ----

    #[test]
    fn file_form_round_trip_leaves_only_the_destination() {
        let e = env(&["fs.export"], true);
        let dest = e.out.join("a.json");
        let s = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                dest.to_str().unwrap(),
                ExportOutput::File,
                false,
            )
            .expect("開ける");
        e.transfer
            .export_write_file(&e.rt, EXT, &s, "a.json", b"{}")
            .expect("書ける");
        let done = e
            .transfer
            .export_finish(&e.rt, EXT, &s)
            .expect("確定できる");
        assert_eq!((done.files, done.bytes), (1, 2.0));
        assert_eq!(std::fs::read(&dest).unwrap(), b"{}");
        assert!(leftovers(&e.out).is_empty());
    }

    #[test]
    fn folder_form_round_trip_with_nested_paths() {
        let e = env(&["fs.export"], true);
        let dest = e.out.join("dir");
        let s = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                dest.to_str().unwrap(),
                ExportOutput::Folder,
                false,
            )
            .unwrap();
        e.transfer
            .export_write_file(&e.rt, EXT, &s, "x/y.txt", b"hello")
            .unwrap();
        e.transfer
            .export_write_file(&e.rt, EXT, &s, "z.txt", b"!")
            .unwrap();
        let done = e.transfer.export_finish(&e.rt, EXT, &s).unwrap();
        assert_eq!((done.files, done.bytes), (2, 6.0));
        assert_eq!(std::fs::read(dest.join("x/y.txt")).unwrap(), b"hello");
        assert!(leftovers(&e.out).is_empty());
    }

    #[test]
    fn a_rejected_write_then_abort_leaves_nothing() {
        let e = env(&["fs.export"], true);
        let dest = e.out.join("dir");
        let s = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                dest.to_str().unwrap(),
                ExportOutput::Folder,
                false,
            )
            .unwrap();
        e.transfer
            .export_write_file(&e.rt, EXT, &s, "ok.txt", b"1")
            .unwrap();
        let err = e
            .transfer
            .export_write_file(&e.rt, EXT, &s, "../evil.txt", b"x")
            .unwrap_err();
        assert_eq!(code(&err), "path_rejected");
        assert!(
            err.message.contains("path_rejected:parent_traversal"),
            "{}",
            err.message
        );
        e.transfer.export_abort(EXT, &s).unwrap();
        // 閉じた後は、持ち主でも何も無い（存在を漏らさない）
        assert_eq!(
            code(&e.transfer.export_abort(EXT, &s).unwrap_err()),
            "not_open"
        );
        assert!(!dest.exists());
        assert!(leftovers(&e.out).is_empty());
        assert_eq!(
            code(&e.transfer.export_finish(&e.rt, EXT, &s).unwrap_err()),
            "not_open"
        );
    }

    #[test]
    fn a_failing_finish_leaves_no_temporary_files() {
        let e = env(&["fs.export"], true);
        let dest = e.out.join("a.json");
        let s = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                dest.to_str().unwrap(),
                ExportOutput::File,
                false,
            )
            .unwrap();
        // 何も書かずに確定する
        assert!(e.transfer.export_finish(&e.rt, EXT, &s).is_err());
        assert!(!dest.exists());
        assert!(leftovers(&e.out).is_empty());
    }

    #[test]
    fn existing_destination_needs_confirmation() {
        let e = env(&["fs.export"], true);
        let dest = e.out.join("a.json");
        std::fs::write(&dest, b"old").unwrap();
        let err = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                dest.to_str().unwrap(),
                ExportOutput::File,
                false,
            )
            .unwrap_err();
        assert_eq!(code(&err), "exists");
        assert_eq!(std::fs::read(&dest).unwrap(), b"old");
        let s = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                dest.to_str().unwrap(),
                ExportOutput::File,
                true,
            )
            .unwrap();
        e.transfer
            .export_write_file(&e.rt, EXT, &s, "a.json", b"new")
            .unwrap();
        e.transfer.export_finish(&e.rt, EXT, &s).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"new");
        assert!(leftovers(&e.out).is_empty());
    }

    #[test]
    fn a_missing_parent_is_rejected() {
        let e = env(&["fs.export"], true);
        let dest = e.out.join("nope/a.json");
        let err = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                dest.to_str().unwrap(),
                ExportOutput::File,
                false,
            )
            .unwrap_err();
        assert_eq!(code(&err), "path_rejected");
        assert!(!e.out.join("nope").exists());
    }

    #[test]
    fn export_session_calls_from_another_extension_are_not_open() {
        let e = env(&["fs.export"], true);
        let dest = e.out.join("a.json");
        let s = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                dest.to_str().unwrap(),
                ExportOutput::File,
                false,
            )
            .unwrap();
        let other = "com.example.other";
        let err = e
            .transfer
            .export_write_file(&e.rt, other, &s, "a.json", b"evil")
            .unwrap_err();
        assert_eq!(code(&err), "not_open");
        let err = e.transfer.export_finish(&e.rt, other, &s).unwrap_err();
        assert_eq!(code(&err), "not_open");
        let err = e.transfer.export_abort(other, &s).unwrap_err();
        assert_eq!(code(&err), "not_open");
        // 持ち主のセッションは影響を受けない
        e.transfer
            .export_write_file(&e.rt, EXT, &s, "a.json", b"{}")
            .unwrap();
        e.transfer.export_finish(&e.rt, EXT, &s).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"{}");
        assert!(leftovers(&e.out).is_empty());
    }

    #[test]
    fn export_requires_the_permission_every_time() {
        let e = env(&["fs.export"], false); // 宣言はあるが同意がない
        let dest = e.out.join("a.json");
        let err = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                dest.to_str().unwrap(),
                ExportOutput::File,
                false,
            )
            .unwrap_err();
        assert_eq!(code(&err), "permission_denied");
        let e = env(&[], true); // 宣言していない
        let err = e
            .transfer
            .export_open(
                &e.rt,
                EXT,
                "p",
                e.out.join("a").to_str().unwrap(),
                ExportOutput::File,
                false,
            )
            .unwrap_err();
        assert_eq!(code(&err), "permission_denied");
        let err = e
            .transfer
            .export_open(&e.rt, "no.such.ext", "p", "/x", ExportOutput::File, false)
            .unwrap_err();
        assert_ne!(code(&err), "");
    }

    fn import_dir(e: &Env) -> PathBuf {
        let dir = e._temp.0.join("in");
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.txt"), b"aa").unwrap();
        std::fs::write(dir.join("sub/b.txt"), b"b").unwrap();
        std::fs::write(e._temp.0.join("secret.txt"), b"secret").unwrap();
        dir
    }

    #[test]
    fn import_folder_form_lists_and_reads_through_the_scoped_root() {
        let e = env(&["fs.import"], true);
        let dir = import_dir(&e);
        let opened = e
            .transfer
            .import_open(&e.rt, EXT, "p", dir.to_str().unwrap(), ImportInput::Folder)
            .unwrap();
        assert_eq!(opened.entries, vec!["a.txt", "sub/b.txt"]);
        let s = &opened.session;
        assert_eq!(
            e.transfer
                .import_read_file(&e.rt, EXT, s, Some("sub/b.txt"))
                .unwrap(),
            b"b"
        );
        let err = e
            .transfer
            .import_read_file(&e.rt, EXT, s, Some("../secret.txt"))
            .unwrap_err();
        assert_eq!(code(&err), "path_rejected");
        assert!(err.message.contains("path_rejected:parent_traversal"));
        e.transfer.import_close(EXT, s).unwrap();
        assert_eq!(
            code(&e.transfer.import_close(EXT, s).unwrap_err()),
            "not_open"
        );
        assert_eq!(
            code(
                &e.transfer
                    .import_read_file(&e.rt, EXT, s, Some("a.txt"))
                    .unwrap_err()
            ),
            "not_open"
        );
    }

    #[test]
    fn import_file_form_lists_itself_and_reads_without_a_path() {
        let e = env(&["fs.import"], true);
        let dir = import_dir(&e);
        let file = dir.join("a.txt");
        let opened = e
            .transfer
            .import_open(&e.rt, EXT, "p", file.to_str().unwrap(), ImportInput::File)
            .unwrap();
        assert_eq!(opened.entries, vec!["a.txt"]);
        assert_eq!(
            e.transfer
                .import_read_file(&e.rt, EXT, &opened.session, None)
                .unwrap(),
            b"aa"
        );
        let err = e
            .transfer
            .import_read_file(&e.rt, EXT, &opened.session, Some("b.txt"))
            .unwrap_err();
        assert!(err.message.contains("file_form_name_mismatch"));
    }

    #[test]
    fn import_session_calls_from_another_extension_are_not_open() {
        let e = env(&["fs.import"], true);
        let dir = import_dir(&e);
        let opened = e
            .transfer
            .import_open(&e.rt, EXT, "p", dir.to_str().unwrap(), ImportInput::Folder)
            .unwrap();
        let other = "com.example.other";
        let s = &opened.session;
        assert_eq!(
            code(
                &e.transfer
                    .import_read_file(&e.rt, other, s, Some("a.txt"))
                    .unwrap_err()
            ),
            "not_open"
        );
        assert_eq!(
            code(&e.transfer.import_close(other, s).unwrap_err()),
            "not_open"
        );
        // 持ち主のセッションは影響を受けない
        assert_eq!(
            e.transfer
                .import_read_file(&e.rt, EXT, s, Some("a.txt"))
                .unwrap(),
            b"aa"
        );
        e.transfer.import_close(EXT, s).unwrap();
    }

    #[test]
    fn import_requires_the_permission_every_time() {
        let e = env(&["fs.import"], false); // 宣言はあるが同意がない
        let err = e
            .transfer
            .import_open(&e.rt, EXT, "p", "/x", ImportInput::File)
            .unwrap_err();
        assert_eq!(code(&err), "permission_denied");
        let e = env(&[], true); // 宣言していない
        let err = e
            .transfer
            .import_open(&e.rt, EXT, "p", "/x", ImportInput::File)
            .unwrap_err();
        assert_eq!(code(&err), "permission_denied");
        // 開いたあとに権限が外れたら、読めない
        let e = env(&["fs.import"], true);
        let dir = import_dir(&e);
        let opened = e
            .transfer
            .import_open(&e.rt, EXT, "p", dir.to_str().unwrap(), ImportInput::Folder)
            .unwrap();
        let serve = ServeState::new(
            BlobStore::open(e._temp.0.join("data/blobs")).unwrap(),
            PreviewCache::new(e._temp.0.join("cache/previews")),
        );
        crate::extension_commands::set_enabled(&e.rt, &serve, &e.project, EXT, false, &|_| {})
            .expect("無効にできる");
        assert!(
            e.transfer
                .import_read_file(&e.rt, EXT, &opened.session, Some("a.txt"))
                .is_err()
        );
    }

    // ---- エラーの変換 ----

    #[test]
    fn errors_carry_reason_codes_in_the_message() {
        use unnotator_core::error::StoreError;
        let busy: IpcError = StoreError::Busy {
            reason: "import_in_progress".into(),
        }
        .into();
        assert_eq!(busy.code, "busy");
        let body: serde_json::Value = serde_json::from_str(&busy.message).unwrap();
        assert_eq!(body["reason"], "import_in_progress");
        let limit: IpcError = StoreError::StagingLimit { limit: 3 }.into();
        assert_eq!(limit.code, "staging_limit");
        assert!(limit.message.contains("staging_limit"));
        let size: IpcError = StoreError::SizeLimit("x".into()).into();
        assert_eq!(size.code, "size_limit");
    }

    // ---- 取り込みの作業場とロック ----

    #[test]
    fn staging_locks_everything_but_reads_and_unlocks_on_abort() {
        let e = env(&["project.write"], true);
        open_proj(&e);
        let stage = import_stage_begin(&e.rt, &e.project, EXT, "取り込み").unwrap();
        // 二重の作業場
        assert_eq!(
            code(&import_stage_begin(&e.rt, &e.project, EXT, "x").unwrap_err()),
            "busy"
        );
        // 編集・保存・閉じる・別のプロジェクトを開く
        let label = Command::CreateLabel {
            id: None,
            name: "n".into(),
            name_i18n_json: None,
            color: "#112233".into(),
            hotkey: None,
            sort_order: None,
            hidden: None,
            applies_to_json: None,
        };
        let err = crate::project_commands::apply(&e.project, label.clone()).unwrap_err();
        assert_eq!(err.code, "busy");
        assert!(err.message.contains("import_in_progress"));
        assert_eq!(
            crate::project_commands::save_project(&e.project)
                .unwrap_err()
                .code,
            "busy"
        );
        assert_eq!(close_project(&e.project, None).unwrap_err().code, "busy");
        let other = e._temp.0.join("other");
        std::fs::create_dir_all(&other).unwrap();
        let err = open_project(&e.project, &other, true, Hooks::default()).unwrap_err();
        assert_eq!(err.code, "busy");
        // 読み取りは通る
        crate::project_commands::project_save_state(&e.project).unwrap();
        assert_eq!(current_lock(&e.project), Some(EXT.to_owned()));
        // 捨てる（冪等）
        import_stage_abort(&e.rt, &e.project, &stage).unwrap();
        import_stage_abort(&e.rt, &e.project, &stage).unwrap();
        assert_eq!(current_lock(&e.project), None);
        crate::project_commands::apply(&e.project, label).unwrap();
    }

    #[test]
    fn staging_append_checks_commands_and_commit_unlocks() {
        let e = env(&["project.write"], true);
        open_proj(&e);
        let stage = import_stage_begin(&e.rt, &e.project, EXT, "取り込み").unwrap();
        let err = import_stage_append(
            &e.rt,
            &e.project,
            &stage,
            vec![Command::DeleteAnnotation { id: "x".into() }],
        )
        .unwrap_err();
        assert_eq!(err.code, "invalid_command");
        let label = Command::CreateLabel {
            id: None,
            name: "n".into(),
            name_i18n_json: None,
            color: "#112233".into(),
            hotkey: None,
            sort_order: None,
            hidden: None,
            applies_to_json: None,
        };
        assert_eq!(
            import_stage_append(&e.rt, &e.project, &stage, vec![label]).unwrap(),
            1
        );
        let set = import_stage_commit(&e.rt, &e.project, &stage).unwrap();
        assert!(!set.changes.is_empty());
        assert_eq!(current_lock(&e.project), None);
        assert_eq!(
            crate::project_commands::project_undo_state(&e.project)
                .unwrap()
                .undo_depth,
            1
        );
    }

    #[test]
    fn staging_accepts_note_and_attribute_commands_with_project_write() {
        let e = env(&["project.write"], true);
        open_proj(&e);
        let stage = import_stage_begin(&e.rt, &e.project, EXT, "取り込み").unwrap();
        let commands = vec![
            Command::SetAssetNote {
                asset_id: "a".into(),
                note: None,
            },
            Command::SetAssetAttributes {
                asset_id: "a".into(),
                attributes_json: "{}".into(),
            },
        ];
        assert_eq!(
            import_stage_append(&e.rt, &e.project, &stage, commands).unwrap(),
            2
        );
        import_stage_abort(&e.rt, &e.project, &stage).unwrap();
    }

    #[test]
    fn staging_requires_project_write() {
        let e = env(&["project.write"], false);
        open_proj(&e);
        let err = import_stage_begin(&e.rt, &e.project, EXT, "x").unwrap_err();
        assert_eq!(err.code, "permission_denied");
        assert_eq!(current_lock(&e.project), None);
    }

    #[test]
    fn staging_without_a_project_is_not_open() {
        let e = env(&["project.write"], true);
        let err = import_stage_begin(&e.rt, &e.project, EXT, "x").unwrap_err();
        assert_eq!(err.code, "not_open");
    }
}
