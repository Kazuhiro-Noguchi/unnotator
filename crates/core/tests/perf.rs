//! 性能の計測（SC-006・SC-007、原則 VII）。通常のテストでは走らせない。
//!
//! ```text
//! cargo test -p unnotator-core --test perf --release -- --ignored --nocapture
//! ```
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::time::Instant;

use rusqlite::Connection;
use support::{TempDir, create_annotation, insert_asset};
use unnotator_core::command::Command;
use unnotator_core::project::ProjectStore;

fn db_path(dir: &TempDir) -> std::path::PathBuf {
    dir.path().join(".unnotator/project.db")
}

fn ms(start: Instant) -> u128 {
    start.elapsed().as_millis()
}

/// 準備は、計測の対象ではないので、1 つのトランザクションで直接入れる。
fn bulk_annotations(conn: &Connection, count: usize) {
    let tx = conn.unchecked_transaction().unwrap();
    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO annotations (id, asset_id, type, selector_json, z_order, created_at, updated_at) \
                 VALUES (?1, 'a1', 'com.example.shape/shape', '{\"i\": 1}', ?2, 0, 0)",
            )
            .unwrap();
        for i in 0..count {
            stmt.execute(rusqlite::params![format!("n{i:08}"), i as i64])
                .unwrap();
        }
    }
    tx.commit().unwrap();
}

#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn open_a_project_with_ten_thousand_annotations() {
    let dir = TempDir::new();
    ProjectStore::create(dir.path(), support::system_config(dir.path()))
        .unwrap()
        .close(None)
        .unwrap();
    {
        let conn = Connection::open(db_path(&dir)).unwrap();
        insert_asset(&conn, "a1", "a.bin");
        bulk_annotations(&conn, 10_000);
    }
    let start = Instant::now();
    let store = support::open_store(dir.path());
    let elapsed = ms(start);
    println!("SC-007: 1 万件のプロジェクトを開く: {elapsed} ms");
    store.close(None).unwrap();
    assert!(elapsed < 5_000, "5 秒以内のはずが {elapsed} ms");
}

#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn delete_and_undo_an_annotation_with_a_thousand_relations_and_memberships() {
    let dir = TempDir::new();
    ProjectStore::create(dir.path(), support::system_config(dir.path()))
        .unwrap()
        .close(None)
        .unwrap();
    {
        let conn = Connection::open(db_path(&dir)).unwrap();
        insert_asset(&conn, "a1", "a.bin");
        bulk_annotations(&conn, 1_001);
        let tx = conn.unchecked_transaction().unwrap();
        for i in 1..=1_000 {
            // n00000000 が中心。関係を 1,000 本、所属を 1,000 件（1,000 個のグループにそれぞれ所属）
            tx.execute(
                "INSERT INTO relations (id, type, from_id, to_id, created_at, updated_at) \
                 VALUES (?1, 'com.example.rel/link', 'n00000000', ?2, 0, 0)",
                rusqlite::params![format!("r{i:08}"), format!("n{i:08}")],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO annotation_groups (id, type, created_at, updated_at) VALUES (?1, 'com.example.grp/g', 0, 0)",
                [format!("g{i:08}")],
            )
            .unwrap();
            tx.execute(
                "INSERT INTO group_members (group_id, annotation_id, position) VALUES (?1, 'n00000000', 0)",
                [format!("g{i:08}")],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    let mut store = support::open_store(dir.path());
    let start = Instant::now();
    store
        .apply_command(Command::DeleteAnnotation {
            id: "n00000000".into(),
        })
        .unwrap();
    let delete = ms(start);
    let start = Instant::now();
    store.undo().unwrap().unwrap();
    let undo = ms(start);
    let start = Instant::now();
    store.redo().unwrap().unwrap();
    let redo = ms(start);
    println!("SC-006: 削除 {delete} ms / Undo {undo} ms / Redo {redo} ms");
    assert!(delete < 1_000, "削除が {delete} ms");
    assert!(undo < 1_000, "Undo が {undo} ms");
    assert!(redo < 1_000, "Redo が {redo} ms");
}

fn rss_kib() -> Option<u64> {
    let out = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &std::process::id().to_string()])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

/// 大きめの transaction を 500 個積んだときの、時間とメモリ（観察のみ。research.md R6）。
#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn five_hundred_large_transactions_in_the_history() {
    let dir = TempDir::new();
    ProjectStore::create(dir.path(), support::system_config(dir.path()))
        .unwrap()
        .close(None)
        .unwrap();
    {
        let conn = Connection::open(db_path(&dir)).unwrap();
        insert_asset(&conn, "a1", "a.bin");
    }
    let mut store = support::open_store(dir.path());
    let before = rss_kib();
    let start = Instant::now();
    for _ in 0..500 {
        store
            .apply_command(Command::Transaction {
                commands: (0..20)
                    .map(|_| create_annotation("a1", "{\"i\": 1}"))
                    .collect(),
            })
            .unwrap();
    }
    let elapsed = ms(start);
    let after = rss_kib();
    println!(
        "履歴: 20 件の transaction を 500 個: {elapsed} ms / 履歴の深さ {} / メモリ {before:?} → {after:?} KiB",
        store.undo_state().undo_depth
    );
    assert_eq!(store.undo_state().undo_depth, 500);
}

// ---- 003: 保存と開く（SC-003、research.md R6・R7） ----

fn project_with(count: usize) -> TempDir {
    let dir = TempDir::new();
    ProjectStore::create(dir.path(), support::system_config(dir.path()))
        .unwrap()
        .close(None)
        .unwrap();
    let conn = Connection::open(db_path(&dir)).unwrap();
    insert_asset(&conn, "a1", "a.bin");
    bulk_annotations(&conn, count);
    drop(conn);
    dir
}

/// 開く（作業用の複製の作成を含む）→ 1 件編集 → 保存、の時間を測る。
fn measure_open_and_save(count: usize) -> (u128, u128) {
    let dir = project_with(count);
    let start = Instant::now();
    let mut store = support::open_store(dir.path());
    let open = ms(start);
    store.apply_command(create_annotation("a1", "{}")).unwrap();
    let start = Instant::now();
    store.save().unwrap();
    let save = ms(start);
    println!("SC-003: {count} 件: 開く {open} ms / 保存 {save} ms");
    store.close(None).unwrap();
    (open, save)
}

#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn save_a_project_with_a_hundred_thousand_annotations() {
    let (_open, save) = measure_open_and_save(100_000);
    assert!(save < 3_000, "3 秒以内のはずが {save} ms");
}

#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn open_and_save_a_project_with_a_million_annotations() {
    let (open, save) = measure_open_and_save(1_000_000);
    // 起動の目標（2 秒）と、保存の目標（3 秒。10 万件の基準を、100 万件でも守れるか）を観察する
    assert!(open < 2_000, "開くのに {open} ms");
    assert!(save < 3_000, "保存に {save} ms");
}

// ---- 004: アセットの走査（SC-001・SC-002・SC-007） ----

/// `count` 個のファイルを、`dirs` 個のフォルダに分けて作る。準備は計測の対象ではない。
fn make_files(root: &std::path::Path, count: usize, dirs: usize) {
    for d in 0..dirs {
        std::fs::create_dir_all(root.join(format!("d{d:04}"))).unwrap();
    }
    for i in 0..count {
        std::fs::write(root.join(format!("d{:04}/f{i:07}.txt", i % dirs)), b"x").unwrap();
    }
}

#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn scan_a_hundred_thousand_files() {
    use unnotator_core::assets::scan::ScanScope;
    let dir = TempDir::new();
    let started = Instant::now();
    make_files(dir.path(), 100_000, 1_000);
    println!("準備（ファイル作成）: {} ms", ms(started));

    let mut store = support::create_and_open(&dir);
    store.set_media_rules(support::rules_for_tests());

    let first = Instant::now();
    let job = store.begin_scan(ScanScope::Full).unwrap();
    let report = job.run(&std::sync::atomic::AtomicBool::new(false), &|_| {});
    println!("  歩く（別スレッドで進む部分）: {} ms", ms(first));
    let mut apply = store.plan_apply(report);
    let mut longest = 0;
    loop {
        let step = Instant::now();
        let more = store.apply_step(&mut apply).unwrap();
        longest = longest.max(ms(step));
        if !more {
            break;
        }
    }
    let summary = apply.into_summary();
    let first_ms = ms(first);
    println!(
        "SC-001 初回の登録（{} 件）: {first_ms} ms（基準 30,000 ms）",
        summary.added
    );
    println!("SC-001 適用の 1 まとまりの最長（ロックを持つ時間）: {longest} ms（基準 50 ms）");
    assert!(longest < 50, "1 まとまりが長すぎる: {longest} ms");
    assert_eq!(summary.added, 100_000);
    assert!(first_ms < 30_000);

    let unsaved = store.save_state().unsaved_count;
    let second = Instant::now();
    let summary = store.scan(ScanScope::Full).unwrap();
    let second_ms = ms(second);
    println!("SC-002 変更なしの再走査: {second_ms} ms（基準 10,000 ms）");
    assert_eq!(
        summary.added + summary.updated + summary.went_missing + summary.restored,
        0
    );
    assert_eq!(store.save_state().unsaved_count, unsaved, "書き込み 0 件");
    assert!(second_ms < 10_000);

    // 保存と開き直し
    let saving = Instant::now();
    store.save().unwrap();
    println!("参考: 保存（10 万アセット）: {} ms", ms(saving));
    support::save_and_close(store);
    let reopening = Instant::now();
    let store = support::open_store(dir.path());
    println!("参考: 開く（10 万アセット）: {} ms", ms(reopening));
    drop(store);
}

#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn take_in_ten_thousand_changes() {
    use unnotator_core::assets::scan::{ScanPath, ScanScope};
    let dir = TempDir::new();
    let mut store = support::create_and_open(&dir);
    store.set_media_rules(support::rules_for_tests());
    store.scan(ScanScope::Full).unwrap();
    let notifications = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let sink = std::sync::Arc::clone(&notifications);
    store.subscribe(Box::new(move |_| {
        sink.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }));
    make_files(&dir.path().join("bulk"), 10_000, 10);

    let started = Instant::now();
    let summary = store
        .scan(ScanScope::Paths(vec![ScanPath {
            root_key: String::new(),
            rel_path: "bulk".to_owned(),
        }]))
        .unwrap();
    let taken = ms(started);
    let count = notifications.load(std::sync::atomic::Ordering::SeqCst);
    println!(
        "SC-007 1 万件の取り込み（{} 件）: {taken} ms、通知 {count} 回（基準 100 回以内）",
        summary.added
    );
    assert_eq!(summary.added, 10_000);
    assert!(count <= 100);
}

// ---- 005: unno:// の配信（SC-007・SC-009） ----

use unnotator_core::serve::{Budget, ResponseContext, respond_file};

fn sparse_file(dir: &TempDir, len: u64) -> std::path::PathBuf {
    let path = dir.path().join("big.bin");
    let file = std::fs::File::create(&path).unwrap();
    file.set_len(len).unwrap();
    path
}

#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn serve_ranges_of_a_one_gigabyte_file() {
    let dir = TempDir::new();
    let path = sparse_file(&dir, 1 << 30);
    let before = rss_kib();
    let mut worst_first_byte = 0;
    for header in [
        "bytes=0-1048575",
        "bytes=536870912-537919487",
        "bytes=-1048576",
        "bytes=0-",
    ] {
        let mut ctx = ResponseContext::new("application/x-test");
        ctx.range = Some(header);
        let started = Instant::now();
        let response = respond_file(&path, &ctx);
        let took = ms(started);
        worst_first_byte = worst_first_byte.max(took);
        assert_eq!(response.status, 206, "{header}");
        println!(
            "SC-007 {header}: {took} ms / {} バイト",
            response.body.len()
        );
    }
    let after = rss_kib();
    println!(
        "SC-007 メモリ {before:?} → {after:?} KiB（基準: 増加 64 MiB 以内）、最大の応答時間 {worst_first_byte} ms（基準 200 ms）"
    );
    assert!(worst_first_byte < 200);
    if let (Some(b), Some(a)) = (before, after) {
        assert!(
            a.saturating_sub(b) < 64 * 1024,
            "増加 {} KiB",
            a.saturating_sub(b)
        );
    }
}

#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn eight_concurrent_range_readers_do_not_stall_another_thread() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    let dir = TempDir::new();
    let path = Arc::new(sparse_file(&dir, 1 << 30));
    let budget = Arc::new(Budget::new(unnotator_core::serve::BYTE_BUDGET, 8));
    let running = Arc::new(AtomicBool::new(true));

    // 別のスレッドが、5 ms ごとに起きる。遅れが、停止の目安（UI のスレッドの代わり）
    let probe = {
        let running = Arc::clone(&running);
        std::thread::spawn(move || {
            let mut worst = 0u128;
            while running.load(Ordering::SeqCst) {
                let started = Instant::now();
                std::thread::sleep(std::time::Duration::from_millis(5));
                worst = worst.max(ms(started).saturating_sub(5));
            }
            worst
        })
    };
    let started = Instant::now();
    let readers: Vec<_> = (0..8)
        .map(|n| {
            let path = Arc::clone(&path);
            let budget = Arc::clone(&budget);
            std::thread::spawn(move || {
                for i in 0..50u64 {
                    let start = (n * 50 + i) * 4 * 1024 * 1024 % (1 << 30);
                    let header = format!("bytes={start}-{}", start + 4 * 1024 * 1024 - 1);
                    let mut ctx = ResponseContext::new("application/x-test");
                    ctx.range = Some(&header);
                    ctx.budget = Some(&budget);
                    assert_eq!(respond_file(&path, &ctx).status, 206);
                }
            })
        })
        .collect();
    for r in readers {
        r.join().unwrap();
    }
    let total = ms(started);
    running.store(false, Ordering::SeqCst);
    let worst = probe.join().unwrap();
    println!(
        "SC-009 8 本 × 50 回（4 MiB）: {total} ms、別スレッドの最大の遅れ {worst} ms（基準 50 ms）"
    );
    assert!(worst < 50, "遅れ {worst} ms");
}

// ---- 012: アセットの追加（上書きの影響の集計） ----

#[test]
#[ignore = "性能の計測。--ignored で実行する"]
fn overwrite_impact_for_a_thousand_paths_among_a_hundred_thousand_assets() {
    let dir = TempDir::new();
    ProjectStore::create(dir.path(), support::system_config(dir.path()))
        .unwrap()
        .close(None)
        .unwrap();
    {
        let conn = Connection::open(db_path(&dir)).unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        for i in 0..100_000 {
            tx.execute(
                "INSERT INTO assets (id, rel_path, file_size, mtime_ms, created_at, updated_at) \
                 VALUES (?1, ?2, 0, 0, 0, 0)",
                rusqlite::params![format!("a{i:06}"), format!("d{:03}/f{i:06}.bin", i % 100)],
            )
            .unwrap();
            // 各アセットにアノテーション 1 件。2 件に 1 件の割合で関係とグループに入れる
            tx.execute(
                "INSERT INTO annotations (id, asset_id, type, selector_json, z_order, created_at, updated_at) \
                 VALUES (?1, ?2, 'com.example.shape/shape', '{}', 0, 0, 0)",
                rusqlite::params![format!("n{i:06}"), format!("a{i:06}")],
            )
            .unwrap();
        }
        for i in (0..100_000).step_by(2) {
            let j = (i + 2) % 100_000;
            tx.execute(
                "INSERT INTO relations (id, type, from_id, to_id, created_at, updated_at) \
                 VALUES (?1, 'com.example.shape/link', ?2, ?3, 0, 0)",
                rusqlite::params![format!("r{i:06}"), format!("n{i:06}"), format!("n{j:06}")],
            )
            .unwrap();
        }
        for g in 0..10_000 {
            tx.execute(
                "INSERT INTO annotation_groups (id, type, created_at, updated_at) \
                 VALUES (?1, 'com.example.shape/set', 0, 0)",
                [format!("g{g:05}")],
            )
            .unwrap();
            for k in 0..5 {
                tx.execute(
                    "INSERT INTO group_members (group_id, annotation_id, position) VALUES (?1, ?2, ?3)",
                    rusqlite::params![format!("g{g:05}"), format!("n{:06}", g * 10 + k), k],
                )
                .unwrap();
            }
        }
        tx.commit().unwrap();
    }
    let store = support::open_store(dir.path());
    let paths: Vec<String> = (0..1_000)
        .map(|i| format!("d{:03}/f{:06}.bin", (i * 7) % 100, i * 7))
        .collect();
    let started = Instant::now();
    let impact = store.overwrite_impact(&paths).unwrap();
    let taken = ms(started);
    println!(
        "012 上書きの影響（アセット 10 万件・1,000 パス）: {taken} ms（{} 件）",
        impact.len()
    );
    assert_eq!(impact.len(), 1_000);
    assert!(taken < 500, "1,000 パスの集計が遅い: {taken} ms");
}
