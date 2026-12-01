//! 拡張機能の出力（`host.log`）のリングバッファ（011 R8）。メモリのみ。Tauri に依らない。
//! 拡張機能ごとに別の項目で、混ざらない。超えたら古い行から捨てる。

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// 拡張機能ごとの最大行数。
pub const MAX_LINES: usize = 1000;
/// 拡張機能ごとの合計の最大バイト数（本文のみ）。
pub const MAX_BYTES: usize = 256 * 1024;
/// 1 行の最大文字数。
pub const MAX_LINE_CHARS: usize = 2000;
/// イベントをまとめる間隔（ミリ秒）。
pub const EVENT_INTERVAL_MS: u64 = 100;

/// 出力の 1 行。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutputLine {
    pub at_ms: u64,
    pub level: String,
    pub text: String,
    /// 出どころ（発生元）。`extension`（拡張機能の `host.log`）/ `app`（アプリ本体。拡張機能についての計測も、アプリ本体が出す）/ `python`（Python ワーカーのログ）。
    pub source: String,
}

/// 出どころ: 拡張機能の `host.log`。
pub const SOURCE_EXTENSION: &str = "extension";
/// 出どころ: アプリ本体（アプリ自身のログと、拡張機能についての計測）。
pub const SOURCE_APP: &str = "app";
/// 出どころ: Python ワーカーのログ（標準エラー・`$/log`・環境の構築の出力）。
pub const SOURCE_PYTHON: &str = "python";

/// 端末（標準エラー出力）に出す下限。0 = 出さない、1 = debug、2 = info、3 = warn、4 = error。
static TERMINAL_LEVEL: AtomicU8 = AtomicU8::new(0);

fn level_rank(level: &str) -> u8 {
    match level {
        "debug" => 1,
        "warn" => 3,
        "error" => 4,
        _ => 2,
    }
}

/// 端末にも出すレベルを決める（`debug` / `info` / `warn` / `error`。それ以外は出さない）。起動時に 1 回。
/// 出力の全部（アプリ本体・拡張機能・Python）が、積むのと同時に、標準エラー出力へ 1 行ずつ出る。
pub fn set_terminal_level(level: Option<&str>) -> bool {
    let rank = match level.map(str::trim) {
        Some(l @ ("debug" | "info" | "warn" | "error")) => level_rank(l),
        _ => 0,
    };
    TERMINAL_LEVEL.store(rank, Ordering::Relaxed);
    rank != 0
}

/// 端末の 1 行（`<UTC の日時> <レベル> <発生元>[ <拡張機能の ID>] <本文>`）。
pub fn terminal_line(at_ms: u64, level: &str, source: &str, ext_id: &str, text: &str) -> String {
    let secs = at_ms / 1000;
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // 日付（1970-01-01 からの日数 → 年月日。Howard Hinnant の civil_from_days）
    let z = i64::try_from(days).unwrap_or(0) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let origin = if ext_id.starts_with('@') {
        source.to_owned()
    } else {
        format!("{source} {ext_id}")
    };
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z {level:<5} {origin} {text}",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        at_ms % 1000
    )
}

#[derive(Default)]
struct Ring {
    lines: VecDeque<OutputLine>,
    bytes: usize,
}

/// 現在の時刻（UNIX エポックからのミリ秒）。
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// 拡張機能 ID → リングバッファ。スレッドセーフ。
#[derive(Default)]
pub struct OutputBuffer {
    rings: Mutex<HashMap<String, Ring>>,
}

impl OutputBuffer {
    pub fn new() -> Self {
        Self::default()
    }

    /// 現在の時刻で 1 行積む。
    pub fn push(&self, ext_id: &str, level: &str, text: &str) {
        self.push_at(ext_id, now_ms(), level, text);
    }

    /// 時刻を指定して 1 行積む（1 行は 2000 文字で切る）。上限を超えたら古い行から捨てる。
    pub fn push_at(&self, ext_id: &str, at_ms: u64, level: &str, text: &str) {
        self.push_from(ext_id, at_ms, SOURCE_EXTENSION, level, text);
    }

    /// 出どころを指定して、時刻つきで 1 行積む。
    pub fn push_from(&self, ext_id: &str, at_ms: u64, source: &str, level: &str, text: &str) {
        let text: String = text.chars().take(MAX_LINE_CHARS).collect();
        if level_rank(level) >= TERMINAL_LEVEL.load(Ordering::Relaxed)
            && TERMINAL_LEVEL.load(Ordering::Relaxed) != 0
        {
            eprintln!("{}", terminal_line(at_ms, level, source, ext_id, &text));
        }
        let mut rings = self.rings.lock().unwrap_or_else(|e| e.into_inner());
        let ring = rings.entry(ext_id.to_owned()).or_default();
        ring.bytes += text.len();
        ring.lines.push_back(OutputLine {
            at_ms,
            level: level.to_owned(),
            text,
            source: source.to_owned(),
        });
        while ring.lines.len() > MAX_LINES || ring.bytes > MAX_BYTES {
            match ring.lines.pop_front() {
                Some(old) => ring.bytes -= old.text.len(),
                None => break,
            }
        }
    }

    /// 新しい方から `max_lines` 行を、古い順で返す。
    pub fn tail(&self, ext_id: &str, max_lines: usize) -> Vec<OutputLine> {
        let rings = self.rings.lock().unwrap_or_else(|e| e.into_inner());
        rings.get(ext_id).map_or_else(Vec::new, |ring| {
            let skip = ring.lines.len().saturating_sub(max_lines);
            ring.lines.iter().skip(skip).cloned().collect()
        })
    }

    /// その拡張機能の分を消す（拡張機能の削除のとき）。
    pub fn clear(&self, ext_id: &str) {
        self.rings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(ext_id);
    }
}

/// 更新イベントの扱い。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    /// いま通知する。
    Now,
    /// いまは通知せず、`after_ms` 後に `flush` する（バーストの最初の保留のときだけ返る）。
    Trailing { after_ms: u64 },
    /// いまは通知しない（すでに末尾の通知が予約されている）。
    Skip,
}

#[derive(Default)]
struct Window {
    last: u64,
    pending: bool,
}

/// 更新イベントを、拡張機能ごとに 100 ms にまとめる。最後に通知した時刻で判定する（スレッドは持たない）。
/// 窓の中の書き込みは「保留」にし、窓が閉じたあとに 1 回だけ通知する（trailing）。
#[derive(Default)]
pub struct Coalescer {
    windows: Mutex<HashMap<String, Window>>,
}

impl Coalescer {
    pub fn new() -> Self {
        Self::default()
    }

    /// いま送ってよいか（leading のみ。保留は作らない）。送ってよいときは、その時刻を記録する。
    pub fn admit(&self, ext_id: &str, now_ms: u64) -> bool {
        let mut map = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        match map.get_mut(ext_id) {
            Some(w) if now_ms < w.last.saturating_add(EVENT_INTERVAL_MS) => false,
            Some(w) => {
                w.last = now_ms;
                w.pending = false;
                true
            }
            None => {
                map.insert(
                    ext_id.to_owned(),
                    Window {
                        last: now_ms,
                        pending: false,
                    },
                );
                true
            }
        }
    }

    /// 書き込みのたびに呼ぶ。窓が閉じていれば `Now`。窓の中なら保留にし、最初の 1 回だけ `Trailing`。
    pub fn gate(&self, ext_id: &str, now_ms: u64) -> Gate {
        if self.admit(ext_id, now_ms) {
            return Gate::Now;
        }
        let mut map = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        let Some(w) = map.get_mut(ext_id) else {
            return Gate::Now;
        };
        if w.pending {
            return Gate::Skip;
        }
        w.pending = true;
        let end = w.last.saturating_add(EVENT_INTERVAL_MS);
        Gate::Trailing {
            after_ms: end.saturating_sub(now_ms),
        }
    }

    /// 窓が閉じたとき（予約した時間のあと）に呼ぶ。保留があり、窓が閉じていれば、通知してよい（真）。
    pub fn flush(&self, ext_id: &str, now_ms: u64) -> bool {
        let mut map = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        match map.get_mut(ext_id) {
            Some(w) if w.pending && now_ms >= w.last.saturating_add(EVENT_INTERVAL_MS) => {
                w.pending = false;
                w.last = now_ms;
                true
            }
            _ => false,
        }
    }

    pub fn forget(&self, ext_id: &str) {
        self.windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(ext_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extensions_do_not_mix() {
        let buf = OutputBuffer::new();
        buf.push("a.one", "info", "x");
        buf.push("b.two", "warn", "y");
        let a = buf.tail("a.one", 10);
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].text, "x");
        assert_eq!(a[0].level, "info");
        assert_eq!(buf.tail("b.two", 10)[0].text, "y");
        assert!(buf.tail("c.none", 10).is_empty());
    }

    #[test]
    fn drops_oldest_lines_over_the_line_limit() {
        let buf = OutputBuffer::new();
        for i in 0..(MAX_LINES + 5) {
            buf.push("a.one", "info", &format!("l{i}"));
        }
        let all = buf.tail("a.one", usize::MAX);
        assert_eq!(all.len(), MAX_LINES);
        assert_eq!(all[0].text, "l5");
        assert_eq!(all[MAX_LINES - 1].text, format!("l{}", MAX_LINES + 4));
    }

    #[test]
    fn drops_oldest_lines_over_the_byte_limit() {
        let buf = OutputBuffer::new();
        let line = "x".repeat(MAX_LINE_CHARS);
        for _ in 0..200 {
            buf.push("a.one", "info", &line);
        }
        let all = buf.tail("a.one", usize::MAX);
        let total: usize = all.iter().map(|l| l.text.len()).sum();
        assert!(total <= MAX_BYTES, "total = {total}");
        assert!(all.len() < 200);
        assert!(all.len() >= MAX_BYTES / MAX_LINE_CHARS - 1);
    }

    #[test]
    fn long_lines_are_cut_to_2000_chars() {
        let buf = OutputBuffer::new();
        buf.push("a.one", "info", &"あ".repeat(3000));
        let line = &buf.tail("a.one", 1)[0];
        assert_eq!(line.text.chars().count(), 2000);
    }

    #[test]
    fn tail_returns_the_newest_lines_in_order() {
        let buf = OutputBuffer::new();
        for i in 0..5 {
            buf.push("a.one", "info", &format!("l{i}"));
        }
        let texts: Vec<String> = buf.tail("a.one", 2).into_iter().map(|l| l.text).collect();
        assert_eq!(texts, ["l3", "l4"]);
        assert!(buf.tail("a.one", 0).is_empty());
    }

    #[test]
    fn clear_only_removes_that_extension() {
        let buf = OutputBuffer::new();
        buf.push("a.one", "info", "x");
        buf.push("b.two", "info", "y");
        buf.clear("a.one");
        assert!(buf.tail("a.one", 10).is_empty());
        assert_eq!(buf.tail("b.two", 10).len(), 1);
    }

    #[test]
    fn lines_carry_their_source() {
        let buf = OutputBuffer::new();
        buf.push_at("a.one", 1, "info", "from the extension");
        buf.push_from("a.one", 2, SOURCE_APP, "debug", "activated in 12 ms");
        let all = buf.tail("a.one", 10);
        assert_eq!(all[0].source, SOURCE_EXTENSION);
        assert_eq!(all[1].source, SOURCE_APP);
    }

    #[test]
    fn push_at_records_the_given_time() {
        let buf = OutputBuffer::new();
        buf.push_at("a.one", 1234, "info", "x");
        assert_eq!(buf.tail("a.one", 1)[0].at_ms, 1234);
    }

    #[test]
    fn coalescer_admits_one_event_per_100ms_per_extension() {
        let gate = Coalescer::new();
        assert!(gate.admit("a.one", 1000));
        assert!(!gate.admit("a.one", 1050));
        assert!(!gate.admit("a.one", 1099));
        assert!(gate.admit("a.one", 1100));
        // 別の拡張機能は別に数える
        assert!(gate.admit("b.two", 1050));
        // 消したら、すぐ次を通す
        gate.forget("a.one");
        assert!(gate.admit("a.one", 1101));
    }

    #[test]
    fn trailing_notice_is_scheduled_once_per_burst() {
        let gate = Coalescer::new();
        assert_eq!(gate.gate("a.one", 1000), Gate::Now);
        // 窓の中の最初の書き込みだけが、窓の終わりまでの待ち時間つきで予約する
        assert_eq!(gate.gate("a.one", 1010), Gate::Trailing { after_ms: 90 });
        assert_eq!(gate.gate("a.one", 1050), Gate::Skip);
        assert_eq!(gate.gate("a.one", 1099), Gate::Skip);
    }

    #[test]
    fn flush_notifies_only_when_pending_and_window_closed() {
        let gate = Coalescer::new();
        // 保留が無ければ通知しない
        assert!(!gate.flush("a.one", 5000));
        gate.gate("a.one", 1000);
        assert!(!gate.flush("a.one", 1100), "保留が無い");
        gate.gate("a.one", 1010);
        // 窓がまだ閉じていない
        assert!(!gate.flush("a.one", 1099));
        // 閉じた: 1 回だけ通知し、その時刻から新しい窓
        assert!(gate.flush("a.one", 1100));
        assert!(!gate.flush("a.one", 1200));
        assert_eq!(gate.gate("a.one", 1150), Gate::Trailing { after_ms: 50 });
    }

    #[test]
    fn a_new_burst_after_the_window_notifies_now_and_forget_drops_pending() {
        let gate = Coalescer::new();
        gate.gate("a.one", 1000);
        gate.gate("a.one", 1010);
        gate.forget("a.one");
        assert!(!gate.flush("a.one", 1200));
        assert_eq!(gate.gate("a.one", 1201), Gate::Now);
    }

    #[test]
    fn terminal_line_has_utc_time_level_origin_and_text() {
        // 2026-12-01T07:03:05.285Z
        let line = terminal_line(1_796_108_585_285, "info", "extension", "a.ext", "hi");
        assert_eq!(line, "2026-12-01T07:03:05.285Z info  extension a.ext hi");
        assert_eq!(
            terminal_line(0, "debug", "app", "@app", "x"),
            "1970-01-01T00:00:00.000Z debug app x"
        );
    }

    #[test]
    fn terminal_level_accepts_only_the_four_names() {
        assert!(!set_terminal_level(Some("verbose")));
        assert!(!set_terminal_level(None));
        assert!(set_terminal_level(Some("debug")));
        set_terminal_level(None);
    }
}
