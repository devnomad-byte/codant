//! Cross-process serialization of the original ACL read/modify/write transaction.
//! Derived from Codex setup_mutex; this lock is host-scoped and never held during target work.
use anyhow::{Result, ensure};
use sha2::{Digest, Sha256};
use std::time::Instant;
use windows_sys::Win32::{
    Foundation::{WAIT_ABANDONED, WAIT_FAILED, WAIT_OBJECT_0},
    Security::SECURITY_ATTRIBUTES,
    System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject},
};

pub fn transaction<T>(operation: impl FnOnce() -> Result<T>) -> Result<T> {
    transaction_with_deadline(None, operation)
}

pub fn transaction_until<T>(deadline: Instant, operation: impl FnOnce() -> Result<T>) -> Result<T> {
    transaction_with_deadline(Some(deadline), operation)
}

fn transaction_with_deadline<T>(
    deadline: Option<Instant>,
    operation: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let user = crate::security::current_user()?;
    let name = crate::winutil::to_wide(&format!(
        "Global\\CodantSandboxAcl-{:x}",
        Sha256::digest(user.as_bytes())
    ));
    let sd = crate::security::descriptor(&format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{user})"))?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    };
    let handle = unsafe { CreateMutexW(&attributes, 0, name.as_ptr()) };
    ensure!(handle != 0, "open original ACL transaction mutex failed");
    let original = crate::security::owned_handle(handle)?;
    let wait_ms = deadline.map_or(30000, |limit| {
        limit
            .saturating_duration_since(Instant::now())
            .as_millis()
            .min(u128::from(u32::MAX - 1)) as u32
    });
    let wait = unsafe { WaitForSingleObject(handle, wait_ms) };
    if wait != WAIT_OBJECT_0 {
        let cause = if wait == WAIT_FAILED {
            anyhow::Error::from(std::io::Error::last_os_error())
                .context("wait original ACL transaction")
        } else {
            anyhow::anyhow!("original ACL transaction wait failed or was abandoned: {wait}")
        };
        let released = if wait == WAIT_ABANDONED && unsafe { ReleaseMutex(handle) } == 0 {
            Err(std::io::Error::last_os_error()).map_err(anyhow::Error::from)
        } else {
            Ok(())
        };
        return crate::broker_retirement::combined([
            Err(cause),
            released,
            crate::broker_retirement::close_handle(original),
        ])
        .and_then(|()| unreachable!("original wait failure retained"));
    }
    // An immediately available mutex must not authorize a write after the phase expired.
    let result = if deadline.is_some_and(|limit| Instant::now() >= limit) {
        Err(anyhow::anyhow!("original ACL transaction deadline expired"))
    } else {
        operation()
    };
    let released = if unsafe { ReleaseMutex(handle) } == 0 {
        Err(std::io::Error::last_os_error()).map_err(anyhow::Error::from)
    } else {
        Ok(())
    };
    match crate::broker_retirement::combined([
        released,
        crate::broker_retirement::close_handle(original),
    ]) {
        Ok(()) => result,
        Err(cleanup) => match result {
            Ok(_) => Err(cleanup),
            Err(first) => crate::broker_retirement::combined([Err(first), Err(cleanup)])
                .and_then(|()| unreachable!("original ACL errors retained")),
        },
    }
}
