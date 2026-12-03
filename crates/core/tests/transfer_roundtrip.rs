//! 012 T037: 取り込みの確定の往復（apply → undo → redo）と、作業場が許すコマンド。
//! 憲章 VI: 変更は Undo で元に戻り、Redo で再び入り、状態が一致する。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use support::{
    create_annotation, create_label, journal_entries, new_project, read_conn, row, snapshot,
};
use unnotator_core::command::{AnnotationPatch, Command, Status};
use unnotator_core::error::StoreError;

const OWNER: &str = "com.example.importer";

fn annotation(id: &str, asset: &str) -> Command {
    annotation_with_label(id, asset, "lbl")
}

fn annotation_with_label(id: &str, asset: &str, label_id: &str) -> Command {
    let Command::CreateAnnotation {
        target,
        annotation_type,
        selector_json,
        ..
    } = create_annotation(asset, "{\"x\":1}")
    else {
        unreachable!()
    };
    Command::CreateAnnotation {
        id: Some(id.to_owned()),
        target,
        annotation_type,
        type_version: None,
        selector_json,
        label_id: Some(label_id.to_owned()),
        attributes_json: None,
        summary: None,
        z_order: None,
        source: Some(OWNER.to_owned()),
    }
}

fn label() -> Command {
    let Command::CreateLabel { name, color, .. } = create_label("cat") else {
        unreachable!()
    };
    Command::CreateLabel {
        id: Some("lbl".to_owned()),
        name,
        name_i18n_json: None,
        color,
        hotkey: None,
        sort_order: None,
        hidden: None,
        applies_to_json: None,
    }
}

/// ラベル・アノテーション 3・関係・グループ（メンバーは同じ取り込みの中で作ったもの）・メモと状態。
fn import_commands() -> Vec<Command> {
    vec![
        label(),
        annotation("imp-a", "a1"),
        annotation("imp-b", "a1"),
        annotation("imp-c", "a2"),
        Command::CreateRelation {
            id: Some("imp-rel".to_owned()),
            relation_type: "com.example.shape/link".to_owned(),
            from_id: "imp-a".to_owned(),
            to_id: "imp-c".to_owned(),
            directed: None,
            label_id: None,
            attributes_json: None,
            source: Some(OWNER.to_owned()),
        },
        Command::CreateGroup {
            id: Some("imp-grp".to_owned()),
            group_type: "com.example.shape/set".to_owned(),
            ordered: None,
            label_id: None,
            attributes_json: None,
            members: vec!["imp-a".to_owned()],
            source: Some(OWNER.to_owned()),
        },
        Command::AddGroupMembers {
            group_id: "imp-grp".to_owned(),
            annotation_ids: vec!["imp-b".to_owned()],
            at: None,
        },
        Command::SetAssetNote {
            asset_id: "a1".to_owned(),
            note: Some("メモ".to_owned()),
        },
        Command::SetAssetStatus {
            asset_id: "a2".to_owned(),
            status: Status::Done,
        },
    ]
}

#[test]
fn commit_then_undo_then_redo_restores_exact_states() {
    let (dir, mut store) = new_project(&["a1", "a2"]);
    let before = snapshot(&read_conn(dir.path()));
    let stage = store.begin_import(OWNER, "インポート").unwrap();
    store.append_import(&stage, import_commands()).unwrap();
    store.commit_import(&stage).unwrap();
    let applied = snapshot(&read_conn(dir.path()));
    assert_ne!(applied, before);

    // 呼び出し側が決めた ID がそのまま使われる
    let conn = read_conn(dir.path());
    for id in ["imp-a", "imp-b", "imp-c"] {
        assert!(row(&conn, "annotations", id).is_some(), "{id}");
    }
    assert!(row(&conn, "relations", "imp-rel").is_some());
    assert!(row(&conn, "annotation_groups", "imp-grp").is_some());
    assert!(row(&conn, "labels", "lbl").is_some());

    // 履歴は 1 件。Undo 1 手で全部が消える
    assert_eq!(store.undo_state().undo_depth, 1);
    assert_eq!(journal_entries(dir.path()).len(), 1);
    store.undo().unwrap().expect("undo できる");
    assert_eq!(snapshot(&read_conn(dir.path())), before, "undo で戻る");
    assert!(!store.undo_state().can_undo);

    // Redo で全部が戻り、適用直後と一致する
    store.redo().unwrap().expect("redo できる");
    assert_eq!(snapshot(&read_conn(dir.path())), applied, "redo で再び入る");

    // もう一度往復しても同じ
    store.undo().unwrap().expect("undo できる");
    assert_eq!(snapshot(&read_conn(dir.path())), before);
    store.redo().unwrap().expect("redo できる");
    assert_eq!(snapshot(&read_conn(dir.path())), applied);
}

#[test]
fn one_invalid_inner_command_fails_the_whole_import() {
    for bad in [
        // 存在しないアノテーションへの関係
        Command::CreateRelation {
            id: None,
            relation_type: "t".to_owned(),
            from_id: "imp-a".to_owned(),
            to_id: "nope".to_owned(),
            directed: None,
            label_id: None,
            attributes_json: None,
            source: None,
        },
        // 同じ ID の重複
        annotation("imp-a", "a1"),
        // 存在しないラベル
        annotation_with_label("imp-z", "a1", "nope"),
    ] {
        let (dir, mut store) = new_project(&["a1", "a2"]);
        let before = snapshot(&read_conn(dir.path()));
        let stage = store.begin_import(OWNER, "x").unwrap();
        store.append_import(&stage, import_commands()).unwrap();
        store.append_import(&stage, vec![bad]).unwrap();
        assert!(store.commit_import(&stage).is_err());
        assert_eq!(snapshot(&read_conn(dir.path())), before, "何も入らない");
        assert!(journal_entries(dir.path()).is_empty());
        assert!(!store.undo_state().can_undo);
        assert!(store.edit_lock().is_none());
    }
}

#[test]
fn update_delete_and_nested_transactions_are_invalid_commands() {
    let (dir, mut store) = new_project(&["a1"]);
    let before = snapshot(&read_conn(dir.path()));
    let stage = store.begin_import(OWNER, "x").unwrap();
    let forbidden = [
        Command::UpdateAnnotation {
            id: "a".to_owned(),
            patch: AnnotationPatch::default(),
        },
        Command::DeleteAnnotation { id: "a".to_owned() },
        Command::DeleteRelation { id: "r".to_owned() },
        Command::DeleteGroup { id: "g".to_owned() },
        Command::RemoveGroupMembers {
            group_id: "g".to_owned(),
            annotation_ids: vec![],
        },
        Command::DeleteLabel {
            id: "l".to_owned(),
            disposition: None,
        },
        Command::DeleteAsset {
            asset_id: "a1".to_owned(),
        },
        Command::Transaction { commands: vec![] },
        Command::Transaction {
            commands: vec![create_label("x")],
        },
    ];
    for command in forbidden {
        let name = command.name();
        // 許す 1 件と一緒でも、その回の分は 1 件も入らない
        let err = store
            .append_import(&stage, vec![create_label("ok"), command])
            .unwrap_err();
        assert!(
            matches!(err, StoreError::InvalidCommand(_)),
            "{name}: {err}"
        );
        assert_eq!(err.code(), "invalid_command");
    }
    store.commit_import(&stage).unwrap();
    assert_eq!(
        snapshot(&read_conn(dir.path())),
        before,
        "何も溜まっていない"
    );
}

#[test]
fn only_the_contract_list_is_allowed_and_each_command_is_size_checked() {
    use unnotator_core::command::{AttributeScope, ItemRef};
    use unnotator_core::transfer::staging::COMMAND_BYTES_LIMIT;

    let (_dir, mut store) = new_project(&["a1"]);
    let stage = store.begin_import(OWNER, "x").unwrap();
    // 契約（ipc-additions.md の 4）の一覧は、すべて通る
    let item = ItemRef {
        asset_id: "a1".to_owned(),
        item_key: "1".to_owned(),
        provider: "p".to_owned(),
    };
    let allowed = vec![
        label(),
        annotation("imp-a", "a1"),
        annotation("imp-b", "a1"),
        Command::CreateRelation {
            id: None,
            relation_type: "t".to_owned(),
            from_id: "imp-a".to_owned(),
            to_id: "imp-b".to_owned(),
            directed: None,
            label_id: None,
            attributes_json: None,
            source: None,
        },
        Command::CreateGroup {
            id: None,
            group_type: "t".to_owned(),
            ordered: None,
            label_id: None,
            attributes_json: None,
            members: vec![],
            source: None,
        },
        Command::AddGroupMembers {
            group_id: "g".to_owned(),
            annotation_ids: vec![],
            at: None,
        },
        Command::SetAssetStatus {
            asset_id: "a1".to_owned(),
            status: Status::Done,
        },
        Command::SetItemStatus {
            item: item.clone(),
            status: Status::Done,
        },
        Command::SetAssetAttributes {
            asset_id: "a1".to_owned(),
            attributes_json: "{}".to_owned(),
        },
        Command::SetItemAttributes {
            item: item.clone(),
            attributes_json: "{}".to_owned(),
        },
        Command::SetAssetNote {
            asset_id: "a1".to_owned(),
            note: None,
        },
        Command::SetAttributeSchema {
            scope: AttributeScope::Asset,
            target: "t".to_owned(),
            schema_json: "{}".to_owned(),
        },
    ];
    assert_eq!(store.append_import(&stage, allowed).unwrap(), 12);
    // 一覧にないものは、権限の表が許しても作業場では許さない
    for command in [
        Command::SetAssetMetadata {
            asset_id: "a1".to_owned(),
            namespace: OWNER.to_owned(),
            metadata_json: "{}".to_owned(),
        },
        Command::MoveGroupMember {
            group_id: "g".to_owned(),
            annotation_id: "a".to_owned(),
            to_position: 0,
        },
        Command::DeleteAttributeSchema {
            scope: AttributeScope::Asset,
            target: "t".to_owned(),
        },
        Command::RelinkAsset {
            asset_id: "a1".to_owned(),
            root_key: "r".to_owned(),
            rel_path: "p".to_owned(),
        },
        Command::SyncAssets {
            added: vec![],
            updated: vec![],
            went_missing: vec![],
            restored: vec![],
            reclassified: vec![],
        },
    ] {
        let name = command.name();
        let err = store.append_import(&stage, vec![command]).unwrap_err();
        assert_eq!(err.code(), "invalid_command", "{name}");
    }
    // 1 件ごとの大きさ。上限ちょうどの付近を境に、超えた 1 件だけが拒否される
    let big = |n: usize| create_annotation("a1", &format!("\"{}\"", "x".repeat(n)));
    let err = store
        .append_import(&stage, vec![big(COMMAND_BYTES_LIMIT)])
        .unwrap_err();
    assert_eq!(err.code(), "size_limit");
    assert_eq!(
        store
            .append_import(&stage, vec![big(COMMAND_BYTES_LIMIT / 2)])
            .unwrap(),
        13
    );
}
