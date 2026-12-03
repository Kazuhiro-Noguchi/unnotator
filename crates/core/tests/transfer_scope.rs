//! 012 T005: 書き出しの対象（`resolve_scope`・`type_counts`）。読み取り専用。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use rusqlite::Connection;
use support::{create_annotation, create_label, new_project, read_conn, snapshot, working_db_path};
use unnotator_core::command::{Command, Status};
use unnotator_core::transfer::scope::{
    AssetScope, TRANSFER_ID_LIMIT, TransferScope, TypeCount, resolve_scope, type_counts,
};

fn scope(assets: AssetScope, label_ids: Option<Vec<&str>>) -> TransferScope {
    TransferScope {
        assets,
        label_ids: label_ids.map(|v| v.into_iter().map(str::to_owned).collect()),
    }
}

fn ids(conn: &Connection, s: &TransferScope) -> Vec<String> {
    let mut v = resolve_scope(conn, s).unwrap().asset_ids;
    v.sort();
    v
}

/// 作業用の複製へ直接書く（テストの準備。missing は走査の結果なので、コマンドを通さない）。
fn raw(dir: &std::path::Path) -> Connection {
    Connection::open(working_db_path(dir)).unwrap()
}

fn annotation_of(asset: &str, ty: &str, label: Option<&str>) -> Command {
    let mut c = create_annotation(asset, "{}");
    if let Command::CreateAnnotation {
        annotation_type,
        label_id,
        ..
    } = &mut c
    {
        *annotation_type = ty.to_owned();
        *label_id = label.map(str::to_owned);
    }
    c
}

fn label_with_id(name: &str, id: &str) -> Command {
    let mut c = create_label(name);
    if let Command::CreateLabel { id: i, .. } = &mut c {
        *i = Some(id.to_owned());
    }
    c
}

#[test]
fn all_done_and_selected_exclude_missing() {
    let (dir, mut store) = new_project(&["a1", "a2", "a3", "a4"]);
    for id in ["a1", "a2"] {
        store
            .apply_command(Command::SetAssetStatus {
                asset_id: id.into(),
                status: Status::Done,
            })
            .unwrap();
    }
    raw(dir.path())
        .execute("UPDATE assets SET missing = 1 WHERE id IN ('a2', 'a4')", [])
        .unwrap();
    let conn = read_conn(dir.path());

    assert_eq!(ids(&conn, &scope(AssetScope::All, None)), ["a1", "a3"]);
    assert_eq!(ids(&conn, &scope(AssetScope::Done, None)), ["a1"]);
    let selected = AssetScope::Selected(vec!["a2".into(), "a3".into(), "a4".into(), "zz".into()]);
    assert_eq!(ids(&conn, &scope(selected, None)), ["a3"]);
    assert!(
        !resolve_scope(&conn, &scope(AssetScope::All, None))
            .unwrap()
            .truncated
    );
}

#[test]
fn label_filter_keeps_assets_with_an_annotation_of_those_labels() {
    let (dir, mut store) = new_project(&["a1", "a2", "a3"]);
    store.apply_command(label_with_id("p", "L1")).unwrap();
    store.apply_command(label_with_id("c", "L2")).unwrap();
    store
        .apply_command(annotation_of("a1", "x/y", Some("L1")))
        .unwrap();
    store
        .apply_command(annotation_of("a2", "x/y", Some("L2")))
        .unwrap();
    store
        .apply_command(annotation_of("a3", "x/y", None))
        .unwrap();
    let conn = read_conn(dir.path());

    assert_eq!(
        ids(&conn, &scope(AssetScope::All, Some(vec!["L1"]))),
        ["a1"]
    );
    assert_eq!(
        ids(&conn, &scope(AssetScope::All, Some(vec!["L1", "L2"]))),
        ["a1", "a2"]
    );
    assert!(ids(&conn, &scope(AssetScope::All, Some(vec![]))).is_empty());
    assert_eq!(ids(&conn, &scope(AssetScope::All, None)).len(), 3);
}

#[test]
fn type_counts_group_by_type_in_scope_and_omit_zero() {
    let (dir, mut store) = new_project(&["a1", "a2", "a3"]);
    store.apply_command(label_with_id("p", "L1")).unwrap();
    store
        .apply_command(annotation_of("a1", "t/box", Some("L1")))
        .unwrap();
    store
        .apply_command(annotation_of("a1", "t/box", None))
        .unwrap();
    store
        .apply_command(annotation_of("a2", "t/poly", Some("L1")))
        .unwrap();
    store
        .apply_command(annotation_of("a3", "t/text", None))
        .unwrap();
    store
        .apply_command(Command::SetAssetStatus {
            asset_id: "a1".into(),
            status: Status::Done,
        })
        .unwrap();
    raw(dir.path())
        .execute("UPDATE assets SET missing = 1 WHERE id = 'a3'", [])
        .unwrap();
    let conn = read_conn(dir.path());
    let tc = |ty: &str, count: u64| TypeCount {
        r#type: ty.to_owned(),
        count,
    };

    // missing の a3 の種別は出さない。
    assert_eq!(
        type_counts(&conn, &scope(AssetScope::All, None)).unwrap(),
        vec![tc("t/box", 2), tc("t/poly", 1)]
    );
    assert_eq!(
        type_counts(&conn, &scope(AssetScope::Done, None)).unwrap(),
        vec![tc("t/box", 2)]
    );
    assert_eq!(
        type_counts(&conn, &scope(AssetScope::All, Some(vec!["L1"]))).unwrap(),
        vec![tc("t/box", 1), tc("t/poly", 1)]
    );
    assert!(
        type_counts(&conn, &scope(AssetScope::Selected(vec![]), None))
            .unwrap()
            .is_empty()
    );
}

#[test]
fn more_than_the_id_limit_is_truncated_to_the_limit() {
    let (dir, store) = new_project(&["a1"]);
    {
        let conn = raw(dir.path());
        let tx = conn.unchecked_transaction().unwrap();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO assets (id, rel_path, file_size, mtime_ms, created_at, updated_at) \
                     VALUES (?1, ?2, 0, 0, 0, 0)",
                )
                .unwrap();
            for i in 0..TRANSFER_ID_LIMIT {
                stmt.execute([format!("b{i:06}"), format!("b{i:06}.bin")])
                    .unwrap();
            }
        }
        tx.commit().unwrap();
    }
    let conn = read_conn(dir.path());
    // a1 を含めて 100,001 件。
    let all = resolve_scope(&conn, &scope(AssetScope::All, None)).unwrap();
    assert_eq!(all.asset_ids.len(), TRANSFER_ID_LIMIT);
    assert!(all.truncated);
    drop(store);
}

#[test]
fn resolving_does_not_change_the_project() {
    let (dir, mut store) = new_project(&["a1"]);
    store
        .apply_command(annotation_of("a1", "t/box", None))
        .unwrap();
    let conn = read_conn(dir.path());
    let before = snapshot(&conn);
    resolve_scope(&conn, &scope(AssetScope::All, None)).unwrap();
    type_counts(&conn, &scope(AssetScope::All, None)).unwrap();
    assert_eq!(snapshot(&conn), before);
}

#[test]
fn the_scope_has_the_documented_json_shape() {
    let s: TransferScope =
        serde_json::from_str(r#"{"assets":{"selected":["a"]},"labelIds":null}"#).unwrap();
    assert_eq!(s, scope(AssetScope::Selected(vec!["a".into()]), None));
    let s: TransferScope = serde_json::from_str(r#"{"assets":"done","labelIds":["L"]}"#).unwrap();
    assert_eq!(s, scope(AssetScope::Done, Some(vec!["L"])));
}
