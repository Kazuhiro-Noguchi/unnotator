//! uv と python の探索、python の版の確認、`requires-python` の指定の評価。

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::json;

use super::{EnvFailure, SearchPaths};
use crate::state::ReasonCode;

fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_owned()
    }
}

/// 実行できるファイルか（ディレクトリは不可。Unix は実行ビットが要る）。
fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn searched(search: &SearchPaths) -> Vec<String> {
    search.dirs().iter().map(|d| d.display().to_string()).collect()
}

/// uv を探す。見つからなければ `uv_not_found`（探した場所つき）。
pub fn find_uv(search: &SearchPaths) -> Result<PathBuf, EnvFailure> {
    let name = exe_name("uv");
    search
        .dirs()
        .iter()
        .map(|dir| dir.join(&name))
        .find(|path| is_executable_file(path))
        .ok_or_else(|| EnvFailure::new(ReasonCode::UvNotFound, json!({"searched": searched(search)})))
}

/// `runner: system` の python。利用者の設定があれば、それだけを見る。無ければ `python3`（Windows は `python`）。
pub fn find_system_python(
    setting: Option<&Path>,
    search: &SearchPaths,
) -> Result<PathBuf, EnvFailure> {
    if let Some(path) = setting {
        return if is_executable_file(path) {
            Ok(path.to_owned())
        } else {
            Err(EnvFailure::new(
                ReasonCode::PythonNotFound,
                json!({"setting": path.display().to_string(), "searched": []}),
            ))
        };
    }
    let name = exe_name(if cfg!(windows) { "python" } else { "python3" });
    search
        .dirs()
        .iter()
        .map(|dir| dir.join(&name))
        .find(|path| is_executable_file(path))
        .ok_or_else(|| EnvFailure::new(ReasonCode::PythonNotFound, json!({"searched": searched(search)})))
}

/// 環境の中の python。
pub fn python_in_env(env_dir: &Path) -> PathBuf {
    if cfg!(windows) {
        env_dir.join("Scripts").join("python.exe")
    } else {
        env_dir.join("bin").join("python")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PythonVersion {
    pub parts: (u32, u32, u32),
    pub text: String,
}

/// python を 1 度動かして、版を得る。
pub fn probe_python_version(python: &Path) -> Result<PythonVersion, EnvFailure> {
    let mut command = Command::new(python);
    command.args(["-c", "import sys; print('.'.join(map(str, sys.version_info[:3])))"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = command.output().map_err(|error| {
        EnvFailure::new(
            ReasonCode::PythonNotFound,
            json!({"python": python.display().to_string(), "error": error.to_string()}),
        )
    })?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let parts = parse_version(&text).map_err(|_| {
        EnvFailure::new(
            ReasonCode::PythonNotFound,
            json!({"python": python.display().to_string(), "output": text}),
        )
    })?;
    Ok(PythonVersion { parts: pad(&parts), text })
}

fn parse_version(text: &str) -> Result<Vec<u32>, String> {
    if text.is_empty() {
        return Err("空の版".to_owned());
    }
    text.split('.')
        .map(|part| {
            if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
                Err(format!("版の形が正しくありません: {text:?}"))
            } else {
                part.parse::<u32>().map_err(|e| e.to_string())
            }
        })
        .collect()
}

fn pad(parts: &[u32]) -> (u32, u32, u32) {
    (
        parts.first().copied().unwrap_or(0),
        parts.get(1).copied().unwrap_or(0),
        parts.get(2).copied().unwrap_or(0),
    )
}

/// `requires-python` の指定（`>=3.9,<3.13` など）を、版に当てて評価する。
/// 対応する演算子: `>=`・`>`・`<=`・`<`・`==`（`.*` つき）・`!=`（`.*` つき）・`~=`。
/// 読めない書き方は `Err`（呼び出し側は、判断せずに通す）。
pub fn requires_python_ok(spec: &str, version: (u32, u32, u32)) -> Result<bool, String> {
    if spec.trim().is_empty() {
        return Err("空の指定".to_owned());
    }
    let mut ok = true;
    for clause in spec.split(',') {
        ok &= clause_ok(clause.trim(), version)?;
    }
    Ok(ok)
}

fn clause_ok(clause: &str, v: (u32, u32, u32)) -> Result<bool, String> {
    const OPS: [&str; 7] = ["~=", "==", "!=", ">=", "<=", ">", "<"];
    let op = OPS
        .iter()
        .find(|op| clause.starts_with(**op))
        .ok_or_else(|| format!("演算子がありません: {clause:?}"))?;
    let operand = clause[op.len()..].trim();
    let (numbers, wildcard) = match operand.strip_suffix(".*") {
        Some(rest) => (rest, true),
        None => (operand, false),
    };
    if wildcard && !matches!(*op, "==" | "!=") {
        return Err(format!("`.*` は == と != だけで使えます: {clause:?}"));
    }
    let parts = parse_version(numbers)?;
    if parts.len() > 3 {
        return Err(format!("版が長すぎます: {clause:?}"));
    }
    let target = pad(&parts);
    let prefix_matches = |n: usize| {
        let have = [v.0, v.1, v.2];
        parts.iter().take(n).zip(have).all(|(a, b)| *a == b)
    };
    Ok(match *op {
        ">=" => v >= target,
        ">" => v > target,
        "<=" => v <= target,
        "<" => v < target,
        "==" => {
            if wildcard {
                prefix_matches(parts.len())
            } else {
                v == target
            }
        }
        "!=" => {
            if wildcard {
                !prefix_matches(parts.len())
            } else {
                v != target
            }
        }
        // ~=X.Y は >=X.Y,==X.*。~=X.Y.Z は >=X.Y.Z,==X.Y.*
        "~=" => {
            if parts.len() < 2 {
                return Err(format!("~= には 2 つ以上の数が要ります: {clause:?}"));
            }
            v >= target && prefix_matches(parts.len() - 1)
        }
        _ => unreachable!("OPS にあるものだけ"),
    })
}
