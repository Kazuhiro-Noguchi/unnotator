//! `WorkerManager`: 拡張機能 ID → 監督。外から使う入口。
//!
//! 起動には、`StartPermit`（`python.spawn` の宣言・同意・有効化を、`gate` で確かめた証）が要る。
//! `StartPermit` は、`gate` を通る道でしか作れない（`from_gate`）ので、権限の確認を飛ばして
//! ワーカーを起動することはできない（FR-001）。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use unnotator_core::clock::Clock;
use unnotator_extensions::consent::ConsentStore;
use unnotator_extensions::gate::{self, GateError};
use unnotator_extensions::paths::AppPaths;
use unnotator_extensions::registry::ExtensionEntry;

use crate::blob::{BlobError, BlobRegistry};
use crate::env::{EnvPlan, SearchPaths};
use crate::error::{PERMISSION_DENIED, WorkerError};
use crate::host_bridge::HostBridge;
use crate::log::WorkerLog;
use crate::state::{ReasonCode, WorkerReason};
use crate::supervisor::{
    self, EventSink, Services, SupervisorConfig, SupervisorHandle, Tuning, WorkerStatus,
};

/// ワーカーを起動してよい、という証。`python.spawn` の確認を通ったときにだけ作れる。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartPermit {
    ext_id: String,
}

impl StartPermit {
    /// `python.spawn` を、有効・宣言・同意の順に確かめる。通らなければ、起動はできない。
    pub fn from_gate(consent: &ConsentStore, entry: &ExtensionEntry) -> Result<Self, GateError> {
        gate::check_permission(consent, entry, "python.spawn")?;
        Ok(Self {
            ext_id: entry.id.clone(),
        })
    }

    pub fn ext_id(&self) -> &str {
        &self.ext_id
    }
}

/// 起動の方針（制限モードの入口。research R15）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartPolicy {
    Allow,
    /// 新しい起動をすべて止める（動いているワーカーも止める）。
    DenyAll,
}

pub struct ManagerConfig {
    pub paths: AppPaths,
    pub bridge: Arc<dyn HostBridge>,
    pub events: Arc<dyn EventSink>,
    pub clock: Arc<dyn Clock>,
    pub search: SearchPaths,
    pub system_python: Option<PathBuf>,
    pub app_version: String,
    pub locale: String,
    pub tuning: Tuning,
}

struct Worker {
    version: String,
    handle: SupervisorHandle,
}

pub struct WorkerManager {
    config: ManagerConfig,
    blobs: Arc<BlobRegistry>,
    workers: Mutex<HashMap<String, Worker>>,
    policy: Mutex<StartPolicy>,
    /// ワーカーのログの 1 行ごとの知らせ先（アプリが「出力」に流す）。
    log_tap: Mutex<Option<Arc<dyn crate::log::LogTap>>>,
}

fn failed(error: WorkerError) -> Receiver<Result<Value, WorkerError>> {
    let (tx, rx) = mpsc::channel();
    let _ = tx.send(Err(error));
    rx
}

impl WorkerManager {
    pub fn new(config: ManagerConfig) -> Self {
        let blobs = Arc::new(BlobRegistry::new(Arc::clone(&config.clock)));
        Self {
            config,
            blobs,
            workers: Mutex::new(HashMap::new()),
            policy: Mutex::new(StartPolicy::Allow),
            log_tap: Mutex::new(None),
        }
    }

    /// ワーカーのログの 1 行ごとの知らせ先を決める。これから起動するワーカーに効く。
    pub fn set_log_tap(&self, tap: Arc<dyn crate::log::LogTap>) {
        match self.log_tap.lock() {
            Ok(mut slot) => *slot = Some(tap),
            Err(poisoned) => *poisoned.into_inner() = Some(tap),
        }
    }

    fn lock_workers(&self) -> std::sync::MutexGuard<'_, HashMap<String, Worker>> {
        match self.workers.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn policy(&self) -> StartPolicy {
        match self.policy.lock() {
            Ok(policy) => *policy,
            Err(poisoned) => *poisoned.into_inner(),
        }
    }

    /// 起動の方針を変える。`DenyAll` にすると、動いているワーカーも止める。
    pub fn set_policy(&self, policy: StartPolicy) {
        match self.policy.lock() {
            Ok(mut current) => *current = policy,
            Err(poisoned) => *poisoned.into_inner() = policy,
        }
        if policy == StartPolicy::DenyAll {
            self.stop_all();
        }
    }

    /// 要求を出す。ワーカーが無ければ、起動する（環境の構築を含む）。
    pub fn request(
        &self,
        permit: &StartPermit,
        entry: &ExtensionEntry,
        key: String,
        method: &str,
        params: Value,
    ) -> Receiver<Result<Value, WorkerError>> {
        if permit.ext_id != entry.id {
            return failed(WorkerError::permission_denied("the permit is for another extension"));
        }
        if self.policy() == StartPolicy::DenyAll {
            let reason = WorkerReason::new(ReasonCode::StartBlocked, json!({}));
            let mut error = WorkerError::crashed("starting workers is blocked");
            error.data = Some(json!({"reason": serde_json::to_value(&reason).unwrap_or(Value::Null)}));
            return failed(error);
        }
        let mut workers = self.lock_workers();
        // 版が変わっていたら、古い監督は止める
        if workers.get(&entry.id).is_some_and(|w| w.version != entry.version)
            && let Some(old) = workers.remove(&entry.id)
        {
            old.handle.shutdown();
        }
        if !workers.contains_key(&entry.id) {
            match self.create(entry) {
                Ok(worker) => {
                    workers.insert(entry.id.clone(), worker);
                }
                Err(error) => return failed(error),
            }
        }
        match workers.get(&entry.id) {
            Some(worker) => worker.handle.request(key, method, params),
            None => failed(WorkerError::internal("worker was not created")),
        }
    }

    fn create(&self, entry: &ExtensionEntry) -> Result<Worker, WorkerError> {
        let section = entry
            .manifest
            .python_section()
            .map_err(|e| WorkerError::invalid_request(e.to_string()))?
            .ok_or_else(|| WorkerError::invalid_request("the extension has no python section"))?;
        let paths = &self.config.paths;
        let internal = |e: unnotator_extensions::error::ExtensionError| WorkerError::internal(e.to_string());
        let project_dir = entry.dir.join(&section.project);
        let log = WorkerLog::open(paths.python_log_file(&entry.id).map_err(internal)?)
            .map_err(|e| WorkerError::internal(format!("the log cannot be opened: {e}")))?;
        let tap = match self.log_tap.lock() {
            Ok(slot) => slot.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        };
        if let Some(tap) = tap {
            log.set_tap(entry.id.clone(), tap);
        }
        let env_plan = EnvPlan {
            ext_id: entry.id.clone(),
            version: entry.version.clone(),
            runner: section.runner,
            project_dir: project_dir.clone(),
            env_dir: paths.python_env_dir(&entry.id, &entry.version).map_err(internal)?,
            module: section.module.clone(),
            requires_python: section.requires_python.clone(),
            uv_cache_dir: paths.uv_cache_dir(),
        };
        let config = SupervisorConfig {
            ext_id: entry.id.clone(),
            version: entry.version.clone(),
            ext_dir: entry.dir.clone(),
            work_dir: project_dir,
            env_plan,
            section,
            search: self.config.search.clone(),
            system_python: self.config.system_python.clone(),
            blobs_root: paths.blobs_dir(),
            app_version: self.config.app_version.clone(),
            locale: self.config.locale.clone(),
            tuning: self.config.tuning.clone(),
        };
        let services = Services {
            bridge: Arc::clone(&self.config.bridge),
            events: Arc::clone(&self.config.events),
            log: Arc::new(log),
            clock: Arc::clone(&self.config.clock),
            blobs: Arc::clone(&self.blobs),
        };
        Ok(Worker {
            version: entry.version.clone(),
            handle: supervisor::start(config, services),
        })
    }

    /// 要求のキャンセル。拡張機能 ID の範囲の中の鍵だけが対象（別の拡張機能の要求は取り消せない）。
    /// 存在しない・終わった鍵は、何もしない。
    pub fn cancel(&self, ext_id: &str, key: &str) {
        if let Some(worker) = self.lock_workers().get(ext_id) {
            worker.handle.cancel(key);
        }
    }

    /// 1 つの拡張機能のワーカーを止める（無効化・更新・削除）。次の要求で、また起動する。
    pub fn stop(&self, ext_id: &str) {
        if let Some(worker) = self.lock_workers().get(ext_id) {
            worker.handle.stop();
        }
    }

    /// 手動の再試行（`EnvFailed`・`Disabled` だけ）。
    pub fn retry(&self, ext_id: &str) {
        if let Some(worker) = self.lock_workers().get(ext_id) {
            worker.handle.retry();
        }
    }

    /// プロジェクトを開く・閉じる・切り替えた: すべてのワーカーを止める。
    /// 次の起動で、新しいプロジェクトの情報を `initialize` に入れる。
    pub fn project_changed(&self) {
        for worker in self.lock_workers().values() {
            worker.handle.project_changed();
        }
    }

    /// 設定が変わった: 動いているワーカーへ `$/settingsChanged` を送る。
    pub fn settings_changed(&self, ext_id: &str) {
        if let Some(worker) = self.lock_workers().get(ext_id) {
            worker.handle.settings_changed();
        }
    }

    /// すべての拡張機能について、設定の変更を伝える。
    pub fn settings_changed_all(&self) {
        for worker in self.lock_workers().values() {
            worker.handle.settings_changed();
        }
    }

    /// 入っていない拡張機能・版の環境を消す。`keep` は、（拡張機能 ID, 入っている版）の一覧。
    /// 動いているワーカーの版は、消さない。
    pub fn prune_envs(&self, keep: &[(String, Vec<String>)]) {
        let root = self.config.paths.data_dir().join("python").join("envs");
        let Ok(ids) = std::fs::read_dir(&root) else { return };
        let running: Vec<(String, String)> = self
            .lock_workers()
            .iter()
            .map(|(id, w)| (id.clone(), w.version.clone()))
            .collect();
        for id_entry in ids.flatten() {
            let id = id_entry.file_name().to_string_lossy().into_owned();
            let versions = keep.iter().find(|(k, _)| *k == id).map(|(_, v)| v);
            let Some(versions) = versions else {
                if !running.iter().any(|(r, _)| *r == id) {
                    let _ = std::fs::remove_dir_all(id_entry.path());
                }
                continue;
            };
            let Ok(dirs) = std::fs::read_dir(id_entry.path()) else { continue };
            for version_entry in dirs.flatten() {
                let version = version_entry.file_name().to_string_lossy().into_owned();
                let in_use = running.iter().any(|(r, v)| *r == id && *v == version);
                if !versions.contains(&version) && !in_use {
                    let _ = std::fs::remove_dir_all(version_entry.path());
                }
            }
        }
    }

    /// ブロブを範囲で読む（`python.readBlob`）。持ち主の拡張機能だけが読める。最後まで読んだら消える。
    pub fn read_blob(
        &self,
        ext_id: &str,
        blob_id: &str,
        offset: u64,
        length: usize,
    ) -> Result<crate::blob::BlobChunk, BlobError> {
        self.blobs.read_range(ext_id, blob_id, offset, length)
    }

    /// 拡張機能のワーカーのログのファイル（画面が末尾を読む）。
    pub fn log_path(&self, ext_id: &str) -> Result<PathBuf, unnotator_extensions::error::ExtensionError> {
        self.config.paths.python_log_file(ext_id)
    }

    /// 動いている（または、状態を持っている）ワーカーの一覧。
    pub fn statuses(&self) -> Vec<WorkerStatus> {
        let mut list: Vec<WorkerStatus> = self.lock_workers().values().map(|w| w.handle.status()).collect();
        list.sort_by(|a, b| a.ext_id.cmp(&b.ext_id));
        list
    }

    /// すべてのワーカーを止める（監督も終わる。次の要求で、また作る）。
    pub fn stop_all(&self) {
        let workers: Vec<Worker> = self.lock_workers().drain().map(|(_, w)| w).collect();
        for worker in workers {
            worker.handle.shutdown();
        }
    }
}

impl Drop for WorkerManager {
    fn drop(&mut self) {
        self.stop_all();
        // アプリの終了: 読まれなかったブロブも、すべて消す
        self.blobs.clear();
    }
}

/// `PermissionDenied` を JSON-RPC のコードで見分けるための補助（IPC が使う）。
pub fn is_permission_denied(error: &WorkerError) -> bool {
    error.code == PERMISSION_DENIED
}
