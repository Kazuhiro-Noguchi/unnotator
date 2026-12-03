//! 012 T004: 取り込みの作業場（`ImportStaging`）と編集の抑止（`EditLock`）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use support::{
    count, create_annotation, create_label, journal_entries, new_project, read_conn, snapshot,
};
use unnotator_core::command::Command;
use unnotator_core::project::CloseAction;

const OWNER: &str = "com.example.importer";

fn annotations(n: usize) -> Vec<Command> {
    (0..n)
        .map(|i| create_annotation("a1", &format!("{{\"i\":{i}}}")))
        .collect()
}

fn busy_reason(error: &unnotator_core::error::StoreError) -> String {
    assert_eq!(error.code(), "busy", "{error}");
    error.to_string()
}

#[test]
fn begin_append_commit_applies_everything_as_one_history_entry() {
    let (dir, mut store) = new_project(&["a1"]);
    let stage = store.begin_import(OWNER, "インポート").unwrap();
    assert_eq!(store.append_import(&stage, annotations(3)).unwrap(), 3);
    assert_eq!(store.append_import(&stage, annotations(2)).unwrap(), 5);
    store.append_import(&stage, vec![]).unwrap();

    // 確定まで DB にも journal にも触れない。
    assert_eq!(count(&read_conn(dir.path()), "annotations"), 0);
    assert!(journal_entries(dir.path()).is_empty());
    assert!(!store.undo_state().can_undo);

    store.commit_import(&stage).unwrap();
    assert_eq!(count(&read_conn(dir.path()), "annotations"), 5);
    let undo = store.undo_state();
    assert_eq!(undo.undo_depth, 1);
    let entries = journal_entries(dir.path());
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].0, "インポート");
    assert_eq!(entries[0].1, OWNER);
    // 確定でロックが外れる。
    assert!(store.edit_lock().is_none());
    store.apply_command(create_label("person")).unwrap();
}

fn failing_commit_leaves_nothing(position: usize) {
    let (dir, mut store) = new_project(&["a1"]);
    let before = snapshot(&read_conn(dir.path()));
    let stage = store.begin_import(OWNER, "x").unwrap();
    let mut commands = annotations(4);
    // 存在しないアセットへの作成。作成のコマンドなので append では通り、commit で失敗する。
    commands.insert(position, create_annotation("missing", "{}"));
    store.append_import(&stage, commands).unwrap();
    let err = store.commit_import(&stage).unwrap_err();
    assert_eq!(err.code(), "not_found");
    assert_eq!(snapshot(&read_conn(dir.path())), before);
    assert!(journal_entries(dir.path()).is_empty());
    assert!(!store.undo_state().can_undo);
    // 作業場は捨てられ、ロックも外れる。
    assert!(store.edit_lock().is_none());
    store.apply_command(create_label("person")).unwrap();
}

#[test]
fn a_failing_commit_leaves_nothing_at_head() {
    failing_commit_leaves_nothing(0);
}

#[test]
fn a_failing_commit_leaves_nothing_in_the_middle() {
    failing_commit_leaves_nothing(2);
}

#[test]
fn a_failing_commit_leaves_nothing_at_tail() {
    failing_commit_leaves_nothing(4);
}

#[test]
fn a_rejected_append_adds_none_of_its_batch_and_abort_leaves_nothing() {
    let (dir, mut store) = new_project(&["a1"]);
    let before = snapshot(&read_conn(dir.path()));
    let stage = store.begin_import(OWNER, "x").unwrap();
    assert_eq!(store.append_import(&stage, annotations(2)).unwrap(), 2);
    let mut bad = annotations(2);
    bad.push(Command::Transaction { commands: vec![] });
    let err = store.append_import(&stage, bad).unwrap_err();
    assert_eq!(err.code(), "invalid_command");
    // 失敗した分は 1 件も入らない。
    assert_eq!(store.append_import(&stage, vec![]).unwrap(), 2);
    // 更新・削除も許さない。
    let err = store
        .append_import(&stage, vec![Command::DeleteAnnotation { id: "x".into() }])
        .unwrap_err();
    assert_eq!(err.code(), "invalid_command");

    store.abort_import(&stage);
    store.abort_import(&stage); // 冪等
    assert!(store.edit_lock().is_none());
    assert_eq!(snapshot(&read_conn(dir.path())), before);
    assert!(journal_entries(dir.path()).is_empty());
    // 捨てたあとは使えない。
    assert!(store.append_import(&stage, annotations(1)).is_err());
    assert!(store.commit_import(&stage).is_err());
}

#[test]
fn non_owners_are_busy_but_reads_pass() {
    let (dir, mut store) = new_project(&["a1"]);
    store.apply_command(create_label("before")).unwrap();
    let stage = store.begin_import(OWNER, "x").unwrap();
    assert_eq!(store.edit_lock().map(|l| l.owner.as_str()), Some(OWNER));

    let err = store.apply_command(create_label("person")).unwrap_err();
    assert!(busy_reason(&err).contains("import_in_progress"));
    assert_eq!(store.undo().unwrap_err().code(), "busy");
    assert_eq!(store.redo().unwrap_err().code(), "busy");
    assert_eq!(store.begin_save().unwrap_err().code(), "busy");
    assert_eq!(store.save().unwrap_err().code(), "busy");
    // すでに作業場がある begin も Busy。
    let err = store.begin_import("com.example.other", "y").unwrap_err();
    assert!(busy_reason(&err).contains("import_in_progress"));
    // 読み取りは通る。
    assert_eq!(count(&read_conn(dir.path()), "labels"), 1);
    let _ = store.save_state();
    let _ = store.undo_state();
    let _ = store.label_usage("none");

    // 閉じるのも Busy。ストアは取り戻せて、作業場は生きている。
    let failed = store.close(Some(CloseAction::Discard)).unwrap_err();
    assert_eq!(failed.error.code(), "busy");
    let mut store = failed.store;
    assert!(store.edit_lock().is_some());
    store.abort_import(&stage);
    store.save().unwrap();
}

#[test]
fn begin_is_busy_while_saving() {
    let (_dir, mut store) = new_project(&["a1"]);
    store.apply_command(create_label("person")).unwrap();
    let job = store.begin_save().unwrap().expect("未保存がある");
    let err = store.begin_import(OWNER, "x").unwrap_err();
    assert_eq!(err.code(), "busy");
    let outcome = job.run().unwrap();
    store.finish_save(outcome).unwrap();
    store.begin_import(OWNER, "x").unwrap();
}

#[test]
fn exceeding_the_staging_limit_fails_with_staging_limit() {
    let (_dir, mut store) = new_project(&["a1"]);
    let stage = store.begin_import_with_limit(OWNER, "x", 5).unwrap();
    assert_eq!(store.append_import(&stage, annotations(5)).unwrap(), 5);
    let err = store.append_import(&stage, annotations(1)).unwrap_err();
    assert_eq!(err.code(), "staging_limit");
    assert_eq!(store.append_import(&stage, vec![]).unwrap(), 5);
}

#[test]
fn one_append_is_limited_to_5000_commands_and_8_mib() {
    let (_dir, mut store) = new_project(&["a1"]);
    let stage = store.begin_import(OWNER, "x").unwrap();
    assert_eq!(
        store.append_import(&stage, annotations(5_000)).unwrap(),
        5_000
    );
    let err = store.append_import(&stage, annotations(5_001)).unwrap_err();
    assert_eq!(err.code(), "size_limit");

    let big = "x".repeat(9 * 1024 * 1024);
    let err = store
        .append_import(&stage, vec![create_annotation("a1", &big)])
        .unwrap_err();
    assert_eq!(err.code(), "size_limit");
    assert_eq!(store.append_import(&stage, vec![]).unwrap(), 5_000);
}

#[test]
fn an_unknown_stage_is_rejected() {
    let (_dir, mut store) = new_project(&["a1"]);
    let _stage = store.begin_import(OWNER, "x").unwrap();
    assert_eq!(
        store
            .append_import("nope", annotations(1))
            .unwrap_err()
            .code(),
        "not_found"
    );
    assert_eq!(store.commit_import("nope").unwrap_err().code(), "not_found");
    store.abort_import("nope"); // 別の作業場は捨てない
    assert!(store.edit_lock().is_some());
}
