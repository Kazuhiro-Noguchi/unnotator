//! 「アセットの追加」の書き込み（012 に統合した 016）。取り込み先のフォルダの下に、ファイルを安全に足す。
//! - パスはデータとしてだけ扱う（シェルを通らない。文字は、そのままのファイル名になる）。
//! - 同じ場所の違う中身は、黙って差し替えない（既定は連番。選べば、スキップか上書き）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::fs;

use support::TempDir;
use unnotator_extensions::asset_add::{
    AddOutcome, AssetAdder, Classification, ConflictPolicy, check_asset_relative,
};
use unnotator_extensions::transfer::{PathReason, TransferError};

fn adder(t: &TempDir, policy: ConflictPolicy) -> AssetAdder {
    let root = t.path().join("dest");
    fs::create_dir_all(&root).unwrap();
    AssetAdder::new(&root, policy).unwrap()
}

fn names(dir: &std::path::Path) -> Vec<String> {
    let mut out: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    out.sort();
    out
}

// ---- パス（コマンドインジェクション・脱出の防止）----

#[test]
fn good_relative_paths_pass() {
    for ok in [
        "a.png",
        "frames/0001.png",
        "日本語/画像 1.png",
        "a b/c-d_e.png",
        "a;b.png",
        "$(x).png",
        "`x`.png",
        "a&b.png",
        "-leading-dash.png",
    ] {
        check_asset_relative(ok).unwrap_or_else(|e| panic!("{ok}: {e:?}"));
    }
}

#[test]
fn escapes_and_special_paths_are_rejected_with_a_reason() {
    let cases: &[(&str, PathReason)] = &[
        ("", PathReason::EmptyComponent),
        ("../x.png", PathReason::ParentTraversal),
        ("a/../../x.png", PathReason::ParentTraversal),
        ("/abs/x.png", PathReason::Absolute),
        ("C:\\x.png", PathReason::DriveOrUnc),
        ("\\\\server\\share\\x.png", PathReason::DriveOrUnc),
        ("a.png:stream", PathReason::StreamMarker),
        ("CON.png", PathReason::ReservedName),
        ("x.png.", PathReason::TrailingDotOrSpace),
        ("x.png ", PathReason::TrailingDotOrSpace),
        (".unnotator/x.png", PathReason::ReservedDir),
        ("a/.UNNOTATOR/x.png", PathReason::ReservedDir),
    ];
    for (rel, want) in cases {
        let got = check_asset_relative(rel).unwrap_err();
        assert_eq!(got, *want, "{rel:?}");
    }
}

#[test]
fn control_characters_and_windows_invalid_characters_are_rejected() {
    for bad in [
        "a\0b.png",
        "a\nb.png",
        "a\rb.png",
        "a\tb.png",
        "a\x1bb.png",
        "a\x7fb.png",
    ] {
        assert_eq!(
            check_asset_relative(bad).unwrap_err(),
            PathReason::ControlChar,
            "{bad:?}"
        );
    }
    for bad in [
        "a<b.png", "a>b.png", "a\"b.png", "a|b.png", "a?b.png", "a*b.png",
    ] {
        assert_eq!(
            check_asset_relative(bad).unwrap_err(),
            PathReason::InvalidChar,
            "{bad:?}"
        );
    }
}

#[test]
fn the_new_reason_codes_are_stable() {
    assert_eq!(PathReason::ControlChar.code(), "control_char");
    assert_eq!(PathReason::InvalidChar.code(), "invalid_char");
    assert_eq!(PathReason::ReservedDir.code(), "reserved_dir");
}

#[test]
fn shell_metacharacters_become_a_literal_file_name_and_nothing_runs() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    for rel in [
        "a;touch pwned.png",
        "$(touch pwned2).png",
        "`touch pwned3`.png",
        "a&b.png",
        "x && y.png",
    ] {
        let out = a.write(rel, b"data").unwrap();
        assert_eq!(out, AddOutcome::Added(rel.to_owned()));
    }
    let dest = t.path().join("dest");
    let got = names(&dest);
    assert_eq!(got.len(), 5, "{got:?}");
    assert!(got.contains(&"a;touch pwned.png".to_owned()));
    assert!(!got.iter().any(|n| n.starts_with("pwned")), "{got:?}");
    assert!(!t.path().join("pwned.png").exists());
}

#[test]
fn a_rejected_path_writes_nothing_and_reports_the_reason_code() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    let err = a.write("../escape.png", b"x").unwrap_err();
    assert_eq!(err.code(), "parent_traversal");
    assert!(matches!(
        err,
        TransferError::Path(PathReason::ParentTraversal)
    ));
    assert!(!t.path().join("escape.png").exists());
    assert!(names(&t.path().join("dest")).is_empty());
}

#[cfg(unix)]
#[test]
fn a_symlink_inside_the_destination_cannot_be_used_to_escape() {
    let t = TempDir::new();
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let mut a = adder(&t, ConflictPolicy::Overwrite);
    std::os::unix::fs::symlink(&outside, t.path().join("dest/link")).unwrap();
    let err = a.write("link/x.png", b"x").unwrap_err();
    assert_eq!(err.code(), "symlink_escape");
    assert!(names(&outside).is_empty());
}

#[cfg(unix)]
#[test]
fn a_symlink_at_the_target_file_is_not_followed() {
    let t = TempDir::new();
    let victim = t.path().join("victim.txt");
    fs::write(&victim, b"keep").unwrap();
    let mut a = adder(&t, ConflictPolicy::Overwrite);
    std::os::unix::fs::symlink(&victim, t.path().join("dest/a.png")).unwrap();
    let err = a.write("a.png", b"new").unwrap_err();
    assert_eq!(err.code(), "symlink_escape");
    assert_eq!(fs::read(&victim).unwrap(), b"keep");
}

// ---- 書き込みと、名前の重なり ----

#[test]
fn a_new_file_is_added_and_missing_folders_are_created() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    let out = a.write("frames/0001.png", b"one").unwrap();
    assert_eq!(out, AddOutcome::Added("frames/0001.png".to_owned()));
    assert_eq!(
        fs::read(t.path().join("dest/frames/0001.png")).unwrap(),
        b"one"
    );
    assert_eq!(a.files(), 1);
    assert_eq!(a.bytes(), 3);
}

#[test]
fn no_temporary_files_are_left_behind() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    a.write("a.png", b"1").unwrap();
    a.write("a.png", b"2").unwrap();
    a.write("a.png", b"1").unwrap();
    let got = names(&t.path().join("dest"));
    assert_eq!(got, vec!["a (2).png".to_owned(), "a.png".to_owned()]);
}

#[test]
fn classify_tells_new_same_and_different_without_writing() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    assert_eq!(a.classify("a.png", b"1").unwrap(), Classification::New);
    a.write("a.png", b"1").unwrap();
    assert_eq!(a.classify("a.png", b"1").unwrap(), Classification::Same);
    assert_eq!(
        a.classify("a.png", b"2").unwrap(),
        Classification::Different
    );
    assert_eq!(fs::read(t.path().join("dest/a.png")).unwrap(), b"1");
    assert_eq!(names(&t.path().join("dest")), vec!["a.png".to_owned()]);
}

#[test]
fn the_same_content_is_reused_and_not_written_again() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    a.write("a.png", b"same").unwrap();
    let before = fs::metadata(t.path().join("dest/a.png"))
        .unwrap()
        .modified()
        .unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    let out = a.write("a.png", b"same").unwrap();
    assert_eq!(out, AddOutcome::Existing("a.png".to_owned()));
    let after = fs::metadata(t.path().join("dest/a.png"))
        .unwrap()
        .modified()
        .unwrap();
    assert_eq!(before, after);
    assert_eq!(a.files(), 1, "すでにあるものは数えない");
}

#[test]
fn different_content_is_renamed_by_default_and_the_original_is_kept() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    a.write("a.png", b"old").unwrap();
    let out = a.write("a.png", b"new").unwrap();
    assert_eq!(
        out,
        AddOutcome::Renamed {
            from: "a.png".to_owned(),
            to: "a (2).png".to_owned()
        }
    );
    let out = a.write("a.png", b"newer").unwrap();
    assert_eq!(
        out,
        AddOutcome::Renamed {
            from: "a.png".to_owned(),
            to: "a (3).png".to_owned()
        }
    );
    let dest = t.path().join("dest");
    assert_eq!(fs::read(dest.join("a.png")).unwrap(), b"old");
    assert_eq!(fs::read(dest.join("a (2).png")).unwrap(), b"new");
    assert_eq!(fs::read(dest.join("a (3).png")).unwrap(), b"newer");
}

#[test]
fn a_renamed_copy_with_the_same_content_is_reused() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    a.write("a.png", b"old").unwrap();
    a.write("a.png", b"new").unwrap();
    let out = a.write("a.png", b"new").unwrap();
    assert_eq!(out, AddOutcome::Existing("a (2).png".to_owned()));
    assert_eq!(names(&t.path().join("dest")).len(), 2);
}

#[test]
fn skip_keeps_the_original_and_reports_the_skip() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Skip);
    a.write("a.png", b"old").unwrap();
    let out = a.write("a.png", b"new").unwrap();
    assert_eq!(out, AddOutcome::Skipped("a.png".to_owned()));
    assert_eq!(fs::read(t.path().join("dest/a.png")).unwrap(), b"old");
    assert_eq!(names(&t.path().join("dest")), vec!["a.png".to_owned()]);
}

#[test]
fn overwrite_replaces_the_content_only_when_it_was_chosen() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Overwrite);
    a.write("a.png", b"old").unwrap();
    let out = a.write("a.png", b"new").unwrap();
    assert_eq!(out, AddOutcome::Overwritten("a.png".to_owned()));
    assert_eq!(fs::read(t.path().join("dest/a.png")).unwrap(), b"new");
    assert_eq!(names(&t.path().join("dest")), vec!["a.png".to_owned()]);
}

#[test]
fn a_name_with_an_extension_and_dots_is_renamed_before_the_last_dot() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    a.write("clip.tar.gz", b"1").unwrap();
    let out = a.write("clip.tar.gz", b"2").unwrap();
    assert_eq!(
        out,
        AddOutcome::Renamed {
            from: "clip.tar.gz".to_owned(),
            to: "clip.tar (2).gz".to_owned()
        }
    );
    a.write("noext", b"1").unwrap();
    let out = a.write("noext", b"2").unwrap();
    assert_eq!(
        out,
        AddOutcome::Renamed {
            from: "noext".to_owned(),
            to: "noext (2)".to_owned()
        }
    );
}

// ---- 上限 ----

#[test]
fn a_single_write_over_the_limit_is_refused() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    a.set_limits_for_test(8, 10, 100);
    let err = a.write("big.bin", &[0u8; 9]).unwrap_err();
    assert_eq!(err.code(), "limit_exceeded");
    assert!(names(&t.path().join("dest")).is_empty());
}

#[test]
fn the_total_size_and_the_file_count_are_limited() {
    let t = TempDir::new();
    let mut a = adder(&t, ConflictPolicy::Rename);
    a.set_limits_for_test(100, 2, 150);
    a.write("1.bin", &[0u8; 100]).unwrap();
    a.write("2.bin", &[1u8; 40]).unwrap();
    assert_eq!(
        a.write("3.bin", &[2u8; 5]).unwrap_err().code(),
        "limit_exceeded"
    );
    assert_eq!(
        a.write("4.bin", &[3u8; 20]).unwrap_err().code(),
        "limit_exceeded"
    );
    assert_eq!(names(&t.path().join("dest")).len(), 2);
}
