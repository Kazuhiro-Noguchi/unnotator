//! 環境の構築（uv・python の探索と `uv sync --frozen`）の試験。T020・T021（先に書く）。
//!
//! 偽の `uv`（シェルスクリプト）を使う試験は Unix だけ。本物の `uv` を使う試験は、環境変数
//! `UNNO_TEST_UV=1` のときだけ動く（CI は 3 OS で入れて動かす）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::json;
use unnotator_extensions::manifest::python::Runner;
use unnotator_worker::env::locate::{
    find_system_python, find_uv, python_in_env, requires_python_ok,
};
use unnotator_worker::env::sync::{classify_uv_failure, sync_command};
use unnotator_worker::env::{CancelToken, EnvPlan, SearchPaths, prepare};
use unnotator_worker::limits::ENV_TAIL_BYTES;
use unnotator_worker::state::ReasonCode;

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("unno-env-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn exe_name(base: &str) -> String {
    if cfg!(windows) { format!("{base}.exe") } else { base.to_owned() }
}

#[cfg(unix)]
fn write_script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(not(unix))]
fn write_script(path: &Path, _body: &str) {
    fs::write(path, b"").unwrap();
}

fn plan_in(dir: &Path) -> EnvPlan {
    EnvPlan {
        ext_id: "com.example.det".into(),
        version: "1.0.0".into(),
        runner: Runner::Uv,
        project_dir: dir.join("ext").join("python"),
        env_dir: dir.join("envs").join("com.example.det").join("1.0.0"),
        module: "echo_worker".into(),
        requires_python: None,
        uv_cache_dir: dir.join("uvcache"),
    }
}

// ---------- T020: 探索 ----------

#[test]
fn finds_uv_in_the_first_directory_that_has_it() {
    let a = temp("uv-a");
    let b = temp("uv-b");
    write_script(&b.join(exe_name("uv")), "exit 0");
    write_script(&a.join(exe_name("uv")), "exit 0");
    let found = find_uv(&SearchPaths::new(vec![a.clone(), b.clone()])).unwrap();
    assert_eq!(found, a.join(exe_name("uv")), "先の置き場が勝つ");
    let found = find_uv(&SearchPaths::new(vec![temp("uv-empty"), b.clone()])).unwrap();
    assert_eq!(found, b.join(exe_name("uv")));
}

#[test]
fn missing_uv_is_reported_with_what_was_searched() {
    let a = temp("uv-none-a");
    let b = temp("uv-none-b");
    let failure = find_uv(&SearchPaths::new(vec![a.clone(), b.clone()])).unwrap_err();
    assert_eq!(failure.reason.code, ReasonCode::UvNotFound);
    let searched = failure.reason.detail["searched"].as_array().unwrap();
    assert_eq!(searched.len(), 2);
    assert!(searched[0].as_str().unwrap().contains("uv-none-a"));
}

#[test]
fn directories_named_uv_are_not_uv() {
    let a = temp("uv-dir");
    fs::create_dir_all(a.join(exe_name("uv"))).unwrap();
    assert_eq!(
        find_uv(&SearchPaths::new(vec![a])).unwrap_err().reason.code,
        ReasonCode::UvNotFound
    );
}

#[cfg(unix)]
#[test]
fn files_without_the_executable_bit_are_skipped() {
    use std::os::unix::fs::PermissionsExt;
    let a = temp("uv-noexec");
    let path = a.join("uv");
    fs::write(&path, b"#!/bin/sh\n").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(find_uv(&SearchPaths::new(vec![a])).is_err());
}

#[test]
fn system_python_prefers_the_setting_and_requires_it_to_exist() {
    let dir = temp("sys-setting");
    let custom = dir.join(exe_name("my-python"));
    write_script(&custom, "exit 0");
    let found = find_system_python(Some(&custom), &SearchPaths::new(vec![])).unwrap();
    assert_eq!(found, custom);
    let missing = dir.join(exe_name("nope"));
    let failure = find_system_python(Some(&missing), &SearchPaths::new(vec![dir.clone()])).unwrap_err();
    assert_eq!(failure.reason.code, ReasonCode::PythonNotFound, "設定が示す物が無ければ、探しに行かない");
}

#[test]
fn system_python_falls_back_to_python3_or_python_on_the_search_path() {
    let dir = temp("sys-path");
    let name = if cfg!(windows) { "python" } else { "python3" };
    write_script(&dir.join(exe_name(name)), "exit 0");
    let found = find_system_python(None, &SearchPaths::new(vec![dir.clone()])).unwrap();
    assert_eq!(found, dir.join(exe_name(name)));
    let failure = find_system_python(None, &SearchPaths::new(vec![temp("sys-empty")])).unwrap_err();
    assert_eq!(failure.reason.code, ReasonCode::PythonNotFound);
}

#[test]
fn requires_python_specifiers_are_evaluated() {
    let ok = |spec: &str, v: (u32, u32, u32)| requires_python_ok(spec, v).unwrap();
    assert!(ok(">=3.10", (3, 10, 0)));
    assert!(ok(">=3.10", (3, 13, 1)));
    assert!(!ok(">=3.10", (3, 9, 6)));
    assert!(ok(">=3.9,<3.13", (3, 12, 4)));
    assert!(!ok(">=3.9,<3.13", (3, 13, 0)));
    assert!(ok(">3.9", (3, 9, 1)));
    assert!(!ok(">3.9", (3, 9, 0)));
    assert!(ok("<=3.11.9", (3, 11, 9)));
    assert!(!ok("<=3.11", (3, 11, 9)), "PEP 440: 3.11.9 は 3.11 より大きい");
    assert!(ok("<=3.11", (3, 11, 0)));
    assert!(ok("==3.11.*", (3, 11, 9)));
    assert!(!ok("==3.11.*", (3, 12, 0)));
    assert!(ok("==3.11.2", (3, 11, 2)));
    assert!(ok("!=3.11.*", (3, 12, 0)));
    assert!(ok("~=3.10", (3, 12, 0)), "~=3.10 は >=3.10,==3.*");
    assert!(!ok("~=3.10", (4, 0, 0)));
    assert!(ok("~=3.10.2", (3, 10, 5)));
    assert!(!ok("~=3.10.2", (3, 11, 0)));
    assert!(ok(" >= 3.10 , < 4 ", (3, 10, 0)), "空白を許す");
    for bad in ["", "3.10", ">=", ">=x", ">=3.10;<4", "===3.10", "latest"] {
        assert!(requires_python_ok(bad, (3, 10, 0)).is_err(), "{bad:?}");
    }
}

#[test]
fn env_python_path_follows_the_platform() {
    let env = Path::new("/envs/x/1.0.0");
    let python = python_in_env(env);
    if cfg!(windows) {
        assert_eq!(python, env.join("Scripts").join("python.exe"));
    } else {
        assert_eq!(python, env.join("bin").join("python"));
    }
}

#[test]
fn the_sync_command_never_downloads_python_and_stays_inside_the_app_area() {
    let dir = temp("cmd");
    let plan = plan_in(&dir);
    let command = sync_command(Path::new("/usr/bin/uv"), &plan);
    let args: Vec<_> = command.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
    assert_eq!(args[..2], ["sync", "--frozen"]);
    assert!(args.windows(2).any(|w| w[0] == "--project" && Path::new(&w[1]) == plan.project_dir));
    let env = |key: &str| {
        command
            .get_envs()
            .find(|(k, _)| *k == key)
            .and_then(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
    };
    assert_eq!(env("UV_PYTHON_DOWNLOADS").as_deref(), Some("never"));
    assert_eq!(env("UV_NO_CONFIG").as_deref(), Some("1"));
    assert_eq!(
        env("UV_PROJECT_ENVIRONMENT").map(PathBuf::from),
        Some(plan.env_dir.clone())
    );
    assert_eq!(env("UV_CACHE_DIR").map(PathBuf::from), Some(plan.uv_cache_dir.clone()));
}

#[test]
fn uv_output_is_classified_into_reasons() {
    let missing = classify_uv_failure(
        "error: No interpreter found for Python >=3.12 in managed installations or search path",
        Some(2),
        Some(">=3.12"),
    );
    assert_eq!(missing.code, ReasonCode::PythonNotFound);
    assert_eq!(missing.detail["requiresPython"], ">=3.12");

    let other = classify_uv_failure("error: Unable to find lockfile at `uv.lock`", Some(2), None);
    assert_eq!(other.code, ReasonCode::EnvSyncFailed);
    assert_eq!(other.detail["exitCode"], 2);
    assert!(other.detail["outputTail"].as_str().unwrap().contains("lockfile"));

    // 出力の末尾だけが残る（上限）
    let long = "x".repeat(ENV_TAIL_BYTES * 3) + "THE END";
    let reason = classify_uv_failure(&long, Some(1), None);
    let tail = reason.detail["outputTail"].as_str().unwrap();
    assert!(tail.len() <= ENV_TAIL_BYTES);
    assert!(tail.ends_with("THE END"));
}

// ---------- T021: 構築（偽の uv。Unix だけ） ----------

#[cfg(unix)]
fn plan_with_project(dir: &Path) -> EnvPlan {
    let plan = plan_in(dir);
    fs::create_dir_all(&plan.project_dir).unwrap();
    fs::write(plan.project_dir.join("uv.lock"), b"lock-v1").unwrap();
    plan
}

#[cfg(unix)]
fn fake_uv(dir: &Path, body: &str) -> SearchPaths {
    let bin = dir.join("bin");
    fs::create_dir_all(&bin).unwrap();
    write_script(&bin.join("uv"), body);
    SearchPaths::new(vec![bin])
}

#[cfg(unix)]
#[test]
fn a_failing_uv_gives_env_sync_failed_with_the_output_tail_and_streams_lines() {
    let dir = temp("fail");
    let plan = plan_with_project(&dir);
    let search = fake_uv(&dir, "echo 'resolving...' >&2\necho 'error: boom' >&2\nexit 2");
    let mut lines = Vec::new();
    let failure = prepare(&plan, &search, None, &CancelToken::new(), &mut |l: &str| {
        lines.push(l.to_owned())
    })
    .unwrap_err();
    assert_eq!(failure.reason.code, ReasonCode::EnvSyncFailed);
    assert_eq!(failure.reason.detail["exitCode"], 2);
    assert!(failure.reason.detail["outputTail"].as_str().unwrap().contains("error: boom"));
    assert_eq!(lines, ["resolving...", "error: boom"], "出力は 1 行ずつ、ログへ流せる");
}

#[cfg(unix)]
#[test]
fn cancelling_stops_uv_quickly_and_reports_cancelled() {
    let dir = temp("cancel");
    let plan = plan_with_project(&dir);
    let search = fake_uv(&dir, "sleep 30");
    let token = CancelToken::new();
    let canceller = {
        let token = token.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            token.cancel();
        })
    };
    let started = Instant::now();
    let failure = prepare(&plan, &search, None, &token, &mut |_: &str| {}).unwrap_err();
    canceller.join().unwrap();
    assert_eq!(failure.reason.code, ReasonCode::EnvSyncCancelled);
    assert!(started.elapsed() < Duration::from_secs(5), "30 秒待たない");
}

#[cfg(unix)]
#[test]
fn syncs_of_the_same_environment_do_not_overlap() {
    let dir = temp("serial");
    let plan = plan_with_project(&dir);
    let marker = dir.join("trace");
    let body = format!(
        "echo start >> {m}\nsleep 0.4\necho end >> {m}\nexit 2",
        m = marker.display()
    );
    let search = Arc::new(fake_uv(&dir, &body));
    let plan = Arc::new(plan);
    let running = Arc::new(AtomicBool::new(false));
    let threads: Vec<_> = (0..3)
        .map(|_| {
            let (plan, search, running) = (plan.clone(), search.clone(), running.clone());
            std::thread::spawn(move || {
                let _ = prepare(&plan, &search, None, &CancelToken::new(), &mut |_: &str| {
                    // 構築の最中は、ほかの構築が入っていない
                    assert!(!running.swap(true, Ordering::SeqCst), "構築が重なった");
                    running.store(false, Ordering::SeqCst);
                });
            })
        })
        .collect();
    for t in threads {
        t.join().unwrap();
    }
    let trace = fs::read_to_string(&marker).unwrap();
    let lines: Vec<&str> = trace.lines().collect();
    assert_eq!(lines.len(), 6);
    for pair in lines.chunks(2) {
        assert_eq!(pair, ["start", "end"], "start/end が交互に並ぶ（重なっていない）: {lines:?}");
    }
}

#[cfg(unix)]
#[test]
fn a_missing_uv_fails_before_touching_the_environment() {
    let dir = temp("nouv");
    let plan = plan_with_project(&dir);
    let failure = prepare(&plan, &SearchPaths::new(vec![dir.join("nowhere")]), None, &CancelToken::new(), &mut |_: &str| {})
        .unwrap_err();
    assert_eq!(failure.reason.code, ReasonCode::UvNotFound);
    assert!(!plan.env_dir.exists(), "環境のフォルダを作らない");
}

// ---------- T021: 本物の uv（UNNO_TEST_UV=1） ----------

fn real_uv_enabled() -> bool {
    std::env::var_os("UNNO_TEST_UV").is_some_and(|v| v == "1")
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if name == "__pycache__" || name == ".venv" {
            continue;
        }
        let target = to.join(&name);
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).unwrap();
        }
    }
}

fn fixture_plan(name: &str) -> (PathBuf, EnvPlan) {
    let dir = temp(name);
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/echo_worker");
    let mut plan = plan_in(&dir);
    copy_dir(&fixture, &plan.project_dir);
    plan.requires_python = Some(">=3.9".into());
    (dir, plan)
}

#[test]
fn real_uv_builds_an_environment_and_writes_the_marker() {
    if !real_uv_enabled() {
        return;
    }
    let (_dir, plan) = fixture_plan("real-build");
    let search = SearchPaths::from_env();
    let prepared = prepare(&plan, &search, None, &CancelToken::new(), &mut |_: &str| {}).unwrap();
    assert!(prepared.python.starts_with(&plan.env_dir), "環境は、指定した場所の中");
    assert!(prepared.python.exists());
    let marker: serde_json::Value =
        serde_json::from_slice(&fs::read(plan.env_dir.join(".unno-env.json")).unwrap()).unwrap();
    assert!(marker["lockDigest"].as_str().is_some_and(|d| !d.is_empty()));
    assert_eq!(marker["python"], json!(prepared.python.to_string_lossy()));
    assert!(marker["pythonVersion"].as_str().unwrap().starts_with("3."));
    assert_eq!(marker["requiresPython"], ">=3.9");
    // 2 回目は速く成功する（同じ環境に、もう一度かけてよい）
    let started = Instant::now();
    let again = prepare(&plan, &search, None, &CancelToken::new(), &mut |_: &str| {}).unwrap();
    assert_eq!(again.python, prepared.python);
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn real_uv_failure_without_a_project_reports_the_tail() {
    if !real_uv_enabled() {
        return;
    }
    let dir = temp("real-fail");
    let plan = plan_in(&dir); // project_dir が無い
    fs::create_dir_all(&plan.project_dir).unwrap();
    let failure = prepare(&plan, &SearchPaths::from_env(), None, &CancelToken::new(), &mut |_: &str| {})
        .unwrap_err();
    assert_eq!(failure.reason.code, ReasonCode::EnvSyncFailed);
    let tail = failure.reason.detail["outputTail"].as_str().unwrap();
    assert!(!tail.is_empty() && tail.len() <= ENV_TAIL_BYTES);
}

#[test]
fn real_uv_does_not_download_python_when_none_matches() {
    if !real_uv_enabled() {
        return;
    }
    let (_dir, mut plan) = fixture_plan("real-nopython");
    // 存在しない版を要求する（uv は、取得せずに失敗する）
    fs::write(
        plan.project_dir.join("pyproject.toml"),
        "[project]\nname = \"echo-worker\"\nversion = \"0.0.1\"\nrequires-python = \">=9.9\"\ndependencies = []\n\n[tool.uv]\npackage = false\n",
    )
    .unwrap();
    fs::remove_file(plan.project_dir.join("uv.lock")).ok();
    plan.requires_python = Some(">=9.9".into());
    let started = Instant::now();
    let failure = prepare(&plan, &SearchPaths::from_env(), None, &CancelToken::new(), &mut |_: &str| {})
        .unwrap_err();
    assert!(
        matches!(failure.reason.code, ReasonCode::PythonNotFound | ReasonCode::EnvSyncFailed),
        "{:?}",
        failure.reason
    );
    assert!(started.elapsed() < Duration::from_secs(30), "取得を試みていない");
}
