//! macOS detached children outlive the GUI. Bind explicit stops to a kernel
//! process identity, so even a stale runtime record or PID reuse is harmless.
use super::{core_root, recovery, runtime_record_path, CoreRuntimeRecord, CORE_EXECUTABLE_NAME};
use serde::{Deserialize, Serialize};
use std::{ffi::OsStr, io, os::unix::ffi::OsStrExt, path::Path};

pub(super) const MODE_ENV: &str = "YUANHENG_CORE_DETACHED";

// mach/message.h: audit_token_t is an opaque struct of eight uint32_t words.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[repr(C)]
pub(super) struct Identity([u32; 8]);

#[link(name = "bsm")]
unsafe extern "C" {
    fn audit_token_to_pid(token: Identity) -> libc::pid_t;
}
unsafe extern "C" {
    fn proc_pidpath_audittoken(token: *mut Identity, buffer: *mut libc::c_void, len: u32) -> i32;
    fn proc_signal_with_audittoken(token: *mut Identity, signal: i32) -> i32;
}

impl Identity {
    pub(super) fn for_current_core() -> Result<Option<Self>, String> {
        if std::env::var_os(MODE_ENV).as_deref() != Some(OsStr::new("1")) {
            return Ok(None);
        }
        // mach/task_info.h: TASK_AUDIT_TOKEN, count in natural_t words.
        let mut token = Self([0; 8]);
        let mut count = token.0.len() as u32;
        #[allow(deprecated)]
        let result = unsafe {
            libc::task_info(
                libc::mach_task_self(),
                15,
                token.0.as_mut_ptr().cast(),
                &mut count,
            )
        };
        if result != 0
            || count != 8
            || unsafe { audit_token_to_pid(token) } != std::process::id() as i32
        {
            return Err("无法读取独立 Core 的进程标识".into());
        }
        Ok(Some(token))
    }

    fn matches(mut self, dir: &Path, record: &CoreRuntimeRecord) -> bool {
        if i32::try_from(record.pid).ok().filter(|pid| *pid > 0)
            != Some(unsafe { audit_token_to_pid(self) })
            || record.binary_id.len() != 64
            || !record.binary_id.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return false;
        }
        let mut path = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let len = unsafe {
            proc_pidpath_audittoken(&mut self, path.as_mut_ptr().cast(), path.len() as u32)
        };
        if len <= 0 {
            return false;
        }
        let path = path.split(|b| *b == 0).next().unwrap_or_default();
        // `current` is a symlink that may already point to a newer version.
        // Compare against the running version's immutable path, not argv[0].
        let Ok(root) = core_root(dir).canonicalize() else {
            return false;
        };
        Path::new(OsStr::from_bytes(path))
            == root
                .join("versions")
                .join(&record.binary_id)
                .join(CORE_EXECUTABLE_NAME)
            && recovery::detached_args_match(dir, record.pid)
    }
}

pub(super) async fn wait_for_exit(pid: u32) -> Result<(), String> {
    let observed = async {
        loop {
            match recovery::process_state(pid) {
                recovery::ProcessState::Exited => return Ok(()),
                recovery::ProcessState::Unknown => return Err("无法核验旧 Core 已退出".into()),
                recovery::ProcessState::Alive => {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await
                }
            }
        }
    };
    tokio::time::timeout(super::CORE_START_TIMEOUT, observed)
        .await
        .map_err(|_| "旧 Core 尚未退出，请稍后重试".to_string())?
}

pub(super) async fn stop(dir: &Path) -> Result<(), String> {
    let data = match std::fs::read(runtime_record_path(dir)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("读取 Core 运行记录失败: {e}")),
    };
    let record: CoreRuntimeRecord =
        serde_json::from_slice(&data).map_err(|_| "Core 运行记录无效")?;
    match recovery::process_state(record.pid) {
        recovery::ProcessState::Exited => return Ok(()),
        recovery::ProcessState::Unknown => return Err("无法核验运行记录中的 Core 进程".into()),
        recovery::ProcessState::Alive => {}
    }
    let mut identity = record
        .detached_identity
        .filter(|id| id.matches(dir, &record))
        .ok_or("无法确认运行记录中的 PID 属于当前配置目录的独立 Core，已保留进程")?;
    // Unlike kill(pid), the kernel also checks the PID generation/exec identity.
    signal_owned(&mut identity, libc::SIGTERM, "发送 Core 优雅停止信号失败")?;
    if wait_for_exit(record.pid).await.is_ok() {
        return Ok(());
    }
    // A wedged process may miss SIGTERM. The same kernel audit token binds
    // SIGKILL to this process generation, so PID reuse cannot target a stranger.
    signal_owned(&mut identity, libc::SIGKILL, "Core 未退出，强制停止失败")?;
    wait_for_exit(record.pid).await
}

fn signal_owned(identity: &mut Identity, signal: i32, error: &str) -> Result<(), String> {
    if unsafe { proc_signal_with_audittoken(identity, signal) } == 0
        || io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    {
        Ok(())
    } else {
        Err(error.into())
    }
}
