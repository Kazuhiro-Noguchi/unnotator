//! 書き出し・取り込みのファイル入出力の下地（012。research.md R5）。
//!
//! - `check_relative`: 相対パスの文字列だけの検査（純関数。Windows の規則も Mac で試験できる）。
//! - `ScopedRoot`: 利用者が選んだ根の配下に閉じた解決（既存のシンボリックリンクを通さない）。
//! - `ExportStage`: 段階書き出し。一時の場所に書き、確定で出力先へ移す。失敗・中断では消す。
//!
//! 依存の向きは worker → extensions → core。確定のファイル置き換えは、core の `fsio` の部品を使う。

use std::fs;
use std::path::{Path, PathBuf};

use thiserror::Error;
use unnotator_core::error::StoreError;
use unnotator_core::fsio::{sync_directory, sync_file};

use crate::limits::{MAX_COMPONENT_BYTES, MAX_PATH_BYTES};

/// 1 回の `writeFile` の上限。
pub const MAX_WRITE_BYTES: u64 = 64 * 1024 * 1024;
/// 1 回の書き出し全体の上限（バイト）。
pub const MAX_EXPORT_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// 1 回の書き出しのファイル数の上限。
pub const MAX_EXPORT_FILES: u64 = 1_000_000;
/// 1 回の `readFile` の上限。
pub const MAX_READ_BYTES: u64 = 256 * 1024 * 1024;
/// 1 回の取り込みの読み込み全体の上限（バイト）。
pub const MAX_IMPORT_BYTES: u64 = 8 * 1024 * 1024 * 1024;

/// 1 回の取り込みで一覧にできるファイルの数の上限。
pub const MAX_IMPORT_ENTRIES: usize = 100_000;

/// パスの拒否の理由（`data-model.md`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathReason {
    Absolute,
    ParentTraversal,
    EmptyComponent,
    DriveOrUnc,
    StreamMarker,
    ReservedName,
    TrailingDotOrSpace,
    SymlinkEscape,
    OutsideRoot,
    TooLong,
    FileFormNameMismatch,
    /// 制御文字（NUL・改行・タブ・ESC・DEL など）。
    ControlChar,
    /// Windows で使えない文字（`< > " | ? *`）。どの OS でも拒否する。
    InvalidChar,
    /// プロジェクトの内部の名前（`.unnotator`）。
    ReservedDir,
    /// コピー元とコピー先のフォルダが重なっている。
    SourceOverlap,
}

impl PathReason {
    /// 画面・IPC に返す理由コード。
    pub fn code(self) -> &'static str {
        match self {
            Self::Absolute => "absolute",
            Self::ParentTraversal => "parent_traversal",
            Self::EmptyComponent => "empty_component",
            Self::DriveOrUnc => "drive_or_unc",
            Self::StreamMarker => "stream_marker",
            Self::ReservedName => "reserved_name",
            Self::TrailingDotOrSpace => "trailing_dot_or_space",
            Self::SymlinkEscape => "symlink_escape",
            Self::OutsideRoot => "outside_root",
            Self::TooLong => "too_long",
            Self::FileFormNameMismatch => "file_form_name_mismatch",
            Self::ControlChar => "control_char",
            Self::InvalidChar => "invalid_char",
            Self::ReservedDir => "reserved_dir",
            Self::SourceOverlap => "source_overlap",
        }
    }
}

#[derive(Debug, Error)]
pub enum TransferError {
    #[error("パスを使えません: {}", .0.code())]
    Path(PathReason),
    #[error("入出力エラー: {0}")]
    Io(#[from] std::io::Error),
    #[error("書き込みに失敗しました: {0}")]
    Write(#[from] StoreError),
    #[error("上限を超えました: {0}")]
    LimitExceeded(&'static str),
    #[error("出力先がすでにあります")]
    Exists,
    #[error("書き出されたものがありません")]
    NothingWritten,
    #[error("セッション ID が不正です")]
    InvalidSession,
    #[error("キャンセルされました")]
    Cancelled,
}

impl TransferError {
    /// IPC の理由コード。
    pub fn code(&self) -> &'static str {
        match self {
            Self::Path(r) => r.code(),
            Self::Io(_) | Self::Write(_) => "io",
            Self::LimitExceeded(_) => "limit_exceeded",
            Self::Exists => "exists",
            Self::NothingWritten => "nothing_written",
            Self::InvalidSession => "invalid_session",
            Self::Cancelled => "cancelled",
        }
    }
}

impl From<PathReason> for TransferError {
    fn from(reason: PathReason) -> Self {
        Self::Path(reason)
    }
}

/// 失敗を debug で残す。理由コードと、上限なら上限の名前だけ（パス・中身は出さない）。
fn log_rejected(op: &'static str, session: &str, error: &TransferError) {
    if let TransferError::LimitExceeded(limit) = error {
        tracing::debug!(session = %session, op, reason = %error.code(), limit = %limit, "上限に達して拒否した");
    } else {
        tracing::debug!(session = %session, op, reason = %error.code(), "拒否した");
    }
}

const RESERVED: &[&str] = &["CON", "PRN", "AUX", "NUL"];

fn is_reserved(component: &str) -> bool {
    // 拡張子（最初の `.` 以降）と、名前の末尾の空白を除いて比べる（`CON.txt`・`Prn ` も予約名）
    let stem = component.split('.').next().unwrap_or("").trim_end();
    let upper = stem.to_ascii_uppercase();
    if RESERVED.contains(&upper.as_str()) {
        return true;
    }
    let bytes = upper.as_bytes();
    bytes.len() == 4
        && (upper.starts_with("COM") || upper.starts_with("LPT"))
        && (b'1'..=b'9').contains(&bytes[3])
}

/// 相対パスを文字列だけで検査し、成分に分ける。`/` と `\` はどちらも区切り。
/// 通る例は `a.txt`・`dir/a.txt`。`.` の成分は空の成分として拒否する。
pub fn check_relative(rel: &str) -> Result<Vec<&str>, PathReason> {
    if rel.is_empty() {
        return Err(PathReason::EmptyComponent);
    }
    if rel.len() > MAX_PATH_BYTES {
        return Err(PathReason::TooLong);
    }
    if rel.starts_with("\\\\") || rel.starts_with("//") {
        return Err(PathReason::DriveOrUnc);
    }
    if rel.starts_with('/') || rel.starts_with('\\') {
        return Err(PathReason::Absolute);
    }
    let parts: Vec<&str> = rel.split(['/', '\\']).collect();
    if let Some(first) = parts.first() {
        let b = first.as_bytes();
        if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            return Err(PathReason::DriveOrUnc);
        }
    }
    for part in &parts {
        if part.len() > MAX_COMPONENT_BYTES {
            return Err(PathReason::TooLong);
        }
        match *part {
            "" | "." => return Err(PathReason::EmptyComponent),
            ".." => return Err(PathReason::ParentTraversal),
            _ => {}
        }
        if part.contains(':') {
            return Err(PathReason::StreamMarker);
        }
        if is_reserved(part) {
            return Err(PathReason::ReservedName);
        }
        if part.ends_with('.') || part.ends_with(' ') {
            return Err(PathReason::TrailingDotOrSpace);
        }
    }
    Ok(parts)
}

/// `path` の、実在する一番深い祖先を正規化して、`root`（正規化済み）の配下かを確かめる。
pub fn ensure_within(root: &Path, path: &Path) -> Result<(), PathReason> {
    let root = root.canonicalize().map_err(|_| PathReason::OutsideRoot)?;
    let mut probe = path;
    let existing = loop {
        match probe.canonicalize() {
            Ok(p) => break p,
            Err(_) => match probe.parent() {
                Some(parent) => probe = parent,
                None => return Err(PathReason::OutsideRoot),
            },
        }
    };
    if existing.starts_with(&root) {
        Ok(())
    } else {
        Err(PathReason::OutsideRoot)
    }
}

pub(crate) fn is_link(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // ジャンクションなどの再解析ポイント
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

/// 利用者が選んだ根。以後の相対パスは、ここを通して解決する。
#[derive(Debug, Clone)]
pub struct ScopedRoot {
    root: PathBuf,
}

impl ScopedRoot {
    /// `root` は実在するフォルダ。正規化して持つ。
    pub fn new(root: &Path) -> Result<Self, TransferError> {
        Ok(Self {
            root: root.canonicalize()?,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 相対パスを検査して、根の下の絶対パスにする（まだ無くてもよい）。
    /// 既存のシンボリックリンク（Windows ではジャンクションも）を通る指定は拒否する。
    pub fn resolve(&self, rel: &str) -> Result<PathBuf, PathReason> {
        let result = self.resolve_inner(rel);
        if let Err(reason) = &result {
            tracing::debug!(reason = %reason.code(), rel_bytes = rel.len(), "相対パスを拒否した");
        }
        result
    }

    fn resolve_inner(&self, rel: &str) -> Result<PathBuf, PathReason> {
        let parts = check_relative(rel)?;
        let mut current = self.root.clone();
        let mut exists = true;
        for part in parts {
            current.push(part);
            if exists {
                match fs::symlink_metadata(&current) {
                    Ok(meta) if is_link(&meta) => return Err(PathReason::SymlinkEscape),
                    Ok(_) => {}
                    Err(_) => exists = false,
                }
            }
        }
        ensure_within(&self.root, &current)?;
        Ok(current)
    }
}

/// 書き出しの形。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportForm {
    /// 出力先は 1 つのファイル。`writeFile` はそのファイル名だけを許す。
    File,
    /// 出力先はフォルダ。
    Folder,
}

fn valid_session(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn remove_any(path: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() && !is_link(&meta) => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// 段階書き出し 1 回分。出力先と同じ場所（兄弟）の一時の場所に書き、`commit` で確定する。
/// `commit` を呼ばずに捨てる（`abort`・`Drop`）と、一時の場所を消す。
#[derive(Debug)]
pub struct ExportStage {
    dest: PathBuf,
    form: ExportForm,
    name: String,
    session: String,
    partial: PathBuf,
    scope: Option<ScopedRoot>,
    wrote_file: bool,
    bytes: u64,
    files: u64,
    max_bytes: u64,
    max_files: u64,
}

impl ExportStage {
    /// 一時の場所を作る。`dest` は出力先（ファイル形式はファイルのパス、フォルダ形式はフォルダのパス）。
    /// 一時の場所は `<名前>.unno-partial-<session>`（出力先の兄弟）。
    pub fn begin(dest: &Path, form: ExportForm, session: &str) -> Result<Self, TransferError> {
        let result = Self::begin_inner(dest, form, session);
        if let Err(error) = &result {
            log_rejected("begin", session, error);
        }
        result
    }

    fn begin_inner(dest: &Path, form: ExportForm, session: &str) -> Result<Self, TransferError> {
        if !valid_session(session) {
            return Err(TransferError::InvalidSession);
        }
        let parent = dest
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or(TransferError::Path(PathReason::OutsideRoot))?;
        let name = dest
            .file_name()
            .ok_or(TransferError::Path(PathReason::EmptyComponent))?
            .to_string_lossy()
            .into_owned();
        fs::create_dir_all(parent)?;
        let partial = parent.join(format!("{name}.unno-partial-{session}"));
        let scope = match form {
            ExportForm::File => None,
            ExportForm::Folder => {
                fs::create_dir(&partial)?;
                Some(ScopedRoot::new(&partial)?)
            }
        };
        Ok(Self {
            dest: dest.to_owned(),
            form,
            name,
            session: session.to_owned(),
            partial,
            scope,
            wrote_file: false,
            bytes: 0,
            files: 0,
            max_bytes: MAX_EXPORT_BYTES,
            max_files: MAX_EXPORT_FILES,
        })
    }

    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    pub fn files(&self) -> u64 {
        self.files
    }

    /// 試験用: 全体の大きさとファイル数の上限を小さくする。
    #[doc(hidden)]
    pub fn set_limits_for_test(&mut self, max_bytes: u64, max_files: u64) {
        self.max_bytes = max_bytes;
        self.max_files = max_files;
    }

    /// 一時の場所へ書く。`rel` は検査を通す。ファイル形式は、出力先のファイル名だけを許す。
    pub fn write_file(&mut self, rel: &str, content: &[u8]) -> Result<(), TransferError> {
        let result = self.write_file_inner(rel, content);
        match &result {
            Ok(()) => tracing::trace!(
                session = %self.session,
                bytes = content.len(),
                total_bytes = self.bytes,
                total_files = self.files,
                "一時の場所へ書いた"
            ),
            Err(error) => log_rejected("write_file", &self.session, error),
        }
        result
    }

    fn write_file_inner(&mut self, rel: &str, content: &[u8]) -> Result<(), TransferError> {
        let len = content.len() as u64;
        let target = match (&self.form, &self.scope) {
            (ExportForm::File, _) => {
                if rel != self.name {
                    return Err(PathReason::FileFormNameMismatch.into());
                }
                self.partial.clone()
            }
            (ExportForm::Folder, Some(scope)) => scope.resolve(rel)?,
            (ExportForm::Folder, None) => return Err(PathReason::OutsideRoot.into()),
        };
        if len > MAX_WRITE_BYTES {
            return Err(TransferError::LimitExceeded("1 回の書き込みの大きさ"));
        }
        if self.bytes.saturating_add(len) > self.max_bytes {
            return Err(TransferError::LimitExceeded("書き出し全体の大きさ"));
        }
        let is_new = !target.exists();
        if is_new && self.files + 1 > self.max_files {
            return Err(TransferError::LimitExceeded("書き出すファイルの数"));
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&target, content)?;
        self.bytes += len;
        if is_new {
            self.files += 1;
        }
        self.wrote_file = true;
        Ok(())
    }

    /// 出力先へ確定する。出力先がすでにあるときは、`replace` が真のときだけ置き換える。
    /// 失敗しても、一時の場所は消える（出力先は元のまま）。
    pub fn commit(self, replace: bool) -> Result<(), TransferError> {
        let session = self.session.clone();
        let (files, bytes) = (self.files, self.bytes);
        tracing::debug!(session = %session, files, bytes, replace, "書き出しの確定を始めた");
        let result = self.commit_inner(replace);
        match &result {
            Ok(()) => tracing::debug!(session = %session, files, bytes, "書き出しを確定した"),
            Err(error) => log_rejected("commit", &session, error),
        }
        result
    }

    fn commit_inner(self, replace: bool) -> Result<(), TransferError> {
        if self.form == ExportForm::File && !self.wrote_file {
            return Err(TransferError::NothingWritten);
        }
        let exists = fs::symlink_metadata(&self.dest).is_ok();
        if exists && !replace {
            return Err(TransferError::Exists);
        }
        match self.form {
            ExportForm::File => {
                sync_file(&self.partial)?;
                fs::rename(&self.partial, &self.dest)?;
                if let Some(parent) = self.dest.parent() {
                    sync_directory(parent)?;
                }
            }
            ExportForm::Folder => {
                if exists {
                    let backup = self
                        .partial
                        .with_file_name(format!("{}.unno-old-{}", self.name, self.session));
                    tracing::debug!(session = %self.session, "既存の出力先を退避して置き換える");
                    fs::rename(&self.dest, &backup)?;
                    if let Err(e) = fs::rename(&self.partial, &self.dest) {
                        // 元に戻す
                        tracing::debug!(session = %self.session, "置き換えに失敗したので、元へ巻き戻す");
                        if let Err(restore) = fs::rename(&backup, &self.dest) {
                            tracing::error!(%restore, "出力先を元に戻せませんでした");
                        }
                        return Err(e.into());
                    }
                    if let Err(e) = remove_any(&backup) {
                        tracing::warn!(error = %e, "置き換えた古い出力先を消せませんでした");
                    }
                } else {
                    fs::rename(&self.partial, &self.dest)?;
                }
                if let Some(parent) = self.dest.parent() {
                    sync_directory(parent)?;
                }
            }
        }
        Ok(())
    }

    /// 書いたものを捨てる（`Drop` と同じ）。
    pub fn abort(self) {
        tracing::debug!(session = %self.session, files = self.files, bytes = self.bytes, "書き出しを捨てた");
        drop(self);
    }
}

impl Drop for ExportStage {
    fn drop(&mut self) {
        // 確定したあとは、一時の場所はもう無い
        if let Err(e) = remove_any(&self.partial) {
            tracing::warn!(error = %e, "書き出しの一時の場所を消せませんでした");
        }
    }
}

/// 取り込みの入力の形。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportForm {
    /// 入力は 1 つのファイル。読めるのは、そのファイルだけ。
    File,
    /// 入力はフォルダ。配下のファイルを相対パスで読む。
    Folder,
}

/// 取り込みの入力 1 回分（読み取り専用）。`ScopedRoot` を通した相対パスでだけ読む。
#[derive(Debug)]
pub struct ImportSession {
    form: ImportForm,
    /// ファイル形式のときの、入力のファイル（正規化済み）。
    file: Option<PathBuf>,
    scope: Option<ScopedRoot>,
    entries: Vec<String>,
    bytes: u64,
    max_bytes: u64,
}

fn is_regular_file(meta: &fs::Metadata) -> bool {
    meta.is_file() && !is_link(meta)
}

/// `dir`（`rel` は根からの相対）の配下の通常のファイルを集める。リンクは辿らず、読めない名前は含めない。
fn collect_entries(
    dir: &Path,
    rel: &str,
    max: usize,
    out: &mut Vec<String>,
) -> Result<(), TransferError> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let rel_path = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        let meta = fs::symlink_metadata(entry.path())?;
        if is_link(&meta) {
            continue;
        }
        if meta.is_dir() {
            collect_entries(&entry.path(), &rel_path, max, out)?;
        } else if meta.is_file() && check_relative(&rel_path).is_ok() {
            if out.len() >= max {
                return Err(TransferError::LimitExceeded("取り込むファイルの数"));
            }
            out.push(rel_path);
        }
    }
    Ok(())
}

impl ImportSession {
    /// 入力を開く。`location` は、ファイル形式ならファイル、フォルダ形式ならフォルダ。
    pub fn open(location: &Path, form: ImportForm) -> Result<Self, TransferError> {
        Self::open_with_limits(location, form, MAX_IMPORT_ENTRIES)
    }

    /// `open`。一覧の件数の上限を指定する（試験用）。超えたら、切り詰めずに失敗する。
    pub fn open_with_limits(
        location: &Path,
        form: ImportForm,
        max_entries: usize,
    ) -> Result<Self, TransferError> {
        let result = Self::open_inner(location, form, max_entries);
        match &result {
            Ok(session) => {
                tracing::debug!(entries = session.entries.len(), "取り込みの入力を開いた")
            }
            Err(error) => log_rejected("open", "-", error),
        }
        result
    }

    fn open_inner(
        location: &Path,
        form: ImportForm,
        max_entries: usize,
    ) -> Result<Self, TransferError> {
        let canonical = location.canonicalize()?;
        let meta = fs::metadata(&canonical)?;
        match form {
            ImportForm::File => {
                if !meta.is_file() {
                    return Err(PathReason::OutsideRoot.into());
                }
                let name = canonical
                    .file_name()
                    .ok_or(PathReason::EmptyComponent)?
                    .to_string_lossy()
                    .into_owned();
                Ok(Self {
                    form,
                    file: Some(canonical),
                    scope: None,
                    entries: vec![name],
                    bytes: 0,
                    max_bytes: MAX_IMPORT_BYTES,
                })
            }
            ImportForm::Folder => {
                if !meta.is_dir() {
                    return Err(PathReason::OutsideRoot.into());
                }
                let scope = ScopedRoot::new(&canonical)?;
                let mut entries = Vec::new();
                collect_entries(scope.root(), "", max_entries, &mut entries)?;
                entries.sort();
                Ok(Self {
                    form,
                    file: None,
                    scope: Some(scope),
                    entries,
                    bytes: 0,
                    max_bytes: MAX_IMPORT_BYTES,
                })
            }
        }
    }

    /// ファイル形式は入力のファイル名だけ。フォルダ形式は配下の相対パス（`/` 区切り・並べ替え済み）。
    pub fn entries(&self) -> &[String] {
        &self.entries
    }

    /// これまでに読んだ大きさ。
    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    /// 試験用: 読み込み全体の上限を小さくする。
    #[doc(hidden)]
    pub fn set_limits_for_test(&mut self, max_bytes: u64) {
        self.max_bytes = max_bytes;
    }

    /// 読む。`rel` を省略できるのは、ファイル形式だけ（入力そのもの）。失敗した読み込みは数えない。
    pub fn read_file(&mut self, rel: Option<&str>) -> Result<Vec<u8>, TransferError> {
        let result = self.read_file_inner(rel);
        match &result {
            Ok(data) => {
                tracing::trace!(bytes = data.len(), total_bytes = self.bytes, "入力を読んだ")
            }
            Err(error) => log_rejected("read_file", "-", error),
        }
        result
    }

    fn read_file_inner(&mut self, rel: Option<&str>) -> Result<Vec<u8>, TransferError> {
        let path = match (self.form, &self.file, &self.scope, rel) {
            (ImportForm::File, Some(file), _, None) => file.clone(),
            (ImportForm::File, Some(file), _, Some(rel)) => {
                if self.entries.first().map(String::as_str) != Some(rel) {
                    return Err(PathReason::FileFormNameMismatch.into());
                }
                file.clone()
            }
            (ImportForm::Folder, _, Some(scope), Some(rel)) => scope.resolve(rel)?,
            (ImportForm::Folder, _, _, None) => return Err(PathReason::EmptyComponent.into()),
            _ => return Err(PathReason::OutsideRoot.into()),
        };
        let meta = fs::symlink_metadata(&path)?;
        if !is_regular_file(&meta) {
            return Err(PathReason::OutsideRoot.into());
        }
        let len = meta.len();
        if len > MAX_READ_BYTES {
            return Err(TransferError::LimitExceeded("1 回の読み込みの大きさ"));
        }
        if self.bytes.saturating_add(len) > self.max_bytes {
            return Err(TransferError::LimitExceeded(
                "取り込み全体の読み込みの大きさ",
            ));
        }
        let data = fs::read(&path)?;
        // 読んでいる間に伸びた分も数える
        let actual = data.len() as u64;
        if actual > MAX_READ_BYTES || self.bytes.saturating_add(actual) > self.max_bytes {
            return Err(TransferError::LimitExceeded("読み込みの大きさ"));
        }
        self.bytes += actual;
        Ok(data)
    }
}
