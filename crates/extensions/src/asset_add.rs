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
use std::sync::atomic::{AtomicU64, Ordering};

use crate::transfer::{
    MAX_EXPORT_BYTES, MAX_EXPORT_FILES, MAX_WRITE_BYTES, PathReason, ScopedRoot, TransferError,
    check_relative,
};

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

/// 同じフォルダの一時のファイルへ書いてから確定する。途中の状態が、アセットとして見えないようにする。
fn write_temp(target: &Path, content: &[u8]) -> Result<PathBuf, TransferError> {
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
    if let Err(e) = file.write_all(content).and_then(|()| file.sync_all()) {
        let _ = fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(tmp)
}

/// 無いはずの場所へ足す。競合で先に作られていたら、上書きせずに失敗する。
fn write_new(target: &Path, content: &[u8]) -> Result<(), TransferError> {
    let tmp = write_temp(target, content)?;
    let result = match fs::hard_link(&tmp, target) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(TransferError::Exists),
        // ハードリンクが使えない場所（exFAT など）。上書きしない作り方で、直接書く。
        Err(_) => fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)
            .and_then(|mut f| f.write_all(content).and_then(|()| f.sync_all()))
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    TransferError::Exists
                } else {
                    e.into()
                }
            }),
    };
    let _ = fs::remove_file(&tmp);
    result
}

/// 選ばれたときだけ、置き換える。
fn write_replace(target: &Path, content: &[u8]) -> Result<(), TransferError> {
    let tmp = write_temp(target, content)?;
    if let Err(e) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}
