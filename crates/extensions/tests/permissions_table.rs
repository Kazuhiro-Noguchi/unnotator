//! SC-010: 拡張機能の枠の隔離は変わらない。
//! 権限表（`host-api-permissions.json`）のメソッド名・権限名の集合を既知の一覧で固定する。
//! 表を変えるときは、このテストの一覧も同じ変更で更新する（変更に気づくための固定）。

use std::collections::BTreeSet;

const TABLE: &str = include_str!("../host-api-permissions.json");

fn keys(value: &serde_json::Value, name: &str) -> BTreeSet<String> {
    value[name]
        .as_object()
        .unwrap_or_else(|| panic!("{name} はオブジェクト"))
        .keys()
        .cloned()
        .collect()
}

#[test]
fn permission_names_are_fixed() {
    let table: serde_json::Value = serde_json::from_str(TABLE).expect("JSON");
    let got: Vec<&str> = table["permissions"]
        .as_array()
        .expect("配列")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert_eq!(got, PERMISSIONS);
}

#[test]
fn method_names_are_fixed() {
    let table: serde_json::Value = serde_json::from_str(TABLE).expect("JSON");
    let expected: BTreeSet<String> = METHODS.iter().map(|s| (*s).to_owned()).collect();
    assert_eq!(keys(&table, "methods"), expected);
}

#[test]
fn worker_methods_and_commands_are_fixed() {
    let table: serde_json::Value = serde_json::from_str(TABLE).expect("JSON");
    let w: BTreeSet<String> = WORKER_METHODS.iter().map(|s| (*s).to_owned()).collect();
    let c: BTreeSet<String> = COMMANDS.iter().map(|s| (*s).to_owned()).collect();
    assert_eq!(keys(&table, "workerMethods"), w);
    assert_eq!(keys(&table, "commands"), c);
}

const PERMISSIONS: &[&str] = &[
    "project.read",
    "project.write",
    "fs.export",
    "fs.import",
    "assets.write",
    "python.spawn",
    "network",
];

const METHODS: &[&str] = &[
    "annotationTypes.register",
    "annotations.create",
    "annotations.onDidChange",
    "annotations.query",
    "annotations.remove",
    "annotations.suggest",
    "annotations.transaction",
    "annotations.update",
    "assets.current",
    "assets.get",
    "assets.getItem",
    "assets.onDidChangeCurrent",
    "assets.read",
    "assets.readText",
    "assets.setMetadata",
    "assets.setStatus",
    "assets.url",
    "commands.execute",
    "commands.register",
    "context.set",
    "editors.register",
    "export.readAsset",
    "export.writeFile",
    "exporters.register",
    "extension",
    "extensions.getApi",
    "groups.create",
    "groups.query",
    "groups.remove",
    "groups.setMembers",
    "groups.update",
    "i18n.locale",
    "i18n.t",
    "import.readFile",
    "import.writeAsset",
    "importers.register",
    "items.register",
    "labels.active",
    "labels.attributeSchema",
    "labels.list",
    "labels.onDidChange",
    "labels.onDidChangeActive",
    "log",
    "previewers.register",
    "projectFiles.read",
    "projectFiles.write",
    "python.readBlob",
    "python.request",
    "relations.create",
    "relations.query",
    "relations.remove",
    "relations.update",
    "selection.get",
    "selection.onDidChange",
    "selection.set",
    "settings.get",
    "settings.onDidChange",
    "storage.get",
    "storage.set",
    "tools.activate",
    "tools.active",
    "tools.onDidChange",
    "ui.confirm",
    "ui.notify",
    "ui.setStatusBarItem",
    "ui.showView",
    "views.register",
];

const WORKER_METHODS: &[&str] = &["host/getAsset", "host/listLabels", "host/queryAnnotations"];

const COMMANDS: &[&str] = &[
    "add_group_members",
    "create_annotation",
    "create_group",
    "create_label",
    "create_relation",
    "delete_annotation",
    "delete_asset",
    "delete_attribute_schema",
    "delete_group",
    "delete_label",
    "delete_relation",
    "move_group_member",
    "relink_asset",
    "remove_group_members",
    "set_asset_attributes",
    "set_asset_metadata",
    "set_asset_note",
    "set_asset_status",
    "set_attribute_schema",
    "set_item_attributes",
    "set_item_metadata",
    "set_item_status",
    "set_plugin_data",
    "sync_assets",
    "update_annotation",
    "update_group",
    "update_label",
    "update_relation",
];

/// 枠の経路（`ext_*`）の IPC の集合も固定する。新しく増やすときは、`ext_check_method` を通すか、
/// 画面専用であることを確かめてから、この一覧を更新する。
/// `ext_output_tail` と `ext_host_log` は画面（出力ビュー・アプリ本体の計測）専用で、拡張機能の枠からは呼べない（011）。
const EXT_COMMANDS: &[&str] = &[
    "ext_annotations_query",
    "ext_apply_command",
    "ext_asset_get",
    "ext_asset_read",
    "ext_groups_query",
    "ext_host_log",
    "ext_item_get",
    "ext_labels_list",
    "ext_log",
    "ext_method_allowed",
    "ext_output_tail",
    "ext_project_file_read",
    "ext_project_file_write",
    "ext_relations_query",
    "ext_schemas_list",
    "ext_storage_get",
    "ext_storage_set",
];

#[test]
fn ext_ipc_commands_registered_in_the_app_are_fixed() {
    let lib = include_str!("../../../src-tauri/src/lib.rs");
    let mut got: Vec<&str> = lib
        .match_indices("extension_commands::ext_")
        .map(|(at, _)| {
            let rest = &lib[at + "extension_commands::".len()..];
            let end = rest
                .find(|c: char| !(c.is_ascii_lowercase() || c == '_'))
                .unwrap_or(rest.len());
            &rest[..end]
        })
        .collect();
    got.sort_unstable();
    got.dedup();
    assert_eq!(got, EXT_COMMANDS);
}

#[test]
fn asset_transfer_methods_need_their_permissions() {
    let table: serde_json::Value = serde_json::from_str(TABLE).expect("JSON");
    // 書き出しで読むのは、すでにあるアセット（project.read）。取り込みでファイルを足すのは assets.write。
    assert_eq!(table["methods"]["export.readAsset"], "project.read");
    assert_eq!(table["methods"]["import.writeAsset"], "assets.write");
}
