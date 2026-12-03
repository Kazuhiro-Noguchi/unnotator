//! ワーカー 1 つの監督。状態・要求の表・タイマー・プロセスの所有者は、このスレッドだけ。
//!
//! 外からは、`SupervisorHandle` が送るコマンド（チャンネル）で頼む。ワーカーの標準出力・標準エラー・
//! 環境の構築は、別のスレッドが読み取って、同じチャンネルに事象として送ってくる。
//! 世代（`generation`）が合わない事象は、前のプロセスの名残として捨てる。

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use unnotator_core::clock::Clock;
use unnotator_extensions::manifest::python::{Lifetime, PythonSection};

use crate::blob::{BlobError, BlobRegistry};
use crate::env::{self, CancelToken, EnvFailure, EnvPlan, PreparedEnv, SearchPaths};
use crate::error::WorkerError;
use crate::framing::{self, FrameError};
use crate::host_bridge::{HostBridge, HostGuard, dispatch_host};
use crate::limits::{
    CANCEL_GRACE, CRASH_MAX, CRASH_WINDOW, MAX_IN_FLIGHT, RESTART_BACKOFF, SHUTDOWN_GRACE,
};
use crate::log::{LogSource, WorkerLog};
use crate::message::{
    self, InitializeParams, InitializeResult, LogLevel, LogParams, Message, PROTOCOL_VERSION,
    ProgressParams, RequestId,
};
use crate::process::{self, SpawnSpec, WorkerProcess};
use crate::walk::{expand_assets, replace_blobs};
use crate::state::{ReasonCode, StateEvent, WorkerReason, WorkerState, transition};

/// 時間の既定は `limits.rs`。試験は、短い値に差し替える。
#[derive(Debug, Clone)]
pub struct Tuning {
    pub cancel_grace: Duration,
    pub shutdown_grace: Duration,
    pub backoff: [Duration; 3],
    pub crash_window: Duration,
    pub crash_max: usize,
    /// 待機の期限を差し替える（試験用。マニフェストの `idleTimeoutSec` の最小は 10 秒なので、短くできない）。
    pub idle_override: Option<Duration>,
}

impl Default for Tuning {
    fn default() -> Self {
        Self {
            cancel_grace: CANCEL_GRACE,
            shutdown_grace: SHUTDOWN_GRACE,
            backoff: RESTART_BACKOFF,
            crash_window: CRASH_WINDOW,
            crash_max: CRASH_MAX,
            idle_override: None,
        }
    }
}

pub struct SupervisorConfig {
    pub ext_id: String,
    pub version: String,
    /// 拡張機能のフォルダ（`initialize` の `extension.path`）。
    pub ext_dir: PathBuf,
    /// ワーカーの作業場所（`python.project` のフォルダ）。
    pub work_dir: PathBuf,
    pub env_plan: EnvPlan,
    pub section: PythonSection,
    pub search: SearchPaths,
    pub system_python: Option<PathBuf>,
    /// ブロブの置き場の親（回ごとに `<blobs_root>/<回>/` を作る）。
    pub blobs_root: PathBuf,
    pub app_version: String,
    pub locale: String,
    pub tuning: Tuning,
}

pub struct Services {
    pub bridge: Arc<dyn HostBridge>,
    pub events: Arc<dyn EventSink>,
    pub log: Arc<WorkerLog>,
    pub clock: Arc<dyn Clock>,
    /// ブロブの登録簿（アプリに 1 つ。拡張機能・ワーカーをまたいで共有する）。
    pub blobs: Arc<BlobRegistry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobPhase {
    Started,
    Finished,
    Failed,
    Cancelled,
}

/// 状態・進捗・ジョブの通知先（`src-tauri` がイベントにする）。
pub trait EventSink: Send + Sync {
    fn on_state(&self, status: &WorkerStatus);
    fn on_progress(&self, ext_id: &str, key: &str, fraction: Option<f64>, message: Option<&str>);
    fn on_job(&self, ext_id: &str, key: &str, method: &str, phase: JobPhase);
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorkerStatus {
    pub ext_id: String,
    pub state: WorkerState,
    pub since_ms: i64,
    pub reason: Option<WorkerReason>,
    pub in_flight: u32,
    pub restarts_in_window: u32,
}

type Reply = Sender<Result<Value, WorkerError>>;

enum Event {
    Request {
        key: String,
        method: String,
        params: Value,
        reply: Reply,
    },
    Cancel {
        key: String,
    },
    Stop,
    Retry,
    ProjectChanged,
    SettingsChanged,
    Shutdown,
    EnvLine(String),
    EnvDone(Result<PreparedEnv, EnvFailure>),
    Frame {
        generation: u64,
        value: Value,
    },
    ReaderEnd {
        generation: u64,
        error: Option<FrameError>,
    },
}

/// 外からの操作の窓口。
pub struct SupervisorHandle {
    tx: Sender<Event>,
    status: Arc<Mutex<WorkerStatus>>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl SupervisorHandle {
    /// 要求を出す。結果は、返したチャンネルに 1 回だけ届く。
    pub fn request(&self, key: String, method: &str, params: Value) -> Receiver<Result<Value, WorkerError>> {
        let (reply, rx) = mpsc::channel();
        let event = Event::Request {
            key,
            method: method.to_owned(),
            params,
            reply: reply.clone(),
        };
        if self.tx.send(event).is_err() {
            let _ = reply.send(Err(WorkerError::crashed("the worker supervisor has stopped")));
        }
        rx
    }

    pub fn cancel(&self, key: &str) {
        let _ = self.tx.send(Event::Cancel { key: key.to_owned() });
    }

    pub fn stop(&self) {
        let _ = self.tx.send(Event::Stop);
    }

    pub fn retry(&self) {
        let _ = self.tx.send(Event::Retry);
    }

    /// プロジェクトを開く・閉じる・切り替えた: ワーカーを止める（次の起動で、新しいプロジェクトの情報を渡す）。
    pub fn project_changed(&self) {
        let _ = self.tx.send(Event::ProjectChanged);
    }

    /// 設定が変わった: 動いているワーカーへ `$/settingsChanged` を送る。
    pub fn settings_changed(&self) {
        let _ = self.tx.send(Event::SettingsChanged);
    }

    pub fn status(&self) -> WorkerStatus {
        match self.status.lock() {
            Ok(status) => status.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    /// ワーカーを止めて、監督のスレッドを終わらせる（終わるまで待つ）。
    pub fn shutdown(&self) {
        let _ = self.tx.send(Event::Shutdown);
        let thread = match self.thread.lock() {
            Ok(mut thread) => thread.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        if let Some(thread) = thread {
            let _ = thread.join();
        }
    }
}

/// 監督を始める（スレッドを 1 つ作る）。最初の要求が来るまで、何もしない。
pub fn start(config: SupervisorConfig, services: Services) -> SupervisorHandle {
    let (tx, rx) = mpsc::channel();
    let status = Arc::new(Mutex::new(WorkerStatus {
        ext_id: config.ext_id.clone(),
        state: WorkerState::EnvMissing,
        since_ms: services.clock.now_ms(),
        reason: None,
        in_flight: 0,
        restarts_in_window: 0,
    }));
    let supervisor = Supervisor::new(config, services, tx.clone(), status.clone());
    let thread = std::thread::Builder::new()
        .name("unno-python-supervisor".to_owned())
        .spawn(move || supervisor.run(rx))
        .ok();
    SupervisorHandle {
        tx,
        status,
        thread: Mutex::new(thread),
    }
}

// ---------------------------------------------------------------------------

/// `initialize` の要求の ID（利用者の要求は 1 から）。
const INIT_ID: i64 = 0;
/// `shutdown` の要求の ID。
const SHUTDOWN_ID: i64 = i64::MAX;

/// 進捗を JS へ届ける最短の間隔（要求ごとに 20 件／秒）。最後の値は、完了のときに必ず届ける。
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(50);

struct Pending {
    key: String,
    method: String,
    reply: Reply,
    /// この時刻までに進捗も応答も無ければ、時間切れ。進捗のたびに延びる。
    deadline: Instant,
    /// キャンセル（または時間切れ）の合図を送った。この時刻までに応答が無ければ、強制終了する。
    cancelling: Option<Instant>,
    /// 時間切れで合図を送った（応答が `RequestCancelled` でも、`Timeout` として返す）。
    timed_out: bool,
    last_emit: Option<Instant>,
    /// 間引いて、まだ届けていない最後の進捗。
    held: Option<(Option<f64>, Option<String>)>,
}

struct Queued {
    key: String,
    method: String,
    params: Value,
    reply: Reply,
}

struct Live {
    process: WorkerProcess,
    writer: Sender<Vec<u8>>,
    guard: HostGuard,
}

struct Supervisor {
    config: SupervisorConfig,
    services: Services,
    tx: Sender<Event>,
    shared: Arc<Mutex<WorkerStatus>>,
    state: WorkerState,
    reason: Option<WorkerReason>,
    since_ms: i64,
    generation: u64,
    live: Option<Live>,
    pending: HashMap<i64, Pending>,
    queue: VecDeque<Queued>,
    methods: HashSet<String>,
    next_id: i64,
    startup_deadline: Option<Instant>,
    python: Option<PathBuf>,
    env_cancel: Option<CancelToken>,
    crash_times: VecDeque<Instant>,
    /// 要求が 0 件になった（待機に入った）時刻。
    idle_since: Option<Instant>,
    /// 異常終了のあとの再起動を、この時刻より前にはしない（後退）。
    restart_not_before: Option<Instant>,
    /// 今の回のブロブの置き場。回が終わったら消す。
    session_dir: Option<PathBuf>,
}

fn session_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    format!("s{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::SeqCst))
}

impl Supervisor {
    fn new(
        config: SupervisorConfig,
        services: Services,
        tx: Sender<Event>,
        shared: Arc<Mutex<WorkerStatus>>,
    ) -> Self {
        let since_ms = services.clock.now_ms();
        Self {
            config,
            services,
            tx,
            shared,
            state: WorkerState::EnvMissing,
            reason: None,
            since_ms,
            generation: 0,
            live: None,
            pending: HashMap::new(),
            queue: VecDeque::new(),
            methods: HashSet::new(),
            next_id: 1,
            startup_deadline: None,
            python: None,
            env_cancel: None,
            crash_times: VecDeque::new(),
            idle_since: None,
            restart_not_before: None,
            session_dir: None,
        }
    }

    fn run(mut self, rx: Receiver<Event>) {
        loop {
            let timeout = self.next_deadline().map(|d| d.saturating_duration_since(Instant::now()));
            let event = match timeout {
                Some(timeout) => rx.recv_timeout(timeout),
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match event {
                Ok(Event::Shutdown) => {
                    self.stop_blocking();
                    return;
                }
                Ok(event) => self.handle(event),
                Err(RecvTimeoutError::Timeout) => self.on_timers(),
                Err(RecvTimeoutError::Disconnected) => {
                    self.stop_blocking();
                    return;
                }
            }
        }
    }

    fn idle_timeout(&self) -> Duration {
        self.config
            .tuning
            .idle_override
            .unwrap_or(self.config.section.idle_timeout)
    }

    /// 待機の期限（`on-demand` で、待機中のときだけ）。
    fn idle_deadline(&self) -> Option<Instant> {
        if self.config.section.lifetime != Lifetime::OnDemand || self.state != WorkerState::Ready {
            return None;
        }
        self.idle_since.map(|since| since + self.idle_timeout())
    }

    /// 異常終了のあとの再起動の時刻（要求が待っているか、`persistent` のときだけ）。
    fn restart_deadline(&self) -> Option<Instant> {
        if self.state != WorkerState::Crashed {
            return None;
        }
        let wanted = !self.queue.is_empty() || self.config.section.lifetime == Lifetime::Persistent;
        if wanted { self.restart_not_before } else { None }
    }

    fn next_deadline(&self) -> Option<Instant> {
        let pending = self
            .pending
            .values()
            .map(|p| p.cancelling.unwrap_or(p.deadline));
        self.startup_deadline
            .into_iter()
            .chain(pending)
            .chain(self.idle_deadline())
            .chain(self.restart_deadline())
            .min()
    }

    fn on_timers(&mut self) {
        let now = Instant::now();
        if let Some(deadline) = self.startup_deadline
            && now >= deadline
            && self.state == WorkerState::Starting
        {
            let seconds = self.config.section.startup_timeout.as_secs();
            self.fail_process(WorkerReason::new(
                ReasonCode::StartTimeout,
                json!({"seconds": seconds}),
            ));
            return;
        }
        // 時間切れ・キャンセルの猶予切れ（処理が進むと表が変わるので、先に ID を取る）
        let mut ids: Vec<i64> = self.pending.keys().copied().collect();
        ids.sort_unstable();
        for id in ids {
            let Some(pending) = self.pending.get(&id) else { continue };
            match pending.cancelling {
                Some(grace_end) if now >= grace_end => {
                    self.force_kill(id);
                    return;
                }
                None if now >= pending.deadline => self.begin_cancel(id, true),
                _ => {}
            }
        }
        if let Some(deadline) = self.restart_deadline()
            && now >= deadline
        {
            self.begin_spawn();
            return;
        }
        if let Some(deadline) = self.idle_deadline()
            && now >= deadline
        {
            self.stop_worker();
        }
    }

    /// `$/cancelRequest` を送って、猶予のタイマーを置く。
    fn begin_cancel(&mut self, id: i64, timed_out: bool) {
        let grace = self.config.tuning.cancel_grace;
        let Some(pending) = self.pending.get_mut(&id) else { return };
        if pending.cancelling.is_some() {
            return;
        }
        pending.cancelling = Some(Instant::now() + grace);
        pending.timed_out = timed_out;
        let frame = message::notification("$/cancelRequest", Some(json!({"id": id})));
        if let Some(live) = self.live.as_ref() {
            let _ = write(live, &frame);
        }
    }

    /// 猶予が尽きた: ワーカーを強制終了する。その要求は `RequestCancelled`（時間切れなら `Timeout`）、
    /// 同じワーカーの他の要求は `WorkerCrashed`。異常終了には数えない（次の要求で、また起動する）。
    fn force_kill(&mut self, id: i64) {
        let Some(pending) = self.pending.remove(&id) else { return };
        if let Some(mut live) = self.live.take() {
            live.process.kill();
        }
        self.methods.clear();
        self.cleanup_session();
        self.idle_since = None;
        // 状態を先に確定してから、返事を送る（返事を受けた側が、古い状態を読まないように）
        // 他の要求は、状態の変更の前に取り出しておく（`ForceKilled` は処理中の要求が無くても通る）
        self.set_state(StateEvent::ForceKilled);
        let (error, phase) = if pending.timed_out {
            (WorkerError::timeout(), JobPhase::Failed)
        } else {
            (WorkerError::cancelled(), JobPhase::Cancelled)
        };
        self.services
            .events
            .on_job(&self.config.ext_id, &pending.key, &pending.method, phase);
        let _ = pending.reply.send(Err(error));
        let reason = WorkerReason::new(ReasonCode::Crashed, json!({"cancelForced": true}));
        self.fail_all(&reason);
    }

    fn handle(&mut self, event: Event) {
        match event {
            Event::Request { key, method, params, reply } => {
                self.on_request(Queued { key, method, params, reply });
            }
            Event::Cancel { key } => self.on_cancel(&key),
            Event::Stop | Event::ProjectChanged => self.on_stop(),
            Event::Retry => self.on_retry(),
            Event::SettingsChanged => self.on_settings_changed(),
            Event::Shutdown => {}
            Event::EnvLine(line) => self.services.log.append(LogSource::Uv, None, &line),
            Event::EnvDone(result) => self.on_env_done(result),
            Event::Frame { generation, value } => {
                if generation == self.generation {
                    self.on_frame(value);
                }
            }
            Event::ReaderEnd { generation, error } => {
                if generation == self.generation && self.live.is_some() {
                    self.on_reader_end(error);
                }
            }
        }
    }

    // ----- 状態 -----

    fn set_state(&mut self, event: StateEvent) {
        match transition(self.state, event) {
            Ok(next) => {
                self.state = next;
                self.since_ms = self.services.clock.now_ms();
                self.publish();
            }
            Err(error) => {
                tracing::error!(%error, ext = %self.config.ext_id, "表にない遷移を拒否しました");
            }
        }
    }

    fn status_now(&self) -> WorkerStatus {
        WorkerStatus {
            ext_id: self.config.ext_id.clone(),
            state: self.state,
            since_ms: self.since_ms,
            reason: self.reason.clone(),
            in_flight: u32::try_from(self.pending.len()).unwrap_or(u32::MAX),
            restarts_in_window: u32::try_from(self.crash_times.len()).unwrap_or(u32::MAX),
        }
    }

    fn publish(&self) {
        let status = self.status_now();
        match self.shared.lock() {
            Ok(mut shared) => *shared = status.clone(),
            Err(poisoned) => *poisoned.into_inner() = status.clone(),
        }
        self.services.events.on_state(&status);
    }

    // ----- 要求 -----

    fn on_request(&mut self, request: Queued) {
        if self.pending.len() + self.queue.len() >= MAX_IN_FLIGHT {
            let _ = request.reply.send(Err(WorkerError::invalid_request("too many requests in flight")));
            return;
        }
        match self.state {
            WorkerState::Ready | WorkerState::Busy => self.send_request(request),
            WorkerState::EnvFailed | WorkerState::Disabled => {
                let reason = self.reason.clone();
                let error = if self.state == WorkerState::EnvFailed {
                    WorkerError::env_sync_failed("the environment could not be built", reason_data(&reason))
                } else {
                    let mut e = WorkerError::crashed("the worker is disabled");
                    e.data = reason_data(&reason);
                    e
                };
                let _ = request.reply.send(Err(error));
            }
            _ => {
                self.queue.push_back(request);
                self.ensure_started();
            }
        }
    }

    /// 起動していなければ、起動の手順を進める（構築 → 起動 → `initialize`）。
    fn ensure_started(&mut self) {
        match self.state {
            WorkerState::EnvMissing => self.begin_sync(),
            WorkerState::Stopped => self.begin_spawn(),
            // 異常終了のあと: 後退の待ちが済んでいれば、すぐ。まだなら、タイマーが起動する
            WorkerState::Crashed if self.restart_not_before.is_none_or(|t| Instant::now() >= t) => {
                self.begin_spawn();
            }
            _ => {}
        }
    }

    fn send_request(&mut self, request: Queued) {
        let Some(live) = self.live.as_ref() else {
            let _ = request.reply.send(Err(WorkerError::crashed("the worker is not running")));
            return;
        };
        if !self.methods.contains(&request.method) {
            let _ = request.reply.send(Err(WorkerError::method_not_found(&request.method)));
            return;
        }
        // `$asset` をアセットの情報に展開する（`project.read` が要る）。失敗したら、ワーカーへは送らない
        let bridge = Arc::clone(&self.services.bridge);
        let ext_id = self.config.ext_id.clone();
        let params = match expand_assets(request.params, &mut |asked| bridge.resolve_asset(&ext_id, asked.clone())) {
            Ok(params) => params,
            Err(error) => {
                self.services
                    .events
                    .on_job(&self.config.ext_id, &request.key, &request.method, JobPhase::Failed);
                let _ = request.reply.send(Err(error));
                return;
            }
        };
        let id = self.next_id;
        self.next_id += 1;
        let frame = message::request(RequestId::Num(id), &request.method, params);
        if !write(live, &frame) {
            let _ = request.reply.send(Err(WorkerError::crashed("could not write to the worker")));
            return;
        }
        self.services
            .events
            .on_job(&self.config.ext_id, &request.key, &request.method, JobPhase::Started);
        self.pending.insert(
            id,
            Pending {
                key: request.key,
                method: request.method,
                reply: request.reply,
                deadline: Instant::now() + self.config.section.request_timeout,
                cancelling: None,
                timed_out: false,
                last_emit: None,
                held: None,
            },
        );
        self.idle_since = None;
        self.set_state(StateEvent::RequestStarted);
    }

    fn on_cancel(&mut self, key: &str) {
        if let Some(id) = self.pending.iter().find(|(_, p)| p.key == key).map(|(id, _)| *id) {
            self.begin_cancel(id, false);
            return;
        }
        // まだワーカーへ送っていない（起動待ち）要求は、その場で取り消す
        if let Some(position) = self.queue.iter().position(|q| q.key == key)
            && let Some(request) = self.queue.remove(position)
        {
            self.services
                .events
                .on_job(&self.config.ext_id, &request.key, &request.method, JobPhase::Cancelled);
            let _ = request.reply.send(Err(WorkerError::cancelled()));
        }
    }

    // ----- 環境の構築 -----

    fn begin_sync(&mut self) {
        self.set_state(StateEvent::SyncStarted);
        self.start_env_thread();
    }

    fn start_env_thread(&mut self) {
        let token = CancelToken::new();
        self.env_cancel = Some(token.clone());
        let plan = self.config.env_plan.clone();
        let search = self.config.search.clone();
        let system_python = self.config.system_python.clone();
        let tx = self.tx.clone();
        let spawned = std::thread::Builder::new()
            .name("unno-python-env".to_owned())
            .spawn(move || {
                let tx_lines = tx.clone();
                let result = env::prepare(&plan, &search, system_python.as_deref(), &token, &mut |line: &str| {
                    let _ = tx_lines.send(Event::EnvLine(line.to_owned()));
                });
                let _ = tx.send(Event::EnvDone(result));
            });
        if let Err(error) = spawned {
            let failure = EnvFailure::new(ReasonCode::EnvSyncFailed, json!({"exitCode": null, "outputTail": error.to_string()}));
            self.on_env_done(Err(failure));
        }
    }

    fn on_env_done(&mut self, result: Result<PreparedEnv, EnvFailure>) {
        self.env_cancel = None;
        if self.state != WorkerState::Syncing {
            return;
        }
        match result {
            Ok(prepared) => {
                self.python = Some(prepared.python);
                self.reason = None;
                self.set_state(StateEvent::SyncSucceeded);
                if self.queue.is_empty() {
                    return;
                }
                self.begin_spawn();
            }
            Err(failure) => {
                self.reason = Some(failure.reason.clone());
                self.set_state(StateEvent::SyncFailed);
                let data = reason_data(&self.reason);
                for request in self.queue.drain(..) {
                    let _ = request
                        .reply
                        .send(Err(WorkerError::env_sync_failed("the environment could not be built", data.clone())));
                }
            }
        }
    }

    // ----- 起動 -----

    fn begin_spawn(&mut self) {
        if self.python.is_none() {
            // 環境がまだ確かめられていない（異常終了のあとの再起動で python が消えた場合など）
            self.state_force(WorkerState::EnvMissing);
            self.begin_sync();
            return;
        }
        self.set_state(StateEvent::SpawnStarted);
        self.spawn_process();
    }

    /// プロセスを起動する（状態は、すでに `Starting`）。
    fn spawn_process(&mut self) {
        let Some(python) = self.python.clone() else {
            self.start_failed(WorkerReason::new(ReasonCode::Crashed, json!({"error": "python のパスがありません"})));
            return;
        };
        self.restart_not_before = None;
        self.generation += 1;
        let generation = self.generation;
        let session = session_id();
        let blob_dir = self.config.blobs_root.join(&session);
        if let Err(error) = std::fs::create_dir_all(&blob_dir) {
            self.start_failed(WorkerReason::new(
                ReasonCode::Crashed,
                json!({"error": format!("ブロブの置き場を作れません: {error}")}),
            ));
            return;
        }
        let spec = SpawnSpec {
            python,
            module: self.config.section.module.clone(),
            work_dir: self.config.work_dir.clone(),
        };
        self.session_dir = Some(blob_dir.clone());
        let spawned = match process::spawn(&spec) {
            Ok(spawned) => spawned,
            Err(error) => {
                self.start_failed(WorkerReason::new(
                    ReasonCode::Crashed,
                    json!({"error": format!("{}: {error}", process::describe(&spec))}),
                ));
                return;
            }
        };
        let (writer_tx, writer_rx) = mpsc::channel::<Vec<u8>>();
        let mut stdin = spawned.stdin;
        std::thread::spawn(move || {
            use std::io::Write;
            for bytes in writer_rx {
                if stdin.write_all(&bytes).and_then(|()| stdin.flush()).is_err() {
                    break;
                }
            }
        });
        let tx = self.tx.clone();
        let stdout = spawned.stdout;
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                match framing::read_frame(&mut reader).and_then(|f| f.map(|b| framing::parse_body(&b)).transpose()) {
                    Ok(Some(value)) => {
                        if tx.send(Event::Frame { generation, value }).is_err() {
                            return;
                        }
                    }
                    Ok(None) => {
                        let _ = tx.send(Event::ReaderEnd { generation, error: None });
                        return;
                    }
                    Err(error) => {
                        let _ = tx.send(Event::ReaderEnd { generation, error: Some(error) });
                        return;
                    }
                }
            }
        });
        let log = Arc::clone(&self.services.log);
        let stderr = spawned.stderr;
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                match line {
                    Ok(line) => log.append(LogSource::Stderr, None, &line),
                    Err(_) => break,
                }
            }
        });
        self.live = Some(Live {
            process: spawned.process,
            writer: writer_tx,
            guard: HostGuard::new(Arc::clone(&self.services.clock)),
        });
        self.methods.clear();
        self.startup_deadline = Some(Instant::now() + self.config.section.startup_timeout);
        let params = InitializeParams {
            protocol_version: PROTOCOL_VERSION,
            app_version: self.config.app_version.clone(),
            extension: message::ExtensionInfo {
                id: self.config.ext_id.clone(),
                version: self.config.version.clone(),
                path: self.config.ext_dir.to_string_lossy().into_owned(),
            },
            project_root: self.services.bridge.project_root().map(|p| p.to_string_lossy().into_owned()),
            settings: self.services.bridge.settings(&self.config.ext_id),
            blob_dir: blob_dir.to_string_lossy().into_owned(),
            locale: self.config.locale.clone(),
            log_level: LogLevel::Info,
        };
        let frame = message::request(
            RequestId::Num(INIT_ID),
            "initialize",
            serde_json::to_value(&params).unwrap_or(Value::Null),
        );
        if let Some(live) = self.live.as_ref()
            && !write(live, &frame)
        {
            self.fail_process(WorkerReason::new(ReasonCode::Crashed, json!({"error": "initialize を書けません"})));
        }
    }

    /// プロセスを起動できなかった（状態は `Starting`）。起動の失敗も、異常終了の窓に数える。
    fn start_failed(&mut self, reason: WorkerReason) {
        self.cleanup_session();
        self.reason = Some(reason.clone());
        self.set_state(StateEvent::Died);
        self.note_crash();
        self.fail_all(&reason);
    }

    /// `initialize` の応答を確かめる。
    fn on_initialize(&mut self, result: Result<Value, message::ResponseError>) {
        let value = match result {
            Ok(value) => value,
            Err(error) => {
                self.fail_process(WorkerReason::new(
                    ReasonCode::Crashed,
                    json!({"error": format!("initialize が失敗しました: {} ({})", error.message, error.code)}),
                ));
                return;
            }
        };
        let parsed: InitializeResult = match serde_json::from_value(value) {
            Ok(parsed) => parsed,
            Err(error) => {
                self.fail_process(WorkerReason::new(
                    ReasonCode::ProtocolMismatch,
                    json!({"error": format!("initialize の応答の形が正しくありません: {error}")}),
                ));
                return;
            }
        };
        if parsed.protocol_version != PROTOCOL_VERSION {
            self.fail_process(WorkerReason::new(
                ReasonCode::ProtocolMismatch,
                json!({"expected": PROTOCOL_VERSION, "got": parsed.protocol_version}),
            ));
            return;
        }
        let reserved: Vec<&String> = parsed
            .methods
            .iter()
            .filter(|m| {
                matches!(m.as_str(), "initialize" | "shutdown" | "exit")
                    || m.starts_with("$/")
                    || m.starts_with("host/")
            })
            .collect();
        if !reserved.is_empty() {
            self.fail_process(WorkerReason::new(
                ReasonCode::ProtocolMismatch,
                json!({"reservedMethods": reserved}),
            ));
            return;
        }
        self.methods = parsed.methods.into_iter().collect();
        self.startup_deadline = None;
        self.reason = None;
        self.set_state(StateEvent::InitializeOk);
        self.idle_since = Some(Instant::now());
        let queued: Vec<Queued> = self.queue.drain(..).collect();
        for request in queued {
            self.send_request(request);
        }
    }

    // ----- ワーカーからの枠 -----

    fn on_frame(&mut self, value: Value) {
        let message = match message::classify(value) {
            Ok(message) => message,
            Err(error) => {
                self.fail_process(WorkerReason::new(ReasonCode::BadFrame, json!({"reason": error.to_string()})));
                return;
            }
        };
        match message {
            Message::Response { id: Some(RequestId::Num(INIT_ID)), result } => {
                if self.state == WorkerState::Starting {
                    self.on_initialize(result);
                }
            }
            Message::Response { id: Some(RequestId::Num(id)), result } => {
                if id == SHUTDOWN_ID {
                    return;
                }
                if let Some(pending) = self.pending.remove(&id) {
                    // 間引いて届けていない最後の進捗を、完了の前に届ける
                    if let Some((fraction, message)) = pending.held.clone() {
                        self.services.events.on_progress(
                            &self.config.ext_id,
                            &pending.key,
                            fraction,
                            message.as_deref(),
                        );
                    }
                    // 結果の `$blob` を、コアが発行した ID に置き換える（検査を通らなければ、結果は失敗）
                    let result = match result {
                        Ok(value) => self.issue_blobs(value).map_err(|e| message::ResponseError {
                            code: e.code,
                            message: e.message,
                            data: e.data,
                        }),
                        Err(error) => Err(error),
                    };
                    let cancelled = matches!(&result, Err(e) if e.code == crate::error::REQUEST_CANCELLED);
                    let result = match result {
                        // 時間切れで合図を送ったなら、中断の応答も `Timeout` として返す
                        Err(_) if pending.timed_out && cancelled => Err(WorkerError::timeout()),
                        other => other.map_err(WorkerError::from),
                    };
                    let phase = match &result {
                        Ok(_) => JobPhase::Finished,
                        Err(e) if e.code == crate::error::REQUEST_CANCELLED => JobPhase::Cancelled,
                        Err(_) => JobPhase::Failed,
                    };
                    self.services.events.on_job(&self.config.ext_id, &pending.key, &pending.method, phase);
                    let _ = pending.reply.send(result);
                    if self.pending.is_empty() && self.state == WorkerState::Busy {
                        self.idle_since = Some(Instant::now());
                        self.set_state(StateEvent::AllRequestsDone);
                    }
                } else {
                    tracing::debug!(id, "対応する要求が無い応答を捨てました");
                }
            }
            Message::Response { .. } => {}
            Message::Notification { method, params } => self.on_notification(&method, params),
            Message::Request { id, method, params } => {
                // `initialize` の前の `host/*` は無視する（契約）
                if !matches!(self.state, WorkerState::Ready | WorkerState::Busy) {
                    return;
                }
                let result = match self.live.as_ref() {
                    Some(live) => dispatch_host(
                        self.services.bridge.as_ref(),
                        &live.guard,
                        &self.config.ext_id,
                        &method,
                        params,
                    ),
                    None => return,
                };
                let frame = match result {
                    Ok(value) => message::response_ok(id, value),
                    Err(error) => message::response_err(Some(id), &error),
                };
                if let Some(live) = self.live.as_ref() {
                    let _ = write(live, &frame);
                }
            }
        }
    }

    /// 結果の `$blob` を、登録簿が発行した ID に置き換える。
    fn issue_blobs(&self, value: Value) -> Result<Value, WorkerError> {
        let Some(dir) = self.session_dir.clone() else {
            return Ok(value);
        };
        let blobs = Arc::clone(&self.services.blobs);
        let ext_id = self.config.ext_id.clone();
        replace_blobs(value, &mut |name| {
            blobs.register(&ext_id, &dir, name).map_err(|error| {
                let reason = match &error {
                    BlobError::TooLarge => "too_large",
                    BlobError::QuotaExceeded => "quota_exceeded",
                    BlobError::Invalid(_) => "invalid",
                    BlobError::NotFound | BlobError::Io(_) => "unavailable",
                };
                let mut e = WorkerError::internal(error.to_string());
                e.data = Some(json!({"reason": format!("blob_{reason}")}));
                e
            })
        })
    }

    fn on_notification(&mut self, method: &str, params: Option<Value>) {
        match method {
            "$/progress" => {
                let Some(progress) = params.and_then(|p| serde_json::from_value::<ProgressParams>(p).ok()) else {
                    return;
                };
                let RequestId::Num(id) = progress.id else { return };
                let request_timeout = self.config.section.request_timeout;
                if let Some(pending) = self.pending.get_mut(&id) {
                    let fraction = progress.fraction.map(|f| f.clamp(0.0, 1.0));
                    let message = progress.message.map(|m| truncate_chars(&m, 1024));
                    let now = Instant::now();
                    // 進捗が届く間は、時間切れを延ばす（キャンセルの合図を送った後は延ばさない）
                    if pending.cancelling.is_none() {
                        pending.deadline = now + request_timeout;
                    }
                    let due = pending
                        .last_emit
                        .is_none_or(|last| now.duration_since(last) >= PROGRESS_MIN_INTERVAL);
                    if due {
                        pending.last_emit = Some(now);
                        pending.held = None;
                        self.services.events.on_progress(
                            &self.config.ext_id,
                            &pending.key,
                            fraction,
                            message.as_deref(),
                        );
                    } else {
                        pending.held = Some((fraction, message));
                    }
                }
            }
            "$/log" => {
                if let Some(log) = params.and_then(|p| serde_json::from_value::<LogParams>(p).ok()) {
                    self.services.log.append(LogSource::Log, Some(log.level), &log.message);
                }
            }
            _ => {}
        }
    }

    fn on_reader_end(&mut self, error: Option<FrameError>) {
        if self.state == WorkerState::Stopping {
            return;
        }
        let reason = match error {
            Some(error) => WorkerReason::new(ReasonCode::BadFrame, json!({"reason": error.to_string()})),
            None => {
                let exit = self.live.as_mut().and_then(|l| l.process.wait().ok());
                WorkerReason::new(
                    ReasonCode::Crashed,
                    json!({"exitCode": exit.and_then(|s| s.code())}),
                )
            }
        };
        self.fail_process(reason);
    }

    // ----- 終わり方 -----

    /// プロセスを止めて、異常終了として扱う（起動中・待機中・処理中）。
    fn fail_process(&mut self, reason: WorkerReason) {
        if let Some(mut live) = self.live.take() {
            live.process.kill();
        }
        self.cleanup_session();
        self.startup_deadline = None;
        self.idle_since = None;
        self.reason = Some(reason.clone());
        let died = matches!(self.state, WorkerState::Starting | WorkerState::Ready | WorkerState::Busy);
        if died {
            self.set_state(StateEvent::Died);
            // 状態（窓・無効）を確定してから、失敗を返す（返事を受けた側が、古い状態を読まないように）
            self.note_crash();
        }
        self.fail_all(&reason);
    }

    /// 異常終了を窓に数える。窓の中で上限を超えたら `Disabled`、そうでなければ、次の再起動の待ちを置く。
    fn note_crash(&mut self) {
        let now = Instant::now();
        let window = self.config.tuning.crash_window;
        self.crash_times.push_back(now);
        while self.crash_times.front().is_some_and(|t| now.duration_since(*t) > window) {
            self.crash_times.pop_front();
        }
        let count = self.crash_times.len();
        if count > self.config.tuning.crash_max {
            self.reason = Some(WorkerReason::new(
                ReasonCode::TooManyCrashes,
                json!({"count": count, "windowSec": window.as_secs()}),
            ));
            self.restart_not_before = None;
            self.set_state(StateEvent::TooManyCrashes);
        } else {
            let wait = self.config.tuning.backoff[(count - 1).min(self.config.tuning.backoff.len() - 1)];
            self.restart_not_before = Some(now + wait);
            self.publish();
        }
    }

    /// 今の回のブロブの置き場を消す。
    fn cleanup_session(&mut self) {
        // 読まれていないブロブがあれば、最後のものが消えるまで残す（登録簿が決める）
        if let Some(dir) = self.session_dir.take() {
            self.services.blobs.release_dir(&dir);
        }
    }

    // ----- 停止・再試行・設定 -----

    /// 停止の依頼（プロジェクトの切り替え・利用者の停止）。
    fn on_stop(&mut self) {
        match self.state {
            WorkerState::Starting | WorkerState::Ready | WorkerState::Busy => self.stop_worker(),
            WorkerState::Crashed => {
                // 再起動の待ちを取り消す
                self.restart_not_before = None;
                self.set_state(StateEvent::StopRequested);
                let reason = WorkerReason::new(ReasonCode::Crashed, json!({"stopped": true}));
                self.fail_all(&reason);
            }
            WorkerState::Syncing => {
                if let Some(token) = self.env_cancel.as_ref() {
                    token.cancel();
                }
            }
            _ => {}
        }
    }

    /// 手動の再試行。`EnvFailed` は構築から、`Disabled` は起動から、やり直す。履歴は消える。
    fn on_retry(&mut self) {
        match self.state {
            WorkerState::EnvFailed => {
                self.crash_times.clear();
                self.reason = None;
                self.set_state(StateEvent::RetryRequested);
                self.start_env_thread();
            }
            WorkerState::Disabled => {
                self.crash_times.clear();
                self.reason = None;
                self.restart_not_before = None;
                self.set_state(StateEvent::RetryRequested);
                self.spawn_process();
            }
            _ => {}
        }
    }

    fn on_settings_changed(&mut self) {
        if !matches!(self.state, WorkerState::Ready | WorkerState::Busy) {
            return;
        }
        let settings = self.services.bridge.settings(&self.config.ext_id);
        let frame = message::notification("$/settingsChanged", Some(json!({"settings": settings})));
        if let Some(live) = self.live.as_ref() {
            let _ = write(live, &frame);
        }
    }

    /// 処理中と待ちの要求を、すべて失敗させる。
    fn fail_all(&mut self, reason: &WorkerReason) {
        let mut error = WorkerError::crashed("the worker stopped unexpectedly");
        error.data = reason_data(&Some(reason.clone()));
        for (_, pending) in self.pending.drain() {
            self.services
                .events
                .on_job(&self.config.ext_id, &pending.key, &pending.method, JobPhase::Failed);
            let _ = pending.reply.send(Err(error.clone()));
        }
        for request in self.queue.drain(..) {
            let _ = request.reply.send(Err(error.clone()));
        }
    }

    /// 状態を、表を通さずに置き直す（環境が消えた場合のやり直し用）。
    fn state_force(&mut self, state: WorkerState) {
        self.state = state;
        self.since_ms = self.services.clock.now_ms();
        self.publish();
    }

    /// 止めて、終わるまで待つ（`shutdown` → `exit` → 猶予のあとに強制終了）。US3 で、時間切れの扱いを整える。
    fn stop_blocking(&mut self) {
        self.stop_worker();
    }

    /// ワーカーを止める（待機の期限・停止の依頼）。
    fn stop_worker(&mut self) {
        if let Some(token) = self.env_cancel.take() {
            token.cancel();
        }
        let Some(mut live) = self.live.take() else { return };
        if matches!(self.state, WorkerState::Ready | WorkerState::Busy | WorkerState::Starting) {
            self.set_state(StateEvent::StopRequested);
        }
        let _ = write(&live, &message::request(RequestId::Num(SHUTDOWN_ID), "shutdown", Value::Null));
        let _ = write(&live, &message::notification("exit", None));
        let deadline = Instant::now() + self.config.tuning.shutdown_grace;
        loop {
            match live.process.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) => {}
            }
            if Instant::now() >= deadline {
                live.process.kill();
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let reason = WorkerReason::new(ReasonCode::Crashed, json!({"stopped": true}));
        self.cleanup_session();
        self.methods.clear();
        self.idle_since = None;
        if self.state == WorkerState::Stopping {
            self.set_state(StateEvent::Exited);
        }
        // 状態を確定してから、失敗を返す
        self.fail_all(&reason);
    }
}

fn write(live: &Live, frame: &Value) -> bool {
    let Ok(body) = serde_json::to_vec(frame) else { return false };
    let mut bytes = Vec::with_capacity(body.len() + 32);
    if framing::write_frame(&mut bytes, &body).is_err() {
        return false;
    }
    live.writer.send(bytes).is_ok()
}

fn reason_data(reason: &Option<WorkerReason>) -> Option<Value> {
    reason
        .as_ref()
        .and_then(|r| serde_json::to_value(r).ok())
        .map(|r| json!({"reason": r}))
}

fn truncate_chars(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut end = max_bytes;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}
