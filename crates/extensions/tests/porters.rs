//! マニフェストの `exporters` / `importers`（契約の `porter`）を、登録簿から取り出す（012 T015）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::path::PathBuf;

use serde_json::{Value, json};
use support::manifest;
use unnotator_extensions::manifest::Manifest;
use unnotator_extensions::registry::{Origin, PorterKind, RawExtension, Registry, RegistryInput};
use unnotator_extensions::state::ExtensionsState;

fn raw(value: Value) -> RawExtension {
    RawExtension::new(
        PathBuf::from("/ext"),
        Origin::Installed,
        Manifest::from_value(value).unwrap(),
    )
}

fn build(extensions: &[RawExtension], state: &ExtensionsState) -> Registry {
    Registry::build(RegistryInput {
        installed: extensions,
        state,
        app_api_version: "0.0.1",
    })
}

fn sample() -> RawExtension {
    raw(manifest("com.example.port", "1.0.0")
        .push(
            "annotationTypes",
            json!({ "id": "box", "title": "box", "mediaTypes": [] }),
        )
        .push(
            "exporters",
            json!({
                "id": "csv", "title": "CSV", "fileExtensions": [".csv"],
                "annotationTypes": ["box"],
                "includesRelations": true,
                "optionsSchema": { "type": "object", "properties": { "bom": { "type": "boolean" } } }
            }),
        )
        .push(
            "exporters",
            json!({ "id": "tree", "title": "Tree", "fileExtensions": [".d"], "output": "folder" }),
        )
        .push(
            "importers",
            json!({ "id": "csv", "title": "CSV in", "fileExtensions": [".csv"], "includesGroups": true }),
        )
        .build())
}

#[test]
fn lists_exporters_and_importers_with_defaults() {
    let registry = build(&[sample()], &ExtensionsState::default());
    let porters = registry.porters("com.example.port", "ja");
    assert_eq!(porters.len(), 3);

    let csv = porters
        .iter()
        .find(|p| p.kind == PorterKind::Export && p.id == "csv")
        .unwrap();
    assert_eq!(csv.title, "CSV");
    assert_eq!(csv.file_extensions, vec![".csv"]);
    assert_eq!(csv.output, "file");
    assert!(csv.includes_relations);
    assert!(!csv.includes_groups);
    assert_eq!(
        csv.annotation_types.as_deref(),
        Some(&["com.example.port/box".to_owned()][..])
    );
    assert!(csv.options_schema.is_some());

    let tree = porters.iter().find(|p| p.id == "tree").unwrap();
    assert_eq!(tree.output, "folder");
    assert_eq!(tree.annotation_types, None);
    assert_eq!(tree.options_schema, None);

    let import = porters
        .iter()
        .find(|p| p.kind == PorterKind::Import)
        .unwrap();
    assert_eq!(import.id, "csv");
    assert!(import.includes_groups);
}

#[test]
fn disabled_or_unknown_extension_has_no_porters() {
    let mut state = ExtensionsState::default();
    state.set_disabled("com.example.port", true);
    let registry = build(&[sample()], &state);
    assert!(registry.porters("com.example.port", "ja").is_empty());
    assert!(registry.porters("no.such", "ja").is_empty());
}

#[test]
fn title_is_resolved_with_the_extension_locale() {
    let registry = build(&[sample()], &ExtensionsState::default());
    // ロケールが無いときは、そのままの文字になる
    assert!(
        !registry.porters("com.example.port", "en")[0]
            .title
            .is_empty()
    );
}
