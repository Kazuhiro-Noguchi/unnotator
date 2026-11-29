//! Linux: 親が死んだらワーカーに SIGKILL が届くようにする（`PR_SET_PDEATHSIG`）。処理中のワーカーも止まる。
//!
//! 注意（research R5）: 「親」は、ワーカーを起動した**スレッド**に当たる。ワーカーの起動は、寿命の長い
//! 専用のスレッド（監督）から行う。そのスレッドが終わると、ワーカーも止まる（監督が終わるときは、望ましい動き）。

use std::io;

/// `pre_exec` の中で呼ぶ。`parent` は、起動した親のプロセス ID。
pub fn die_with_parent(parent: libc::pid_t) -> io::Result<()> {
    // SAFETY: `prctl` は、非同期シグナルでも安全。
    if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL as libc::c_ulong, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // `prctl` の前に親が死んでいたら、通知は来ない。親が変わっていたら、すぐ終わる。
    // SAFETY: `getppid`・`_exit` は、非同期シグナルでも安全。
    unsafe {
        if libc::getppid() != parent {
            libc::_exit(1);
        }
    }
    Ok(())
}
