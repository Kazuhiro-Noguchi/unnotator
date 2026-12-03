//! 012 T073: 書き出しの対象の解決・集計と、取り込みの作業場の計測（`#[ignore]`）。
//! 結果は `specs/012-import-export/perf.md` に書く。
//!
//! ```text
//! cargo test -p unnotator-core --test transfer_perf --release -- --ignored --nocapture --test-threads=1
//! ```
//!
//! 環境変数 `TRANSFER_PERF_COMMANDS`（既定 300000）で、取り込みのコマンド数を変えられる。
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::print_stdout)]

mod support;

use std::time::{Duration, Instant};

use rusqlite::Connection;
use support::{TempDir, create_annotation, open_store, read_conn};
use unnotator_core::command::Command;
use unnotator_core::project::ProjectStore;
use unnotator_core::transfer::scope::{
    AssetScope, TRANSFER_ID_LIMIT, TransferScope, resolve_scope, type_counts,
};

const ASSETS: usize = 100_000;
const ANNOTATIONS: usize = 300_000;
const BATCH: usize = 1_000;
const OWNER: &str = "com.example.importer";

fn commands_count() -> usize {
    std::env::var("TRANSFER_PERF_COMMANDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(300_000)
}

/// このプロセスの常駐メモリ（MiB）。取れなければ 0。
fn rss_mib() -> u64 {
    std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &std::process::id().to_string()])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map_or(0, |kib| kib / 1024)
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

/// 準備（計測の対象ではない）: 閉じた状態の `project.db` へ、直接行を入れる。
fn seed(dir: &TempDir, assets: usize, annotations: usize) {
    ProjectStore::create(dir.path(), support::system_config(dir.path()))
        .unwrap()
        .close(None)
        .map_err(|failed| failed.error)
        .unwrap();
    let conn = Connection::open(dir.path().join(".unnotator/project.db")).unwrap();
    let tx = conn.unchecked_transaction().unwrap();
    for l in 0..10 {
        tx.execute(
            "INSERT INTO labels (id, name, color, created_at, updated_at) VALUES (?1, ?2, '#112233', 0, 0)",
            rusqlite::params![format!("l{l}"), format!("label{l}")],
        )
        .unwrap();
    }
    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO assets (id, rel_path, file_size, mtime_ms, status, missing, created_at, updated_at) \
                 VALUES (?1, ?2, 0, 0, ?3, ?4, 0, 0)",
            )
            .unwrap();
        for i in 0..assets {
            let status = if i % 3 == 0 { "done" } else { "todo" };
            let missing = i64::from(i % 50 == 0);
            stmt.execute(rusqlite::params![
                format!("a{i:06}"),
                format!("dir{:03}/sub{:02}/img{i}.png", i % 500, (i / 500) % 10),
                status,
                missing
            ])
            .unwrap();
        }
    }
    {
        let mut stmt = tx
            .prepare(
                "INSERT INTO annotations (id, asset_id, type, selector_json, label_id, z_order, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, '{\"x\":1,\"y\":2,\"w\":3,\"h\":4}', ?4, ?5, 0, 0)",
            )
            .unwrap();
        for i in 0..annotations {
            let ty = match i % 3 {
                0 => "com.example.shape/box",
                1 => "com.example.shape/polygon",
                _ => "com.example.text/span",
            };
            stmt.execute(rusqlite::params![
                format!("n{i:08}"),
                format!("a{:06}", i % assets),
                ty,
                format!("l{}", i % 10),
                i as i64
            ])
            .unwrap();
        }
    }
    tx.commit().unwrap();
}

fn scope(assets: AssetScope, labels: Option<Vec<String>>) -> TransferScope {
    TransferScope {
        assets,
        label_ids: labels,
    }
}

fn time<T>(name: &str, f: impl FnOnce() -> T) -> T {
    let started = Instant::now();
    let value = f();
    println!("{name}: {:.1} ms", ms(started.elapsed()));
    value
}

#[test]
#[ignore = "計測。--ignored で実行する"]
fn scope_resolution_and_counts_100k_assets() {
    let dir = TempDir::new();
    seed(&dir, ASSETS, ANNOTATIONS);
    let store = open_store(dir.path());
    let conn = read_conn(dir.path());
    println!("--- 対象の解決・集計（アセット {ASSETS}・アノテーション {ANNOTATIONS}）");

    let all = time("resolve_scope: すべて", || {
        resolve_scope(&conn, &scope(AssetScope::All, None)).unwrap()
    });
    println!(
        "  件数 {}（missing 除外・上限 {TRANSFER_ID_LIMIT}）truncated={}",
        all.asset_ids.len(),
        all.truncated
    );
    let done = time("resolve_scope: 完了のみ", || {
        resolve_scope(&conn, &scope(AssetScope::Done, None)).unwrap()
    });
    println!("  件数 {}", done.asset_ids.len());
    let labels: Vec<String> = vec!["l1".into(), "l2".into()];
    let by_label = time("resolve_scope: すべて + ラベル 2 つ", || {
        resolve_scope(&conn, &scope(AssetScope::All, Some(labels.clone()))).unwrap()
    });
    println!("  件数 {}", by_label.asset_ids.len());
    let ids: Vec<String> = all
        .asset_ids
        .iter()
        .take(TRANSFER_ID_LIMIT)
        .cloned()
        .collect();
    let selected = time("resolve_scope: 選択 10 万件の ID", || {
        resolve_scope(&conn, &scope(AssetScope::Selected(ids.clone()), None)).unwrap()
    });
    println!("  件数 {}", selected.asset_ids.len());
    time("type_counts: すべて", || {
        type_counts(&conn, &scope(AssetScope::All, None)).unwrap()
    });
    time("type_counts: 完了のみ + ラベル 2 つ", || {
        type_counts(&conn, &scope(AssetScope::Done, Some(labels.clone()))).unwrap()
    });
    time("type_counts: 選択 10 万件の ID", || {
        type_counts(&conn, &scope(AssetScope::Selected(ids.clone()), None)).unwrap()
    });
    drop(store);
}

#[test]
#[ignore = "計測。--ignored で実行する"]
fn import_staging_append_commit_undo_redo() {
    let count = commands_count();
    let dir = TempDir::new();
    seed(&dir, ASSETS, 0);
    let mut store = open_store(dir.path());
    println!("--- 取り込みの作業場（{count} コマンド。1 回 {BATCH} 件。アセット {ASSETS}）");
    let rss0 = rss_mib();

    let stage = store.begin_import(OWNER, "インポート").unwrap();
    let mut worst_append = Duration::ZERO;
    let started = Instant::now();
    let mut done = 0usize;
    while done < count {
        let n = BATCH.min(count - done);
        let batch: Vec<Command> = (done..done + n)
            .map(|i| {
                create_annotation(
                    &format!("a{:06}", i % ASSETS),
                    &format!("{{\"x\":{i},\"y\":2,\"w\":3,\"h\":4}}"),
                )
            })
            .collect();
        let t = Instant::now();
        store.append_import(&stage, batch).unwrap();
        worst_append = worst_append.max(t.elapsed());
        done += n;
    }
    let append = started.elapsed();
    let rss1 = rss_mib();
    println!(
        "append 合計（コマンドの生成を含む）: {:.0} ms（{:.0} コマンド/秒）、1 回（{BATCH} 件）の最長 {:.2} ms",
        ms(append),
        count as f64 / append.as_secs_f64(),
        ms(worst_append)
    );
    println!(
        "メモリ（RSS）: 開始 {rss0} MiB → 溜めた後 {rss1} MiB（差 {} MiB。1 コマンドあたり約 {} B）",
        rss1.saturating_sub(rss0),
        rss1.saturating_sub(rss0) * 1024 * 1024 / count as u64
    );

    let t = Instant::now();
    store.commit_import(&stage).unwrap();
    println!("commit: {:.0} ms", ms(t.elapsed()));
    println!("メモリ（RSS）: commit 後 {} MiB", rss_mib());
    let conn = read_conn(dir.path());
    let n: i64 = conn
        .query_row("SELECT count(*) FROM annotations", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n as usize, count);

    let t = Instant::now();
    store.undo().unwrap().unwrap();
    println!("undo: {:.0} ms", ms(t.elapsed()));
    let t = Instant::now();
    store.redo().unwrap().unwrap();
    println!("redo: {:.0} ms", ms(t.elapsed()));
    let t = Instant::now();
    store.undo().unwrap().unwrap();
    println!("undo（2 回目）: {:.0} ms", ms(t.elapsed()));
    println!("メモリ（RSS）: 最後 {} MiB", rss_mib());
}
