//! ワーカーの状態機械（設計書 5.2、`data-model.md` の `WorkerState`）。
//!
//! 状態の所有者は、監督のスレッドだけ。遷移は `transition` を通り、表にないものは拒否する
//! （拒否した場合、状態は変えない）。

use serde::Serialize;
use serde_json::Value;
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
pub enum WorkerState {
    /// 環境が未構築（または、このアプリの実行でまだ確かめていない）。
    EnvMissing,
    /// `uv sync --frozen` の実行中。
    Syncing,
    /// 環境はあるが、プロセスが無い。
    Stopped,
    /// プロセスを起動し、`initialize` の応答を待つ。
    Starting,
    /// 待機中（要求が 0 件）。
    Ready,
    /// 要求が 1 件以上。
    Busy,
    /// `shutdown` → `exit` → 強制終了の途中。
    Stopping,
    /// 予期しない終了。
    Crashed,
    /// 環境の構築の失敗。`retry` まで抜けない。
    EnvFailed,
    /// 異常終了が多すぎる。`retry` まで抜けない。
    Disabled,
}

impl WorkerState {
    pub const ALL: &'static [WorkerState] = &[
        WorkerState::EnvMissing,
        WorkerState::Syncing,
        WorkerState::Stopped,
        WorkerState::Starting,
        WorkerState::Ready,
        WorkerState::Busy,
        WorkerState::Stopping,
        WorkerState::Crashed,
        WorkerState::EnvFailed,
        WorkerState::Disabled,
    ];
}

/// 状態を動かす事象。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StateEvent {
    /// 環境の構築を始めた。
    SyncStarted,
    SyncSucceeded,
    /// 構築の失敗、またはキャンセル。
    SyncFailed,
    /// プロセスを起動した（最初の起動・再起動）。
    SpawnStarted,
    /// `initialize` の応答を受けた。
    InitializeOk,
    /// 予期しない終了・起動の失敗（期限・版の不一致・壊れた枠を含む）。
    Died,
    RequestStarted,
    AllRequestsDone,
    /// 停止の依頼（待機の期限・プロジェクトの切り替え・無効化・アプリの終了）。
    StopRequested,
    /// キャンセル・時間切れの猶予が尽きて、強制終了した（異常終了には数えない）。
    ForceKilled,
    /// 停止の途中で、プロセスが終わった。
    Exited,
    /// 異常終了が窓の中で上限を超えた。
    TooManyCrashes,
    RetryRequested,
}

impl StateEvent {
    pub const ALL: &'static [StateEvent] = &[
        StateEvent::SyncStarted,
        StateEvent::SyncSucceeded,
        StateEvent::SyncFailed,
        StateEvent::SpawnStarted,
        StateEvent::InitializeOk,
        StateEvent::Died,
        StateEvent::RequestStarted,
        StateEvent::AllRequestsDone,
        StateEvent::StopRequested,
        StateEvent::ForceKilled,
        StateEvent::Exited,
        StateEvent::TooManyCrashes,
        StateEvent::RetryRequested,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[error("表にない遷移です: {from:?} + {event:?}")]
pub struct InvalidTransition {
    pub from: WorkerState,
    pub event: StateEvent,
}

/// 遷移の表。ここに無い組み合わせは、`InvalidTransition`。
pub fn transition(from: WorkerState, event: StateEvent) -> Result<WorkerState, InvalidTransition> {
    use StateEvent::*;
    use WorkerState::*;
    let to = match (from, event) {
        (EnvMissing, SyncStarted) => Syncing,
        (Syncing, SyncSucceeded) => Stopped,
        (Syncing, SyncFailed) => EnvFailed,
        (Stopped, SpawnStarted) => Starting,
        (Starting, InitializeOk) => Ready,
        (Starting, Died) => Crashed,
        (Starting, StopRequested) => Stopping,
        (Ready, RequestStarted) => Busy,
        (Ready, Died) => Crashed,
        (Ready, StopRequested) => Stopping,
        (Ready, ForceKilled) => Stopped,
        (Busy, RequestStarted) => Busy,
        (Busy, AllRequestsDone) => Ready,
        (Busy, Died) => Crashed,
        (Busy, StopRequested) => Stopping,
        (Busy, ForceKilled) => Stopped,
        (Stopping, Exited) => Stopped,
        (Crashed, SpawnStarted) => Starting,
        (Crashed, TooManyCrashes) => Disabled,
        (Crashed, StopRequested) => Stopped,
        (EnvFailed, RetryRequested) => Syncing,
        (Disabled, RetryRequested) => Starting,
        _ => return Err(InvalidTransition { from, event }),
    };
    Ok(to)
}

/// 失敗の理由の種類。文言は持たない（011 が i18n で作る）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasonCode {
    UvNotFound,
    PythonNotFound,
    PythonTooOld,
    EnvSyncFailed,
    EnvSyncCancelled,
    StartTimeout,
    ProtocolMismatch,
    Crashed,
    TooManyCrashes,
    BadFrame,
    StartBlocked,
}

impl ReasonCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ReasonCode::UvNotFound => "uv_not_found",
            ReasonCode::PythonNotFound => "python_not_found",
            ReasonCode::PythonTooOld => "python_too_old",
            ReasonCode::EnvSyncFailed => "env_sync_failed",
            ReasonCode::EnvSyncCancelled => "env_sync_cancelled",
            ReasonCode::StartTimeout => "start_timeout",
            ReasonCode::ProtocolMismatch => "protocol_mismatch",
            ReasonCode::Crashed => "crashed",
            ReasonCode::TooManyCrashes => "too_many_crashes",
            ReasonCode::BadFrame => "bad_frame",
            ReasonCode::StartBlocked => "start_blocked",
        }
    }
}

/// 失敗の理由（`code` と構造化した `detail`）。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WorkerReason {
    pub code: ReasonCode,
    pub detail: Value,
}

impl WorkerReason {
    pub fn new(code: ReasonCode, detail: Value) -> Self {
        Self { code, detail }
    }
}
