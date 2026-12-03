//! 拡張機能ごとのログの試験。T012（先に書く）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::sync::Arc;

use unnotator_core::clock::ManualClock;
use unnotator_worker::limits::{LOG_FILE_BYTES, LOG_KEEP, LOG_LINE_BYTES};
use unnotator_worker::log::{LogSource, WorkerLog};
use unnotator_worker::message::LogLevel;

fn temp() -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "unno-log-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn log_at(path: &std::path::Path, file_bytes: u64, keep: usize) -> WorkerLog {
    // 2026-11-29T16:04:22.123Z
    let clock = Arc::new(ManualClock::new(1_795_968_262_123));
    WorkerLog::with_limits(path.to_path_buf(), file_bytes, keep, clock).unwrap()
}

#[test]
fn appends_lines_with_time_source_and_level() {
    let dir = temp();
    let log = log_at(&dir.join("ext.log"), LOG_FILE_BYTES, LOG_KEEP);
    log.append(LogSource::Stderr, None, "boom");
    log.append(LogSource::Log, Some(LogLevel::Warn), "careful");
    log.append(LogSource::Uv, None, "Resolved 1 package");
    let text = fs::read_to_string(dir.join("ext.log")).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[0], "2026-11-29T16:04:22.123Z stderr boom");
    assert_eq!(lines[1], "2026-11-29T16:04:22.123Z log warn careful");
    assert_eq!(lines[2], "2026-11-29T16:04:22.123Z uv Resolved 1 package");
}

#[test]
fn creates_the_parent_directory() {
    let dir = temp();
    let path = dir.join("python").join("logs").join("ext.log");
    let log = log_at(&path, LOG_FILE_BYTES, LOG_KEEP);
    log.append(LogSource::Stderr, None, "x");
    assert!(path.exists());
}

#[test]
fn splits_multi_line_text_into_lines() {
    let dir = temp();
    let log = log_at(&dir.join("ext.log"), LOG_FILE_BYTES, LOG_KEEP);
    log.append(LogSource::Stderr, None, "a\nb\r\nc");
    let text = fs::read_to_string(dir.join("ext.log")).unwrap();
    assert_eq!(text.lines().count(), 3);
    assert!(text.lines().all(|l| l.contains(" stderr ")));
}

#[test]
fn cuts_long_lines_on_a_char_boundary() {
    let dir = temp();
    let log = log_at(&dir.join("ext.log"), LOG_FILE_BYTES, LOG_KEEP);
    // 3 バイトの文字を、上限をまたぐ長さで並べる
    let long = "あ".repeat(LOG_LINE_BYTES);
    log.append(LogSource::Stderr, None, &long);
    let text = fs::read_to_string(dir.join("ext.log")).unwrap(); // UTF-8 として読める
    let line = text.lines().next().unwrap();
    let body = line.strip_prefix("2026-11-29T16:04:22.123Z stderr ").unwrap();
    assert!(body.contains("…(truncated)"));
    let kept = body.trim_end_matches("…(truncated)");
    assert!(kept.len() <= LOG_LINE_BYTES, "本文は上限以内: {}", kept.len());
    assert!(kept.len() > LOG_LINE_BYTES - 3);
}

#[test]
fn rotates_and_keeps_a_fixed_number_of_generations() {
    let dir = temp();
    let path = dir.join("ext.log");
    let log = log_at(&path, 300, 2);
    for i in 0..60 {
        log.append(LogSource::Stderr, None, &format!("line number {i:03}"));
    }
    assert!(path.exists());
    assert!(dir.join("ext.log.1").exists());
    assert!(dir.join("ext.log.2").exists());
    assert!(!dir.join("ext.log.3").exists(), "残すのは 2 世代まで");
    // 現在のファイルは、上限（に 1 行分を足した大きさ）を超えない
    assert!(fs::metadata(&path).unwrap().len() <= 300 + 80);
    // 最後の行は現在のファイルにある
    assert!(fs::read_to_string(&path).unwrap().contains("line number 059"));
}

#[test]
fn tail_returns_the_newest_bytes_across_a_rotation() {
    let dir = temp();
    let path = dir.join("ext.log");
    let log = log_at(&path, 300, 2);
    for i in 0..30 {
        log.append(LogSource::Stderr, None, &format!("line number {i:03}"));
    }
    let tail = log.tail(1000).unwrap();
    assert!(tail.contains("line number 029"));
    assert!(tail.len() <= 1000);
    // 現在のファイルより長く求めたら、回転した古い方も入る
    let current = fs::metadata(&path).unwrap().len() as usize;
    assert!(tail.len() > current, "回転した世代も読む");
    // 短く求めたら、末尾だけ
    let small = log.tail(60).unwrap();
    assert!(small.len() <= 60 && small.contains("029"));
}

#[test]
fn continues_an_existing_file() {
    let dir = temp();
    let path = dir.join("ext.log");
    log_at(&path, LOG_FILE_BYTES, LOG_KEEP).append(LogSource::Stderr, None, "first");
    log_at(&path, LOG_FILE_BYTES, LOG_KEEP).append(LogSource::Stderr, None, "second");
    let text = fs::read_to_string(&path).unwrap();
    assert_eq!(text.lines().count(), 2);
}

#[test]
fn concurrent_appends_do_not_interleave_within_a_line() {
    let dir = temp();
    let log = Arc::new(log_at(&dir.join("ext.log"), LOG_FILE_BYTES, LOG_KEEP));
    let threads: Vec<_> = (0..8)
        .map(|t| {
            let log = Arc::clone(&log);
            std::thread::spawn(move || {
                for i in 0..50 {
                    log.append(LogSource::Stderr, None, &format!("t{t}-{i}-{}", "x".repeat(40)));
                }
            })
        })
        .collect();
    for t in threads {
        t.join().unwrap();
    }
    let text = fs::read_to_string(dir.join("ext.log")).unwrap();
    assert_eq!(text.lines().count(), 400);
    for line in text.lines() {
        assert!(line.ends_with(&"x".repeat(40)), "行が壊れていない: {line}");
    }
}

#[test]
fn tail_file_reads_the_files_without_a_log_instance_across_one_rotation() {
    let dir = temp();
    let path = dir.join("ext.log");
    let log = log_at(&path, 300, 2);
    for i in 0..30 {
        log.append(LogSource::Stderr, None, &format!("line number {i:03}"));
    }
    let tail = unnotator_worker::log::tail_file(&path, 1000).unwrap();
    assert!(tail.contains("line number 029") && tail.len() <= 1000);
    assert_eq!(tail, log.tail(1000).unwrap(), "インスタンスの tail と同じ");
    // ファイルが無ければ、空
    assert_eq!(unnotator_worker::log::tail_file(&dir.join("none.log"), 100).unwrap(), "");
}
