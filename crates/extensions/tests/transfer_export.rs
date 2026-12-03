//! 書き出しのセッション（`ExportStage`）の試験（012 T024）。
//! 確定・失敗・中断で、出力先と一時の場所がどうなるかを確かめる。

#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use support::TempDir;
use unnotator_extensions::transfer::{ExportForm, ExportStage, TransferError};

fn names(dir: &std::path::Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

#[test]
fn file_form_finish_puts_the_single_file_at_the_destination() {
    let t = TempDir::new();
    let dest = t.path().join("report.json");
    let mut s = ExportStage::begin(&dest, ExportForm::File, "e1").unwrap();
    s.write_file("report.json", b"{}").unwrap();
    assert_eq!((s.files(), s.bytes()), (1, 2));
    s.commit(false).unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), b"{}");
    assert_eq!(names(t.path()), vec!["report.json"]);
}

#[test]
fn file_form_mismatch_codes_and_nothing_remains() {
    let t = TempDir::new();
    let dest = t.path().join("report.json");
    let mut s = ExportStage::begin(&dest, ExportForm::File, "e2").unwrap();
    for rel in [
        "other.json",
        "d/report.json",
        "REPORT.JSON",
        "../report.json",
    ] {
        let e = s.write_file(rel, b"x").unwrap_err();
        assert_eq!(e.code(), "file_form_name_mismatch", "{rel}");
    }
    assert_eq!((s.files(), s.bytes()), (0, 0));
    // 何も書かれていなければ確定できない。一時の場所も残らない
    assert!(matches!(
        s.commit(false),
        Err(TransferError::NothingWritten)
    ));
    assert!(names(t.path()).is_empty());
}

#[test]
fn a_failed_finish_leaves_the_destination_and_no_partial() {
    let t = TempDir::new();
    // 既存のファイルがあり、置き換えを許していない
    let dest = t.path().join("a.txt");
    std::fs::write(&dest, b"old").unwrap();
    let mut s = ExportStage::begin(&dest, ExportForm::File, "e3").unwrap();
    s.write_file("a.txt", b"new").unwrap();
    assert_eq!(s.commit(false).unwrap_err().code(), "exists");
    assert_eq!(std::fs::read(&dest).unwrap(), b"old");
    assert_eq!(names(t.path()), vec!["a.txt"]);

    // 出力先が（置き換えを許しても動かせない）フォルダのとき
    let dir_dest = t.path().join("d");
    std::fs::create_dir(&dir_dest).unwrap();
    std::fs::write(dir_dest.join("keep"), b"k").unwrap();
    let mut s = ExportStage::begin(&dir_dest, ExportForm::File, "e4").unwrap();
    s.write_file("d", b"x").unwrap();
    assert!(s.commit(true).is_err());
    assert!(dir_dest.join("keep").exists());
    assert_eq!(names(t.path()), vec!["a.txt", "d"]);
}

#[test]
fn a_failed_folder_finish_leaves_the_destination_and_no_partial() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    std::fs::create_dir(&dest).unwrap();
    std::fs::write(dest.join("old"), b"o").unwrap();
    let mut s = ExportStage::begin(&dest, ExportForm::Folder, "e5").unwrap();
    s.write_file("n", b"n").unwrap();
    assert_eq!(s.commit(false).unwrap_err().code(), "exists");
    assert_eq!(names(&dest), vec!["old"]);
    assert_eq!(names(t.path()), vec!["out"]);
}

#[test]
fn abort_after_partial_writes_removes_everything() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    let mut s = ExportStage::begin(&dest, ExportForm::Folder, "e6").unwrap();
    s.write_file("a/b/c.txt", b"1").unwrap();
    s.write_file("d.txt", b"2").unwrap();
    // 検査で拒否された書き込みのあとに中止しても、残らない
    assert!(s.write_file("../evil", b"x").is_err());
    s.abort();
    assert!(names(t.path()).is_empty());

    let dest = t.path().join("one.txt");
    let mut s = ExportStage::begin(&dest, ExportForm::File, "e7").unwrap();
    s.write_file("one.txt", b"1").unwrap();
    s.abort();
    assert!(names(t.path()).is_empty());
}

#[test]
fn bytes_limit_is_total_and_failed_writes_are_not_counted() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    let mut s = ExportStage::begin(&dest, ExportForm::Folder, "e8").unwrap();
    s.set_limits_for_test(10, 100);
    s.write_file("a", b"123456").unwrap();
    let e = s.write_file("b", b"12345").unwrap_err();
    assert_eq!(e.code(), "limit_exceeded");
    assert_eq!((s.files(), s.bytes()), (1, 6));
    assert!(!dest.join("b").exists() && !t.path().join("out.unno-partial-e8/b").exists());
    // ちょうど上限は通る
    s.write_file("b", b"1234").unwrap();
    assert_eq!(s.bytes(), 10);
}

#[test]
fn files_limit_counts_distinct_files_only() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    let mut s = ExportStage::begin(&dest, ExportForm::Folder, "e9").unwrap();
    s.set_limits_for_test(1 << 20, 2);
    s.write_file("a", b"1").unwrap();
    s.write_file("a", b"2").unwrap(); // 同じファイルへの書き直しは数えない
    s.write_file("d/b", b"1").unwrap();
    assert_eq!(s.files(), 2);
    assert_eq!(
        s.write_file("c", b"1").unwrap_err().code(),
        "limit_exceeded"
    );
    assert!(!t.path().join("out.unno-partial-e9/c").exists());
}
