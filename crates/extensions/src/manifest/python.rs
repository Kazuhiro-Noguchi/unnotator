//! マニフェストの `python` セクションの型付きの読み取り。
//!
//! 既定値と範囲の正本は、契約のスキーマ（`unnotator-plugin.schema.json` の `python`）。
//! スキーマの検証は取り込みのときに済んでいるが、ここでも形と範囲を確かめる（信頼しない入力）。
//! 既定値がスキーマの `default` と一致することは、試験が確かめる。

use std::time::Duration;

use serde_json::Value;

use crate::error::ExtensionError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Runner {
    /// uv が環境を作る（推奨）。
    Uv,
    /// 利用者が指定した既存の Python を使う（環境は作らない）。
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lifetime {
    /// 最初の要求で起動し、待機が続いたら止める。
    OnDemand,
    /// 止めない。
    Persistent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gpu {
    None,
    Optional,
    Required,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PythonSection {
    pub runner: Runner,
    /// `pyproject.toml` のあるフォルダ（拡張機能の中の相対パス）。
    pub project: String,
    /// `python -m` で起動するモジュール。
    pub module: String,
    pub requires_python: Option<String>,
    pub lifetime: Lifetime,
    pub idle_timeout: Duration,
    pub startup_timeout: Duration,
    pub request_timeout: Duration,
    /// 宣言を読んで記録するだけ（環境の選択には使わない）。
    pub gpu: Gpu,
}

fn invalid(message: impl Into<String>) -> ExtensionError {
    ExtensionError::Invalid(format!("python セクション: {}", message.into()))
}

fn rel_path_ok(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.contains("..")
        && !path.contains('\\')
        && !path.contains(':')
}

/// `python -m` のモジュール名（`a.b.c`。各部は識別子）。
fn module_ok(module: &str) -> bool {
    !module.is_empty()
        && module.split('.').all(|part| {
            let mut chars = part.chars();
            matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
                && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

fn seconds(
    object: &serde_json::Map<String, Value>,
    key: &str,
    default: u64,
    minimum: u64,
) -> Result<Duration, ExtensionError> {
    let Some(value) = object.get(key) else {
        return Ok(Duration::from_secs(default));
    };
    let secs = value
        .as_u64()
        .ok_or_else(|| invalid(format!("`{key}` は整数でなければならない")))?;
    if secs < minimum {
        return Err(invalid(format!("`{key}` は {minimum} 以上でなければならない")));
    }
    Ok(Duration::from_secs(secs))
}

impl PythonSection {
    pub fn from_value(value: &Value) -> Result<Self, ExtensionError> {
        let object = value
            .as_object()
            .ok_or_else(|| invalid("オブジェクトでなければならない"))?;
        let text = |key: &str| -> Result<Option<&str>, ExtensionError> {
            match object.get(key) {
                None => Ok(None),
                Some(v) => v
                    .as_str()
                    .map(Some)
                    .ok_or_else(|| invalid(format!("`{key}` は文字列でなければならない"))),
            }
        };
        let runner = match text("runner")? {
            Some("uv") => Runner::Uv,
            Some("system") => Runner::System,
            Some(other) => return Err(invalid(format!("未知の runner: {other}"))),
            None => return Err(invalid("`runner` がありません")),
        };
        let module = text("module")?.ok_or_else(|| invalid("`module` がありません"))?;
        if !module_ok(module) {
            return Err(invalid(format!("`module` の形が正しくありません: {module:?}")));
        }
        let project = text("project")?.unwrap_or("python");
        if !rel_path_ok(project) {
            return Err(invalid(format!("`project` が相対パスではありません: {project:?}")));
        }
        let lifetime = match text("lifetime")? {
            None | Some("on-demand") => Lifetime::OnDemand,
            Some("persistent") => Lifetime::Persistent,
            Some(other) => return Err(invalid(format!("未知の lifetime: {other}"))),
        };
        let gpu = match text("gpu")? {
            None | Some("none") => Gpu::None,
            Some("optional") => Gpu::Optional,
            Some("required") => Gpu::Required,
            Some(other) => return Err(invalid(format!("未知の gpu: {other}"))),
        };
        Ok(Self {
            runner,
            project: project.to_owned(),
            module: module.to_owned(),
            requires_python: text("requiresPython")?.map(str::to_owned),
            lifetime,
            idle_timeout: seconds(object, "idleTimeoutSec", 300, 10)?,
            startup_timeout: seconds(object, "startupTimeoutSec", 30, 1)?,
            request_timeout: seconds(object, "requestTimeoutSec", 600, 1)?,
            gpu,
        })
    }
}
