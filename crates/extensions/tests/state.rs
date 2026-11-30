//! `extensions-state.json`（data-model.md）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::path::PathBuf;

use support::TempDir;
use unnotator_core::fsio::WriteStage;
use unnotator_extensions::state::ExtensionsState;

fn file(tmp: &TempDir) -> PathBuf {
    tmp.data_dir().join("extensions-state.json")
}

#[test]
fn a_missing_file_gives_the_defaults() {
    let tmp = TempDir::new();
    let state = ExtensionsState::load(&file(&tmp));
    assert!(state.disabled().is_empty());
    assert!(state.pins().is_empty());
    assert!(state.media_overrides().is_empty());
    assert!(!state.dev_mode());
    assert!(state.active_dev_folders().is_empty());
}

#[test]
fn everything_survives_a_round_trip() {
    let tmp = TempDir::new();
    let mut state = ExtensionsState::load(&file(&tmp));
    state.set_disabled("com.example.old", true);
    state.pin("com.example.text", Some("1.0.0")).unwrap();
    state
        .set_media_override(".txt", Some("com.example.text/text"))
        .unwrap();
    state.set_dev_mode(true);
    state.add_dev_folder(PathBuf::from("/work/my-ext"));
    state.save(&file(&tmp)).unwrap();

    let again = ExtensionsState::load(&file(&tmp));
    assert!(again.disabled().contains("com.example.old"));
    assert_eq!(
        again.pins().get("com.example.text").map(String::as_str),
        Some("1.0.0")
    );
    assert_eq!(
        again.media_overrides().get(".txt").map(String::as_str),
        Some("com.example.text/text")
    );
    assert!(again.dev_mode());
    assert_eq!(
        again.active_dev_folders(),
        vec![PathBuf::from("/work/my-ext")]
    );
}

#[test]
fn unknown_keys_are_kept() {
    let tmp = TempDir::new();
    std::fs::write(
        file(&tmp),
        r#"{ "version": 1, "disabled": [], "future": { "x": [1, 2] } }"#,
    )
    .unwrap();
    let mut state = ExtensionsState::load(&file(&tmp));
    state.set_disabled("com.example.a", true);
    state.save(&file(&tmp)).unwrap();
    let text = std::fs::read_to_string(file(&tmp)).unwrap();
    let json: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(json["future"]["x"][1], 2);
    assert_eq!(json["disabled"][0], "com.example.a");
}

#[test]
fn a_corrupt_file_is_set_aside_and_defaults_are_used() {
    let tmp = TempDir::new();
    std::fs::write(file(&tmp), "{ not json").unwrap();
    let state = ExtensionsState::load(&file(&tmp));
    assert!(state.disabled().is_empty());
    let moved: Vec<_> = std::fs::read_dir(tmp.data_dir())
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("extensions-state.json.corrupt-")
        })
        .collect();
    assert_eq!(moved.len(), 1, "壊れたファイルは退避される");
    assert!(!file(&tmp).exists(), "元の場所には残さない");
}

#[test]
fn an_interrupted_write_keeps_the_old_content() {
    let tmp = TempDir::new();
    let mut state = ExtensionsState::load(&file(&tmp));
    state.set_disabled("com.example.keep", true);
    state.save(&file(&tmp)).unwrap();

    state.set_disabled("com.example.new", true);
    for stage in [WriteStage::AfterWrite, WriteStage::AfterSync] {
        let _ = state.save_with_stop(&file(&tmp), Some(stage));
        let again = ExtensionsState::load(&file(&tmp));
        assert!(again.disabled().contains("com.example.keep"), "{stage:?}");
        assert!(!again.disabled().contains("com.example.new"), "{stage:?}");
    }
    let _ = state.save_with_stop(&file(&tmp), Some(WriteStage::AfterRename));
    let after = ExtensionsState::load(&file(&tmp));
    assert!(
        after.disabled().contains("com.example.new"),
        "置き換えのあとは新しい内容"
    );
}

#[test]
fn dev_folders_are_ignored_while_dev_mode_is_off() {
    let mut state = ExtensionsState::default();
    state.add_dev_folder(PathBuf::from("/work/a"));
    assert!(state.active_dev_folders().is_empty());
    assert_eq!(
        state.dev_folders(),
        vec![PathBuf::from("/work/a")],
        "記録は残る"
    );
    state.set_dev_mode(true);
    assert_eq!(state.active_dev_folders(), vec![PathBuf::from("/work/a")]);
    state.remove_dev_folder(&PathBuf::from("/work/a"));
    assert!(state.dev_folders().is_empty());
}

#[test]
fn media_overrides_are_normalized_and_checked() {
    let mut state = ExtensionsState::default();
    state
        .set_media_override("TXT", Some("com.example.text/text"))
        .unwrap();
    assert!(
        state.media_overrides().contains_key(".txt"),
        "小文字・先頭のドット付きにそろえる"
    );
    assert!(
        state.set_media_override(".a/b", Some("x.y/z")).is_err(),
        "拡張子に区切りは使えない"
    );
    assert!(
        state
            .set_media_override(".txt", Some("nonamespace"))
            .is_err(),
        "種別 ID は名前空間つき"
    );
    state.set_media_override(".txt", None).unwrap();
    assert!(state.media_overrides().is_empty());
}

#[test]
fn pins_can_be_set_and_cleared() {
    let mut state = ExtensionsState::default();
    state.pin("com.example.text", Some("1.0.0")).unwrap();
    assert!(
        state
            .pin("com.example.text", Some("not-a-version"))
            .is_err()
    );
    state.pin("com.example.text", None).unwrap();
    assert!(state.pins().is_empty());
}

// ---- 011: trustedFolders / knownPublishers / dismissedRecommendations ----

fn abs(name: &str) -> String {
    std::env::temp_dir()
        .join(name)
        .to_string_lossy()
        .into_owned()
}

fn write_raw(tmp: &TempDir, text: &str) {
    std::fs::create_dir_all(tmp.data_dir()).unwrap();
    std::fs::write(file(tmp), text).unwrap();
}

#[test]
fn trust_keys_survive_a_round_trip() {
    let tmp = TempDir::new();
    let mut state = ExtensionsState::load(&file(&tmp));
    let (a, b) = (abs("proj-a"), abs("proj-b"));
    state.trust(&a).unwrap();
    state.trust(&b).unwrap();
    state.add_publisher("Example Inc.").unwrap();
    state.dismiss(&a, "com.example.text", true).unwrap();
    state.save(&file(&tmp)).unwrap();

    let again = ExtensionsState::load(&file(&tmp));
    assert!(again.is_trusted_raw(&a));
    assert!(again.is_trusted_raw(&b));
    assert!(!again.is_trusted_raw(&abs("proj-c")));
    assert_eq!(again.known_publishers(), ["Example Inc.".to_owned()]);
    assert_eq!(again.dismissed(&a), ["com.example.text".to_owned()]);
    assert!(again.dismissed(&b).is_empty());
}

#[test]
fn untrust_and_undismiss_remove_entries() {
    let mut state = ExtensionsState::default();
    let a = abs("proj-a");
    state.trust(&a).unwrap();
    state.untrust(&a);
    assert!(!state.is_trusted_raw(&a));
    state.dismiss(&a, "com.example.text", true).unwrap();
    state.dismiss(&a, "com.example.text", false).unwrap();
    assert!(state.dismissed(&a).is_empty());
}

#[test]
fn trust_only_matches_the_exact_string() {
    let mut state = ExtensionsState::default();
    let a = abs("proj-a");
    state.trust(&a).unwrap();
    assert!(!state.is_trusted_raw(&format!("{a}/child")));
    assert!(!state.is_trusted_raw(&abs("")));
}

#[test]
fn unknown_keys_survive_with_the_new_keys() {
    let tmp = TempDir::new();
    write_raw(
        &tmp,
        r#"{"version":1,"future":{"a":1},"trustedFolders":[]}"#,
    );
    let mut state = ExtensionsState::load(&file(&tmp));
    state.trust(&abs("p")).unwrap();
    state.save(&file(&tmp)).unwrap();
    let text = std::fs::read_to_string(file(&tmp)).unwrap();
    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["future"]["a"], 1);
    assert_eq!(value["version"], 1);
    assert_eq!(value["trustedFolders"].as_array().unwrap().len(), 1);
}

#[test]
fn a_broken_key_empties_only_that_key() {
    let tmp = TempDir::new();
    let ok = abs("ok");
    write_raw(
        &tmp,
        &format!(
            r#"{{"version":1,"trustedFolders":"nope","knownPublishers":["Acme"],
            "dismissedRecommendations":{{"{}":["com.example.text"]}},"disabled":["x"]}}"#,
            ok.replace('\\', "\\\\")
        ),
    );
    let state = ExtensionsState::load(&file(&tmp));
    assert!(state.trusted_folders().is_empty());
    assert_eq!(state.known_publishers(), ["Acme".to_owned()]);
    assert_eq!(state.dismissed(&ok), ["com.example.text".to_owned()]);
    assert!(state.disabled().contains("x"));

    write_raw(
        &tmp,
        r#"{"version":1,"knownPublishers":{"a":1},"dismissedRecommendations":[1],"disabled":["x"]}"#,
    );
    let state = ExtensionsState::load(&file(&tmp));
    assert!(state.known_publishers().is_empty());
    assert!(state.disabled().contains("x"));
}

#[test]
fn a_corrupt_file_gives_empty_trust_keys() {
    let tmp = TempDir::new();
    write_raw(&tmp, "{ not json");
    let state = ExtensionsState::load(&file(&tmp));
    assert!(state.trusted_folders().is_empty());
    assert!(!file(&tmp).exists());
    let moved = std::fs::read_dir(tmp.data_dir())
        .unwrap()
        .filter_map(Result::ok)
        .any(|e| e.file_name().to_string_lossy().contains(".corrupt-"));
    assert!(moved);
}

#[test]
fn relative_trusted_paths_are_dropped_and_duplicates_removed() {
    let tmp = TempDir::new();
    let a = abs("a");
    write_raw(
        &tmp,
        &format!(
            r#"{{"trustedFolders":["rel/path","","{0}","{0}",3]}}"#,
            a.replace('\\', "\\\\")
        ),
    );
    let state = ExtensionsState::load(&file(&tmp));
    assert_eq!(state.trusted_folders(), std::slice::from_ref(&a));

    let mut state = ExtensionsState::default();
    assert!(state.trust("relative/dir").is_err());
    assert!(state.trusted_folders().is_empty());
    state.trust(&a).unwrap();
    state.trust(&a).unwrap();
    assert_eq!(state.trusted_folders().len(), 1);
}

#[test]
fn trusted_folders_are_capped_dropping_the_oldest() {
    let mut state = ExtensionsState::default();
    for i in 0..1005 {
        state.trust(&abs(&format!("f{i}"))).unwrap();
    }
    assert_eq!(state.trusted_folders().len(), 1000);
    assert!(!state.is_trusted_raw(&abs("f0")));
    assert!(state.is_trusted_raw(&abs("f1004")));

    let tmp = TempDir::new();
    let list: Vec<String> = (0..1010).map(|i| abs(&format!("g{i}"))).collect();
    write_raw(
        &tmp,
        &serde_json::json!({ "trustedFolders": list }).to_string(),
    );
    let loaded = ExtensionsState::load(&file(&tmp));
    assert_eq!(loaded.trusted_folders().len(), 1000);
    assert!(loaded.is_trusted_raw(&abs("g1009")));
    assert!(!loaded.is_trusted_raw(&abs("g0")));
}

#[test]
fn publishers_are_trimmed_checked_deduped_and_capped() {
    let mut state = ExtensionsState::default();
    state.add_publisher("  Acme  ").unwrap();
    state.add_publisher("Acme").unwrap();
    assert_eq!(state.known_publishers(), ["Acme".to_owned()]);
    assert!(state.add_publisher("").is_err());
    assert!(state.add_publisher("   ").is_err());
    assert!(state.add_publisher(&"a".repeat(65)).is_err());
    state.add_publisher(&"あ".repeat(64)).unwrap();
    assert_eq!(state.known_publishers().len(), 2);

    for i in 0..510 {
        state.add_publisher(&format!("p{i}")).unwrap();
    }
    assert_eq!(state.known_publishers().len(), 500);
    assert!(state.known_publishers().contains(&"p509".to_owned()));
    assert!(!state.known_publishers().contains(&"Acme".to_owned()));
}

#[test]
fn invalid_publishers_are_dropped_on_load() {
    let tmp = TempDir::new();
    let long = "a".repeat(65);
    write_raw(
        &tmp,
        &serde_json::json!({ "knownPublishers": ["", "Ok", " Ok ", long, 5] }).to_string(),
    );
    let state = ExtensionsState::load(&file(&tmp));
    assert_eq!(state.known_publishers(), ["Ok".to_owned()]);
}

#[test]
fn dismissed_ids_must_pass_check_id_and_are_capped_per_folder() {
    let mut state = ExtensionsState::default();
    let a = abs("a");
    assert!(state.dismiss(&a, "Bad/Id", true).is_err());
    assert!(state.dismiss(&a, "../x", true).is_err());
    assert!(state.dismissed(&a).is_empty());
    state.dismiss(&a, "com.example.one", true).unwrap();
    state.dismiss(&a, "com.example.one", true).unwrap();
    assert_eq!(state.dismissed(&a).len(), 1);

    for i in 0..210 {
        state.dismiss(&a, &format!("ext{i}"), true).unwrap();
    }
    assert_eq!(state.dismissed(&a).len(), 200);
    assert!(state.dismissed(&a).contains(&"ext209".to_owned()));

    let tmp = TempDir::new();
    let ids: Vec<String> = (0..205).map(|i| format!("e{i}")).collect();
    let mut raw = serde_json::json!({ "dismissedRecommendations": { a.clone(): ids } });
    raw["dismissedRecommendations"][&a]
        .as_array_mut()
        .unwrap()
        .insert(0, serde_json::json!("Bad ID"));
    write_raw(&tmp, &raw.to_string());
    let loaded = ExtensionsState::load(&file(&tmp));
    assert_eq!(loaded.dismissed(&a).len(), 200);
    assert!(!loaded.dismissed(&a).contains(&"Bad ID".to_owned()));
}

#[test]
fn a_failed_write_is_a_failed_call() {
    let tmp = TempDir::new();
    let mut state = ExtensionsState::default();
    state.trust(&abs("a")).unwrap();
    // 親が通常のファイルなので、書けない
    std::fs::create_dir_all(tmp.data_dir()).unwrap();
    let blocker = tmp.data_dir().join("blocker");
    std::fs::write(&blocker, "x").unwrap();
    assert!(state.save(&blocker.join("extensions-state.json")).is_err());
    assert!(
        state
            .save_with_stop(&file(&tmp), Some(WriteStage::AfterWrite))
            .is_err()
    );
}
