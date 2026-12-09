//! 「アセットの追加」のストリーミングコピー（大きなファイル・フォルダの取り込み）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use support::TempDir;
use unnotator_extensions::asset_add::{
    AddOutcome, AssetAdder, ConflictPolicy, CopyProgress, FolderReport,
};
use unnotator_extensions::transfer::{PathReason, TransferError};

fn adder(t: &TempDir, policy: ConflictPolicy) -> AssetAdder {
    let root = t.path().join("dest");
    fs::create_dir_all(&root).unwrap();
    AssetAdder::new(&root, policy).unwrap()
}

fn names(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    out.sort();
    out
}

fn collect_all_rel(root: &Path) -> Vec<String> {
    fn walk(base: &Path, cur: &Path, out: &mut Vec<String>) {
        let mut entries: Vec<_> = fs::read_dir(cur).unwrap().flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let p = entry.path();
            let rel = p
                .strip_prefix(base)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if entry.file_type().unwrap().is_dir() {
                walk(base, &p, out);
            } else {
                out.push(rel);
            }
        }
    }
    let mut out = Vec::new();
    if root.exists() {
        walk(root, root, &mut out);
    }
    out
}

fn assert_no_temp_files(root: &Path) {
    let all = collect_all_rel(root);
    assert!(
        !all.iter().any(|p| p.contains(".tmp")),
        "一時ファイルが残っています: {all:?}"
    );
}

// ---- 単一ファイルのストリーミングコピー ----

#[test]
fn new_file_copy_equals_source_bytes_including_over_1_mib() {
    let t = TempDir::new();
    let src_dir = t.path().join("src");
    fs::create_dir_all(&src_dir).unwrap();

    let small_src = src_dir.join("small.bin");
    fs::write(&small_src, b"hello stream").unwrap();

    let big_len = 1_200_000usize;
    let big_data: Vec<u8> = (0..big_len).map(|i| (i % 251) as u8).collect();
    let big_src = src_dir.join("big.mp4");
    fs::write(&big_src, &big_data).unwrap();

    let mut a = adder(&t, ConflictPolicy::Rename);
    let cancel = AtomicBool::new(false);

    let out1 = a.copy_file("small.bin", &small_src, &cancel).unwrap();
    assert_eq!(out1, AddOutcome::Added("small.bin".to_owned()));

    let out2 = a.copy_file("videos/big.mp4", &big_src, &cancel).unwrap();
    assert_eq!(out2, AddOutcome::Added("videos/big.mp4".to_owned()));

    let dest = t.path().join("dest");
    assert_eq!(fs::read(dest.join("small.bin")).unwrap(), b"hello stream");
    assert_eq!(fs::read(dest.join("videos/big.mp4")).unwrap(), big_data);
    assert_eq!(a.files(), 2);
    assert_eq!(a.bytes(), 12 + big_len as u64);
    assert_no_temp_files(&dest);
}

#[test]
fn copy_file_same_content_returns_existing_without_rewriting() {
    let t = TempDir::new();
    let src_dir = t.path().join("src");
    fs::create_dir_all(&src_dir).unwrap();

    let data: Vec<u8> = (0..150_000).map(|i| (i % 199) as u8).collect();
    let src1 = src_dir.join("first.bin");
    let src2 = src_dir.join("second.bin");
    fs::write(&src1, &data).unwrap();
    fs::write(&src2, &data).unwrap();

    let mut a = adder(&t, ConflictPolicy::Rename);
    let cancel = AtomicBool::new(false);
    a.copy_file("a.bin", &src1, &cancel).unwrap();

    let dest_file = t.path().join("dest/a.bin");
    let before = fs::metadata(&dest_file).unwrap().modified().unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));

    let out = a.copy_file("a.bin", &src2, &cancel).unwrap();
    assert_eq!(out, AddOutcome::Existing("a.bin".to_owned()));

    let after = fs::metadata(&dest_file).unwrap().modified().unwrap();
    assert_eq!(before, after);
    assert_eq!(a.files(), 1);
    assert_eq!(a.bytes(), data.len() as u64);
    assert_no_temp_files(&t.path().join("dest"));
}

#[test]
fn copy_file_different_content_follows_conflict_policy() {
    let t = TempDir::new();
    let src_dir = t.path().join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let s_old = src_dir.join("old.png");
    let s_new = src_dir.join("new.png");
    fs::write(&s_old, b"old-bytes").unwrap();
    fs::write(&s_new, b"new-bytes").unwrap();
    let cancel = AtomicBool::new(false);

    // Rename
    {
        let mut a = adder(&t, ConflictPolicy::Rename);
        a.copy_file("a.png", &s_old, &cancel).unwrap();
        let out = a.copy_file("a.png", &s_new, &cancel).unwrap();
        assert_eq!(
            out,
            AddOutcome::Renamed {
                from: "a.png".to_owned(),
                to: "a (2).png".to_owned()
            }
        );
        let out2 = a.copy_file("a.png", &s_new, &cancel).unwrap();
        assert_eq!(out2, AddOutcome::Existing("a (2).png".to_owned()));
        assert_eq!(fs::read(t.path().join("dest/a.png")).unwrap(), b"old-bytes");
        assert_eq!(
            fs::read(t.path().join("dest/a (2).png")).unwrap(),
            b"new-bytes"
        );
    }

    // Skip
    {
        let t2 = TempDir::new();
        let mut a = adder(&t2, ConflictPolicy::Skip);
        a.copy_file("a.png", &s_old, &cancel).unwrap();
        let out = a.copy_file("a.png", &s_new, &cancel).unwrap();
        assert_eq!(out, AddOutcome::Skipped("a.png".to_owned()));
        assert_eq!(
            fs::read(t2.path().join("dest/a.png")).unwrap(),
            b"old-bytes"
        );
        assert_eq!(names(&t2.path().join("dest")), vec!["a.png".to_owned()]);
    }

    // Overwrite
    {
        let t3 = TempDir::new();
        let mut a = adder(&t3, ConflictPolicy::Overwrite);
        a.copy_file("a.png", &s_old, &cancel).unwrap();
        let out = a.copy_file("a.png", &s_new, &cancel).unwrap();
        assert_eq!(out, AddOutcome::Overwritten("a.png".to_owned()));
        assert_eq!(
            fs::read(t3.path().join("dest/a.png")).unwrap(),
            b"new-bytes"
        );
        assert_eq!(names(&t3.path().join("dest")), vec!["a.png".to_owned()]);
    }
}

#[test]
fn copy_file_ignores_max_write_but_enforces_max_bytes_and_max_files() {
    let cancel = AtomicBool::new(false);

    // max_write = 10 でも 200 バイトはコピーでき、max_bytes = 100 なら拒否される
    {
        let t = TempDir::new();
        let src_200 = t.path().join("src_200.bin");
        fs::write(&src_200, vec![7u8; 200]).unwrap();

        let mut a_ok = adder(&t, ConflictPolicy::Rename);
        a_ok.set_limits_for_test(10, 10, 500);
        assert_eq!(
            a_ok.copy_file("f1.bin", &src_200, &cancel).unwrap(),
            AddOutcome::Added("f1.bin".to_owned())
        );

        let t_small_total = TempDir::new();
        let mut a_refused = adder(&t_small_total, ConflictPolicy::Rename);
        a_refused.set_limits_for_test(10, 10, 100);
        let err = a_refused
            .copy_file("f1.bin", &src_200, &cancel)
            .unwrap_err();
        assert_eq!(err.code(), "limit_exceeded");
        assert!(matches!(err, TransferError::LimitExceeded(_)));
        assert!(names(&t_small_total.path().join("dest")).is_empty());
        assert_no_temp_files(&t_small_total.path().join("dest"));
    }

    // max_files の上限
    {
        let t = TempDir::new();
        let s1 = t.path().join("s1.bin");
        let s2 = t.path().join("s2.bin");
        fs::write(&s1, b"1").unwrap();
        fs::write(&s2, b"2").unwrap();

        let mut a = adder(&t, ConflictPolicy::Rename);
        a.set_limits_for_test(10, 1, 1000);
        a.copy_file("1.bin", &s1, &cancel).unwrap();
        let err = a.copy_file("2.bin", &s2, &cancel).unwrap_err();
        assert_eq!(err.code(), "limit_exceeded");
        assert_eq!(names(&t.path().join("dest")), vec!["1.bin".to_owned()]);
    }
}

#[cfg(unix)]
#[test]
fn copy_file_rejects_symlink_source() {
    let t = TempDir::new();
    let real = t.path().join("real.txt");
    fs::write(&real, b"secret").unwrap();
    let link = t.path().join("link.txt");
    std::os::unix::fs::symlink(&real, &link).unwrap();

    let mut a = adder(&t, ConflictPolicy::Rename);
    let cancel = AtomicBool::new(false);
    let err = a.copy_file("a.png", &link, &cancel).unwrap_err();
    assert_eq!(err.code(), "symlink_escape");
    assert!(matches!(
        err,
        TransferError::Path(PathReason::SymlinkEscape)
    ));
    assert!(names(&t.path().join("dest")).is_empty());
}

// ---- フォルダのコピー ----

#[test]
fn copy_folder_copies_nested_dirs_with_optional_prefix() {
    let t = TempDir::new();
    let src = t.path().join("src");
    fs::create_dir_all(src.join("sub/deep")).unwrap();
    fs::write(src.join("a.png"), b"A").unwrap();
    fs::write(src.join("sub/b.png"), b"BB").unwrap();
    fs::write(src.join("sub/deep/c.png"), b"CCC").unwrap();

    let mut a = adder(&t, ConflictPolicy::Rename);
    let cancel = AtomicBool::new(false);
    let mut events = Vec::new();
    let report = a
        .copy_folder(&src, Some("batch/01"), &cancel, &mut |p| events.push(p))
        .unwrap();

    assert_eq!(
        report,
        FolderReport {
            added: 3,
            existing: 0,
            renamed: 0,
            skipped: 0,
            overwritten: 0,
            rejected: vec![],
            links_ignored: 0,
        }
    );

    let dest = t.path().join("dest");
    assert_eq!(
        collect_all_rel(&dest),
        vec![
            "batch/01/a.png",
            "batch/01/sub/b.png",
            "batch/01/sub/deep/c.png",
        ]
    );
    assert_eq!(fs::read(dest.join("batch/01/a.png")).unwrap(), b"A");
    assert_eq!(fs::read(dest.join("batch/01/sub/b.png")).unwrap(), b"BB");
    assert_eq!(
        fs::read(dest.join("batch/01/sub/deep/c.png")).unwrap(),
        b"CCC"
    );
    assert_eq!(events.len(), 3);
    assert_no_temp_files(&dest);
}

#[cfg(unix)]
#[test]
fn copy_folder_counts_and_ignores_symlinks() {
    let t = TempDir::new();
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let outside_file = outside.join("secret.png");
    fs::write(&outside_file, b"secret").unwrap();

    let src = t.path().join("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("ok.png"), b"ok").unwrap();
    std::os::unix::fs::symlink(&outside_file, src.join("link_file.png")).unwrap();
    std::os::unix::fs::symlink(&outside, src.join("link_dir")).unwrap();

    let mut a = adder(&t, ConflictPolicy::Rename);
    let cancel = AtomicBool::new(false);
    let report = a.copy_folder(&src, None, &cancel, &mut |_| {}).unwrap();

    assert_eq!(report.added, 1);
    assert_eq!(report.links_ignored, 2);
    assert!(report.rejected.is_empty());
    assert_eq!(
        collect_all_rel(&t.path().join("dest")),
        vec!["ok.png".to_owned()]
    );
}

#[test]
fn copy_folder_rejects_invalid_names_non_fatally() {
    let t = TempDir::new();
    let src = t.path().join("src");
    fs::create_dir_all(src.join(".unnotator")).unwrap();
    fs::write(src.join(".unnotator/x.png"), b"internal").unwrap();
    fs::write(src.join("good.png"), b"ok").unwrap();

    let question_created = fs::write(src.join("a?b.png"), b"q").is_ok();

    let mut a = adder(&t, ConflictPolicy::Rename);
    let cancel = AtomicBool::new(false);
    let report = a.copy_folder(&src, None, &cancel, &mut |_| {}).unwrap();

    assert_eq!(report.added, 1);
    assert!(
        report
            .rejected
            .contains(&(".unnotator/x.png".to_owned(), "reserved_dir".to_owned())),
        "rejected: {:?}",
        report.rejected
    );
    if question_created {
        assert!(
            report
                .rejected
                .contains(&("a?b.png".to_owned(), "invalid_char".to_owned())),
            "rejected: {:?}",
            report.rejected
        );
    }
    assert_eq!(
        collect_all_rel(&t.path().join("dest")),
        vec!["good.png".to_owned()]
    );
}

#[test]
fn copy_folder_rejects_entries_deeper_than_64() {
    let t = TempDir::new();
    let src = t.path().join("src");
    let mut deep = src.clone();
    for _ in 0..65 {
        deep.push("d");
    }
    fs::create_dir_all(&deep).unwrap();
    fs::write(deep.join("too_deep.png"), b"x").unwrap();
    fs::write(src.join("shallow.png"), b"y").unwrap();

    let mut a = adder(&t, ConflictPolicy::Rename);
    let cancel = AtomicBool::new(false);
    let report = a.copy_folder(&src, None, &cancel, &mut |_| {}).unwrap();

    assert_eq!(report.added, 1);
    assert!(
        report.rejected.iter().any(|(_, code)| code == "too_long"),
        "rejected: {:?}",
        report.rejected
    );
    assert_eq!(
        collect_all_rel(&t.path().join("dest")),
        vec!["shallow.png".to_owned()]
    );
}

#[test]
fn copy_folder_rejects_source_overlap_both_ways() {
    let cancel = AtomicBool::new(false);

    // src_dir が dest の中にある
    {
        let t = TempDir::new();
        let dest = t.path().join("dest");
        let src_inside = dest.join("sub");
        fs::create_dir_all(&src_inside).unwrap();
        fs::write(src_inside.join("a.png"), b"1").unwrap();

        let mut a = AssetAdder::new(&dest, ConflictPolicy::Rename).unwrap();
        let err = a
            .copy_folder(&src_inside, None, &cancel, &mut |_| {})
            .unwrap_err();
        assert_eq!(err.code(), "source_overlap");
        assert!(matches!(
            err,
            TransferError::Path(PathReason::SourceOverlap)
        ));
    }

    // dest が src_dir の中にある
    {
        let t = TempDir::new();
        let src_parent = t.path().join("outer");
        let dest_inside = src_parent.join("dest");
        fs::create_dir_all(&dest_inside).unwrap();
        fs::write(src_parent.join("a.png"), b"1").unwrap();

        let mut a = AssetAdder::new(&dest_inside, ConflictPolicy::Rename).unwrap();
        let err = a
            .copy_folder(&src_parent, None, &cancel, &mut |_| {})
            .unwrap_err();
        assert_eq!(err.code(), "source_overlap");
        assert!(matches!(
            err,
            TransferError::Path(PathReason::SourceOverlap)
        ));
    }
}

// ---- キャンセル・進捗・決定性 ----

#[test]
fn cancel_before_start_returns_cancelled_and_writes_nothing() {
    let t = TempDir::new();
    let src_dir = t.path().join("src");
    fs::create_dir_all(&src_dir).unwrap();
    let src_file = src_dir.join("a.png");
    fs::write(&src_file, b"abc").unwrap();

    let cancel = AtomicBool::new(true);

    let mut a = adder(&t, ConflictPolicy::Rename);
    let err1 = a.copy_file("a.png", &src_file, &cancel).unwrap_err();
    assert_eq!(err1.code(), "cancelled");
    assert!(matches!(err1, TransferError::Cancelled));

    let err2 = a
        .copy_folder(&src_dir, None, &cancel, &mut |_| {})
        .unwrap_err();
    assert_eq!(err2.code(), "cancelled");
    assert!(matches!(err2, TransferError::Cancelled));

    assert!(names(&t.path().join("dest")).is_empty());
    assert_no_temp_files(&t.path().join("dest"));
}

#[test]
fn cancel_mid_folder_from_progress_stops_after_first_file_with_no_temp_files() {
    let t = TempDir::new();
    let src = t.path().join("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("1.bin"), b"one").unwrap();
    fs::write(src.join("2.bin"), b"two").unwrap();
    fs::write(src.join("3.bin"), b"three").unwrap();

    let mut a = adder(&t, ConflictPolicy::Rename);
    let cancel = AtomicBool::new(false);
    let mut progress_count = 0usize;

    let err = a
        .copy_folder(&src, None, &cancel, &mut |p| {
            progress_count += 1;
            if p.files_done == 1 {
                cancel.store(true, Ordering::Relaxed);
            }
        })
        .unwrap_err();

    assert_eq!(err.code(), "cancelled");
    assert!(matches!(err, TransferError::Cancelled));
    assert_eq!(progress_count, 1);

    let dest = t.path().join("dest");
    assert_eq!(collect_all_rel(&dest), vec!["1.bin".to_owned()]);
    assert_eq!(a.files(), 1);
    assert_eq!(a.bytes(), 3);
    assert_no_temp_files(&dest);
}

#[test]
fn progress_called_once_per_file_including_existing_and_skipped_in_deterministic_order() {
    let t = TempDir::new();
    let src = t.path().join("src");
    fs::create_dir_all(src.join("m")).unwrap();
    fs::write(src.join("a.png"), b"same").unwrap();
    fs::write(src.join("b.png"), b"different").unwrap();
    fs::write(src.join("m/k.png"), b"kk").unwrap();
    fs::write(src.join("z.png"), b"zzzz").unwrap();

    let mut a = adder(&t, ConflictPolicy::Skip);
    a.write("a.png", b"same").unwrap();
    a.write("b.png", b"existing-other").unwrap();

    let cancel = AtomicBool::new(false);
    let mut events: Vec<CopyProgress> = Vec::new();
    let report = a
        .copy_folder(&src, None, &cancel, &mut |p| events.push(p))
        .unwrap();

    assert_eq!(report.existing, 1);
    assert_eq!(report.skipped, 1);
    assert_eq!(report.added, 2);

    assert_eq!(
        events,
        vec![
            CopyProgress {
                files_done: 1,
                bytes_done: 4,
                current: "a.png".to_owned(),
            },
            CopyProgress {
                files_done: 2,
                bytes_done: 13,
                current: "b.png".to_owned(),
            },
            CopyProgress {
                files_done: 3,
                bytes_done: 15,
                current: "m/k.png".to_owned(),
            },
            CopyProgress {
                files_done: 4,
                bytes_done: 19,
                current: "z.png".to_owned(),
            },
        ]
    );
    assert_no_temp_files(&t.path().join("dest"));
}

#[test]
fn copy_folder_lists_a_name_ending_with_a_dot_as_rejected_and_keeps_going() {
    let t = TempDir::new();
    let src = t.path().join("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("ok.png"), b"OK").unwrap();
    support::write_verbatim(&src.join("trail."), b"X");

    let mut a = adder(&t, ConflictPolicy::Rename);
    let cancel = AtomicBool::new(false);
    let report = a.copy_folder(&src, None, &cancel, &mut |_| {}).unwrap();

    assert_eq!(report.added, 1);
    assert_eq!(
        report.rejected,
        vec![("trail.".to_owned(), "trailing_dot_or_space".to_owned())]
    );
    assert_eq!(
        collect_all_rel(&t.path().join("dest")),
        vec!["ok.png".to_owned()]
    );
}
