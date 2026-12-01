//! ワーカーからコアへの問い合わせ（`host/*`）。契約: `protocol.ts`、`contracts/protocol-behavior.md` の 7。
//!
//! コアの機能は `HostBridge`（trait）越しに呼ぶ。実装は `src-tauri` にあり、権限の確認（`gate`）と
//! 既存の読み取りの問い合わせを呼ぶ。**書き込みにあたるものは、trait にも表にも無い**（原則 III）。
//! 権限は、ワーカーを起動した拡張機能の ID（`ext_id`。ホストが経路から決めたもの）で確かめる。
//! ワーカーが名乗る ID は、どこにも使わない。

use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use thiserror::Error;
use unnotator_core::clock::Clock;

use crate::error::WorkerError;
use crate::limits::{HOST_CALLS_PER_SEC, HOST_RESPONSE_BYTES};
use crate::message::{
    AssetRef, GetAssetParams, ListLabelsResult, QueryAnnotationsParams, QueryAnnotationsResult,
    WORKER_TO_CORE_REQUESTS,
};

/// `queryAnnotations` の `limit` の既定と上限。
const QUERY_LIMIT_DEFAULT: u32 = 100;
const QUERY_LIMIT_MAX: u32 = 1000;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum BridgeError {
    #[error("権限がありません: {0}")]
    PermissionDenied(String),
    #[error("見つかりません: {0}")]
    NotFound(String),
    #[error("プロジェクトが開かれていません")]
    NoProject,
    #[error("内部のエラー: {0}")]
    Internal(String),
}

impl From<BridgeError> for WorkerError {
    fn from(error: BridgeError) -> Self {
        let message = error.to_string();
        match error {
            BridgeError::PermissionDenied(_) => WorkerError::permission_denied(message),
            BridgeError::NotFound(what) => WorkerError::invalid_params(
                message,
                Some(json!({"reason": "not_found", "what": what})),
            ),
            BridgeError::NoProject => {
                WorkerError::invalid_params(message, Some(json!({"reason": "no_project"})))
            }
            BridgeError::Internal(_) => WorkerError::internal(message),
        }
    }
}

/// コアの読み取りの窓口。すべて参照だけ。
pub trait HostBridge: Send + Sync {
    /// `$asset` の展開用（`get_asset` と同じ権限 `assets.read`）。
    fn resolve_asset(&self, ext_id: &str, params: GetAssetParams) -> Result<AssetRef, BridgeError>;
    /// `host/getAsset`（`assets.read`）。
    fn get_asset(&self, ext_id: &str, params: GetAssetParams) -> Result<AssetRef, BridgeError>;
    /// `host/queryAnnotations`（`annotations.read`）。
    fn query_annotations(
        &self,
        ext_id: &str,
        params: QueryAnnotationsParams,
    ) -> Result<QueryAnnotationsResult, BridgeError>;
    /// `host/listLabels`（`labels.read`）。
    fn list_labels(&self, ext_id: &str) -> Result<ListLabelsResult, BridgeError>;
    /// 開いているプロジェクトのルート。無ければ `None`。
    fn project_root(&self) -> Option<PathBuf>;
    /// マニフェストで宣言したキーの現在値（project の値が user の値より優先）。
    fn settings(&self, ext_id: &str) -> Map<String, Value>;
}

/// ワーカーごとの頻度の制限（1 秒の窓の中で `HOST_CALLS_PER_SEC` 件まで）。
pub struct HostGuard {
    clock: Arc<dyn Clock>,
    window: Mutex<Window>,
}

#[derive(Default)]
struct Window {
    start_ms: Option<i64>,
    count: u32,
}

impl HostGuard {
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            window: Mutex::new(Window::default()),
        }
    }

    /// 1 件分の枠を取る。取れなければ `false`。
    pub fn try_acquire(&self) -> bool {
        let now = self.clock.now_ms();
        let mut window = match self.window.lock() {
            Ok(window) => window,
            Err(poisoned) => poisoned.into_inner(),
        };
        match window.start_ms {
            Some(start) if now - start < 1000 => {}
            _ => {
                window.start_ms = Some(now);
                window.count = 0;
            }
        }
        if window.count >= HOST_CALLS_PER_SEC {
            return false;
        }
        window.count += 1;
        true
    }
}

fn parse_params<T: DeserializeOwned>(params: Option<Value>) -> Result<T, WorkerError> {
    let params = params.ok_or_else(|| WorkerError::invalid_params("params がありません", None))?;
    serde_json::from_value(params)
        .map_err(|error| WorkerError::invalid_params(format!("params が正しくありません: {error}"), None))
}

/// 本文の大きさを数えるだけの書き込み先（上限を超えたら、書き込みを失敗させる）。
struct LimitWriter {
    written: usize,
    limit: usize,
}

impl io::Write for LimitWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.written += buf.len();
        if self.written > self.limit {
            return Err(io::Error::other("too large"));
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn check_response_size(value: &Value) -> Result<(), WorkerError> {
    let mut sink = LimitWriter {
        written: 0,
        limit: HOST_RESPONSE_BYTES,
    };
    match serde_json::to_writer(&mut sink, value) {
        Ok(()) => Ok(()),
        Err(_) => Err(WorkerError::invalid_params(
            "応答が大きすぎます",
            Some(json!({"reason": "response_too_large", "limit": HOST_RESPONSE_BYTES})),
        )),
    }
}

fn to_value<T: serde::Serialize>(result: T) -> Result<Value, WorkerError> {
    serde_json::to_value(result).map_err(|error| WorkerError::internal(error.to_string()))
}

/// ワーカーからの `host/*` の要求を処理する。`ext_id` は、ワーカーを起動した拡張機能の ID。
pub fn dispatch_host(
    bridge: &dyn HostBridge,
    guard: &HostGuard,
    ext_id: &str,
    method: &str,
    params: Option<Value>,
) -> Result<Value, WorkerError> {
    if !WORKER_TO_CORE_REQUESTS.contains(&method) {
        return Err(WorkerError::method_not_found(method));
    }
    if !guard.try_acquire() {
        return Err(WorkerError::invalid_params(
            "host/* の呼び出しが多すぎます",
            Some(json!({"reason": "rate_limited", "perSecond": HOST_CALLS_PER_SEC})),
        ));
    }
    let value = match method {
        "host/getAsset" => {
            let params: GetAssetParams = parse_params(params)?;
            to_value(bridge.get_asset(ext_id, params)?)?
        }
        "host/queryAnnotations" => {
            let mut params: QueryAnnotationsParams = parse_params(params)?;
            params.limit = Some(
                params
                    .limit
                    .unwrap_or(QUERY_LIMIT_DEFAULT)
                    .min(QUERY_LIMIT_MAX),
            );
            to_value(bridge.query_annotations(ext_id, params)?)?
        }
        // 引数が無い（`params` を省いた）呼び出しも許す
        "host/listLabels" => to_value(bridge.list_labels(ext_id)?)?,
        _ => return Err(WorkerError::method_not_found(method)),
    };
    check_response_size(&value)?;
    Ok(value)
}
