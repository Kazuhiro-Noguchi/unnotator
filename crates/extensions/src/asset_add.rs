//! 「アセットの追加」の書き込み（012 に統合した 016）。取り込み先のフォルダの下へ、ファイルを安全に足す。
//!
//! - パスは**データとしてだけ**扱う。シェルを通さず、外部のコマンドへ渡さない。`;`・`$(…)`・`` ` ``・`&` などは、
//!   そのままのファイル名になる（解釈されない）。制御文字・NUL・Windows で使えない文字・`.unnotator`・`..`・絶対パス・
//!   ドライブ・UNC・予約名・シンボリックリンク経由の脱出は拒否する（`check_asset_relative`・`ScopedRoot`）。
//! - 同じ場所の**違う中身を黙って差し替えない**。アノテーションはアセットの ID に付くので、差し替えると
//!   既存のアノテーションが別の画像に付いたままになる。既定は連番（`a (2).png`）。選べば、スキップか上書き。
//! - 同じ中身はもう一度書かない（`Existing`）。

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::transfer::{
    MAX_EXPORT_BYTES, MAX_EXPORT_FILES, MAX_WRITE_BYTES, PathReason, ScopedRoot, TransferError,
    check_relative, is_link,
};

/// ストリーミングの読み書き・比較に使うチャンクの大きさ（64 KiB）。
const CHUNK_BYTES: usize = 64 * 1024;

/// フォルダ取り込みで辿る深さの上限。
const MAX_FOLDER_DEPTH: usize = 64;

/// 連番を試す回数の上限（`a (2)` から）。
const MAX_RENAME_TRIES: u32 = 10_000;

/// プロジェクトの内部のフォルダ名。どの成分にも使えない。
const RESERVED_DIR: &str = ".unnotator";

/// 同じ場所に、違う中身のファイルがあるときの扱い。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictPolicy {
    /// 別の名前（連番）で足す。既定。
    Rename,
    /// 書かない。
    Skip,
    /// 置き換える。元に戻せない。呼び出し側が、既存のアノテーションを警告して確認を取ったあとだけ使う。
    Overwrite,
}

/// 書く前の見立て。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Classification {
    /// その場所に何も無い。
    New,
    /// その場所に、同じ中身がある。
    Same,
    /// その場所に、違う中身がある。
    Different,
}

/// 1 ファイルの結果。文字列は、取り込み先からの相対パス（`/` 区切りは、渡されたまま）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AddOutcome {
    Added(String),
    /// すでに同じ中身があった（書いていない）。
    Existing(String),
    Renamed {
        from: String,
        to: String,
    },
    Skipped(String),
    Overwritten(String),
}

/// フォルダ取り込みの進捗（1 ファイル処理するごとに通知する）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CopyProgress {
    pub files_done: u64,
    pub bytes_done: u64,
    pub current: String,
}

/// フォルダ取り込みの結果。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct FolderReport {
    pub added: u64,
    pub existing: u64,
    pub renamed: u64,
    pub skipped: u64,
    pub overwritten: u64,
    /// コピーしなかったもの（取り込み先からの相対 or 元の相対）と、理由コード。
    pub rejected: Vec<(String, String)>,
    /// 無視したシンボリックリンク（ファイル・フォルダ）の数。
    pub links_ignored: u64,
}

/// 追加の下見の結果（確認画面の件数）。何も書かずに数える。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PlanReport {
    /// 取り込む候補のファイル数（拒否したものは含めない）。
    pub files: u64,
    /// そのうち、書く必要があるもの（新規と、中身が違うもの）の大きさの合計。
    pub bytes: u64,
    pub new: u64,
    /// すでに同じ中身があるもの。
    pub existing: u64,
    /// 同じ場所に違う中身があるもの（取り込み先からの相対）。上書きの警告の対象。
    pub conflicts: Vec<String>,
    pub rejected: Vec<(String, String)>,
    pub links_ignored: u64,
}

/// 制御文字・Windows で使えない文字・`.unnotator` を含めて、相対パスを文字列だけで検査する。
pub fn check_asset_relative(rel: &str) -> Result<(), PathReason> {
    if rel.chars().any(|c| c.is_control()) {
        return Err(PathReason::ControlChar);
    }
    let parts = check_relative(rel)?;
    for part in &parts {
        if part
            .chars()
            .any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*'))
        {
            return Err(PathReason::InvalidChar);
        }
        if part.eq_ignore_ascii_case(RESERVED_DIR) {
            return Err(PathReason::ReservedDir);
        }
    }
    Ok(())
}

pub struct AssetAdder {
    root: ScopedRoot,
    /// 1 ファイルごとにディスクへ書き出し切る（fsync）。フォルダのコピーでは切る（数が多いと桁違いに遅いため。元のファイルは残る）。
    durable: bool,
    policy: ConflictPolicy,
    bytes: u64,
    files: u64,
    max_write: u64,
    max_files: u64,
    max_bytes: u64,
}

impl AssetAdder {
    /// `root` は、利用者が選んだ取り込み先（実在するフォルダ）。
    pub fn new(root: &Path, policy: ConflictPolicy) -> Result<Self, TransferError> {
        Ok(Self {
            root: ScopedRoot::new(root)?,
            durable: true,
            policy,
            bytes: 0,
            files: 0,
            max_write: MAX_WRITE_BYTES,
            max_files: MAX_EXPORT_FILES,
            max_bytes: MAX_EXPORT_BYTES,
        })
    }

    /// 書いたバイト数（すでにあったものは数えない）。
    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    /// 新しく作ったファイルの数（すでにあった・上書き・スキップは数えない）。
    pub fn files(&self) -> u64 {
        self.files
    }

    pub fn set_limits_for_test(&mut self, max_write: u64, max_files: u64, max_bytes: u64) {
        self.max_write = max_write;
        self.max_files = max_files;
        self.max_bytes = max_bytes;
    }

    /// 書かずに、その場所の状態だけを見る。
    pub fn classify(&self, rel: &str, content: &[u8]) -> Result<Classification, TransferError> {
        check_asset_relative(rel)?;
        let target = self.root.resolve(rel)?;
        classify_target(&target, content)
    }

    pub fn write(&mut self, rel: &str, content: &[u8]) -> Result<AddOutcome, TransferError> {
        let result = self.write_inner(rel, content);
        match &result {
            Ok(outcome) => tracing::trace!(bytes = content.len(), ?outcome, "アセットを追加した"),
            Err(error) => tracing::debug!(reason = %error.code(), "アセットの追加を拒否した"),
        }
        result
    }

    /// 取り込み先へ、`src`（利用者が選んだ実在するファイル）を `rel` としてコピーする。
    pub fn copy_file(
        &mut self,
        rel: &str,
        src: &Path,
        cancel: &AtomicBool,
    ) -> Result<AddOutcome, TransferError> {
        let result = self.copy_file_inner(rel, src, cancel);
        match &result {
            Ok((outcome, bytes)) => {
                tracing::trace!(bytes = *bytes, ?outcome, "アセットをコピーした");
            }
            Err(error) => tracing::debug!(reason = %error.code(), "アセットのコピーを拒否した"),
        }
        result.map(|(outcome, _)| outcome)
    }

    /// `src_dir` の下の通常ファイルを、`dest_prefix`（省略可。取り込み先からの相対）の下へ、同じ相対パスでコピーする。
    pub fn copy_folder(
        &mut self,
        src_dir: &Path,
        dest_prefix: Option<&str>,
        cancel: &AtomicBool,
        progress: &mut dyn FnMut(CopyProgress),
    ) -> Result<FolderReport, TransferError> {
        if cancel.load(Ordering::Relaxed) {
            return Err(TransferError::Cancelled);
        }
        self.preflight_folder(src_dir, dest_prefix)?;

        let mut report = FolderReport::default();
        let mut files_done = 0u64;
        let mut bytes_done = 0u64;
        let durable = std::mem::replace(&mut self.durable, false);
        let walked = self.walk_folder(
            src_dir,
            "",
            0,
            dest_prefix,
            cancel,
            progress,
            &mut report,
            &mut files_done,
            &mut bytes_done,
        );
        self.durable = durable;
        walked?;
        Ok(report)
    }

    /// `copy_folder` と同じ前提の検査（コピー元・重なり・接頭辞）。
    fn preflight_folder(
        &self,
        src_dir: &Path,
        dest_prefix: Option<&str>,
    ) -> Result<(), TransferError> {
        let src_meta = fs::symlink_metadata(src_dir)?;
        if is_link(&src_meta) {
            return Err(TransferError::Path(PathReason::SymlinkEscape));
        }
        if !src_meta.is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "コピー元がフォルダではありません",
            )
            .into());
        }
        let src_canon = src_dir.canonicalize()?;
        let dest_canon = self.root.root();
        if src_canon.starts_with(dest_canon) || dest_canon.starts_with(&src_canon) {
            return Err(TransferError::Path(PathReason::SourceOverlap));
        }
        if let Some(prefix) = dest_prefix {
            check_asset_relative(prefix)?;
            self.root.resolve(prefix)?;
        }
        Ok(())
    }

    /// `copy_folder` を実行したときの見立て。何も書かない。上限を超えるときは `LimitExceeded`。
    pub fn plan_folder(
        &self,
        src_dir: &Path,
        dest_prefix: Option<&str>,
        cancel: &AtomicBool,
    ) -> Result<PlanReport, TransferError> {
        if cancel.load(Ordering::Relaxed) {
            return Err(TransferError::Cancelled);
        }
        self.preflight_folder(src_dir, dest_prefix)?;
        let mut plan = PlanReport::default();
        self.plan_walk(src_dir, "", 0, dest_prefix, cancel, &mut plan)?;
        Ok(plan)
    }

    /// `copy_file` を実行したときの見立て。何も書かない。
    pub fn plan_file(
        &self,
        rel: &str,
        src: &Path,
        cancel: &AtomicBool,
    ) -> Result<PlanReport, TransferError> {
        let mut plan = PlanReport::default();
        self.plan_one(rel, src, cancel, &mut plan)?;
        Ok(plan)
    }

    fn plan_walk(
        &self,
        dir: &Path,
        walk_rel: &str,
        depth: usize,
        dest_prefix: Option<&str>,
        cancel: &AtomicBool,
        plan: &mut PlanReport,
    ) -> Result<(), TransferError> {
        let mut entries = Vec::new();
        for res in fs::read_dir(dir)? {
            entries.push(res?);
        }
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            if cancel.load(Ordering::Relaxed) {
                return Err(TransferError::Cancelled);
            }
            let path = entry.path();
            // 列挙で得た情報を使う（リンクはたどらない）。パスで引き直すと、Windows は末尾が `.` の名前を
            // `trail.` → `trail` に直して「見つかりません」になり、名前で断る前に全体が止まる。
            let meta = entry.metadata()?;
            if is_link(&meta) {
                plan.links_ignored += 1;
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let entry_rel = join_rel(walk_rel, &name);
            let dest_rel = join_prefix(dest_prefix, &entry_rel);
            if entry.file_name().into_string().is_err() {
                plan.rejected
                    .push((dest_rel, PathReason::InvalidChar.code().to_owned()));
                continue;
            }
            if depth + 1 > MAX_FOLDER_DEPTH {
                plan.rejected
                    .push((dest_rel, PathReason::TooLong.code().to_owned()));
                continue;
            }
            if meta.is_dir() {
                self.plan_walk(&path, &entry_rel, depth + 1, dest_prefix, cancel, plan)?;
            } else if meta.is_file() {
                if let Err(reason) = check_asset_relative(&dest_rel) {
                    plan.rejected.push((dest_rel, reason.code().to_owned()));
                    continue;
                }
                self.plan_one(&dest_rel, &path, cancel, plan)?;
            }
        }
        Ok(())
    }

    fn plan_one(
        &self,
        rel: &str,
        src: &Path,
        cancel: &AtomicBool,
        plan: &mut PlanReport,
    ) -> Result<(), TransferError> {
        check_asset_relative(rel)?;
        let target = self.root.resolve(rel)?;
        let meta = fs::symlink_metadata(src)?;
        if is_link(&meta) {
            return Err(TransferError::Path(PathReason::SymlinkEscape));
        }
        if !meta.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "コピー元が通常のファイルではありません",
            )
            .into());
        }
        let len = meta.len();
        plan.files += 1;
        match classify_target_file(&target, src, len, cancel)? {
            Classification::Same => plan.existing += 1,
            Classification::New => {
                plan.new += 1;
                plan.bytes = plan.bytes.saturating_add(len);
            }
            Classification::Different => {
                plan.conflicts.push(rel.to_owned());
                plan.bytes = plan.bytes.saturating_add(len);
            }
        }
        if plan.files > self.max_files {
            return Err(TransferError::LimitExceeded("追加するファイルの数"));
        }
        if plan.bytes > self.max_bytes {
            return Err(TransferError::LimitExceeded("追加全体の大きさ"));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_folder(
        &mut self,
        dir: &Path,
        walk_rel: &str,
        depth: usize,
        dest_prefix: Option<&str>,
        cancel: &AtomicBool,
        progress: &mut dyn FnMut(CopyProgress),
        report: &mut FolderReport,
        files_done: &mut u64,
        bytes_done: &mut u64,
    ) -> Result<(), TransferError> {
        if cancel.load(Ordering::Relaxed) {
            return Err(TransferError::Cancelled);
        }
        let mut entries = Vec::new();
        for res in fs::read_dir(dir)? {
            entries.push(res?);
        }
        entries.sort_by_key(|e| e.file_name());

        for entry in entries {
            if cancel.load(Ordering::Relaxed) {
                return Err(TransferError::Cancelled);
            }
            let path = entry.path();
            // 下見と同じ理由で、パスで引き直さない。
            let meta = entry.metadata()?;
            if is_link(&meta) {
                report.links_ignored += 1;
                continue;
            }
            let name = match entry.file_name().into_string() {
                Ok(s) => s,
                Err(os) => {
                    let entry_rel = join_rel(walk_rel, &os.to_string_lossy());
                    let dest_rel = join_prefix(dest_prefix, &entry_rel);
                    report
                        .rejected
                        .push((dest_rel, PathReason::InvalidChar.code().to_owned()));
                    continue;
                }
            };
            let entry_rel = join_rel(walk_rel, &name);
            let dest_rel = join_prefix(dest_prefix, &entry_rel);
            let next_depth = depth + 1;
            if next_depth > MAX_FOLDER_DEPTH {
                report
                    .rejected
                    .push((dest_rel, PathReason::TooLong.code().to_owned()));
                continue;
            }

            if meta.is_dir() {
                self.walk_folder(
                    &path,
                    &entry_rel,
                    next_depth,
                    dest_prefix,
                    cancel,
                    progress,
                    report,
                    files_done,
                    bytes_done,
                )?;
            } else if meta.is_file() {
                if let Err(reason) = check_asset_relative(&dest_rel) {
                    report.rejected.push((dest_rel, reason.code().to_owned()));
                    continue;
                }
                let (outcome, src_len) = self.copy_file_inner(&dest_rel, &path, cancel)?;
                match outcome {
                    AddOutcome::Added(_) => report.added += 1,
                    AddOutcome::Existing(_) => report.existing += 1,
                    AddOutcome::Renamed { .. } => report.renamed += 1,
                    AddOutcome::Skipped(_) => report.skipped += 1,
                    AddOutcome::Overwritten(_) => report.overwritten += 1,
                }
                *files_done += 1;
                *bytes_done += src_len;
                progress(CopyProgress {
                    files_done: *files_done,
                    bytes_done: *bytes_done,
                    current: dest_rel,
                });
            }
        }
        Ok(())
    }

    fn copy_file_inner(
        &mut self,
        rel: &str,
        src: &Path,
        cancel: &AtomicBool,
    ) -> Result<(AddOutcome, u64), TransferError> {
        if cancel.load(Ordering::Relaxed) {
            return Err(TransferError::Cancelled);
        }
        check_asset_relative(rel)?;
        let target = self.root.resolve(rel)?;
        let src_meta = fs::symlink_metadata(src)?;
        if is_link(&src_meta) {
            return Err(TransferError::Path(PathReason::SymlinkEscape));
        }
        if !src_meta.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "コピー元が通常のファイルではありません",
            )
            .into());
        }
        let src_len = src_meta.len();
        let outcome = match classify_target_file(&target, src, src_len, cancel)? {
            Classification::Same => AddOutcome::Existing(rel.to_owned()),
            Classification::New => {
                self.reserve(src_len, true)?;
                let written = self.stream_copy(&target, src, cancel, false)?;
                self.commit(written, true);
                AddOutcome::Added(rel.to_owned())
            }
            Classification::Different => match self.policy {
                ConflictPolicy::Skip => AddOutcome::Skipped(rel.to_owned()),
                ConflictPolicy::Overwrite => {
                    self.reserve(src_len, false)?;
                    let written = self.stream_copy(&target, src, cancel, true)?;
                    self.commit(written, false);
                    AddOutcome::Overwritten(rel.to_owned())
                }
                ConflictPolicy::Rename => self.copy_renamed(rel, src, src_len, cancel)?,
            },
        };
        Ok((outcome, src_len))
    }

    fn copy_renamed(
        &mut self,
        rel: &str,
        src: &Path,
        src_len: u64,
        cancel: &AtomicBool,
    ) -> Result<AddOutcome, TransferError> {
        for n in 2..=MAX_RENAME_TRIES {
            if cancel.load(Ordering::Relaxed) {
                return Err(TransferError::Cancelled);
            }
            let candidate = numbered(rel, n);
            check_asset_relative(&candidate)?;
            let target = self.root.resolve(&candidate)?;
            match classify_target_file(&target, src, src_len, cancel)? {
                Classification::Same => return Ok(AddOutcome::Existing(candidate)),
                Classification::New => {
                    self.reserve(src_len, true)?;
                    let written = self.stream_copy(&target, src, cancel, false)?;
                    self.commit(written, true);
                    return Ok(AddOutcome::Renamed {
                        from: rel.to_owned(),
                        to: candidate,
                    });
                }
                Classification::Different => {}
            }
        }
        Err(TransferError::LimitExceeded("連番の数"))
    }

    fn stream_copy(
        &self,
        target: &Path,
        src: &Path,
        cancel: &AtomicBool,
        replace: bool,
    ) -> Result<u64, TransferError> {
        let mut written = 0u64;
        let tmp = write_temp_with(target, self.durable, |dst| {
            let mut reader = fs::File::open(src)?;
            let mut buf = vec![0u8; CHUNK_BYTES];
            loop {
                if cancel.load(Ordering::Relaxed) {
                    return Err(TransferError::Cancelled);
                }
                let n = read_chunk(&mut reader, &mut buf)?;
                if n == 0 {
                    break;
                }
                written = written.saturating_add(n as u64);
                // ストリーミング中にコピー元が大きくなった場合にも上限を超えないようにする。
                if self.bytes.saturating_add(written) > self.max_bytes {
                    return Err(TransferError::LimitExceeded("追加全体の大きさ"));
                }
                dst.write_all(&buf[..n])?;
            }
            Ok(())
        })?;

        if cancel.load(Ordering::Relaxed) {
            let _ = fs::remove_file(&tmp);
            return Err(TransferError::Cancelled);
        }
        if replace {
            finalize_replace(target, &tmp)?;
        } else {
            finalize_new(target, &tmp)?;
        }
        Ok(written)
    }

    fn write_inner(&mut self, rel: &str, content: &[u8]) -> Result<AddOutcome, TransferError> {
        check_asset_relative(rel)?;
        let target = self.root.resolve(rel)?;
        let len = content.len() as u64;
        if len > self.max_write {
            return Err(TransferError::LimitExceeded("1 回の書き込みの大きさ"));
        }
        match classify_target(&target, content)? {
            Classification::Same => Ok(AddOutcome::Existing(rel.to_owned())),
            Classification::New => {
                self.reserve(len, true)?;
                write_new(&target, content)?;
                self.commit(len, true);
                Ok(AddOutcome::Added(rel.to_owned()))
            }
            Classification::Different => match self.policy {
                ConflictPolicy::Skip => Ok(AddOutcome::Skipped(rel.to_owned())),
                ConflictPolicy::Overwrite => {
                    self.reserve(len, false)?;
                    write_replace(&target, content)?;
                    self.commit(len, false);
                    Ok(AddOutcome::Overwritten(rel.to_owned()))
                }
                ConflictPolicy::Rename => self.write_renamed(rel, content),
            },
        }
    }

    fn write_renamed(&mut self, rel: &str, content: &[u8]) -> Result<AddOutcome, TransferError> {
        let len = content.len() as u64;
        for n in 2..=MAX_RENAME_TRIES {
            let candidate = numbered(rel, n);
            check_asset_relative(&candidate)?;
            let target = self.root.resolve(&candidate)?;
            match classify_target(&target, content)? {
                Classification::Same => return Ok(AddOutcome::Existing(candidate)),
                Classification::New => {
                    self.reserve(len, true)?;
                    write_new(&target, content)?;
                    self.commit(len, true);
                    return Ok(AddOutcome::Renamed {
                        from: rel.to_owned(),
                        to: candidate,
                    });
                }
                Classification::Different => {}
            }
        }
        Err(TransferError::LimitExceeded("連番の数"))
    }

    fn reserve(&self, len: u64, new_file: bool) -> Result<(), TransferError> {
        if new_file && self.files + 1 > self.max_files {
            return Err(TransferError::LimitExceeded("追加するファイルの数"));
        }
        if self.bytes.saturating_add(len) > self.max_bytes {
            return Err(TransferError::LimitExceeded("追加全体の大きさ"));
        }
        Ok(())
    }

    fn commit(&mut self, len: u64, new_file: bool) {
        self.bytes += len;
        if new_file {
            self.files += 1;
        }
    }
}

/// `a.png` → `a (2).png`、`clip.tar.gz` → `clip.tar (2).gz`、`noext` → `noext (2)`。フォルダの部分は変えない。
fn numbered(rel: &str, n: u32) -> String {
    let split = rel.rfind(['/', '\\']).map_or(0, |i| i + 1);
    let (dir, name) = rel.split_at(split);
    match name.rfind('.') {
        Some(dot) if dot > 0 => format!("{dir}{} ({n}){}", &name[..dot], &name[dot..]),
        _ => format!("{dir}{name} ({n})"),
    }
}

fn classify_target(target: &Path, content: &[u8]) -> Result<Classification, TransferError> {
    let meta = match fs::symlink_metadata(target) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Classification::New),
        Err(e) => return Err(e.into()),
    };
    if !meta.is_file() || meta.len() != content.len() as u64 {
        return Ok(Classification::Different);
    }
    let mut file = fs::File::open(target)?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut offset = 0usize;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        if content.get(offset..offset + n) != Some(&buf[..n]) {
            return Ok(Classification::Different);
        }
        offset += n;
    }
    Ok(if offset == content.len() {
        Classification::Same
    } else {
        Classification::Different
    })
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn join_rel(base: &str, name: &str) -> String {
    if base.is_empty() {
        name.to_owned()
    } else {
        format!("{base}/{name}")
    }
}

fn join_prefix(prefix: Option<&str>, rel: &str) -> String {
    match prefix {
        Some(p) if !p.is_empty() => format!("{p}/{rel}"),
        _ => rel.to_owned(),
    }
}

fn read_chunk(file: &mut fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    loop {
        match file.read(buf) {
            Ok(n) => return Ok(n),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

fn read_exact_or_eof(file: &mut fs::File, mut buf: &mut [u8]) -> std::io::Result<bool> {
    while !buf.is_empty() {
        let n = read_chunk(file, buf)?;
        if n == 0 {
            return Ok(false);
        }
        buf = &mut buf[n..];
    }
    Ok(true)
}

fn classify_target_file(
    target: &Path,
    src: &Path,
    src_len: u64,
    cancel: &AtomicBool,
) -> Result<Classification, TransferError> {
    let meta = match fs::symlink_metadata(target) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Classification::New),
        Err(e) => return Err(e.into()),
    };
    if !meta.is_file() || meta.len() != src_len {
        return Ok(Classification::Different);
    }
    let mut target_file = fs::File::open(target)?;
    let mut src_file = fs::File::open(src)?;
    let mut buf_t = vec![0u8; CHUNK_BYTES];
    let mut buf_s = vec![0u8; CHUNK_BYTES];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(TransferError::Cancelled);
        }
        let nt = read_chunk(&mut target_file, &mut buf_t)?;
        if nt == 0 {
            let ns = read_chunk(&mut src_file, &mut buf_s[..1])?;
            return Ok(if ns == 0 {
                Classification::Same
            } else {
                Classification::Different
            });
        }
        if !read_exact_or_eof(&mut src_file, &mut buf_s[..nt])? || buf_t[..nt] != buf_s[..nt] {
            return Ok(Classification::Different);
        }
    }
}

/// 同じフォルダの一時のファイルへ書いてから確定する。途中の状態が、アセットとして見えないようにする。
fn write_temp_with<F>(target: &Path, durable: bool, write_fn: F) -> Result<PathBuf, TransferError>
where
    F: FnOnce(&mut fs::File) -> Result<(), TransferError>,
{
    let parent = target.parent().ok_or(PathReason::OutsideRoot)?;
    fs::create_dir_all(parent)?;
    let tmp = parent.join(format!(
        ".add-{}-{}.tmp",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let res = write_fn(&mut file).and_then(|()| {
        (if durable { file.sync_data() } else { Ok(()) }).map_err(TransferError::from)
    });
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(tmp)
}

fn copy_file_fallback(tmp: &Path, target: &Path) -> Result<(), TransferError> {
    let mut dst = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                TransferError::Exists
            } else {
                e.into()
            }
        })?;
    let write_res = (|| -> std::io::Result<()> {
        let mut src = fs::File::open(tmp)?;
        let mut buf = vec![0u8; CHUNK_BYTES];
        loop {
            let n = read_chunk(&mut src, &mut buf)?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n])?;
        }
        dst.sync_data()
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(target);
        return Err(e.into());
    }
    Ok(())
}

/// 無いはずの場所へ足す。競合で先に作られていたら、上書きせずに失敗する。
fn finalize_new(target: &Path, tmp: &Path) -> Result<(), TransferError> {
    let result = match fs::hard_link(tmp, target) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(TransferError::Exists),
        // ハードリンクが使えない場所（exFAT など）。上書きしない作り方で、一時ファイルから書く。
        Err(_) => copy_file_fallback(tmp, target),
    };
    let _ = fs::remove_file(tmp);
    result
}

/// 選ばれたときだけ、置き換える。
fn finalize_replace(target: &Path, tmp: &Path) -> Result<(), TransferError> {
    if let Err(e) = fs::rename(tmp, target) {
        let _ = fs::remove_file(tmp);
        return Err(e.into());
    }
    Ok(())
}

fn write_new(target: &Path, content: &[u8]) -> Result<(), TransferError> {
    let tmp = write_temp_with(target, true, |f| Ok(f.write_all(content)?))?;
    finalize_new(target, &tmp)
}

fn write_replace(target: &Path, content: &[u8]) -> Result<(), TransferError> {
    let tmp = write_temp_with(target, true, |f| Ok(f.write_all(content)?))?;
    finalize_replace(target, &tmp)
}
