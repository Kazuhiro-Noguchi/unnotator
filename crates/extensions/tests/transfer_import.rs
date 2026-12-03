//! 取り込みのセッション（`ImportSession`）の試験（012 T036）。
//! 入力の一覧・読み込み・範囲外の拒否・上限を確かめる。
#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use support::TempDir;
use unnotator_extensions::transfer::{
    ImportForm, ImportSession, MAX_IMPORT_ENTRIES, MAX_READ_BYTES, TransferError,
};

fn write(root: &std::path::Path, rel: &str, bytes: &[u8]) {
    let path = root.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

#[test]
fn file_form_lists_only_itself_and_reads_it() {
    let t = TempDir::new();
    write(t.path(), "in.json", b"{\"a\":1}");
    write(t.path(), "other.json", b"x");
    let mut s = ImportSession::open(&t.path().join("in.json"), ImportForm::File).unwrap();
    assert_eq!(s.entries(), ["in.json"]);
    // 省略時は入力そのもの。名前を指定してもよいが、自身だけ
    assert_eq!(s.read_file(None).unwrap(), b"{\"a\":1}");
    assert_eq!(s.read_file(Some("in.json")).unwrap(), b"{\"a\":1}");
    for rel in ["other.json", "../other.json", "in.json/x", "IN.JSON"] {
        assert!(s.read_file(Some(rel)).is_err(), "{rel}");
    }
    assert_eq!(
        s.read_file(Some("other.json")).unwrap_err().code(),
        "file_form_name_mismatch"
    );
}

#[test]
fn file_form_rejects_a_folder_and_folder_form_rejects_a_file() {
    let t = TempDir::new();
    write(t.path(), "d/a.txt", b"a");
    assert!(ImportSession::open(&t.path().join("d"), ImportForm::File).is_err());
    assert!(ImportSession::open(&t.path().join("d/a.txt"), ImportForm::Folder).is_err());
    assert!(ImportSession::open(&t.path().join("missing"), ImportForm::Folder).is_err());
}

#[test]
fn folder_form_lists_relative_paths_recursively_and_reads_them() {
    let t = TempDir::new();
    write(t.path(), "in/b.txt", b"b");
    write(t.path(), "in/sub/a.txt", b"aa");
    write(t.path(), "in/sub/deep/c.txt", b"ccc");
    std::fs::create_dir_all(t.path().join("in/empty")).unwrap();
    write(t.path(), "outside.txt", b"no");
    let mut s = ImportSession::open(&t.path().join("in"), ImportForm::Folder).unwrap();
    assert_eq!(s.entries(), ["b.txt", "sub/a.txt", "sub/deep/c.txt"]);
    assert_eq!(s.read_file(Some("sub/a.txt")).unwrap(), b"aa");
    assert_eq!(s.read_file(Some("sub\\deep\\c.txt")).unwrap(), b"ccc");
    // フォルダ形式は、相対パスが必要
    assert!(s.read_file(None).is_err());
    // 存在しないものは入出力エラー
    assert_eq!(s.read_file(Some("none.txt")).unwrap_err().code(), "io");
}

#[test]
fn reads_outside_the_root_are_rejected_with_reason_codes() {
    let t = TempDir::new();
    write(t.path(), "in/a.txt", b"a");
    write(t.path(), "secret.txt", b"secret");
    let mut s = ImportSession::open(&t.path().join("in"), ImportForm::Folder).unwrap();
    let abs = t.path().join("secret.txt");
    for (rel, code) in [
        ("../secret.txt", "parent_traversal"),
        ("sub/../../secret.txt", "parent_traversal"),
        ("/etc/passwd", "absolute"),
        ("C:\\Windows\\win.ini", "drive_or_unc"),
        ("\\\\host\\share\\f", "drive_or_unc"),
        ("a.txt:stream", "stream_marker"),
        ("CON", "reserved_name"),
        ("", "empty_component"),
        ("a//b", "empty_component"),
    ] {
        assert_eq!(s.read_file(Some(rel)).unwrap_err().code(), code, "{rel}");
    }
    assert!(s.read_file(Some(abs.to_str().unwrap())).is_err());
}

#[cfg(unix)]
#[test]
fn symlinks_are_neither_listed_nor_followed() {
    let t = TempDir::new();
    write(t.path(), "in/a.txt", b"a");
    write(t.path(), "secret.txt", b"secret");
    std::os::unix::fs::symlink(t.path().join("secret.txt"), t.path().join("in/link.txt")).unwrap();
    std::os::unix::fs::symlink(t.path(), t.path().join("in/dirlink")).unwrap();
    let mut s = ImportSession::open(&t.path().join("in"), ImportForm::Folder).unwrap();
    assert_eq!(s.entries(), ["a.txt"]);
    assert_eq!(
        s.read_file(Some("link.txt")).unwrap_err().code(),
        "symlink_escape"
    );
    assert_eq!(
        s.read_file(Some("dirlink/secret.txt")).unwrap_err().code(),
        "symlink_escape"
    );
}

#[test]
fn one_read_is_limited_to_256_mib() {
    let t = TempDir::new();
    write(t.path(), "in/ok.bin", b"ok");
    // 読み込む前に大きさで断る（メモリに載せない）
    let big = std::fs::File::create(t.path().join("in/big.bin")).unwrap();
    big.set_len(MAX_READ_BYTES + 1).unwrap();
    drop(big);
    let mut s = ImportSession::open(&t.path().join("in"), ImportForm::Folder).unwrap();
    assert!(matches!(
        s.read_file(Some("big.bin")).unwrap_err(),
        TransferError::LimitExceeded(_)
    ));
    assert_eq!(
        s.read_file(Some("big.bin")).unwrap_err().code(),
        "limit_exceeded"
    );
    // 失敗した読み込みは数えない。続けて読める
    assert_eq!(s.read_file(Some("ok.bin")).unwrap(), b"ok");
    assert_eq!(s.bytes(), 2);
}

#[test]
fn total_read_is_limited_and_failed_reads_are_not_counted() {
    let t = TempDir::new();
    write(t.path(), "in/a", b"123456");
    write(t.path(), "in/b", b"12345");
    let mut s = ImportSession::open(&t.path().join("in"), ImportForm::Folder).unwrap();
    s.set_limits_for_test(10);
    assert_eq!(s.read_file(Some("a")).unwrap().len(), 6);
    assert_eq!(s.read_file(Some("b")).unwrap_err().code(), "limit_exceeded");
    assert_eq!(s.bytes(), 6);
    // 4 バイトまでなら、まだ入る
    write(t.path(), "in/c", b"1234");
    assert_eq!(s.read_file(Some("c")).unwrap().len(), 4);
    assert_eq!(s.bytes(), 10);
}

#[test]
fn more_than_the_entry_limit_fails_instead_of_truncating() {
    let t = TempDir::new();
    for i in 0..5 {
        write(t.path(), &format!("in/{i}.txt"), b"x");
    }
    assert_eq!(MAX_IMPORT_ENTRIES, 100_000);
    let s = ImportSession::open_with_limits(&t.path().join("in"), ImportForm::Folder, 5).unwrap();
    assert_eq!(s.entries().len(), 5);
    let err =
        ImportSession::open_with_limits(&t.path().join("in"), ImportForm::Folder, 4).unwrap_err();
    assert_eq!(err.code(), "limit_exceeded");
}

#[cfg(unix)]
#[test]
fn names_that_cannot_be_read_are_not_listed() {
    let t = TempDir::new();
    write(t.path(), "in/ok.txt", b"1");
    write(t.path(), "in/CON.txt", b"2");
    write(t.path(), "in/trail.", b"3");
    let s = ImportSession::open(&t.path().join("in"), ImportForm::Folder).unwrap();
    assert_eq!(s.entries(), ["ok.txt"]);
}
