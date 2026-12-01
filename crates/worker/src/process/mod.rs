//! ワーカーの子プロセス。環境の python を**直接**起動する（`uv run` は使わない。research R1）。
//!
//! 標準入出力は、プロトコル専用のパイプ。標準エラーは、読み取って拡張機能ごとのログへ。
//! 親が異常終了したときに残さない仕組みは OS ごとに違う（research R5）。US3 で、ここに結ぶ。

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

/// 起動の指定。
#[derive(Debug, Clone)]
pub struct SpawnSpec {
    pub python: PathBuf,
    pub module: String,
    /// 作業場所（`python.project` のフォルダ）。`python -m` がモジュールを見つける場所。
    pub work_dir: PathBuf,
}

/// 起動した子プロセスそのもの。
pub struct WorkerProcess {
    child: Child,
    /// Windows: ワーカーの Job（閉じる・止めると、子孫ごと止まる）。割り当てに失敗したら、無し。
    #[cfg(windows)]
    job: Option<windows::Job>,
}

impl std::fmt::Debug for WorkerProcess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkerProcess").field("pid", &self.child.id()).finish()
    }
}

/// 起動の結果: プロセスと、3 本のパイプ。
pub struct Spawned {
    pub process: WorkerProcess,
    pub stdin: ChildStdin,
    pub stdout: ChildStdout,
    pub stderr: ChildStderr,
}

fn command(spec: &SpawnSpec) -> Command {
    let mut command = Command::new(&spec.python);
    command
        .arg("-m")
        .arg(&spec.module)
        .current_dir(&spec.work_dir)
        // 標準エラーの文字化けを防ぐ（Windows の既定のコードページを使わない）
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(unix)]
    unix::configure(&mut command);
    command
}

/// ワーカーを起動する。
pub fn spawn(spec: &SpawnSpec) -> io::Result<Spawned> {
    let mut child = command(spec).spawn()?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("標準入力を取れません"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("標準出力を取れません"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| io::Error::other("標準エラーを取れません"))?;
    // Windows: 起動してすぐ、Job に入れる（親が死んだら、子孫ごと止まる）
    #[cfg(windows)]
    let job = match windows::Job::assign(&child) {
        Ok(job) => Some(job),
        Err(error) => {
            tracing::warn!(%error, "ワーカーを Job に入れられませんでした（親が死んだとき、子孫が残るおそれがあります）");
            None
        }
    };
    Ok(Spawned {
        process: WorkerProcess {
            child,
            #[cfg(windows)]
            job,
        },
        stdin,
        stdout,
        stderr,
    })
}

impl WorkerProcess {
    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    /// 終わっていれば、その状態。
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    /// 強制終了して、終了を待つ（待つのは、強制終了のあとだけ）。ワーカーの子孫も止める
    /// （Unix はプロセスグループ、Windows は Job）。
    pub fn kill(&mut self) {
        #[cfg(unix)]
        unix::kill_group(self.child.id());
        #[cfg(windows)]
        if let Some(job) = self.job.as_ref() {
            job.terminate();
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    /// 終了を待つ。
    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        self.child.wait()
    }
}

/// 起動に使う python のパス（ログ・診断用）。
pub fn describe(spec: &SpawnSpec) -> String {
    format!(
        "{} -m {} (cwd {})",
        spec.python.display(),
        spec.module,
        Path::new(&spec.work_dir).display()
    )
}
