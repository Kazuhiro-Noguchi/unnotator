//! 導入前の検査 `inspect_package`（T015。research.md R5）。読み取り専用で、失敗は分類つき。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::path::{Path, PathBuf};

use serde_json::json;
use support::{RawEntry, TempDir, manifest, minimal_package, write_zip};
use unnotator_extensions::consent::{ConsentStore, PermissionRisk};
use unnotator_extensions::limits::{MAX_ENTRIES, MAX_FILE_BYTES};
use unnotator_extensions::package::{
    InspectContext, InspectErrorKind, PackageSummary, inspect_package, install_package,
};
use unnotator_extensions::paths::AppPaths;
use unnotator_extensions::store::scan_installed;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/packages")
        .join(format!("{name}.unnoplugin"))
}

struct Env {
    tmp: TempDir,
    paths: AppPaths,
    consent: ConsentStore,
}

fn env() -> Env {
    let tmp = TempDir::new();
    let paths = AppPaths::new(&tmp.data_dir(), &tmp.cache_dir());
    let consent = ConsentStore::open(&paths.permissions_file());
    Env {
        tmp,
        paths,
        consent,
    }
}

impl Env {
    fn inspect(
        &self,
        package: &Path,
        known: &[String],
    ) -> Result<PackageSummary, unnotator_extensions::package::InspectError> {
        inspect_package(
            &InspectContext {
                paths: &self.paths,
                consent: &self.consent,
                known_publishers: known,
                language: "en",
            },
            package,
        )
    }

    fn zip(&self, name: &str, entries: &[RawEntry]) -> PathBuf {
        let path = self.tmp.path().join(name);
        write_zip(&path, entries);
        path
    }

    fn kind_of(&self, package: &Path) -> InspectErrorKind {
        self.inspect(package, &[]).unwrap_err().kind
    }
}

/// データフォルダの全ファイル（フォルダも含む）の一覧。
fn listing(dir: &Path) -> Vec<String> {
    fn walk(dir: &Path, out: &mut Vec<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for e in entries.flatten() {
            let meta = e.metadata().unwrap();
            out.push(format!("{} {}", e.path().display(), meta.len()));
            if e.path().is_dir() {
                walk(&e.path(), out);
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, &mut out);
    out.sort();
    out
}

#[test]
fn a_good_package_is_summarized_without_installing() {
    let env = env();
    let s = env.inspect(&fixture("ext-plain"), &[]).unwrap();
    assert_eq!(s.id, "com.unitos.ext-plain");
    assert_eq!(s.version, "1.0.0");
    assert_eq!(s.display_name.as_deref(), Some("Plain"));
    assert_eq!(s.publisher.as_deref(), Some("unitos"));
    assert!(!s.publisher_known);
    assert!(!s.already_installed);
    assert!(s.installed_versions.is_empty());
    let got: Vec<_> = s
        .permissions
        .iter()
        .map(|p| (p.permission.as_str(), p.risk, p.granted))
        .collect();
    assert_eq!(
        got,
        [("project.read", PermissionRisk::Normal, false)]
    );
    let pending: Vec<_> = s
        .new_permissions
        .iter()
        .map(|p| p.permission.as_str())
        .collect();
    assert_eq!(pending, ["project.read"]);
    assert!(scan_installed(&env.paths).found.is_empty(), "導入されない");
}

#[test]
fn the_digest_lists_id_version_publisher_and_permissions() {
    let env = env();
    let s = env.inspect(&fixture("ext-plain"), &[]).unwrap();
    assert_eq!(
        s.declaration_digest,
        json!([
            "com.unitos.ext-plain",
            "1.0.0",
            "unitos",
            ["project.read"]
        ])
        .to_string()
    );
    // 権限が違えば、別の文字列
    let upgrade = env.inspect(&fixture("ext-upgrade"), &[]).unwrap();
    assert_ne!(upgrade.declaration_digest, s.declaration_digest);
    // 同じファイルなら、何度でも同じ
    assert_eq!(
        env.inspect(&fixture("ext-plain"), &[])
            .unwrap()
            .declaration_digest,
        s.declaration_digest
    );
}

#[test]
fn python_spawn_is_reported_as_code_risk() {
    let env = env();
    let s = env.inspect(&fixture("ext-py"), &[]).unwrap();
    let spawn = s
        .permissions
        .iter()
        .find(|p| p.permission == "python.spawn")
        .expect("宣言している");
    assert_eq!(spawn.risk, PermissionRisk::Code);
}

#[test]
fn a_known_publisher_is_matched_after_trim_and_nfc_but_not_by_case() {
    let env = env();
    let known = |name: &str| {
        env.inspect(&fixture("ext-plain"), &[name.to_owned()])
            .unwrap()
    };
    assert!(known("unitos").publisher_known);
    assert!(known("  unitos ").publisher_known);
    assert!(!known("UNITOS").publisher_known);
    assert!(!known("unitoss").publisher_known);
}

#[test]
fn a_package_without_a_publisher_is_refused_even_if_the_known_list_has_an_empty_name() {
    let env = env();
    for known in [vec![], vec!["".to_owned()]] {
        let error = env.inspect(&fixture("ext-nopub"), &known).unwrap_err();
        assert_eq!(error.kind, InspectErrorKind::PublisherMissing);
        assert_eq!(error.kind.as_str(), "publisher_missing");
        assert_eq!(
            error.detail.as_ref().and_then(|d| d["id"].as_str()),
            Some("com.unitos.ext-nopub")
        );
    }
}

#[test]
fn an_upgrade_reports_only_the_permissions_that_grow() {
    let mut env = env();
    install_package(&env.paths, &fixture("ext-plain")).unwrap();
    let installed = scan_installed(&env.paths).found.remove(0);
    let entry_perms = ["project.read".to_owned()];
    // 登録簿を通さず、同意を直接記録する代わりに、同じ規則の関数で確かめる
    let registry = unnotator_extensions::registry::Registry::build(
        unnotator_extensions::registry::RegistryInput {
            installed: &[installed],
            state: &unnotator_extensions::state::ExtensionsState::default(),
            app_api_version: "0.0.1",
        },
    );
    let entry = registry.entry("com.unitos.ext-plain").unwrap();
    env.consent.grant(entry, &entry_perms).unwrap();

    let s = env.inspect(&fixture("ext-upgrade"), &[]).unwrap();
    assert_eq!(s.installed_versions, ["1.0.0"]);
    assert!(!s.already_installed);
    let pending: Vec<_> = s
        .new_permissions
        .iter()
        .map(|p| p.permission.as_str())
        .collect();
    assert_eq!(pending, ["project.write"]);
    // ConsentStore::pending と同じ規則（導入前の宣言でも使える関数）
    let declared = ["project.read", "project.write"].map(str::to_owned);
    let same = env.consent.pending_for(&s.id, &s.version, &declared);
    assert_eq!(same, s.new_permissions);
    let granted: Vec<_> = s
        .permissions
        .iter()
        .map(|p| (p.permission.as_str(), p.granted))
        .collect();
    assert_eq!(
        granted,
        [
            ("project.read", true),
            ("project.write", false)
        ]
    );
}

#[test]
fn the_same_version_is_reported_as_already_installed() {
    let env = env();
    install_package(&env.paths, &fixture("ext-plain")).unwrap();
    let s = env.inspect(&fixture("ext-plain"), &[]).unwrap();
    assert!(s.already_installed);
    assert_eq!(s.installed_versions, ["1.0.0"]);
}

#[test]
fn a_broken_zip_is_invalid_package() {
    let env = env();
    let err = env.inspect(&fixture("ext-broken"), &[]).unwrap_err();
    assert_eq!(err.kind, InspectErrorKind::InvalidPackage);
    assert_eq!(err.kind.as_str(), "invalid_package");
}

#[test]
fn a_missing_file_is_io_failed() {
    let env = env();
    let nowhere = env.tmp.path().join("nowhere.unnoplugin");
    assert_eq!(env.kind_of(&nowhere), InspectErrorKind::IoFailed);
    assert_eq!(InspectErrorKind::IoFailed.as_str(), "io_failed");
}

#[test]
fn limits_and_ratio_violations_are_invalid_package() {
    let env = env();
    let good = || minimal_package(&manifest("com.example.x", "1.0.0").build());
    // 1 ファイルの上限（展開比 `MAX_RATIO` の判定は、`exceeds_ratio` の単体の試験が持つ。deflate の 0 の列は約 160 倍にしかならない）
    let mut bomb = good();
    bomb.push(RawEntry::zeros_bomb(
        "dist/big.bin",
        MAX_FILE_BYTES + 1,
        None,
    ));
    assert_eq!(
        env.kind_of(&env.zip("bomb.unnoplugin", &bomb)),
        InspectErrorKind::InvalidPackage
    );
    // エントリ数
    let mut many = good();
    for i in 0..=MAX_ENTRIES {
        many.push(RawEntry::file(&format!("f/{i}.txt"), b""));
    }
    assert_eq!(
        env.kind_of(&env.zip("many.unnoplugin", &many)),
        InspectErrorKind::InvalidPackage
    );
    // 危ない名前・リンク
    let mut dots = good();
    dots.push(RawEntry::file("../evil.txt", b"x"));
    assert_eq!(
        env.kind_of(&env.zip("dots.unnoplugin", &dots)),
        InspectErrorKind::InvalidPackage
    );
    let mut link = good();
    link.push(RawEntry::symlink("dist/link", "/etc/passwd"));
    assert_eq!(
        env.kind_of(&env.zip("link.unnoplugin", &link)),
        InspectErrorKind::InvalidPackage
    );
    // 宣言された大きさと、実際の大きさが違う
    let mut lie = good();
    lie.push(RawEntry::zeros_bomb("dist/z.bin", 10, Some(5)));
    assert_eq!(
        env.kind_of(&env.zip("lie.unnoplugin", &lie)),
        InspectErrorKind::InvalidPackage
    );
}

#[test]
fn a_manifest_that_breaks_the_schema_carries_a_pointer() {
    let env = env();
    let mut value = manifest("com.example.x", "1.0.0").build();
    value["permissions"] = json!("not-an-array");
    let err = env
        .inspect(&env.zip("m.unnoplugin", &minimal_package(&value)), &[])
        .unwrap_err();
    assert_eq!(err.kind, InspectErrorKind::ManifestInvalid);
    let detail = err.detail.expect("detail がある");
    let pointers: Vec<&str> = detail["problems"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["pointer"].as_str().unwrap())
        .collect();
    assert!(
        pointers.iter().any(|p| p.starts_with("/permissions")),
        "{pointers:?}"
    );
    assert_eq!(detail["pointer"], json!(pointers[0]));

    // マニフェストが無い・JSON でない
    let none = env.zip("n.unnoplugin", &[RawEntry::file("dist/index.js", b"")]);
    assert_eq!(env.kind_of(&none), InspectErrorKind::ManifestInvalid);
    let bad = env.zip(
        "j.unnoplugin",
        &[RawEntry::file("unnotator-plugin.json", b"{not json")],
    );
    assert_eq!(env.kind_of(&bad), InspectErrorKind::ManifestInvalid);
}

#[test]
fn an_engine_range_the_app_does_not_satisfy_is_engine_mismatch() {
    let env = env();
    let err = env.inspect(&fixture("ext-engine"), &[]).unwrap_err();
    assert_eq!(err.kind, InspectErrorKind::EngineMismatch);
    let detail = err.detail.expect("detail がある");
    assert_eq!(detail["required"], "^9.0.0");
    assert_eq!(
        detail["current"],
        unnotator_extensions::EXTENSION_API_VERSION
    );
}

#[test]
fn a_reserved_id_is_id_reserved() {
    let env = env();
    for id in ["core.thing", "unnotator.thing", "core"] {
        let value = manifest(id, "1.0.0").build();
        let kind = env.kind_of(&env.zip("r.unnoplugin", &minimal_package(&value)));
        assert_eq!(kind, InspectErrorKind::IdReserved, "{id}");
    }
}

#[test]
fn inspecting_writes_nothing_to_the_data_folder() {
    let env = env();
    install_package(&env.paths, &fixture("ext-plain")).unwrap();
    let bad = env.zip("bad.unnoplugin", &[RawEntry::file("x", b"y")]);
    let before = listing(&env.tmp.data_dir());
    let cache_before = listing(&env.tmp.cache_dir());
    for name in [
        "ext-plain",
        "ext-upgrade",
        "ext-py",
        "ext-nopub",
        "ext-broken",
        "ext-engine",
    ] {
        let _ = env.inspect(&fixture(name), &[]);
    }
    let _ = env.inspect(&bad, &[]);
    assert_eq!(listing(&env.tmp.data_dir()), before);
    assert_eq!(listing(&env.tmp.cache_dir()), cache_before);
}
