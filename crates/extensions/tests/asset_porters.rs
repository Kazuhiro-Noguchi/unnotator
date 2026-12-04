//! 「アセットの追加」の契約（012 に統合した 016）。マニフェストの `porter.kind` と `mediaTypes`、権限 `assets.write`。
//! 追加のみ。`kind` を省略した porter は、これまでどおりアノテーション用。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::path::PathBuf;

use serde_json::{Value, json};
use support::manifest;
use unnotator_extensions::manifest::{Manifest, parse_manifest};
use unnotator_extensions::registry::{
    Origin, PorterKind, PorterTarget, RawExtension, Registry, RegistryInput,
};
use unnotator_extensions::state::ExtensionsState;

fn raw(value: Value) -> RawExtension {
    RawExtension::new(
        PathBuf::from("/ext"),
        Origin::Installed,
        Manifest::from_value(value).unwrap(),
    )
}

fn build(extensions: &[RawExtension]) -> Registry {
    Registry::build(RegistryInput {
        installed: extensions,
        state: &ExtensionsState::default(),
        app_api_version: "0.0.1",
    })
}

fn with(kind: &str, porter: Value) -> Vec<u8> {
    manifest("com.example.asset", "1.0.0")
        .media_type("clip", &[".clip"], &[])
        .push(kind, porter)
        .bytes()
}

#[test]
fn a_porter_without_kind_targets_annotations() {
    let m = manifest("com.example.asset", "1.0.0")
        .push(
            "exporters",
            json!({ "id": "csv", "title": "CSV", "fileExtensions": [".csv"] }),
        )
        .build();
    let porters = build(&[raw(m)]).porters("com.example.asset", "ja");
    assert_eq!(porters[0].target, PorterTarget::Annotations);
    assert_eq!(porters[0].media_types, None);
}

#[test]
fn an_asset_porter_is_accepted_and_its_media_types_are_resolved() {
    for kind in ["exporters", "importers"] {
        let bytes = with(
            kind,
            json!({
                "id": "frames", "title": "Frames", "fileExtensions": [".clip"],
                "kind": "assets", "mediaTypes": ["clip"]
            }),
        );
        let parsed = parse_manifest(&bytes).unwrap_or_else(|p| panic!("{kind}: {p:?}"));
        let ext = RawExtension::new(PathBuf::from("/ext"), Origin::Installed, parsed);
        let porters = build(&[ext]).porters("com.example.asset", "ja");
        assert_eq!(porters.len(), 1, "{kind}");
        assert_eq!(porters[0].target, PorterTarget::Assets);
        assert_eq!(
            porters[0].media_types.as_deref(),
            Some(&["com.example.asset/clip".to_owned()][..])
        );
        let want = if kind == "exporters" {
            PorterKind::Export
        } else {
            PorterKind::Import
        };
        assert_eq!(porters[0].kind, want);
    }
}

#[test]
fn an_asset_porter_may_omit_media_types_meaning_all() {
    let bytes = with(
        "importers",
        json!({ "id": "any", "title": "Any", "fileExtensions": [".bin"], "kind": "assets" }),
    );
    parse_manifest(&bytes).expect("mediaTypes は省略できる");
}

#[test]
fn an_asset_porter_must_not_declare_annotation_fields() {
    for field in [
        ("annotationTypes", json!([])),
        ("includesRelations", json!(true)),
        ("includesGroups", json!(false)),
    ] {
        let mut porter = json!({
            "id": "frames", "title": "Frames", "fileExtensions": [".clip"], "kind": "assets"
        });
        porter[field.0] = field.1;
        let problems = parse_manifest(&with("exporters", porter)).expect_err(field.0);
        assert!(!problems.is_empty(), "{}", field.0);
    }
}

#[test]
fn an_annotation_porter_must_not_declare_media_types() {
    for kind in [None, Some("annotations")] {
        let mut porter = json!({
            "id": "csv", "title": "CSV", "fileExtensions": [".csv"], "mediaTypes": ["clip"]
        });
        if let Some(k) = kind {
            porter["kind"] = json!(k);
        }
        parse_manifest(&with("importers", porter)).expect_err("mediaTypes は assets だけ");
    }
}

#[test]
fn an_unknown_kind_is_rejected() {
    let porter = json!({
        "id": "x", "title": "X", "fileExtensions": [".x"], "kind": "relations"
    });
    parse_manifest(&with("exporters", porter)).expect_err("kind は annotations / assets だけ");
}

#[test]
fn the_assets_write_permission_is_declarable() {
    let bytes = manifest("com.example.asset", "1.0.0")
        .permissions(&["project.read", "assets.write"])
        .bytes();
    parse_manifest(&bytes).expect("assets.write を宣言できる");
}

#[test]
fn the_example_extension_loads_as_an_asset_importer_needing_assets_write() {
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../scripts/fixtures/extensions/ext-porter-assets/unnotator-plugin.json"
    ))
    .unwrap();
    let parsed = parse_manifest(text.as_bytes()).unwrap_or_else(|p| panic!("{p:?}"));
    assert!(parsed.permissions.iter().any(|p| p == "assets.write"));
    let ext = RawExtension::new(PathBuf::from("/ext"), Origin::Installed, parsed);
    let porters = build(&[ext]).porters("com.unitos.ext-porter-assets", "en");
    assert_eq!(porters.len(), 1);
    assert_eq!(porters[0].kind, PorterKind::Import);
    assert_eq!(porters[0].target, PorterTarget::Assets);
}
