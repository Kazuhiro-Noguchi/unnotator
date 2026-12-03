//! 書き出しのキャンセル（012 T057）。大きな書き込みの途中で中止しても、一時の場所が残らず、
//! 中止のあとの書き込みは拒否される。
//!
//! 実際のセッションの置き場（`TransferState`）は `src-tauri` にあるので、ここでは同じ形（`Mutex<Option<ExportStage>>`）
//! の置き場を作り、別のスレッドから中止する。置き場から取り出して捨てる（= `Drop`）のが、`export_abort` の中身。

#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use support::TempDir;
use unnotator_extensions::transfer::{ExportForm, ExportStage, MAX_WRITE_BYTES, TransferError};

type Slot = Arc<Mutex<Option<ExportStage>>>;

fn names(dir: &std::path::Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

/// `export_write_file` の写し: 置き場が空なら `not_open`（ここでは `None`）。
fn write(slot: &Slot, rel: &str, bytes: &[u8]) -> Option<Result<(), TransferError>> {
    let mut guard = slot.lock().unwrap();
    guard.as_mut().map(|stage| stage.write_file(rel, bytes))
}

/// `export_abort` の写し。
fn abort(slot: &Slot) {
    slot.lock().unwrap().take();
}

#[test]
fn abort_in_the_middle_of_big_writes_leaves_no_partial_and_rejects_later_writes() {
    for form in [ExportForm::Folder, ExportForm::File] {
        let t = TempDir::new();
        let dest = t.path().join("out");
        let stage = ExportStage::begin(&dest, form, "c1").unwrap();
        let slot: Slot = Arc::new(Mutex::new(Some(stage)));
        let started = Arc::new(AtomicBool::new(false));

        let writer = {
            let slot = Arc::clone(&slot);
            let started = Arc::clone(&started);
            thread::spawn(move || {
                // 大きな書き込みを続ける（上限の 64 MiB 未満を何度も）
                let chunk = vec![7u8; (MAX_WRITE_BYTES / 8) as usize];
                let mut accepted = 0u32;
                let mut rejected_after = 0u32;
                for i in 0u32.. {
                    let rel = if form == ExportForm::File {
                        "out".to_owned()
                    } else {
                        format!("big/{i}.bin")
                    };
                    match write(&slot, &rel, &chunk) {
                        Some(Ok(())) => {
                            accepted += 1;
                            started.store(true, Ordering::SeqCst);
                        }
                        Some(Err(_)) => {}
                        None => {
                            rejected_after += 1;
                            break;
                        }
                    }
                }
                (accepted, rejected_after)
            })
        };

        // 1 回以上書けてから、途中で中止する
        while !started.load(Ordering::SeqCst) {
            thread::yield_now();
        }
        abort(&slot);

        let (accepted, rejected_after) = writer.join().unwrap();
        assert!(accepted >= 1, "中止の前に書けている");
        assert_eq!(rejected_after, 1, "中止のあとの書き込みは拒否される");
        // 一時の場所は残らず、出力先も作られない
        assert!(names(t.path()).is_empty(), "{:?}", names(t.path()));
        assert!(write(&slot, "x", b"late").is_none());
        assert!(names(t.path()).is_empty());
    }
}

#[test]
fn a_write_after_abort_is_rejected_and_creates_nothing() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    let stage = ExportStage::begin(&dest, ExportForm::Folder, "c2").unwrap();
    let slot: Slot = Arc::new(Mutex::new(Some(stage)));
    assert!(write(&slot, "a.bin", &vec![1u8; 1 << 20]).unwrap().is_ok());
    abort(&slot);
    // 置き場が空 = `not_open`。何も作られない
    assert!(write(&slot, "b.bin", b"late").is_none());
    assert!(names(t.path()).is_empty());
    // 二重の中止は何も起こさない
    abort(&slot);
    assert!(names(t.path()).is_empty());
}

#[test]
fn a_dropped_stage_after_a_large_write_removes_the_temporary_place() {
    let t = TempDir::new();
    let dest = t.path().join("one.bin");
    let mut stage = ExportStage::begin(&dest, ExportForm::File, "c3").unwrap();
    stage
        .write_file("one.bin", &vec![9u8; (MAX_WRITE_BYTES - 1) as usize])
        .unwrap();
    assert_eq!(names(t.path()), vec!["one.bin.unno-partial-c3"]);
    stage.abort();
    assert!(names(t.path()).is_empty());
}
