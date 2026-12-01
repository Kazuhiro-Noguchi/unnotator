//! 親（アプリ）が異常終了したとき、ワーカーのプロセスが残らないかの試験。T041（先に書く）。
//!
//! 補助の親（`examples/orphan_parent`）が、本番と同じ方法でワーカーを起動する。それを強制終了して
//! （Unix は SIGKILL、Windows は TerminateProcess）、5 秒後にワーカーの PID を見る。
//!
//! 期待（research R5、S-04 の結果）:
//! - 待機中のワーカー: 3 OS とも消える（標準入力の EOF）。
//! - 処理中でも EOF を見るワーカー（SDK の見張りがある）: 3 OS とも消える。
//! - 処理中で EOF を見ないワーカー: Windows（Job Object）と Linux（PR_SET_PDEATHSIG）は消える。
//!   **macOS は、同等の仕組みが無いので、残る（既知の制約）。SDK の見張りが前提。**
//! - ワーカーの子: Windows（Job Object）は消える。Linux・macOS は保証しない。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod helpers;

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use helpers::harness::{fixture_dir, pid_alive, wait_until};
use unnotator_worker::env::SearchPaths;
use unnotator_worker::env::locate::find_system_python;

fn helper_exe() -> PathBuf {
    let exe = std::env::current_exe().expect("実行ファイルの場所");
    // target/<profile>/deps/orphan-xxxx → target/<profile>/examples/orphan_parent
    let profile_dir = exe.parent().and_then(Path::parent).expect("target/<profile>");
    let name = if cfg!(windows) { "orphan_parent.exe" } else { "orphan_parent" };
    let path = profile_dir.join("examples").join(name);
    if !path.exists() {
        // `cargo test --test orphan` だけでは、example は作られない。足りなければ、ここで作る
        let status = Command::new(env!("CARGO"))
            .args(["build", "-p", "unnotator-worker", "--example", "orphan_parent"])
            .status()
            .expect("cargo を起動できる");
        assert!(status.success(), "補助の親をビルドできない");
    }
    assert!(path.exists(), "補助の親が見つからない: {}", path.display());
    path
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        if entry.file_name() == "__pycache__" || entry.file_name() == ".venv" {
            continue;
        }
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).unwrap();
        }
    }
}

struct Run {
    parent: Child,
    worker: u32,
    child: Option<u32>,
    dir: PathBuf,
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = self.parent.kill();
        kill_pid(self.worker);
        if let Some(child) = self.child {
            kill_pid(child);
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn kill_pid(pid: u32) {
    #[cfg(unix)]
    let _ = Command::new("kill").args(["-9", &pid.to_string()]).stderr(Stdio::null()).status();
    #[cfg(windows)]
    let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

/// ワーカーを起動した親を作る。`eof_watch`: ワーカーが、処理中でも標準入力の EOF を見るか。
fn start(name: &str, eof_watch: bool, busy: bool, with_child: bool) -> Run {
    let dir = std::env::temp_dir().join(format!("unno-orphan-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    copy_dir(&fixture_dir(), &dir);
    fs::write(dir.join("echo-config.json"), format!("{{\"eofWatch\": {eof_watch}}}")).unwrap();
    let python = find_system_python(None, &SearchPaths::from_env()).expect("python がある");
    let mut parent = Command::new(helper_exe())
        .arg(python)
        .arg("echo_worker")
        .arg(&dir)
        .arg(if busy { "1" } else { "0" })
        .arg(if with_child { "1" } else { "0" })
        .stdout(Stdio::piped())
        .spawn()
        .expect("補助の親を起動できる");
    let mut lines = BufReader::new(parent.stdout.take().unwrap()).lines();
    let (mut worker, mut child) = (None, None);
    for line in lines.by_ref() {
        let line = line.unwrap();
        if let Some(pid) = line.strip_prefix("worker=") {
            worker = pid.parse().ok();
        } else if let Some(pid) = line.strip_prefix("child=") {
            child = pid.parse().ok();
        } else if line == "ready" {
            break;
        }
    }
    // 標準出力の読み手は、親が死んだあとに EOF になるだけ（ここでは、これ以上読まない）
    std::mem::forget(lines);
    Run { parent, worker: worker.expect("ワーカーの PID"), child, dir }
}

/// 親を強制終了して、ワーカーが 5 秒以内に消えるか。
fn dies_after_parent_kill(run: &mut Run) -> bool {
    run.parent.kill().expect("親を強制終了できる");
    let _ = run.parent.wait();
    wait_until(Duration::from_secs(5), || !pid_alive(run.worker))
}

#[test]
fn an_idle_worker_goes_away_when_the_parent_is_killed() {
    for eof_watch in [true, false] {
        let mut run = start("idle", eof_watch, false, false);
        assert!(pid_alive(run.worker));
        assert!(dies_after_parent_kill(&mut run), "待機中のワーカーは、EOF で終わる（eofWatch={eof_watch}）");
    }
}

#[test]
fn a_busy_worker_with_an_eof_watch_goes_away_on_every_os() {
    let mut run = start("busy-watch", true, true, false);
    assert!(dies_after_parent_kill(&mut run), "SDK の見張りがあれば、処理中でも、3 OS で消える");
}

#[test]
fn a_busy_worker_without_an_eof_watch_goes_away_where_the_os_helps() {
    let mut run = start("busy-nowatch", false, true, false);
    let gone = dies_after_parent_kill(&mut run);
    if cfg!(target_os = "macos") {
        // 既知の制約: macOS には、親の死でワーカーを止める仕組みが無い。SDK の見張りが前提
        assert!(!gone, "macOS: 見張りの無いワーカーは、処理中なら残る（既知の制約。変わったら、仕様を見直す）");
    } else {
        assert!(gone, "Windows は Job Object、Linux は PR_SET_PDEATHSIG で消える");
    }
}

#[cfg(windows)]
#[test]
fn the_workers_children_go_away_with_the_job_on_windows() {
    let mut run = start("child", false, true, true);
    let child = run.child.expect("子の PID");
    assert!(pid_alive(child));
    assert!(dies_after_parent_kill(&mut run));
    assert!(wait_until(Duration::from_secs(5), || !pid_alive(child)), "ワーカーの子も、Job で止まる");
}
