//! Windows: ワーカーごとの Job Object（`KILL_ON_JOB_CLOSE`）。ジョブのハンドルを閉じる（アプリの終了・
//! 異常終了を含む）と、ワーカーとその子孫がすべて止まる。止めるときは `TerminateJobObject`。
//!
//! ワーカーを起動してから Job に割り当てるまでに、ごく短い隙間がある。この間にワーカーが子を作ると、
//! その子は Job に入らない（`std::process` は、一時停止での起動を持たない）。python の起動には
//! 数十ミリ秒かかるので、実際には起きない。起きた場合も、ワーカー本体は止まる。

use std::io;
use std::os::windows::io::AsRawHandle;
use std::process::Child;

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};

/// ワーカーの Job（所有する。閉じると、中のプロセスがすべて止まる）。
pub struct Job(HANDLE);

// SAFETY: Job のハンドルは、どのスレッドからでも使える（カーネルが同期する）。
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    /// Job を作って、`child` を入れる。
    pub fn assign(child: &Child) -> io::Result<Job> {
        // SAFETY: 引数は、有効なポインタか null。失敗は、戻り値で見る。
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = Job(handle);
        // SAFETY: ゼロ初期化した構造体に、フラグを 1 つ立てて渡す。大きさは構造体と一致する。
        let ok = unsafe {
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(info).cast(),
                u32::try_from(std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>())
                    .unwrap_or(u32::MAX),
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `child` のハンドルは、`child` が生きている間は有効。
        if unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle() as HANDLE) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    /// Job の中のプロセスを、子孫ごと、すべて止める。
    pub fn terminate(&self) {
        // SAFETY: 有効な Job のハンドル。すでに空でも、失敗するだけ。
        unsafe {
            TerminateJobObject(self.0, 1);
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: 所有しているハンドルを 1 度だけ閉じる。閉じると、`KILL_ON_JOB_CLOSE` で中が止まる。
        unsafe {
            CloseHandle(self.0);
        }
    }
}
