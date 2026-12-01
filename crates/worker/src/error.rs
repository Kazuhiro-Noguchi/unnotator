//! ワーカー管理のエラー。コードは `protocol.ts` の `ErrorCodes` と同じ値（契約）。

use serde_json::Value;
use thiserror::Error;

pub const PARSE_ERROR: i64 = -32700;
pub const INVALID_REQUEST: i64 = -32600;
pub const METHOD_NOT_FOUND: i64 = -32601;
pub const INVALID_PARAMS: i64 = -32602;
pub const INTERNAL_ERROR: i64 = -32603;
pub const REQUEST_CANCELLED: i64 = -32800;
pub const ENV_SYNC_FAILED: i64 = -33001;
pub const WORKER_CRASHED: i64 = -33002;
pub const TIMEOUT: i64 = -33003;
pub const PERMISSION_DENIED: i64 = -33004;
/// これより小さい値（-33100 以下）は、拡張機能が自由に使う。
pub const EXTENSION_DEFINED_START: i64 = -33100;

/// `protocol.ts` の `ErrorCodes` の名前と値（契約との一致の試験が、この一覧を使う）。
pub const ERROR_CODES: &[(&str, i64)] = &[
    ("ParseError", PARSE_ERROR),
    ("InvalidRequest", INVALID_REQUEST),
    ("MethodNotFound", METHOD_NOT_FOUND),
    ("InvalidParams", INVALID_PARAMS),
    ("InternalError", INTERNAL_ERROR),
    ("RequestCancelled", REQUEST_CANCELLED),
    ("EnvSyncFailed", ENV_SYNC_FAILED),
    ("WorkerCrashed", WORKER_CRASHED),
    ("Timeout", TIMEOUT),
    ("PermissionDenied", PERMISSION_DENIED),
    ("ExtensionDefinedStart", EXTENSION_DEFINED_START),
];

/// 要求の失敗。JSON-RPC の `error`（`code`・`message`・`data`）と同じ形。
#[derive(Debug, Clone, PartialEq, Error)]
#[error("{message} ({code})")]
pub struct WorkerError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl WorkerError {
    pub fn new(code: i64, message: impl Into<String>, data: Option<Value>) -> Self {
        Self {
            code,
            message: message.into(),
            data,
        }
    }

    pub fn cancelled() -> Self {
        Self::new(REQUEST_CANCELLED, "request cancelled", None)
    }

    pub fn env_sync_failed(message: impl Into<String>, data: Option<Value>) -> Self {
        Self::new(ENV_SYNC_FAILED, message, data)
    }

    pub fn crashed(message: impl Into<String>) -> Self {
        Self::new(WORKER_CRASHED, message, None)
    }

    pub fn timeout() -> Self {
        Self::new(TIMEOUT, "request timed out", None)
    }

    pub fn permission_denied(message: impl Into<String>) -> Self {
        Self::new(PERMISSION_DENIED, message, None)
    }

    pub fn method_not_found(method: &str) -> Self {
        Self::new(METHOD_NOT_FOUND, format!("method not found: {method}"), None)
    }

    pub fn invalid_params(message: impl Into<String>, data: Option<Value>) -> Self {
        Self::new(INVALID_PARAMS, message, data)
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(INVALID_REQUEST, message, None)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(INTERNAL_ERROR, message, None)
    }
}
