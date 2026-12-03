//! `WorkerManager`（拡張機能 ID → 監督）と、起動の許可（`StartPermit`）の試験。T026 の先に書く。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod helpers;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use helpers::fake_bridge::FakeBridge;
use helpers::harness::{Recorder, fixture_dir};
use serde_json::{Value, json};
use unnotator_core::clock::SystemClock;
use unnotator_extensions::consent::ConsentStore;
use unnotator_extensions::gate::GateError;
use unnotator_extensions::manifest::Manifest;
use unnotator_extensions::paths::AppPaths;
use unnotator_extensions::registry::{ExtensionEntry, Origin, RawExtension, Registry, RegistryInput};
use unnotator_extensions::state::ExtensionsState;
use unnotator_worker::env::SearchPaths;
use unnotator_worker::error::{PERMISSION_DENIED, WORKER_CRASHED};
use unnotator_worker::manager::{ManagerConfig, StartPermit, StartPolicy, WorkerManager};
use unnotator_worker::state::WorkerState;
use unnotator_worker::supervisor::Tuning;

const ID: &str = "com.example.det";

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("unno-mgr-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_name() == "__pycache__" || entry.file_name() == ".venv" {
            continue;
        }
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).unwrap();
        }
    }
}

/// 拡張機能の置き場（`<ext>/python/` にフィクスチャを写す）と、登録簿の項目。
fn entry(dir: &Path, permissions: &[&str], python: Option<Value>) -> ExtensionEntry {
    let ext_dir = dir.join("ext");
    copy_dir(&fixture_dir(), &ext_dir.join("python"));
    fs::write(ext_dir.join("python").join("echo-config.json"), "{}").unwrap();
    let mut manifest = json!({
        "id": ID, "version": "1.0.0",
        "engines": {"unnotator": "^0.0.1"}, "main": "dist/index.js", "contributes": {},
        "permissions": permissions,
    });
    if let Some(python) = python {
        manifest["python"] = python;
    }
    let raw = RawExtension::new(ext_dir, Origin::Installed, Manifest::from_value(manifest).unwrap());
    let registry = Registry::build(RegistryInput {
        installed: &[raw],
        state: &ExtensionsState::default(),
        app_api_version: "0.0.1",
    });
    registry.entry(ID).unwrap().clone()
}

fn manager(dir: &Path) -> (WorkerManager, Arc<Recorder>) {
    let recorder = Arc::new(Recorder::default());
    let paths = AppPaths::new(&dir.join("data"), &dir.join("cache"));
    let manager = WorkerManager::new(ManagerConfig {
        paths,
        bridge: Arc::new(FakeBridge::allowing(&["project.read"])),
        events: recorder.clone(),
        clock: Arc::new(SystemClock),
        search: SearchPaths::from_env(),
        system_python: None,
        app_version: "0.0.1".to_owned(),
        locale: "ja".to_owned(),
        tuning: Tuning::default(),
    });
    (manager, recorder)
}

fn consented(dir: &Path, entry: &ExtensionEntry) -> ConsentStore {
    let mut consent = ConsentStore::open(&dir.join("permissions.json"));
    consent.grant(entry, &["python.spawn".to_owned()]).unwrap();
    consent
}

fn system_python() -> Value {
    json!({"runner": "system", "module": "echo_worker", "project": "python"})
}

#[test]
fn a_permit_needs_the_declared_and_consented_python_spawn() {
    let dir = temp("permit");
    // 宣言していない
    let undeclared = entry(&dir, &[], Some(system_python()));
    let consent = ConsentStore::open(&dir.join("permissions.json"));
    assert!(matches!(
        StartPermit::from_gate(&consent, &undeclared),
        Err(GateError::Denied { .. })
    ));
    // 宣言したが、同意が無い
    let declared = entry(&dir, &["python.spawn"], Some(system_python()));
    assert!(matches!(
        StartPermit::from_gate(&consent, &declared),
        Err(GateError::NeedsConsent { warning: true, .. })
    ));
    // 同意した
    let consent = consented(&dir, &declared);
    let permit = StartPermit::from_gate(&consent, &declared).unwrap();
    assert_eq!(permit.ext_id(), ID);
}

#[test]
fn a_request_with_a_permit_starts_the_worker_and_returns_the_result() {
    let dir = temp("request");
    let entry = entry(&dir, &["python.spawn"], Some(system_python()));
    let permit = StartPermit::from_gate(&consented(&dir, &entry), &entry).unwrap();
    let (manager, _recorder) = manager(&dir);
    let rx = manager.request(&permit, &entry, "k1".into(), "echo", json!({"x": 1}));
    assert_eq!(rx.recv_timeout(Duration::from_secs(30)).unwrap().unwrap(), json!({"x": 1}));
    // 状態の一覧に出る
    let statuses = manager.statuses();
    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0].ext_id, ID);
    assert_eq!(statuses[0].state, WorkerState::Ready);
    // ログのファイルが、アプリの領域の決まった場所にできる（標準エラーが出れば書かれる）
    assert!(dir.join("data").join("python").join("logs").exists());
    manager.stop_all();
}

#[test]
fn a_permit_for_another_extension_is_refused() {
    let dir = temp("other");
    let entry = entry(&dir, &["python.spawn"], Some(system_python()));
    let permit = StartPermit::from_gate(&consented(&dir, &entry), &entry).unwrap();
    let (manager, _recorder) = manager(&dir);
    // 別の ID の登録簿の項目に、この許可は使えない
    let mut other = entry.clone();
    other.id = "com.example.other".to_owned();
    let rx = manager.request(&permit, &other, "k1".into(), "echo", json!({}));
    let error = rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap_err();
    assert_eq!(error.code, PERMISSION_DENIED);
    assert!(manager.statuses().is_empty(), "何も起動していない");
}

#[test]
fn an_extension_without_a_python_section_is_refused() {
    let dir = temp("nopython");
    let entry = entry(&dir, &["python.spawn"], None);
    let permit = StartPermit::from_gate(&consented(&dir, &entry), &entry).unwrap();
    let (manager, _recorder) = manager(&dir);
    let rx = manager.request(&permit, &entry, "k1".into(), "echo", json!({}));
    let error = rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap_err();
    assert_eq!(error.code, unnotator_worker::error::INVALID_REQUEST);
    assert!(manager.statuses().is_empty());
}

#[test]
fn deny_all_blocks_new_starts_and_stops_running_workers() {
    let dir = temp("policy");
    let entry = entry(&dir, &["python.spawn"], Some(system_python()));
    let permit = StartPermit::from_gate(&consented(&dir, &entry), &entry).unwrap();
    let (manager, _recorder) = manager(&dir);
    // 動かしてから、止める
    let rx = manager.request(&permit, &entry, "k1".into(), "pid", json!({}));
    let pid = rx.recv_timeout(Duration::from_secs(30)).unwrap().unwrap()["pid"].as_u64().unwrap() as u32;
    manager.set_policy(StartPolicy::DenyAll);
    assert!(helpers::harness::wait_until(Duration::from_secs(8), || !helpers::harness::pid_alive(pid)));
    // 新しい要求は、起動せずに止められる
    let rx = manager.request(&permit, &entry, "k2".into(), "echo", json!({}));
    let error = rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap_err();
    assert_eq!(error.code, WORKER_CRASHED);
    assert_eq!(error.data.as_ref().unwrap()["reason"]["code"], "start_blocked");
    // 戻せば、また動く
    manager.set_policy(StartPolicy::Allow);
    let rx = manager.request(&permit, &entry, "k3".into(), "echo", json!({"ok": true}));
    assert_eq!(rx.recv_timeout(Duration::from_secs(30)).unwrap().unwrap(), json!({"ok": true}));
    manager.stop_all();
}

// ---- キャンセル（US2・T033）----

#[test]
fn cancel_reaches_only_the_extensions_own_requests() {
    let dir = temp("cancel");
    let entry = entry(&dir, &["python.spawn"], Some(system_python()));
    let permit = StartPermit::from_gate(&consented(&dir, &entry), &entry).unwrap();
    let (manager, _recorder) = manager(&dir);
    let rx = manager.request(&permit, &entry, "k1".into(), "wait", json!({"sec": 30}));
    std::thread::sleep(Duration::from_millis(800)); // 起動して、要求が届くまで
    // 別の拡張機能の ID では、取り消せない
    manager.cancel("com.example.other", "k1");
    assert!(rx.recv_timeout(Duration::from_millis(500)).is_err(), "まだ待っている");
    // 存在しない鍵は何も起こさない
    manager.cancel(ID, "no-such-key");
    assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    // 持ち主の拡張機能なら、取り消せる
    manager.cancel(ID, "k1");
    let error = rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap_err();
    assert_eq!(error.code, unnotator_worker::error::REQUEST_CANCELLED);
    manager.stop_all();
}

// ---- 停止・プロジェクトの切り替え・環境の片付け（US3・T040）----

fn running(dir: &Path, name: &str) -> (WorkerManager, ExtensionEntry, StartPermit, u32) {
    let entry = entry(dir, &["python.spawn"], Some(system_python()));
    let permit = StartPermit::from_gate(&consented(dir, &entry), &entry).unwrap();
    let (manager, _recorder) = manager(dir);
    let rx = manager.request(&permit, &entry, format!("{name}-1"), "pid", json!({}));
    let pid = rx.recv_timeout(Duration::from_secs(30)).unwrap().unwrap()["pid"].as_u64().unwrap() as u32;
    (manager, entry, permit, pid)
}

#[test]
fn stop_stops_one_extensions_worker_and_the_next_request_starts_again() {
    let dir = temp("stop");
    let (manager, entry, permit, pid) = running(&dir, "s");
    manager.stop(ID);
    assert!(helpers::harness::wait_until(Duration::from_secs(8), || !helpers::harness::pid_alive(pid)));
    let rx = manager.request(&permit, &entry, "s-2".into(), "echo", json!({"again": 1}));
    assert_eq!(rx.recv_timeout(Duration::from_secs(30)).unwrap().unwrap(), json!({"again": 1}));
    manager.stop_all();
}

#[test]
fn a_project_change_stops_every_worker() {
    let dir = temp("project");
    let (manager, _entry, _permit, pid) = running(&dir, "p");
    manager.project_changed();
    assert!(helpers::harness::wait_until(Duration::from_secs(8), || !helpers::harness::pid_alive(pid)));
    manager.stop_all();
}

#[test]
fn pruning_removes_environments_of_extensions_and_versions_that_are_gone() {
    let dir = temp("prune");
    let (manager, _entry, _permit, _pid) = running(&dir, "r");
    let envs = dir.join("data").join("python").join("envs");
    for path in ["com.example.det/1.0.0", "com.example.det/0.9.0", "com.example.gone/1.0.0"] {
        fs::create_dir_all(envs.join(path)).unwrap();
    }
    // 残すもの: com.example.det の 1.0.0 だけ（0.9.0 は入っていない版、gone は無い拡張機能）
    manager.prune_envs(&[(ID.to_owned(), vec!["1.0.0".to_owned()])]);
    assert!(envs.join("com.example.det/1.0.0").exists());
    assert!(!envs.join("com.example.det/0.9.0").exists());
    assert!(!envs.join("com.example.gone").exists());
    manager.stop_all();
}
