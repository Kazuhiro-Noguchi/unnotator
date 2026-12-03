//! 環境の構築（research R3・R4）。
//!
//! `runner: uv` は、`uv sync --frozen` で `UV_PROJECT_ENVIRONMENT` に環境を作り、その中の python を返す。
//! `runner: system` は、既存の python を探して、版を確かめるだけ（環境は作らない）。
//! どちらも Python 本体を取得しない（`UV_PYTHON_DOWNLOADS=never`）。見つからなければ、理由を返す。

pub mod locate;
pub mod remove;
pub mod sync;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use serde_json::json;
use thiserror::Error;
use unnotator_extensions::manifest::python::Runner;

use crate::state::{ReasonCode, WorkerReason};

/// 環境の印のファイル名（環境のフォルダの直下）。
pub const MARKER_FILE: &str = ".unno-env.json";

/// 実行ファイルを探す置き場の並び（先のものが勝つ）。
#[derive(Debug, Clone, Default)]
pub struct SearchPaths {
    dirs: Vec<PathBuf>,
}

impl SearchPaths {
    pub fn new(dirs: Vec<PathBuf>) -> Self {
        Self { dirs }
    }

    /// `PATH` と、既知の置き場（`~/.local/bin`・`~/.cargo/bin`）。
    pub fn from_env() -> Self {
        let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
            .map(|path| std::env::split_paths(&path).collect())
            .unwrap_or_default();
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
        if let Some(home) = home {
            dirs.push(home.join(".local").join("bin"));
            dirs.push(home.join(".cargo").join("bin"));
        }
        Self { dirs }
    }

    pub fn dirs(&self) -> &[PathBuf] {
        &self.dirs
    }
}

/// 構築のキャンセルの合図。
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// 環境の構築の失敗（理由は `WorkerReason`。文言は持たない）。
#[derive(Debug, Clone, PartialEq, Error)]
#[error("環境の構築に失敗しました: {}", .reason.code.as_str())]
pub struct EnvFailure {
    pub reason: WorkerReason,
}

impl EnvFailure {
    pub fn new(code: ReasonCode, detail: serde_json::Value) -> Self {
        Self {
            reason: WorkerReason::new(code, detail),
        }
    }
}

/// 環境の構築の計画（`data-model.md` の `EnvPlan`）。
#[derive(Debug, Clone)]
pub struct EnvPlan {
    pub ext_id: String,
    pub version: String,
    pub runner: Runner,
    /// 拡張機能の中の `pyproject.toml` のあるフォルダ（絶対パス）。
    pub project_dir: PathBuf,
    /// 環境の置き場（`UV_PROJECT_ENVIRONMENT`）。
    pub env_dir: PathBuf,
    pub module: String,
    pub requires_python: Option<String>,
    /// uv のキャッシュ（`UV_CACHE_DIR`）。
    pub uv_cache_dir: PathBuf,
}

/// 環境の印（`<env_dir>/.unno-env.json`）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvMarker {
    pub lock_digest: String,
    pub requires_python: Option<String>,
    pub python: String,
    pub python_version: String,
    pub uv: Option<String>,
    pub synced_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PreparedEnv {
    /// ワーカーを起動する python（直接起動する。`uv run` は使わない）。
    pub python: PathBuf,
    pub python_version: String,
}

/// 同じ環境の構築が重ならないようにする（環境の置き場ごとの鍵）。
fn env_lock(env_dir: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = match map.lock() {
        Ok(map) => map,
        Err(poisoned) => poisoned.into_inner(),
    };
    Arc::clone(map.entry(env_dir.to_owned()).or_default())
}

/// 環境を整える。`on_output` は、uv の出力を 1 行ずつ受ける（ログ・進捗用）。
/// 構築は、`cancel` で止められる。同じ環境の構築は、同時に 1 つだけ走る。
pub fn prepare(
    plan: &EnvPlan,
    search: &SearchPaths,
    system_python: Option<&Path>,
    cancel: &CancelToken,
    on_output: &mut dyn FnMut(&str),
) -> Result<PreparedEnv, EnvFailure> {
    match plan.runner {
        Runner::System => {
            let python = locate::find_system_python(system_python, search)?;
            let version = locate::probe_python_version(&python)?;
            check_requires(plan, &version)?;
            Ok(PreparedEnv {
                python,
                python_version: version.text,
            })
        }
        Runner::Uv => {
            let uv = locate::find_uv(search)?;
            let lock = env_lock(&plan.env_dir);
            let _guard = match lock.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            if cancel.is_cancelled() {
                return Err(EnvFailure::new(ReasonCode::EnvSyncCancelled, json!({})));
            }
            sync::run_sync(&uv, plan, cancel, on_output)?;
            let python = locate::python_in_env(&plan.env_dir);
            if !python.exists() {
                return Err(EnvFailure::new(
                    ReasonCode::EnvSyncFailed,
                    json!({"exitCode": 0, "outputTail": "the environment has no interpreter"}),
                ));
            }
            let version = locate::probe_python_version(&python)?;
            check_requires(plan, &version)?;
            write_marker(plan, &uv, &python, &version.text);
            Ok(PreparedEnv {
                python,
                python_version: version.text,
            })
        }
    }
}

fn check_requires(plan: &EnvPlan, version: &locate::PythonVersion) -> Result<(), EnvFailure> {
    let Some(spec) = plan.requires_python.as_deref() else {
        return Ok(());
    };
    // 書き方を読めない指定は、ここでは判断しない（uv が判断している）
    if let Ok(false) = locate::requires_python_ok(spec, version.parts) {
        return Err(EnvFailure::new(
            ReasonCode::PythonTooOld,
            json!({"requiresPython": spec, "found": version.text}),
        ));
    }
    Ok(())
}

/// ロックの内容の要約（変化を見つけるためだけのもの。FNV-1a 64）。
fn digest(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn write_marker(plan: &EnvPlan, uv: &Path, python: &Path, python_version: &str) {
    let lock = fs::read(plan.project_dir.join("uv.lock")).map(|b| digest(&b)).unwrap_or_else(|_| "none".to_owned());
    let mut version_command = Command::new(uv);
    version_command.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        version_command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW（コンソールを出さない）
    }
    let uv_version = version_command
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_owned());
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(0))
        .unwrap_or(0);
    let marker = EnvMarker {
        lock_digest: lock,
        requires_python: plan.requires_python.clone(),
        python: python.to_string_lossy().into_owned(),
        python_version: python_version.to_owned(),
        uv: uv_version,
        synced_at: crate::log::format_utc_ms(now_ms),
    };
    let path = plan.env_dir.join(MARKER_FILE);
    let written = serde_json::to_vec_pretty(&marker)
        .map_err(std::io::Error::other)
        .and_then(|bytes| fs::write(&path, bytes));
    if let Err(error) = written {
        tracing::warn!(%error, path = %path.display(), "環境の印を書けません");
    }
}
