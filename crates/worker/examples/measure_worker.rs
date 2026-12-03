//! Python ワーカー管理の計測（`scripts/measure-python-worker.mjs` が実行して、`perf.md` にする）。
//! 標準出力の最後の行に、計測の結果を JSON で出す。
//!
//! 計測する項目（`specs/010-python-worker/quickstart.md`）:
//! - 起動を含む最初の要求（SC-001）、2 回目以降の往復（通信の分）
//! - 協調するキャンセルが終わるまで（SC-003）
//! - 10 MB のブロブが読めるまで（SC-007）
//! - 要求が重なっている間の `status()` の応答（SC-009: 画面のスレッドを止めない）
//! - uv があれば、環境の構築の最初の出力が出るまで（SC-002）
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use unnotator_core::clock::SystemClock;
use unnotator_extensions::manifest::python::PythonSection;
use unnotator_worker::blob::BlobRegistry;
use unnotator_worker::env::locate::find_uv;
use unnotator_worker::env::{CancelToken, EnvPlan, SearchPaths, prepare};
use unnotator_worker::host_bridge::{BridgeError, HostBridge};
use unnotator_worker::log::WorkerLog;
use unnotator_worker::message::{
    AssetRef, GetAssetParams, ListLabelsResult, QueryAnnotationsParams, QueryAnnotationsResult,
};
use unnotator_worker::supervisor::{
    self, EventSink, JobPhase, Services, SupervisorConfig, Tuning, WorkerStatus,
};

struct NoBridge;

impl HostBridge for NoBridge {
    fn resolve_asset(&self, _: &str, _: GetAssetParams) -> Result<AssetRef, BridgeError> {
        Err(BridgeError::Internal("unused".into()))
    }
    fn get_asset(&self, _: &str, _: GetAssetParams) -> Result<AssetRef, BridgeError> {
        Err(BridgeError::Internal("unused".into()))
    }
    fn query_annotations(&self, _: &str, _: QueryAnnotationsParams) -> Result<QueryAnnotationsResult, BridgeError> {
        Err(BridgeError::Internal("unused".into()))
    }
    fn list_labels(&self, _: &str) -> Result<ListLabelsResult, BridgeError> {
        Err(BridgeError::Internal("unused".into()))
    }
    fn project_root(&self) -> Option<PathBuf> {
        None
    }
    fn settings(&self, _: &str) -> Map<String, Value> {
        Map::new()
    }
}

struct Quiet;

impl EventSink for Quiet {
    fn on_state(&self, _: &WorkerStatus) {}
    fn on_progress(&self, _: &str, _: &str, _: Option<f64>, _: Option<&str>) {}
    fn on_job(&self, _: &str, _: &str, _: &str, _: JobPhase) {}
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).expect("作れる");
    for entry in fs::read_dir(from).expect("読める").flatten() {
        let name = entry.file_name();
        if name == "__pycache__" || name == ".venv" {
            continue;
        }
        let target = to.join(&name);
        if entry.file_type().expect("種類").is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).expect("写せる");
        }
    }
}

fn ms(duration: Duration) -> f64 {
    (duration.as_secs_f64() * 1000.0 * 100.0).round() / 100.0
}

fn percentile(sorted: &[Duration], p: f64) -> Duration {
    let index = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[index]
}

fn main() {
    let dir = std::env::temp_dir().join(format!("unno-measure-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/echo_worker");
    let work_dir = dir.join("ext").join("python");
    copy_dir(&fixture, &work_dir);
    fs::write(work_dir.join("echo-config.json"), "{}").expect("書ける");
    let section = PythonSection::from_value(&json!({"runner": "system", "module": "echo_worker"})).expect("読める");
    let blobs = Arc::new(BlobRegistry::new(Arc::new(SystemClock)));
    let config = SupervisorConfig {
        ext_id: "com.example.measure".into(),
        version: "1.0.0".into(),
        ext_dir: dir.join("ext"),
        work_dir: work_dir.clone(),
        env_plan: EnvPlan {
            ext_id: "com.example.measure".into(),
            version: "1.0.0".into(),
            runner: section.runner,
            project_dir: work_dir,
            env_dir: dir.join("envs"),
            module: section.module.clone(),
            requires_python: None,
            uv_cache_dir: dir.join("uvcache"),
        },
        section,
        search: SearchPaths::from_env(),
        system_python: None,
        blobs_root: dir.join("blobs"),
        app_version: "0.0.1".into(),
        locale: "ja".into(),
        tuning: Tuning::default(),
    };
    let services = Services {
        bridge: Arc::new(NoBridge),
        events: Arc::new(Quiet),
        log: Arc::new(WorkerLog::open(dir.join("log").join("m.log")).expect("開ける")),
        clock: Arc::new(SystemClock),
        blobs: Arc::clone(&blobs),
    };
    let handle = supervisor::start(config, services);
    let call = |method: &str, params: Value| {
        handle
            .request(format!("m{}", Instant::now().elapsed().as_nanos()), method, params)
            .recv_timeout(Duration::from_secs(60))
            .expect("結果が届く")
    };

    // 1. 最初の要求（起動を含む）
    let t = Instant::now();
    call("echo", json!({})).expect("成功");
    let first = t.elapsed();

    // 2. 往復（通信の分）
    for _ in 0..20 {
        call("echo", json!({})).expect("成功");
    }
    let mut trips: Vec<Duration> = (0..200)
        .map(|_| {
            let t = Instant::now();
            call("echo", json!({"a": 1})).expect("成功");
            t.elapsed()
        })
        .collect();
    trips.sort();

    // 3. 10 MB のブロブ（要求 → 読み終わるまで）
    let t = Instant::now();
    let result = call("big_blob", json!({"size": 10 * 1024 * 1024})).expect("成功");
    let id = result["$blob"].as_str().expect("ID").to_owned();
    let mut offset = 0u64;
    loop {
        let chunk = blobs.read_range("com.example.measure", &id, offset, 4 * 1024 * 1024).expect("読める");
        offset += chunk.bytes.len() as u64;
        if chunk.done {
            break;
        }
    }
    let blob = t.elapsed();
    assert_eq!(offset, 10 * 1024 * 1024);

    // 4. 協調するキャンセル
    let rx = handle.request("cancel-me".into(), "wait", json!({"sec": 30}));
    std::thread::sleep(Duration::from_millis(300));
    let t = Instant::now();
    handle.cancel("cancel-me");
    let _ = rx.recv_timeout(Duration::from_secs(10));
    let cancel = t.elapsed();

    // 5. 要求が重なっている間の status() の応答
    let held: Vec<_> = (0..32)
        .map(|i| handle.request(format!("h{i}"), "wait", json!({"sec": 30})))
        .collect();
    std::thread::sleep(Duration::from_millis(300));
    let mut status_times: Vec<Duration> = (0..500)
        .map(|_| {
            let t = Instant::now();
            let _ = handle.status();
            t.elapsed()
        })
        .collect();
    status_times.sort();
    for i in 0..32 {
        handle.cancel(&format!("h{i}"));
    }
    for rx in held {
        let _ = rx.recv_timeout(Duration::from_secs(10));
    }

    // 6. uv があれば、環境の構築の最初の出力まで（依存の無いフィクスチャ）
    let uv_first_output = find_uv(&SearchPaths::from_env()).ok().map(|_| {
        let plan = EnvPlan {
            ext_id: "com.example.measure".into(),
            version: "1.0.0".into(),
            runner: unnotator_extensions::manifest::python::Runner::Uv,
            project_dir: dir.join("ext").join("python"),
            env_dir: dir.join("uv-env"),
            module: "echo_worker".into(),
            requires_python: None,
            uv_cache_dir: dir.join("uvcache"),
        };
        let t = Instant::now();
        let mut first: Option<Duration> = None;
        let total_start = Instant::now();
        let ok = prepare(&plan, &SearchPaths::from_env(), None, &CancelToken::new(), &mut |_: &str| {
            first.get_or_insert_with(|| t.elapsed());
        })
        .is_ok();
        json!({"ok": ok, "firstOutputMs": first.map(ms), "totalMs": ms(total_start.elapsed())})
    });

    handle.shutdown();
    let _ = fs::remove_dir_all(&dir);
    let out = json!({
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "firstRequestMs": ms(first),
        "roundTripMs": {"median": ms(percentile(&trips, 0.5)), "p95": ms(percentile(&trips, 0.95)), "max": ms(*trips.last().expect("ある"))},
        "blob10MbMs": ms(blob),
        "cooperativeCancelMs": ms(cancel),
        "statusUnderLoadMs": {"p99": ms(percentile(&status_times, 0.99)), "max": ms(*status_times.last().expect("ある"))},
        "uvEnv": uv_first_output,
    });
    println!("{out}");
}
