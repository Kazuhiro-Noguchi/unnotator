//! 012 T038: 取り込みの途中でアプリが異常終了しても、取り込みの分は DB にも復元の対象にも残らない（FR-033）。
//!
//! 異常終了は、`recovery.rs` と同じく、子プロセス（`std::env::current_exe()`）を強制終了して模擬する。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};

use rusqlite::Connection;
use support::{TempDir, create_annotation, create_label, read_conn, read_saved_conn, snapshot};
use unnotator_core::project::{OpenOutcome, ProjectStore};

const OWNER: &str = "com.example.importer";

/// 子プロセスとして、取り込みの途中まで進めて止まる補助。環境変数が無いときは何もしない。
#[test]
fn transfer_child_helper() {
    let (Ok(folder), Ok(mode)) = (
        std::env::var("UNNOTATOR_TEST_CHILD"),
        std::env::var("UNNOTATOR_TEST_CHILD_MODE"),
    ) else {
        return;
    };
    let mut store = support::open_store(Path::new(&folder));
    // 取り込みの前の通常の編集（これは復元の対象）
    if mode == "after_edit" {
        store.apply_command(create_label("before-import")).unwrap();
    }
    let stage = store.begin_import(OWNER, "インポート").unwrap();
    for _ in 0..3 {
        let commands = (0..1_000)
            .map(|i| create_annotation("a1", &format!("{{\"i\":{i}}}")))
            .collect();
        store.append_import(&stage, commands).unwrap();
    }
    println!("DONE");
    std::thread::sleep(std::time::Duration::from_secs(60));
}

fn spawn_child(folder: &Path, mode: &str) -> Child {
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "transfer_child_helper",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("UNNOTATOR_TEST_CHILD", folder)
        .env("UNNOTATOR_TEST_CHILD_MODE", mode)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    loop {
        let line = lines.next().expect("子プロセスが DONE を出す").unwrap();
        if line.contains("DONE") {
            break;
        }
    }
    child
}

fn crash(mut child: Child) {
    child.kill().unwrap();
    child.wait().unwrap();
}

/// アセット `a1` を持つ、閉じた状態のプロジェクト。
fn prepared() -> TempDir {
    let dir = TempDir::new();
    ProjectStore::create(dir.path(), support::system_config(dir.path()))
        .unwrap()
        .close(None)
        .map_err(|failed| failed.error)
        .unwrap();
    let conn = Connection::open(dir.path().join(".unnotator/project.db")).unwrap();
    support::insert_asset(&conn, "a1", "a1.bin");
    dir
}

/// 終了させた子プロセスのロックの解放を、短く待って開き直す。
fn open_waiting(folder: &Path) -> OpenOutcome {
    for _ in 0..50 {
        match ProjectStore::open(folder, support::test_config(folder)) {
            Err(unnotator_core::error::StoreError::InUse) => {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            other => return other.unwrap(),
        }
    }
    ProjectStore::open(folder, support::test_config(folder)).unwrap()
}

#[test]
fn a_crash_during_staging_leaves_no_import_and_no_recovery_candidate() {
    let dir = prepared();
    let saved = snapshot(&read_saved_conn(dir.path()));
    crash(spawn_child(dir.path(), "only_import"));

    // 編集が 1 つも確定していないので、復元の候補も出ない。取り込みの分は、どこにも無い
    match open_waiting(dir.path()) {
        OpenOutcome::Opened { store, .. } => {
            assert!(!store.save_state().dirty);
            assert!(store.edit_lock().is_none());
            assert_eq!(snapshot(&read_conn(dir.path())), saved);
            assert_eq!(support::count(&read_conn(dir.path()), "annotations"), 0);
        }
        OpenOutcome::RecoveryAvailable(p) => {
            panic!("復元の候補が出てはいけない: {:?}", p.candidate())
        }
    }
}

#[test]
fn a_crash_during_staging_restores_only_the_edits_made_before_it() {
    let dir = prepared();
    crash(spawn_child(dir.path(), "after_edit"));

    let OpenOutcome::RecoveryAvailable(pending) = open_waiting(dir.path()) else {
        panic!("取り込み前の編集の復元の候補が出るはず");
    };
    // 復元の対象は、取り込み前の 1 件だけ
    assert_eq!(pending.candidate().entry_count, 1);
    let store = pending.restore().unwrap();
    assert_eq!(support::count(&read_conn(dir.path()), "labels"), 1);
    assert_eq!(support::count(&read_conn(dir.path()), "annotations"), 0);
    assert_eq!(store.save_state().unsaved_count, 1);
    assert!(store.edit_lock().is_none(), "抑止は引き継がれない");
    assert_eq!(store.undo_state().undo_depth, 1);
}
