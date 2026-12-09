//! 「アセットの追加」の下見（確認画面に出す件数）。何も書かない。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::fs;
use std::sync::atomic::AtomicBool;

use support::TempDir;
use unnotator_extensions::asset_add::{AssetAdder, ConflictPolicy, PlanReport};
use unnotator_extensions::transfer::{PathReason, TransferError};

fn setup(t: &TempDir) -> (AssetAdder, std::path::PathBuf, std::path::PathBuf) {
    let dest = t.path().join("dest");
    let src = t.path().join("src");
    fs::create_dir_all(&dest).unwrap();
    fs::create_dir_all(&src).unwrap();
    (
        AssetAdder::new(&dest, ConflictPolicy::Rename).unwrap(),
        src,
        dest,
    )
}

fn count_files(dir: &std::path::Path) -> usize {
    fs::read_dir(dir).unwrap().count()
}

#[test]
fn plan_folder_counts_new_existing_and_conflicting_files() {
    let t = TempDir::new();
    let (adder, src, dest) = setup(&t);
    fs::create_dir_all(src.join("sub")).unwrap();
    fs::write(src.join("new.png"), b"NEW").unwrap();
    fs::write(src.join("same.png"), b"SAME").unwrap();
    fs::write(src.join("sub/diff.png"), b"THEIRS").unwrap();
    fs::create_dir_all(dest.join("b/sub")).unwrap();
    fs::write(dest.join("b/same.png"), b"SAME").unwrap();
    fs::write(dest.join("b/sub/diff.png"), b"MINE").unwrap();

    let plan = adder
        .plan_folder(&src, Some("b"), &AtomicBool::new(false))
        .unwrap();
    assert_eq!(
        plan,
        PlanReport {
            files: 3,
            bytes: 3 + 6,
            new: 1,
            existing: 1,
            conflicts: vec!["b/sub/diff.png".into()],
            rejected: vec![],
            links_ignored: 0,
        }
    );
}

#[test]
fn planning_writes_nothing() {
    let t = TempDir::new();
    let (adder, src, dest) = setup(&t);
    fs::write(src.join("a.png"), b"A").unwrap();
    adder
        .plan_folder(&src, None, &AtomicBool::new(false))
        .unwrap();
    assert_eq!(count_files(&dest), 0);
}

#[test]
fn plan_folder_reports_rejected_names_and_ignored_links() {
    let t = TempDir::new();
    let (adder, src, _dest) = setup(&t);
    fs::create_dir_all(src.join(".unnotator")).unwrap();
    fs::write(src.join(".unnotator/x.png"), b"X").unwrap();
    fs::write(src.join("ok.png"), b"OK").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(src.join("ok.png"), src.join("link.png")).unwrap();

    let plan = adder
        .plan_folder(&src, None, &AtomicBool::new(false))
        .unwrap();
    assert_eq!(plan.new, 1);
    assert_eq!(
        plan.rejected,
        vec![(".unnotator/x.png".to_owned(), "reserved_dir".to_owned())]
    );
    #[cfg(unix)]
    assert_eq!(plan.links_ignored, 1);
}

#[test]
fn plan_folder_refuses_overlap_and_honours_cancel_and_limits() {
    let t = TempDir::new();
    let (mut adder, src, dest) = setup(&t);
    fs::write(src.join("a.png"), vec![0u8; 200]).unwrap();
    assert_eq!(
        adder
            .plan_folder(&dest, None, &AtomicBool::new(false))
            .unwrap_err()
            .code(),
        PathReason::SourceOverlap.code()
    );
    assert!(matches!(
        adder.plan_folder(&src, None, &AtomicBool::new(true)),
        Err(TransferError::Cancelled)
    ));
    adder.set_limits_for_test(10, 10, 100);
    assert!(matches!(
        adder.plan_folder(&src, None, &AtomicBool::new(false)),
        Err(TransferError::LimitExceeded(_))
    ));
}

#[test]
fn plan_file_classifies_one_file() {
    let t = TempDir::new();
    let (adder, src, dest) = setup(&t);
    fs::write(src.join("a.png"), b"A").unwrap();
    fs::write(dest.join("a.png"), b"OTHER").unwrap();
    let plan = adder
        .plan_file("a.png", &src.join("a.png"), &AtomicBool::new(false))
        .unwrap();
    assert_eq!(plan.files, 1);
    assert_eq!(plan.conflicts, vec!["a.png".to_owned()]);
    assert_eq!((plan.new, plan.existing), (0, 0));

    fs::write(dest.join("a.png"), b"A").unwrap();
    let plan = adder
        .plan_file("a.png", &src.join("a.png"), &AtomicBool::new(false))
        .unwrap();
    assert_eq!((plan.existing, plan.conflicts.len()), (1, 0));
}

#[test]
fn plan_folder_lists_a_name_ending_with_a_dot_as_rejected_and_keeps_going() {
    // Windows は `trail.` を `trail` に直すので、名前の検査より前にファイルを調べると
    // 「見つかりません」で下見全体が止まる。名前で断るだけで、止めてはいけない。
    let t = TempDir::new();
    let (adder, src, _dest) = setup(&t);
    fs::write(src.join("ok.png"), b"OK").unwrap();
    support::write_verbatim(&src.join("trail."), b"X");

    let plan = adder
        .plan_folder(&src, None, &AtomicBool::new(false))
        .unwrap();
    assert_eq!(plan.files, 1);
    assert_eq!(plan.new, 1);
    assert_eq!(
        plan.rejected,
        vec![("trail.".to_owned(), "trailing_dot_or_space".to_owned())]
    );
}
