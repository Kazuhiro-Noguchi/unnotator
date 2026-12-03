//! 009 のテスト用の拡張機能（`scripts/make-fixture-packages.py` が作る `.unnoplugin`）が、
//! 取り込めて、走査で有効な拡張機能として読めること。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::path::PathBuf;

use support::TempDir;
use unnotator_extensions::ExtensionError;
use unnotator_extensions::package::{InstallOutcome, install_package};
use unnotator_extensions::paths::AppPaths;
use unnotator_extensions::store::scan_installed;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/packages")
        .join(format!("{name}.unnoplugin"))
}

#[test]
fn the_009_fixture_packages_install_and_scan() {
    let tmp = TempDir::new();
    let paths = AppPaths::new(&tmp.data_dir(), &tmp.cache_dir());
    for name in ["ext-base", "ext-rect", "ext-writer", "ext-bad"] {
        install_package(&paths, &fixture(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
    }
    let scanned = scan_installed(&paths);
    assert!(scanned.problems.is_empty(), "{:?}", scanned.problems);
    let mut ids: Vec<_> = scanned
        .found
        .iter()
        .map(|e| e.manifest.id.clone())
        .collect();
    ids.sort();
    assert_eq!(
        ids,
        [
            "com.unnotator.spike.bad",
            "com.unnotator.spike.base",
            "com.unnotator.spike.rect",
            "com.unnotator.spike.writer"
        ]
    );
}

const ID_PREFIX: &str = "com.unitos.";

fn install_011(name: &str) -> (TempDir, AppPaths, Result<InstallOutcome, ExtensionError>) {
    let tmp = TempDir::new();
    let paths = AppPaths::new(&tmp.data_dir(), &tmp.cache_dir());
    let result = install_package(&paths, &fixture(name));
    (tmp, paths, result)
}

fn scanned_manifest(paths: &AppPaths, name: &str) -> unnotator_extensions::manifest::Manifest {
    let scanned = scan_installed(paths);
    assert!(scanned.problems.is_empty(), "{:?}", scanned.problems);
    scanned
        .found
        .into_iter()
        .find(|e| e.manifest.id == format!("{ID_PREFIX}{name}"))
        .unwrap_or_else(|| panic!("{name} が走査に出ない"))
        .manifest
}

#[test]
fn the_011_installable_fixtures_install_and_scan() {
    for name in [
        "ext-plain",
        "ext-py",
        "ext-all",
        "ext-icon",
        "ext-nopub",
        "ext-startup",
        "ext-upgrade",
        "ext-engine",
    ] {
        let (_tmp, paths, result) = install_011(name);
        // ext-upgrade は ext-plain と同じ ID の次の版（単独で入れると ext-plain として読める）
        let id_name = if name == "ext-upgrade" {
            "ext-plain"
        } else {
            name
        };
        result.unwrap_or_else(|e| panic!("{name}: {e}"));
        let m = scanned_manifest(&paths, id_name);
        let has_publisher = m.raw.get("publisher").is_some();
        assert_eq!(has_publisher, name != "ext-nopub", "{name}: publisher");
        let perms = m.permissions.clone();
        assert_eq!(
            perms.iter().any(|p| p == "python.spawn"),
            name == "ext-py" || name == "ext-all",
            "{name}: {perms:?}"
        );
    }
}

#[test]
fn ext_upgrade_is_the_next_version_of_ext_plain_with_one_more_permission() {
    let (_a, pa, ra) = install_011("ext-plain");
    ra.unwrap();
    let (_b, pb, rb) = install_011("ext-upgrade");
    rb.unwrap();
    let plain = scanned_manifest(&pa, "ext-plain");
    let upgrade = scanned_manifest(&pb, "ext-plain");
    assert_eq!(plain.version, "1.0.0");
    assert_eq!(upgrade.version, "1.1.0");
    assert_eq!(upgrade.permissions.len(), plain.permissions.len() + 1);
    assert!(
        plain
            .permissions
            .iter()
            .all(|p| upgrade.permissions.contains(p))
    );
}

#[test]
fn ext_startup_activates_on_startup_and_media_type() {
    let (_t, paths, r) = install_011("ext-startup");
    r.unwrap();
    let m = scanned_manifest(&paths, "ext-startup");
    assert!(m.activation_events.iter().any(|e| e == "onStartup"));
    assert!(
        m.activation_events
            .iter()
            .any(|e| e.starts_with("onMediaType:"))
    );
}

#[test]
fn ext_py_carries_the_echo_worker_project() {
    let (_t, paths, r) = install_011("ext-py");
    r.unwrap();
    let m = scanned_manifest(&paths, "ext-py");
    let py = m.python.expect("python セクション");
    assert_eq!(py["module"], "echo_worker");
}

#[test]
fn ext_all_requests_every_permission_in_the_schema() {
    let (_t, paths, r) = install_011("ext-all");
    r.unwrap();
    let m = scanned_manifest(&paths, "ext-all");
    let schema: serde_json::Value =
        serde_json::from_str(include_str!("../schema/unnotator-plugin.schema.json")).unwrap();
    let all: Vec<String> = schema["properties"]["permissions"]["items"]["enum"]
        .as_array()
        .expect("enum")
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    let mut got = m.permissions.clone();
    got.sort();
    let mut want = all;
    want.sort();
    assert_eq!(got, want);
}

#[test]
fn ext_icon_declares_an_icon_file_that_is_in_the_package() {
    let (_t, paths, r) = install_011("ext-icon");
    r.unwrap();
    let m = scanned_manifest(&paths, "ext-icon");
    assert_eq!(m.raw["icon"], "assets/icon.svg");
    let dir = paths
        .extension_dir("com.unitos.ext-icon", "1.0.0")
        .unwrap();
    let svg = std::fs::read_to_string(dir.join("assets/icon.svg")).unwrap();
    assert!(svg.starts_with("<svg"));
}

#[test]
fn ext_broken_is_refused_and_leaves_nothing() {
    let (_t, paths, r) = install_011("ext-broken");
    assert!(matches!(r, Err(ExtensionError::Package(_))), "{r:?}");
    assert!(scan_installed(&paths).found.is_empty());
}

#[test]
fn ext_engine_asks_for_an_api_version_the_app_does_not_have() {
    let (_t, paths, r) = install_011("ext-engine");
    r.unwrap();
    let m = scanned_manifest(&paths, "ext-engine");
    assert_ne!(m.engine_range, unnotator_extensions::EXTENSION_API_VERSION);
    assert!(m.engine_range.starts_with("^9"), "{}", m.engine_range);
}

#[test]
fn the_012_porter_fixtures_install_and_scan() {
    for name in [
        "ext-porter-ok",
        "ext-porter-slow",
        "ext-porter-bad",
        "ext-porter-nosupport",
    ] {
        let (_tmp, paths, result) = install_011(name);
        result.unwrap_or_else(|e| panic!("{name}: {e}"));
        let m = scanned_manifest(&paths, name);
        assert!(m.raw.get("publisher").is_some(), "{name}: publisher");
        assert!(
            m.permissions.iter().any(|p| p == "fs.export"),
            "{name}: {:?}",
            m.permissions
        );
        let exporters = m.raw["contributes"]["exporters"].as_array().unwrap();
        assert!(!exporters.is_empty(), "{name}: exporters");
    }
}
