//! `uv sync --frozen` の実行（進捗の行・キャンセル・失敗の分類）。

use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use serde_json::json;

use super::{CancelToken, EnvFailure, EnvPlan};
use crate::limits::ENV_TAIL_BYTES;
use crate::state::{ReasonCode, WorkerReason};

/// `uv sync --frozen` のコマンド。ロックは更新せず（`--frozen`）、Python 本体は取得せず、
/// 環境とキャッシュはアプリの領域の中に置く。利用者の uv の設定は読まない。
pub fn sync_command(uv: &Path, plan: &EnvPlan) -> Command {
    let mut command = Command::new(uv);
    command
        .args(["sync", "--frozen", "--project"])
        .arg(&plan.project_dir)
        .current_dir(&plan.project_dir)
        .env("UV_PROJECT_ENVIRONMENT", &plan.env_dir)
        .env("UV_CACHE_DIR", &plan.uv_cache_dir)
        .env("UV_PYTHON_DOWNLOADS", "never")
        .env("UV_NO_CONFIG", "1")
        .env("UV_NO_PROGRESS", "1")
        .env("NO_COLOR", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command
}

/// 末尾の `max` バイト（文字の途中では切らない）。
fn tail(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

/// uv の失敗の出力を、理由に分類する。
pub fn classify_uv_failure(output: &str, exit_code: Option<i32>, requires_python: Option<&str>) -> WorkerReason {
    let tail = tail(output, ENV_TAIL_BYTES);
    if output.to_lowercase().contains("no interpreter found") {
        return WorkerReason::new(
            ReasonCode::PythonNotFound,
            json!({"requiresPython": requires_python, "outputTail": tail}),
        );
    }
    WorkerReason::new(
        ReasonCode::EnvSyncFailed,
        json!({"exitCode": exit_code, "outputTail": tail}),
    )
}

fn pump<R: Read + Send + 'static>(reader: R, tx: mpsc::Sender<String>) {
    std::thread::spawn(move || {
        for line in BufReader::new(reader).lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
}

/// 構築を実行する。出力は 1 行ずつ `on_output` に渡す。`cancel` されたら、uv を止める。
pub fn run_sync(
    uv: &Path,
    plan: &EnvPlan,
    cancel: &CancelToken,
    on_output: &mut dyn FnMut(&str),
) -> Result<(), EnvFailure> {
    let mut child = sync_command(uv, plan).spawn().map_err(|error| {
        EnvFailure::new(
            ReasonCode::EnvSyncFailed,
            json!({"exitCode": null, "outputTail": format!("uv を起動できません: {error}")}),
        )
    })?;
    let (tx, rx) = mpsc::channel::<String>();
    if let Some(stdout) = child.stdout.take() {
        pump(stdout, tx.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        pump(stderr, tx.clone());
    }
    drop(tx);

    let mut output = String::new();
    let keep = |line: &str, output: &mut String| {
        output.push_str(line);
        output.push('\n');
        // 末尾だけ残す（長い出力でメモリを使わない）
        if output.len() > ENV_TAIL_BYTES * 2 {
            let cut = output.len() - ENV_TAIL_BYTES;
            let cut = (cut..output.len()).find(|i| output.is_char_boundary(*i)).unwrap_or(cut);
            output.drain(..cut);
        }
    };
    loop {
        if cancel.is_cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(EnvFailure::new(ReasonCode::EnvSyncCancelled, json!({})));
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(line) => {
                on_output(&line);
                keep(&line, &mut output);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    // 読み取りが終わった（プロセスが閉じた）。残りの行を受けきってから、終了を待つ
    while let Ok(line) = rx.try_recv() {
        on_output(&line);
        keep(&line, &mut output);
    }
    let status = child.wait().map_err(|error| {
        EnvFailure::new(
            ReasonCode::EnvSyncFailed,
            json!({"exitCode": null, "outputTail": error.to_string()}),
        )
    })?;
    if cancel.is_cancelled() {
        return Err(EnvFailure::new(ReasonCode::EnvSyncCancelled, json!({})));
    }
    if status.success() {
        Ok(())
    } else {
        Err(EnvFailure {
            reason: classify_uv_failure(&output, status.code(), plan.requires_python.as_deref()),
        })
    }
}
