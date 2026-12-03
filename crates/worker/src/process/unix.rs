//! Unix（Linux・macOS）の後片付け: ワーカーを新しいセッション（プロセスグループ）で起動し、
//! 止めるときは、グループごと（ワーカーの子を含めて）強制終了する。

use std::io;
use std::os::unix::process::CommandExt;
use std::process::Command;

/// 起動の前の設定。`setsid` で、ワーカーを自分のセッションの先頭にする。
/// Linux では、親が死んだら SIGKILL が届くようにも設定する（`linux.rs`）。
pub fn configure(command: &mut Command) {
    // `fork` した親のプロセス ID（Linux の PDEATHSIG の競合の検査に使う）
    // SAFETY: `getpid` は、常に成功する。
    let parent = unsafe { libc::getpid() };
    // SAFETY: `pre_exec` の中では、非同期シグナルでも安全な関数（`setsid`・`prctl`・`getppid`・`_exit`）だけを
    // 呼ぶ。メモリの確保・ロックの取得はしない。
    unsafe {
        command.pre_exec(move || {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            #[cfg(target_os = "linux")]
            super::linux::die_with_parent(parent)?;
            #[cfg(not(target_os = "linux"))]
            let _ = parent;
            Ok(())
        });
    }
}

/// ワーカーのプロセスグループ全体を強制終了する（`pid` は、`setsid` したワーカーの PID = グループ ID）。
pub fn kill_group(pid: u32) {
    let Ok(pid) = i32::try_from(pid) else { return };
    // SAFETY: 負の PID は、プロセスグループへの送信。失敗（すでに終了）は、無視してよい。
    unsafe {
        libc::kill(-pid, libc::SIGKILL);
    }
}
