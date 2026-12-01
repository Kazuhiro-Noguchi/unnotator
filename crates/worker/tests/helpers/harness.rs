//! 監督の試験の道具: フィクスチャのワーカーを `runner: system` で動かす。
//! 試験ごとにフィクスチャの写しを作り、`echo-config.json` でワーカーの動きを変える。
#![allow(dead_code, clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use unnotator_core::clock::SystemClock;
use unnotator_extensions::manifest::python::PythonSection;
use unnotator_worker::blob::BlobRegistry;
use unnotator_worker::env::{EnvPlan, SearchPaths};
use unnotator_worker::error::WorkerError;
use unnotator_worker::log::WorkerLog;
use unnotator_worker::state::{WorkerReason, WorkerState};
use unnotator_worker::supervisor::{
    self, EventSink, Services, SupervisorConfig, SupervisorHandle, Tuning, WorkerStatus,
};

use super::fake_bridge::FakeBridge;

/// 受けた進捗（要求の鍵・割合・メッセージ）。
pub type ProgressRecord = (String, Option<f64>, Option<String>);

#[derive(Default)]
pub struct Recorder {
    pub states: Mutex<Vec<WorkerState>>,
    pub reasons: Mutex<Vec<Option<WorkerReason>>>,
    pub progress: Mutex<Vec<ProgressRecord>>,
}

impl EventSink for Recorder {
    fn on_state(&self, status: &WorkerStatus) {
        self.states.lock().unwrap().push(status.state);
        self.reasons.lock().unwrap().push(status.reason.clone());
    }

    fn on_progress(&self, _ext_id: &str, key: &str, fraction: Option<f64>, message: Option<&str>) {
        self.progress
            .lock()
            .unwrap()
            .push((key.to_owned(), fraction, message.map(str::to_owned)));
    }

    fn on_job(&self, _ext_id: &str, _key: &str, _method: &str, _phase: supervisor::JobPhase) {}
}

pub struct Harness {
    pub dir: PathBuf,
    pub work_dir: PathBuf,
    pub handle: SupervisorHandle,
    pub recorder: Arc<Recorder>,
    pub bridge: Arc<FakeBridge>,
    pub log: Arc<WorkerLog>,
    pub blobs: Arc<BlobRegistry>,
}

pub fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/echo_worker")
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

static COUNTER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

pub struct Options {
    pub worker_config: Value,
    pub section: Value,
    pub tuning: Tuning,
    pub bridge: FakeBridge,
    pub search: Option<SearchPaths>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            worker_config: json!({}),
            section: json!({"runner": "system", "module": "echo_worker"}),
            tuning: Tuning::default(),
            bridge: FakeBridge::allowing(&["assets.read", "annotations.read", "labels.read"]),
            search: None,
        }
    }
}

impl Harness {
    pub fn new() -> Self {
        Self::with(Options::default())
    }

    pub fn with(options: Options) -> Self {
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("unno-sup-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let work_dir = dir.join("ext").join("python");
        copy_dir(&fixture_dir(), &work_dir);
        fs::write(work_dir.join("echo-config.json"), options.worker_config.to_string()).unwrap();
        let section = PythonSection::from_value(&options.section).unwrap();
        let log = Arc::new(WorkerLog::open(dir.join("logs").join("ext.log")).unwrap());
        let recorder = Arc::new(Recorder::default());
        let bridge = Arc::new(options.bridge);
        let blobs = Arc::new(BlobRegistry::new(Arc::new(SystemClock)));
        let config = SupervisorConfig {
            ext_id: "com.example.det".to_owned(),
            version: "1.0.0".to_owned(),
            ext_dir: dir.join("ext"),
            work_dir: work_dir.clone(),
            env_plan: EnvPlan {
                ext_id: "com.example.det".to_owned(),
                version: "1.0.0".to_owned(),
                runner: section.runner,
                project_dir: work_dir.clone(),
                env_dir: dir.join("envs"),
                module: section.module.clone(),
                requires_python: None,
                uv_cache_dir: dir.join("uvcache"),
            },
            section,
            search: options.search.unwrap_or_else(SearchPaths::from_env),
            system_python: None,
            blobs_root: dir.join("blobs"),
            app_version: "0.0.1".to_owned(),
            locale: "ja".to_owned(),
            tuning: options.tuning,
        };
        let services = Services {
            bridge: bridge.clone(),
            events: recorder.clone(),
            log: log.clone(),
            clock: Arc::new(SystemClock),
            blobs: blobs.clone(),
        };
        let handle = supervisor::start(config, services);
        Self { dir, work_dir, handle, recorder, bridge, log, blobs }
    }

    /// 要求を出して、結果を待つ（最大 `wait`）。
    pub fn call(&self, method: &str, params: Value) -> Result<Value, WorkerError> {
        self.call_within(method, params, Duration::from_secs(30))
    }

    pub fn call_within(&self, method: &str, params: Value, wait: Duration) -> Result<Value, WorkerError> {
        let key = format!("k{}", COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
        let rx = self.handle.request(key, method, params);
        rx.recv_timeout(wait).expect("結果が届かない")
    }

    pub fn states(&self) -> Vec<WorkerState> {
        self.recorder.states.lock().unwrap().clone()
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        self.handle.shutdown();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

pub fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        // SAFETY 不要: kill -0 を外部コマンドで確かめる
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    }
    #[cfg(windows)]
    {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string()))
    }
}

pub fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) -> bool {
    let end = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < end {
        if condition() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    condition()
}
