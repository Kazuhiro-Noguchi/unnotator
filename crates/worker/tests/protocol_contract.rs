//! 契約（`protocol.ts`）と Rust の定数・一覧の一致の試験。T008（先に書く）。
//!
//! `PROTOCOL_TS`（契約の本文）から、版・エラーコード・メソッド表を取り出し、
//! Rust 側と突き合わせる。ズレたら CI が落ちる（research R12）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeSet;

use unnotator_worker::PROTOCOL_TS;
use unnotator_worker::error::ERROR_CODES;
use unnotator_worker::message::{
    CORE_TO_WORKER_NOTIFICATIONS, CORE_TO_WORKER_REQUESTS, PROTOCOL_VERSION,
    WORKER_TO_CORE_NOTIFICATIONS, WORKER_TO_CORE_REQUESTS,
};

/// `export <kind> <name> ... {` から、対応する閉じ（行頭の `}`）までの行。
fn block(name: &str) -> Vec<&'static str> {
    let mut lines = PROTOCOL_TS.lines();
    let start = format!("export interface {name} {{");
    let start_const = format!("export const {name} = {{");
    lines
        .by_ref()
        .find(|l| l.starts_with(&start) || l.starts_with(&start_const))
        .unwrap_or_else(|| panic!("protocol.ts に {name} がありません"));
    lines.take_while(|l| !l.starts_with('}')).collect()
}

fn method_names(interface: &str) -> BTreeSet<String> {
    block(interface)
        .into_iter()
        // メンバーはインデント 2 の行だけ（入れ子の中身は 4 以上）
        .filter(|l| l.starts_with("  ") && !l.starts_with("   "))
        .filter_map(|l| l.trim().split_once(':').map(|(key, _)| key.trim().to_owned()))
        .map(|key| key.trim_matches('\'').to_owned())
        .collect()
}

fn rust_set(list: &[&str]) -> BTreeSet<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

#[test]
fn protocol_version_matches() {
    let line = PROTOCOL_TS
        .lines()
        .find(|l| l.starts_with("export const PROTOCOL_VERSION"))
        .expect("PROTOCOL_VERSION の行");
    let value: u32 = line
        .split('=')
        .nth(1)
        .and_then(|rhs| rhs.split_whitespace().next())
        .and_then(|v| v.parse().ok())
        .expect("版の数");
    assert_eq!(value, PROTOCOL_VERSION);
}

#[test]
fn error_codes_match() {
    let ts: BTreeSet<(String, i64)> = block("ErrorCodes")
        .into_iter()
        .filter_map(|l| {
            let l = l.trim();
            let (name, value) = l.split_once(':')?;
            let value = value.trim().trim_end_matches(',');
            Some((name.trim().to_owned(), value.parse().ok()?))
        })
        .collect();
    assert!(!ts.is_empty(), "ErrorCodes を読めていない");
    let rust: BTreeSet<(String, i64)> = ERROR_CODES
        .iter()
        .map(|(name, code)| ((*name).to_owned(), *code))
        .collect();
    assert_eq!(rust, ts);
}

#[test]
fn method_tables_match() {
    let cases: [(&str, &[&str]); 4] = [
        ("CoreToWorkerRequests", CORE_TO_WORKER_REQUESTS),
        ("CoreToWorkerNotifications", CORE_TO_WORKER_NOTIFICATIONS),
        ("WorkerToCoreRequests", WORKER_TO_CORE_REQUESTS),
        ("WorkerToCoreNotifications", WORKER_TO_CORE_NOTIFICATIONS),
    ];
    for (interface, rust) in cases {
        let ts = method_names(interface);
        assert!(!ts.is_empty(), "{interface} を読めていない");
        assert_eq!(rust_set(rust), ts, "{interface} が一致しない");
    }
}

/// 権限表（`host-api-permissions.json` の `workerMethods`）と、契約のメソッド表が一致する。
/// 表に無い `host/*` は拒否されるので、足し忘れは「使えない」になる。気づけるように突き合わせる。
#[test]
fn worker_methods_permission_table_matches_the_contract() {
    let table: serde_json::Value =
        serde_json::from_str(unnotator_extensions::gate::TABLE_JSON).expect("表は JSON");
    let in_table: BTreeSet<String> = table["workerMethods"]
        .as_object()
        .expect("workerMethods がある")
        .keys()
        .cloned()
        .collect();
    assert_eq!(in_table, rust_set(WORKER_TO_CORE_REQUESTS));
}
