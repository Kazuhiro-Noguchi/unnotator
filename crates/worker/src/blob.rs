//! ブロブ: ワーカーが書いた大きなバイナリ（`$blob`）の検査・登録簿・読み出し・片付け（research R10）。
//!
//! ワーカーは、回ごとの置き場（`initialize` の `blobDir`）にファイルを書き、結果に `{"$blob": "<名前>"}` を入れる。
//! コアは、名前を検査して（置き場の直下・リンクでない・通常のファイル・大きさ）、`blob_<…>` という
//! 自分の ID を発行して結果に入れる。持ち主の拡張機能だけが、その ID で読める（`python.readBlob`）。
//! 読んだら消える。読まれないものは、`BLOB_UNREAD_TTL` で消える。ワーカーの回が終わっても、
//! 読まれていないブロブがある間は、置き場を残す（最後のものが消えたら、置き場も消える）。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use thiserror::Error;
use unnotator_core::clock::Clock;

use crate::limits::{BLOB_EXT_TOTAL_BYTES, BLOB_MAX_BYTES, BLOB_UNREAD_TTL};

#[derive(Debug, Error)]
pub enum BlobError {
    #[error("ブロブの名前・ファイルが不正です: {0}")]
    Invalid(String),
    #[error("ブロブが大きすぎます")]
    TooLarge,
    #[error("拡張機能のブロブの合計が上限を超えます")]
    QuotaExceeded,
    /// 持ち主でない・存在しない・期限切れ・読めない。区別しない（ほかの拡張機能の ID を探らせない）。
    #[error("ブロブが見つかりません")]
    NotFound,
    #[error("入出力に失敗しました: {0}")]
    Io(#[from] io::Error),
}

/// 範囲を指定した読み出しの結果。`done` は、最後まで読んだ（ブロブは消えた）こと。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobChunk {
    pub bytes: Vec<u8>,
    pub done: bool,
}

struct Entry {
    ext_id: String,
    path: PathBuf,
    dir: PathBuf,
    size: u64,
    created_ms: i64,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, Entry>,
    totals: HashMap<String, u64>,
    /// 回が終わった置き場（中のブロブが無くなったら消す）。
    released: HashSet<PathBuf>,
    counter: u64,
}

pub struct BlobRegistry {
    clock: Arc<dyn Clock>,
    inner: Mutex<Inner>,
}

/// 置き場の直下の名前として安全か（区切り・`..`・先頭のドット・NUL・ドライブ名を含まない）。
fn name_ok(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && !name.starts_with('.')
        && !name.contains(['/', '\\', ':', '\0'])
}

fn fnv(parts: &[u64]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for byte in part.to_le_bytes() {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
    }
    hash
}

impl BlobRegistry {
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            inner: Mutex::new(Inner::default()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        match self.inner.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// `dir` の直下の `name` を検査して登録し、発行した ID を返す。
    pub fn register(&self, ext_id: &str, dir: &Path, name: &str) -> Result<String, BlobError> {
        if !name_ok(name) {
            return Err(BlobError::Invalid(format!("名前が使えません: {name:?}")));
        }
        let path = dir.join(name);
        let meta = fs::symlink_metadata(&path)
            .map_err(|_| BlobError::Invalid(format!("ファイルがありません: {name}")))?;
        if meta.file_type().is_symlink() {
            return Err(BlobError::Invalid("リンクは使えません".to_owned()));
        }
        if !meta.is_file() {
            return Err(BlobError::Invalid("通常のファイルではありません".to_owned()));
        }
        let size = meta.len();
        if size > BLOB_MAX_BYTES {
            return Err(BlobError::TooLarge);
        }
        let now = self.clock.now_ms();
        let mut inner = self.lock();
        self.sweep_locked(&mut inner, now);
        let total = inner.totals.get(ext_id).copied().unwrap_or(0);
        if total + size > BLOB_EXT_TOTAL_BYTES {
            return Err(BlobError::QuotaExceeded);
        }
        inner.counter += 1;
        let seed = u64::from(std::process::id());
        let id = format!(
            "blob_{:016x}",
            fnv(&[inner.counter, seed, u64::try_from(now).unwrap_or(0)])
        );
        inner.entries.insert(
            id.clone(),
            Entry {
                ext_id: ext_id.to_owned(),
                path,
                dir: dir.to_owned(),
                size,
                created_ms: now,
            },
        );
        *inner.totals.entry(ext_id.to_owned()).or_default() += size;
        Ok(id)
    }

    /// 持ち主の拡張機能が読む。読んだら、ファイルも登録も消える。
    pub fn read(&self, ext_id: &str, id: &str) -> Result<Vec<u8>, BlobError> {
        let now = self.clock.now_ms();
        let mut inner = self.lock();
        self.sweep_locked(&mut inner, now);
        let path = match inner.entries.get(id) {
            Some(entry) if entry.ext_id == ext_id => entry.path.clone(),
            _ => return Err(BlobError::NotFound),
        };
        let bytes = fs::read(&path).map_err(|_| BlobError::NotFound);
        Self::remove_entry(&mut inner, id);
        bytes
    }

    /// 範囲を指定して読む（IPC が 1 回に運ぶ大きさを抑えるため）。最後まで読んだら、ブロブは消える。
    pub fn read_range(
        &self,
        ext_id: &str,
        id: &str,
        offset: u64,
        length: usize,
    ) -> Result<BlobChunk, BlobError> {
        use std::io::{Read, Seek, SeekFrom};
        let now = self.clock.now_ms();
        let mut inner = self.lock();
        self.sweep_locked(&mut inner, now);
        let (path, size) = match inner.entries.get(id) {
            Some(entry) if entry.ext_id == ext_id => (entry.path.clone(), entry.size),
            _ => return Err(BlobError::NotFound),
        };
        if offset > size {
            return Err(BlobError::NotFound);
        }
        let want = length.min(usize::try_from(size - offset).unwrap_or(usize::MAX));
        let read = (|| -> io::Result<Vec<u8>> {
            let mut file = fs::File::open(&path)?;
            file.seek(SeekFrom::Start(offset))?;
            let mut bytes = Vec::with_capacity(want);
            file.take(want as u64).read_to_end(&mut bytes)?;
            Ok(bytes)
        })();
        let Ok(bytes) = read else {
            Self::remove_entry(&mut inner, id);
            return Err(BlobError::NotFound);
        };
        let done = offset + bytes.len() as u64 >= size;
        if done {
            Self::remove_entry(&mut inner, id);
        }
        Ok(BlobChunk { bytes, done })
    }

    /// 期限切れのブロブを消す。
    pub fn sweep(&self) {
        let now = self.clock.now_ms();
        let mut inner = self.lock();
        self.sweep_locked(&mut inner, now);
    }

    fn sweep_locked(&self, inner: &mut Inner, now: i64) {
        let ttl = i64::try_from(BLOB_UNREAD_TTL.as_millis()).unwrap_or(i64::MAX);
        let expired: Vec<String> = inner
            .entries
            .iter()
            .filter(|(_, e)| now - e.created_ms >= ttl)
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            Self::remove_entry(inner, &id);
        }
    }

    /// 登録とファイルを消す。置き場が「回の終わり」の印を持ち、空になったら、置き場も消す。
    fn remove_entry(inner: &mut Inner, id: &str) {
        let Some(entry) = inner.entries.remove(id) else { return };
        let _ = fs::remove_file(&entry.path);
        if let Some(total) = inner.totals.get_mut(&entry.ext_id) {
            *total = total.saturating_sub(entry.size);
            if *total == 0 {
                inner.totals.remove(&entry.ext_id);
            }
        }
        Self::remove_dir_if_done(inner, &entry.dir);
    }

    fn remove_dir_if_done(inner: &mut Inner, dir: &Path) {
        if inner.released.contains(dir) && !inner.entries.values().any(|e| e.dir == dir) {
            let _ = fs::remove_dir_all(dir);
            inner.released.remove(dir);
        }
    }

    /// ワーカーの回が終わった。読まれていないブロブが無ければ、置き場をすぐ消す。あれば、最後のものが
    /// 消えるまで残す。
    pub fn release_dir(&self, dir: &Path) {
        let mut inner = self.lock();
        inner.released.insert(dir.to_owned());
        Self::remove_dir_if_done(&mut inner, dir);
    }

    /// すべて消す（アプリの終了）。
    pub fn clear(&self) {
        let mut inner = self.lock();
        let ids: Vec<String> = inner.entries.keys().cloned().collect();
        for id in ids {
            Self::remove_entry(&mut inner, &id);
        }
        for dir in std::mem::take(&mut inner.released) {
            let _ = fs::remove_dir_all(dir);
        }
    }
}
