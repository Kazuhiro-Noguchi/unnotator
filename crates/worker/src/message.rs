//! JSON-RPC 2.0 のメッセージと、`protocol.ts` の型に対応する Rust の型。
//!
//! 契約の正本は `crates/worker/protocol/protocol.ts`。ここは、それを手で写したもので、
//! 版・エラーコード・メソッド表は `tests/protocol_contract.rs` が一致を確かめる。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use thiserror::Error;

use crate::error::WorkerError;

pub const PROTOCOL_VERSION: u32 = 1;

/// コア → ワーカーの要求（`CoreToWorkerRequests`。拡張機能が定義するメソッドを除く）。
pub const CORE_TO_WORKER_REQUESTS: &[&str] = &["initialize", "shutdown"];
/// コア → ワーカーの通知。
pub const CORE_TO_WORKER_NOTIFICATIONS: &[&str] = &["exit", "$/cancelRequest", "$/settingsChanged"];
/// ワーカー → コアの要求。
pub const WORKER_TO_CORE_REQUESTS: &[&str] =
    &["host/getAsset", "host/queryAnnotations", "host/listLabels"];
/// ワーカー → コアの通知。
pub const WORKER_TO_CORE_NOTIFICATIONS: &[&str] = &["$/progress", "$/log"];

// ---------------------------------------------------------------------------
// JSON-RPC 基本形
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RequestId {
    Num(i64),
    Str(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl From<ResponseError> for WorkerError {
    fn from(e: ResponseError) -> Self {
        WorkerError::new(e.code, e.message, e.data)
    }
}

impl From<&WorkerError> for ResponseError {
    fn from(e: &WorkerError) -> Self {
        ResponseError {
            code: e.code,
            message: e.message.clone(),
            data: e.data.clone(),
        }
    }
}

/// 受け取ったメッセージの分類。
#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    Request {
        id: RequestId,
        method: String,
        params: Option<Value>,
    },
    Notification {
        method: String,
        params: Option<Value>,
    },
    Response {
        id: Option<RequestId>,
        result: Result<Value, ResponseError>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum MessageError {
    #[error("オブジェクトではありません（バッチは使えません）")]
    NotObject,
    #[error("jsonrpc が 2.0 ではありません")]
    BadVersion,
    #[error("要求の id が不正です")]
    BadId,
    #[error("メッセージの形が正しくありません: {0}")]
    BadShape(&'static str),
}

pub fn classify(value: Value) -> Result<Message, MessageError> {
    let Value::Object(mut obj) = value else {
        return Err(MessageError::NotObject);
    };
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err(MessageError::BadVersion);
    }
    let id = match obj.remove("id") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => Some(Some(
            serde_json::from_value::<RequestId>(v).map_err(|_| MessageError::BadId)?,
        )),
    };
    if let Some(Value::String(method)) = obj.remove("method") {
        let params = obj.remove("params");
        return match id {
            None => Ok(Message::Notification { method, params }),
            Some(Some(id)) => Ok(Message::Request { id, method, params }),
            Some(None) => Err(MessageError::BadId),
        };
    }
    let id = id.ok_or(MessageError::BadShape("id がありません"))?;
    match (obj.remove("result"), obj.remove("error")) {
        (Some(result), None) => Ok(Message::Response {
            id,
            result: Ok(result),
        }),
        (None, Some(error)) => {
            let error = serde_json::from_value::<ResponseError>(error)
                .map_err(|_| MessageError::BadShape("error の形"))?;
            Ok(Message::Response {
                id,
                result: Err(error),
            })
        }
        (None, None) => Err(MessageError::BadShape("result も error もありません")),
        (Some(_), Some(_)) => Err(MessageError::BadShape("result と error の両方があります")),
    }
}

pub fn request(id: RequestId, method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

pub fn notification(method: &str, params: Option<Value>) -> Value {
    match params {
        Some(params) => json!({"jsonrpc": "2.0", "method": method, "params": params}),
        None => json!({"jsonrpc": "2.0", "method": method}),
    }
}

pub fn response_ok(id: RequestId, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

/// 失敗の応答。`id` が無い（読めなかった要求への応答）ときは `null`。
pub fn response_err(id: Option<RequestId>, error: &WorkerError) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": ResponseError::from(error),
    })
}

// ---------------------------------------------------------------------------
// 共有データ型・メソッドごとの型（`protocol.ts` と同じ名前・形）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Debug,
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExtensionInfo {
    pub id: String,
    pub version: String,
    pub path: String,
}

/// `initialize`（コア → ワーカー）。プロジェクトを開いていなければ `project_root` は `null`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    pub protocol_version: u32,
    pub app_version: String,
    pub extension: ExtensionInfo,
    pub project_root: Option<String>,
    pub settings: Map<String, Value>,
    pub blob_dir: String,
    pub locale: String,
    pub log_level: LogLevel,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitializeResult {
    pub protocol_version: u32,
    pub methods: Vec<String>,
    #[serde(default)]
    pub info: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CancelParams {
    pub id: RequestId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingsChangedParams {
    pub settings: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProgressParams {
    pub id: RequestId,
    #[serde(default)]
    pub fraction: Option<f64>,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LogParams {
    pub level: LogLevel,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAssetParams {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_key: Option<String>,
}

/// コアが `$asset` から展開する、アセットの絶対パスとメタ情報。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetRef {
    pub id: String,
    pub path: String,
    pub media_type: Option<String>,
    pub file_size: u64,
    pub mtime_ms: i64,
    pub metadata: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_key: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryAnnotationsParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub types: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationRecord {
    pub id: String,
    pub asset_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_key: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub type_version: u32,
    pub selector: Value,
    pub label_id: Option<String>,
    pub label_name: Option<String>,
    pub attributes: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QueryAnnotationsResult {
    pub annotations: Vec<AnnotationRecord>,
    pub total: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelInfo {
    pub id: String,
    pub name: String,
    pub color: String,
    pub applies_to: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ListLabelsResult {
    pub labels: Vec<LabelInfo>,
}
