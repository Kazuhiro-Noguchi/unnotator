//! 拡張機能ごとのログ（`python/logs/<拡張機能 ID>.log`）。research R13。
//!
//! 標準エラーの 1 行・`$/log`・環境の構築（uv）の出力を、時刻・出所・（あれば）レベルつきで追記する。
//! 1 行は `LOG_LINE_BYTES` で切り、1 ファイルが `LOG_FILE_BYTES` を超えたら回転して `LOG_KEEP` 世代を残す。
//! ログの書き込みの失敗は、ワーカーの動作を止めない（警告を出すだけ）。

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use unnotator_core::clock::{Clock, SystemClock};

use crate::limits::{LOG_FILE_BYTES, LOG_KEEP, LOG_LINE_BYTES};
use crate::message::LogLevel;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogSource {
    /// ワーカーの標準エラー。
    Stderr,
    /// ワーカーの `$/log` 通知。
    Log,
    /// 環境の構築（uv）の出力。
    Uv,
}

impl LogSource {
    fn as_str(self) -> &'static str {
        match self {
            LogSource::Stderr => "stderr",
            LogSource::Log => "log",
            LogSource::Uv => "uv",
        }
    }
}

fn level_str(level: LogLevel) -> &'static str {
    match level {
        LogLevel::Debug => "debug",
        LogLevel::Info => "info",
        LogLevel::Warn => "warn",
        LogLevel::Error => "error",
    }
}

struct Inner {
    file: Option<File>,
    size: u64,
}

/// ログの 1 行を、ファイルに加えて受け取る口（アプリが、「出力」に流すために使う）。
/// ワーカーの動作を止めないよう、呼ばれた先では待たない・失敗させない。
pub trait LogTap: Send + Sync {
    /// `level` が無いもの（標準エラー・uv の出力）は `None`。`at_ms` は UNIX エポックからのミリ秒。
    fn line(
        &self,
        ext_id: &str,
        source: LogSource,
        level: Option<LogLevel>,
        at_ms: u64,
        text: &str,
    );
}

impl LogSource {
    /// 出力の「出どころ」の文字（`stderr` / `log` / `uv`）。
    pub fn name(self) -> &'static str {
        self.as_str()
    }
}

pub struct WorkerLog {
    path: PathBuf,
    file_bytes: u64,
    keep: usize,
    clock: Arc<dyn Clock>,
    inner: Mutex<Inner>,
    /// 1 行ごとに、拡張機能の ID つきで知らせる先。
    tap: Mutex<Option<(String, Arc<dyn LogTap>)>>,
}

impl WorkerLog {
    /// 既定の上限と実際の時計で開く。
    pub fn open(path: PathBuf) -> io::Result<Self> {
        Self::with_limits(path, LOG_FILE_BYTES, LOG_KEEP, Arc::new(SystemClock))
    }

    /// 上限と時計を指定して開く（試験用）。親のフォルダを作る。
    pub fn with_limits(
        path: PathBuf,
        file_bytes: u64,
        keep: usize,
        clock: Arc<dyn Clock>,
    ) -> io::Result<Self> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            path,
            file_bytes,
            keep,
            clock,
            inner: Mutex::new(Inner { file: None, size }),
            tap: Mutex::new(None),
        })
    }

    /// 1 行ごとに知らせる先を決める（拡張機能の ID つき）。
    pub fn set_tap(&self, ext_id: String, tap: Arc<dyn LogTap>) {
        match self.tap.lock() {
            Ok(mut slot) => *slot = Some((ext_id, tap)),
            Err(poisoned) => *poisoned.into_inner() = Some((ext_id, tap)),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 1 件のログを追記する。複数行は行ごとに分ける。
    pub fn append(&self, source: LogSource, level: Option<LogLevel>, text: &str) {
        let now = self.clock.now_ms();
        let stamp = format_utc_ms(now);
        let tap = match self.tap.lock() {
            Ok(slot) => slot.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        let mut guard = match self.inner.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        for raw in text.split('\n') {
            let raw = raw.strip_suffix('\r').unwrap_or(raw);
            let body = cut_line(raw);
            if let Some((ext_id, tap)) = &tap {
                tap.line(
                    ext_id,
                    source,
                    level,
                    u64::try_from(now).unwrap_or(0),
                    &body,
                );
            }
            let line = match level {
                Some(level) => format!("{stamp} {} {} {body}\n", source.as_str(), level_str(level)),
                None => format!("{stamp} {} {body}\n", source.as_str()),
            };
            if let Err(error) = self.write_line(&mut guard, &line) {
                tracing::warn!(%error, path = %self.path.display(), "ワーカーのログを書けません");
                return;
            }
        }
    }

    fn write_line(&self, inner: &mut Inner, line: &str) -> io::Result<()> {
        if inner.size > 0 && inner.size + line.len() as u64 > self.file_bytes {
            self.rotate(inner)?;
        }
        if inner.file.is_none() {
            inner.file = Some(
                OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&self.path)?,
            );
        }
        if let Some(file) = inner.file.as_mut() {
            file.write_all(line.as_bytes())?;
            inner.size += line.len() as u64;
        }
        Ok(())
    }

    fn numbered(&self, n: usize) -> PathBuf {
        let mut name = self.path.clone().into_os_string();
        name.push(format!(".{n}"));
        PathBuf::from(name)
    }

    fn rotate(&self, inner: &mut Inner) -> io::Result<()> {
        inner.file = None;
        inner.size = 0;
        if self.keep == 0 {
            return fs::remove_file(&self.path).or_else(ignore_not_found);
        }
        fs::remove_file(self.numbered(self.keep)).or_else(ignore_not_found)?;
        for n in (1..self.keep).rev() {
            fs::rename(self.numbered(n), self.numbered(n + 1)).or_else(ignore_not_found)?;
        }
        fs::rename(&self.path, self.numbered(1)).or_else(ignore_not_found)
    }

    /// 末尾の `max_bytes` バイト（現在のファイルで足りなければ、回転した古い世代から足す）。
    pub fn tail(&self, max_bytes: usize) -> io::Result<String> {
        let _guard = match self.inner.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        let mut bytes = read_tail(&self.path, max_bytes)?;
        if bytes.len() < max_bytes && self.keep > 0 {
            let mut older = read_tail(&self.numbered(1), max_bytes - bytes.len())?;
            older.extend_from_slice(&bytes);
            bytes = older;
        }
        // 先頭が文字の途中なら、そこまで捨てる
        let start = bytes
            .iter()
            .position(|b| (b & 0xC0) != 0x80)
            .unwrap_or(bytes.len());
        Ok(String::from_utf8_lossy(&bytes[start..]).into_owned())
    }
}

/// ログのファイルの末尾（`max_bytes` まで。現在のファイルで足りなければ、回転した 1 世代前から足す）。
/// ワーカーの `WorkerLog` を持たない側（画面用の IPC）が、ファイルだけから読む。
pub fn tail_file(path: &Path, max_bytes: usize) -> io::Result<String> {
    let mut older_name = path.to_path_buf().into_os_string();
    older_name.push(".1");
    let mut bytes = read_tail(path, max_bytes)?;
    if bytes.len() < max_bytes {
        let mut older = read_tail(&PathBuf::from(older_name), max_bytes - bytes.len())?;
        older.extend_from_slice(&bytes);
        bytes = older;
    }
    let start = bytes.iter().position(|b| (b & 0xC0) != 0x80).unwrap_or(bytes.len());
    Ok(String::from_utf8_lossy(&bytes[start..]).into_owned())
}

fn ignore_not_found(error: io::Error) -> io::Result<()> {
    if error.kind() == io::ErrorKind::NotFound {
        Ok(())
    } else {
        Err(error)
    }
}

fn read_tail(path: &Path, max_bytes: usize) -> io::Result<Vec<u8>> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let len = file.metadata()?.len();
    let start = len.saturating_sub(max_bytes as u64);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(max_bytes as u64).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// 1 行を `LOG_LINE_BYTES` で切る（文字の途中では切らない）。
fn cut_line(line: &str) -> String {
    if line.len() <= LOG_LINE_BYTES {
        return line.to_owned();
    }
    let mut end = LOG_LINE_BYTES;
    while !line.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…(truncated)", &line[..end])
}

/// UNIX ミリ秒を `YYYY-MM-DDTHH:MM:SS.mmmZ`（UTC）にする。
pub fn format_utc_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // 1970-01-01 からの日数を、グレゴリオ暦の年月日にする（Howard Hinnant の方法）
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::format_utc_ms;

    #[test]
    fn formats_known_instants() {
        assert_eq!(format_utc_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(format_utc_ms(951_782_400_000), "2000-02-29T00:00:00.000Z"); // うるう日
        assert_eq!(format_utc_ms(1_795_968_262_123), "2026-11-29T16:04:22.123Z");
        assert_eq!(format_utc_ms(-1), "1969-12-31T23:59:59.999Z");
    }
}

#[cfg(test)]
mod tap_tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    type Seen = (String, &'static str, Option<LogLevel>, String);

    #[derive(Default)]
    struct Collect(StdMutex<Vec<Seen>>);
    impl LogTap for Collect {
        fn line(
            &self,
            ext_id: &str,
            source: LogSource,
            level: Option<LogLevel>,
            _at: u64,
            text: &str,
        ) {
            self.0
                .lock()
                .unwrap()
                .push((ext_id.to_owned(), source.name(), level, text.to_owned()));
        }
    }

    #[test]
    fn every_line_is_also_handed_to_the_tap_with_the_extension_id() {
        let dir = std::env::temp_dir().join(format!("unno-logtap-{}", std::process::id()));
        let log = WorkerLog::open(dir.join("a.log")).unwrap();
        let tap = Arc::new(Collect::default());
        log.set_tap("com.example.a".to_owned(), tap.clone());
        log.append(LogSource::Stderr, None, "oops\nsecond");
        log.append(LogSource::Log, Some(LogLevel::Warn), "careful");
        let got = tap.0.lock().unwrap().clone();
        assert_eq!(
            got,
            vec![
                (
                    "com.example.a".to_owned(),
                    "stderr",
                    None,
                    "oops".to_owned()
                ),
                (
                    "com.example.a".to_owned(),
                    "stderr",
                    None,
                    "second".to_owned()
                ),
                (
                    "com.example.a".to_owned(),
                    "log",
                    Some(LogLevel::Warn),
                    "careful".to_owned()
                ),
            ]
        );
        // ファイルにも、これまでどおり書く
        assert!(log.tail(1024).unwrap().contains("oops"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
