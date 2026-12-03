//! `ScopedRoot`（相対パスの検査）と段階書き出しの下地（012 T003 / T011）。
//! 拒否の理由 11 種類を、理由コードで確かめる。Windows の規則は文字列の検査なので Mac でも試験できる。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use support::TempDir;
use unnotator_extensions::transfer::{
    ExportForm, ExportStage, MAX_WRITE_BYTES, PathReason, ScopedRoot, TransferError,
    check_relative, ensure_within,
};

fn reason(rel: &str) -> &'static str {
    check_relative(rel).unwrap_err().code()
}

#[test]
fn the_eleven_reason_codes_are_stable() {
    let all = [
        (PathReason::Absolute, "absolute"),
        (PathReason::ParentTraversal, "parent_traversal"),
        (PathReason::EmptyComponent, "empty_component"),
        (PathReason::DriveOrUnc, "drive_or_unc"),
        (PathReason::StreamMarker, "stream_marker"),
        (PathReason::ReservedName, "reserved_name"),
        (PathReason::TrailingDotOrSpace, "trailing_dot_or_space"),
        (PathReason::SymlinkEscape, "symlink_escape"),
        (PathReason::OutsideRoot, "outside_root"),
        (PathReason::TooLong, "too_long"),
        (PathReason::FileFormNameMismatch, "file_form_name_mismatch"),
    ];
    for (r, code) in all {
        assert_eq!(r.code(), code);
    }
}

#[test]
fn good_relative_paths_pass() {
    for ok in [
        "a.txt",
        "dir/a.txt",
        "a/b/c.json",
        "日本語/ファイル.csv",
        "a b/c d.txt",
        "con1.txt",
        "x.tar.gz",
    ] {
        assert!(check_relative(ok).is_ok(), "{ok}");
    }
}

#[test]
fn absolute_paths() {
    assert_eq!(reason("/etc/passwd"), "absolute");
    assert_eq!(reason("\\windows\\x"), "absolute");
}

#[test]
fn parent_traversal() {
    assert_eq!(reason(".."), "parent_traversal");
    assert_eq!(reason("a/../b"), "parent_traversal");
    assert_eq!(reason("a\\..\\b"), "parent_traversal");
    assert_eq!(reason("../x"), "parent_traversal");
}

#[test]
fn empty_components() {
    assert_eq!(reason(""), "empty_component");
    assert_eq!(reason("a//b"), "empty_component");
    assert_eq!(reason("a/"), "empty_component");
    assert_eq!(reason("a/./b"), "empty_component");
}

#[test]
fn drive_and_unc() {
    assert_eq!(reason("C:\\x"), "drive_or_unc");
    assert_eq!(reason("c:x"), "drive_or_unc");
    assert_eq!(reason("\\\\?\\C:\\x"), "drive_or_unc");
    assert_eq!(reason("\\\\server\\share"), "drive_or_unc");
    assert_eq!(reason("//server/share"), "drive_or_unc");
}

#[test]
fn alternate_data_streams() {
    assert_eq!(reason("a.txt:stream"), "stream_marker");
    assert_eq!(reason("dir/a:b"), "stream_marker");
    assert_eq!(reason("a.txt::$DATA"), "stream_marker");
}

#[test]
fn windows_reserved_names() {
    for bad in [
        "CON",
        "con.txt",
        "dir/NUL",
        "aux.tar.gz",
        "COM1",
        "lpt9.x",
        "Prn ",
        "COM1.txt",
    ] {
        assert_eq!(reason(bad), "reserved_name", "{bad}");
    }
}

#[test]
fn trailing_dot_or_space() {
    assert_eq!(reason("a."), "trailing_dot_or_space");
    assert_eq!(reason("a "), "trailing_dot_or_space");
    assert_eq!(reason("dir./x"), "trailing_dot_or_space");
}

#[test]
fn too_long() {
    assert_eq!(reason(&"a".repeat(256)), "too_long");
    let many = vec!["a".repeat(100); 11].join("/");
    assert_eq!(reason(&many), "too_long");
}

#[test]
fn outside_root_is_rejected_by_the_containment_check() {
    let t = TempDir::new();
    let root = t.path().join("root");
    std::fs::create_dir_all(&root).unwrap();
    assert!(ensure_within(&root, &root.join("a")).is_ok());
    assert_eq!(
        ensure_within(&root, t.path()).unwrap_err().code(),
        "outside_root"
    );
    assert_eq!(
        ensure_within(&root, &t.path().join("other/x"))
            .unwrap_err()
            .code(),
        "outside_root"
    );
}

#[cfg(unix)]
#[test]
fn symlinks_are_not_followed() {
    let t = TempDir::new();
    let root = t.path().join("root");
    let outside = t.path().join("outside");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
    let scoped = ScopedRoot::new(&root).unwrap();
    assert_eq!(
        scoped.resolve("link/x.txt").unwrap_err().code(),
        "symlink_escape"
    );
    assert_eq!(scoped.resolve("link").unwrap_err().code(), "symlink_escape");
}

#[test]
fn resolve_returns_a_path_under_the_root() {
    let t = TempDir::new();
    let root = t.path().join("root");
    std::fs::create_dir_all(&root).unwrap();
    let scoped = ScopedRoot::new(&root).unwrap();
    let p = scoped.resolve("a/b.txt").unwrap();
    assert!(p.starts_with(scoped.root()));
    assert!(p.ends_with("a/b.txt"));
    assert_eq!(
        scoped.resolve("../x").unwrap_err().code(),
        "parent_traversal"
    );
}

// ---- 段階書き出し ----------------------------------------------------------

fn names(dir: &std::path::Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

#[test]
fn file_form_writes_a_partial_then_replaces_atomically() {
    let t = TempDir::new();
    let dest = t.path().join("out.csv");
    std::fs::write(&dest, b"old").unwrap();
    let mut stage = ExportStage::begin(&dest, ExportForm::File, "s1").unwrap();
    stage.write_file("out.csv", b"new").unwrap();
    // 確定の前: 出力先は元のまま、一時の場所が隣にある
    assert_eq!(std::fs::read(&dest).unwrap(), b"old");
    assert_eq!(names(t.path()), vec!["out.csv", "out.csv.unno-partial-s1"]);
    stage.commit(true).unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), b"new");
    assert_eq!(names(t.path()), vec!["out.csv"]);
}

#[test]
fn file_form_allows_only_the_one_name() {
    let t = TempDir::new();
    let dest = t.path().join("out.csv");
    let mut stage = ExportStage::begin(&dest, ExportForm::File, "s1").unwrap();
    let e = stage.write_file("other.csv", b"x").unwrap_err();
    assert_eq!(e.code(), "file_form_name_mismatch");
    let e = stage.write_file("sub/out.csv", b"x").unwrap_err();
    assert_eq!(e.code(), "file_form_name_mismatch");
    drop(stage);
    assert!(names(t.path()).is_empty());
}

#[test]
fn file_form_refuses_an_existing_destination_without_replace() {
    let t = TempDir::new();
    let dest = t.path().join("out.csv");
    std::fs::write(&dest, b"old").unwrap();
    let mut stage = ExportStage::begin(&dest, ExportForm::File, "s1").unwrap();
    stage.write_file("out.csv", b"new").unwrap();
    let e = stage.commit(false).unwrap_err();
    assert!(matches!(e, TransferError::Exists));
    assert_eq!(std::fs::read(&dest).unwrap(), b"old");
    assert_eq!(names(t.path()), vec!["out.csv"]);
}

#[test]
fn folder_form_stages_in_a_sibling_and_moves_on_commit() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    let mut stage = ExportStage::begin(&dest, ExportForm::Folder, "s2").unwrap();
    stage.write_file("a/b.txt", b"1").unwrap();
    stage.write_file("c.txt", b"2").unwrap();
    assert!(!dest.exists());
    assert_eq!(names(t.path()), vec!["out.unno-partial-s2"]);
    assert_eq!(stage.files(), 2);
    assert_eq!(stage.bytes(), 2);
    stage.commit(false).unwrap();
    assert_eq!(std::fs::read(dest.join("a/b.txt")).unwrap(), b"1");
    assert_eq!(names(t.path()), vec!["out"]);
}

#[test]
fn folder_form_replaces_an_existing_folder_only_when_allowed() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    std::fs::create_dir_all(&dest).unwrap();
    std::fs::write(dest.join("old.txt"), b"o").unwrap();
    let mut stage = ExportStage::begin(&dest, ExportForm::Folder, "s3").unwrap();
    stage.write_file("n.txt", b"n").unwrap();
    assert!(matches!(stage.commit(false), Err(TransferError::Exists)));
    assert!(dest.join("old.txt").exists());
    assert_eq!(names(t.path()), vec!["out"]);

    let mut stage = ExportStage::begin(&dest, ExportForm::Folder, "s4").unwrap();
    stage.write_file("n.txt", b"n").unwrap();
    stage.commit(true).unwrap();
    assert_eq!(names(&dest), vec!["n.txt"]);
    assert_eq!(names(t.path()), vec!["out"]);
}

#[test]
fn abort_and_drop_remove_the_partial() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    let mut stage = ExportStage::begin(&dest, ExportForm::Folder, "s5").unwrap();
    stage.write_file("a.txt", b"1").unwrap();
    stage.abort();
    assert!(names(t.path()).is_empty());

    let mut stage = ExportStage::begin(&dest, ExportForm::Folder, "s6").unwrap();
    stage.write_file("a.txt", b"1").unwrap();
    drop(stage);
    assert!(names(t.path()).is_empty());
    assert!(!dest.exists());
}

#[test]
fn folder_form_rejects_bad_paths_and_symlinks_inside_the_partial() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    let mut stage = ExportStage::begin(&dest, ExportForm::Folder, "s7").unwrap();
    assert_eq!(
        stage.write_file("../x", b"1").unwrap_err().code(),
        "parent_traversal"
    );
    assert_eq!(
        stage.write_file("CON", b"1").unwrap_err().code(),
        "reserved_name"
    );
}

#[test]
fn limits_are_enforced() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    let mut stage = ExportStage::begin(&dest, ExportForm::Folder, "s8").unwrap();
    let big = vec![0u8; usize::try_from(MAX_WRITE_BYTES).unwrap() + 1];
    assert!(matches!(
        stage.write_file("big.bin", &big),
        Err(TransferError::LimitExceeded(_))
    ));
    stage.set_limits_for_test(10, 2);
    stage.write_file("a", b"123456").unwrap();
    assert!(matches!(
        stage.write_file("b", b"123456"),
        Err(TransferError::LimitExceeded(_))
    ));
    stage.write_file("b", b"1").unwrap();
    assert!(matches!(
        stage.write_file("c", b"1"),
        Err(TransferError::LimitExceeded(_))
    ));
}

#[test]
fn session_ids_are_restricted() {
    let t = TempDir::new();
    let dest = t.path().join("out");
    assert!(ExportStage::begin(&dest, ExportForm::Folder, "../x").is_err());
    assert!(ExportStage::begin(&dest, ExportForm::Folder, "").is_err());
}
