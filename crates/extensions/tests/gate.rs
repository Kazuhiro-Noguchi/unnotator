//! 権限の門（research.md R7、contracts/host-api-gate.md）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::collections::BTreeSet;
use std::path::PathBuf;

use serde_json::Value;
use support::{TempDir, manifest};
use unnotator_extensions::consent::ConsentStore;
use unnotator_extensions::gate::{self, GateError};
use unnotator_extensions::manifest::Manifest;
use unnotator_extensions::registry::{
    ExtensionEntry, Origin, RawExtension, Registry, RegistryInput,
};
use unnotator_extensions::state::ExtensionsState;

fn entry_with(permissions: &[&str], disabled: bool) -> ExtensionEntry {
    let raw = RawExtension::new(
        PathBuf::from("/ext"),
        Origin::Installed,
        Manifest::from_value(
            manifest("com.example.text", "1.0.0")
                .permissions(permissions)
                .build(),
        )
        .unwrap(),
    );
    let mut state = ExtensionsState::default();
    if disabled {
        state.set_disabled("com.example.text", true);
    }
    let registry = Registry::build(RegistryInput {
        installed: &[raw],
        state: &state,
        app_api_version: "0.0.1",
    });
    registry.entry("com.example.text").unwrap().clone()
}

fn entry(permissions: &[&str]) -> ExtensionEntry {
    entry_with(permissions, false)
}

fn store(tmp: &TempDir) -> ConsentStore {
    ConsentStore::open(&tmp.data_dir().join("permissions.json"))
}

#[test]
fn undeclared_permission_is_denied() {
    let tmp = TempDir::new();
    let consent = store(&tmp);
    let e = entry(&["project.read"]);
    assert!(matches!(
        gate::check_permission(&consent, &e, "project.write"),
        Err(GateError::Denied { .. })
    ));
}

#[test]
fn declared_but_not_consented_needs_consent() {
    let tmp = TempDir::new();
    let consent = store(&tmp);
    let e = entry(&["project.read", "network"]);
    assert_eq!(
        gate::check_permission(&consent, &e, "project.read"),
        Err(GateError::NeedsConsent {
            permission: "project.read".to_owned(),
            warning: false
        })
    );
    assert_eq!(
        gate::check_permission(&consent, &e, "network"),
        Err(GateError::NeedsConsent {
            permission: "network".to_owned(),
            warning: true
        })
    );
}

#[test]
fn consented_is_allowed_and_revoke_closes_it_again() {
    let tmp = TempDir::new();
    let mut consent = store(&tmp);
    let e = entry(&["project.read"]);
    consent.grant(&e, &["project.read".to_owned()]).unwrap();
    assert_eq!(gate::check_permission(&consent, &e, "project.read"), Ok(()));
    consent
        .revoke(&e.id, &e.version, &["project.read".to_owned()])
        .unwrap();
    assert!(matches!(
        gate::check_permission(&consent, &e, "project.read"),
        Err(GateError::NeedsConsent { .. })
    ));
}

#[test]
fn unknown_permission_is_rejected() {
    let tmp = TempDir::new();
    let consent = store(&tmp);
    let e = entry(&["project.read"]);
    assert_eq!(
        gate::check_permission(&consent, &e, "root.everything"),
        Err(GateError::UnknownPermission("root.everything".to_owned()))
    );
}

#[test]
fn a_disabled_extension_gets_nothing_even_with_consent() {
    let tmp = TempDir::new();
    let mut consent = store(&tmp);
    let e = entry_with(&["project.read"], true);
    consent.grant(&e, &["project.read".to_owned()]).unwrap();
    assert_eq!(
        gate::check_permission(&consent, &e, "project.read"),
        Err(GateError::Disabled)
    );
    assert_eq!(
        gate::check_method(&consent, &e, "selection.get"),
        Err(GateError::Disabled)
    );
}

#[test]
fn methods_resolve_through_the_table() {
    let tmp = TempDir::new();
    let mut consent = store(&tmp);
    let e = entry(&["project.read"]);
    // 権限が要らないメソッドは、宣言も同意も要らない
    assert_eq!(gate::check_method(&consent, &e, "selection.get"), Ok(()));
    assert_eq!(gate::check_method(&consent, &e, "storage.set"), Ok(()));
    // 要るメソッドは、同意が要る
    assert!(matches!(
        gate::check_method(&consent, &e, "assets.get"),
        Err(GateError::NeedsConsent { .. })
    ));
    consent.grant(&e, &["project.read".to_owned()]).unwrap();
    assert_eq!(gate::check_method(&consent, &e, "assets.get"), Ok(()));
    // 宣言していない権限のメソッドは拒否
    assert!(matches!(
        gate::check_method(&consent, &e, "export.writeFile"),
        Err(GateError::Denied { .. })
    ));
    // 表にないメソッドは拒否
    assert_eq!(
        gate::check_method(&consent, &e, "fs.rm_rf"),
        Err(GateError::UnknownMethod("fs.rm_rf".to_owned()))
    );
}

#[test]
fn commands_resolve_through_the_table_and_closed_ones_stay_closed() {
    let tmp = TempDir::new();
    let mut consent = store(&tmp);
    let e = entry(&["project.write"]);
    consent
        .grant(
            &e,
            &["project.write".to_owned()],
        )
        .unwrap();
    assert_eq!(
        gate::check_command(&consent, &e, "create_annotation"),
        Ok(())
    );
    assert_eq!(gate::check_command(&consent, &e, "create_label"), Ok(()));
    assert_eq!(
        gate::check_command(&consent, &e, "set_asset_status"),
        Ok(())
    );
    // 取り込みで使うメモ・属性のコマンドは、project.write で通る（012 の決定）
    for name in ["set_asset_note", "set_asset_attributes", "set_item_attributes"] {
        assert_eq!(gate::check_command(&consent, &e, name), Ok(()), "{name}");
    }
    // 拡張機能には開かないコマンドは、権限があっても通らない
    for name in ["sync_assets", "relink_asset", "delete_asset", "set_plugin_data"] {
        assert_eq!(
            gate::check_command(&consent, &e, name),
            Err(GateError::NotOpen(name.to_owned())),
            "{name}"
        );
    }
    assert_eq!(
        gate::check_command(&consent, &e, "no_such_command"),
        Err(GateError::UnknownMethod("no_such_command".to_owned()))
    );
}

// --- 共有の表（TS も同じファイルを読む） ---

fn table() -> Value {
    serde_json::from_str(gate::TABLE_JSON).expect("表は JSON")
}

#[test]
fn table_permissions_match_the_manifest_schema() {
    let schema: Value = serde_json::from_str(unnotator_extensions::MANIFEST_SCHEMA).unwrap();
    let in_schema: BTreeSet<String> = schema["properties"]["permissions"]["items"]["enum"]
        .as_array()
        .expect("スキーマに権限の列挙がある")
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    let in_table: BTreeSet<String> = table()["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    assert_eq!(in_table, in_schema);
}

#[test]
fn every_method_and_command_names_a_known_permission_or_none() {
    let t = table();
    let known: BTreeSet<&str> = t["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    for (name, value) in t["methods"].as_object().unwrap() {
        match value {
            Value::Null => {}
            Value::String(p) => assert!(known.contains(p.as_str()), "{name} -> {p}"),
            other => panic!("{name}: {other}"),
        }
    }
    for (name, value) in t["commands"].as_object().unwrap() {
        match value {
            Value::Bool(false) => {}
            Value::String(p) => assert!(known.contains(p.as_str()), "{name} -> {p}"),
            other => panic!("{name}: {other}"),
        }
    }
}

#[test]
fn command_table_covers_every_core_command_except_transaction() {
    let t = table();
    let in_table: BTreeSet<&str> = t["commands"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    let in_core: BTreeSet<&str> = unnotator_core::command::COMMAND_NAMES
        .iter()
        .copied()
        .filter(|n| *n != "transaction")
        .collect();
    assert_eq!(in_table, in_core, "コマンドを足したら、表にも足す");
}

#[test]
fn table_covers_the_host_api_surface() {
    let t = table();
    let methods: BTreeSet<&str> = t["methods"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    for required in [
        "assets.get",
        "assets.url",
        "assets.read",
        "assets.readText",
        "assets.setMetadata",
        "assets.setStatus",
        "annotations.query",
        "annotations.create",
        "annotations.transaction",
        "annotations.suggest",
        "relations.query",
        "groups.setMembers",
        "labels.list",
        "labels.active",
        "selection.get",
        "extensions.getApi",
        "python.request",
        "projectFiles.read",
        "projectFiles.write",
        "storage.get",
        "storage.set",
        "settings.get",
        "ui.notify",
        "i18n.t",
        "export.writeFile",
        "import.readFile",
    ] {
        assert!(methods.contains(required), "表に無い: {required}");
    }
}

// --- 010: ワーカー → コアの `host/*`（`workerMethods` の表）---

#[test]
fn worker_methods_need_the_read_permissions() {
    for (method, permission) in [
        ("host/getAsset", "project.read"),
        ("host/queryAnnotations", "project.read"),
        ("host/listLabels", "project.read"),
    ] {
        assert_eq!(gate::required_for_worker_method(method), Ok(permission), "{method}");
    }
}

#[test]
fn worker_methods_table_names_only_known_permissions_and_no_writes() {
    let t = table();
    let known: BTreeSet<&str> = t["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let worker = t["workerMethods"].as_object().expect("workerMethods の表がある");
    assert_eq!(worker.len(), 3, "読み取りの 3 つだけ");
    for (name, value) in worker {
        assert!(name.starts_with("host/"), "{name}");
        let permission = value.as_str().expect("権限の名前");
        assert!(known.contains(permission), "{name} -> {permission}");
        assert!(permission.ends_with(".read"), "ワーカーに書き込みの権限は無い: {name} -> {permission}");
    }
}

#[test]
fn unknown_worker_methods_are_refused() {
    for method in ["host/applyCommand", "host/writeAnnotation", "host/", "getAsset", "assets.get", ""] {
        assert!(
            matches!(gate::required_for_worker_method(method), Err(GateError::UnknownMethod(_))),
            "{method:?}"
        );
    }
}

#[test]
fn worker_method_checks_follow_declaration_consent_and_enabled() {
    let tmp = TempDir::new();
    let mut consent = store(&tmp);
    // 宣言していない
    let other = entry(&["project.write"]);
    assert!(matches!(
        gate::check_worker_method(&consent, &other, "host/getAsset"),
        Err(GateError::Denied { .. })
    ));
    let e = entry(&["project.read"]);
    // 宣言したが、同意が無い
    assert!(matches!(
        gate::check_worker_method(&consent, &e, "host/listLabels"),
        Err(GateError::NeedsConsent { .. })
    ));
    // 同意した
    consent.grant(&e, &["project.read".to_owned()]).unwrap();
    assert_eq!(gate::check_worker_method(&consent, &e, "host/listLabels"), Ok(()));
    // 有効でない拡張機能は、同意があっても何も許されない
    let off = entry_with(&["project.read"], true);
    consent.grant(&off, &["project.read".to_owned()]).unwrap();
    assert_eq!(
        gate::check_worker_method(&consent, &off, "host/listLabels"),
        Err(GateError::Disabled)
    );
    // 表にないメソッド
    assert!(matches!(
        gate::check_worker_method(&consent, &e, "host/applyCommand"),
        Err(GateError::UnknownMethod(_))
    ));
}

#[test]
fn python_host_methods_need_python_spawn() {
    assert_eq!(gate::required_for_method("python.request"), Ok(Some("python.spawn")));
    assert_eq!(gate::required_for_method("python.readBlob"), Ok(Some("python.spawn")));
}
