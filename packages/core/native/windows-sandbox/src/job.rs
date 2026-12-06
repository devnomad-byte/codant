//! Job lifetime adapted from Codex utils/pty/src/win/job.rs; no breakaway or preservation.
use anyhow::{Result, ensure};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows_sys::Win32::System::JobObjects::*;

pub struct Job {
    handle: OwnedHandle,
}
impl Job {
    pub fn create() -> Result<Self> {
        let mut registered = None;
        Self::create_registered(&mut registered)?;
        Arc::try_unwrap(registered.expect("registered Job"))
            .map_err(|_| anyhow::anyhow!("new Job unexpectedly shared"))
    }
    pub(crate) fn create_registered(registered: &mut Option<Arc<Self>>) -> Result<()> {
        ensure!(registered.is_none(), "Job already registered");
        let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        ensure!(raw != 0, "create job failed");
        let handle = unsafe { OwnedHandle::from_raw_handle(raw as _) };
        *registered = Some(Arc::new(Self { handle }));
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        ensure!(
            unsafe {
                SetInformationJobObject(
                    raw,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of_val(&limits) as u32,
                )
            } != 0,
            "configure job failed"
        );
        Ok(())
    }
    pub(crate) fn into_handle(self) -> OwnedHandle {
        self.handle
    }
    pub fn handle(&self) -> isize {
        self.handle.as_raw_handle() as isize
    }
    pub fn terminate(&self) -> Result<()> {
        ensure!(
            unsafe { TerminateJobObject(self.handle(), 1) } != 0,
            "terminate job failed"
        );
        Ok(())
    }
    pub fn active(&self) -> Result<u32> {
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        ensure!(
            unsafe {
                QueryInformationJobObject(
                    self.handle(),
                    JobObjectBasicAccountingInformation,
                    (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    std::mem::size_of_val(&info) as u32,
                    std::ptr::null_mut(),
                )
            } != 0,
            "query job failed"
        );
        Ok(info.ActiveProcesses)
    }
    pub fn settle(&self) -> Result<()> {
        self.terminate()?;
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            if self.active()? == 0 {
                return Ok(());
            }
            ensure!(Instant::now() < end, "job settlement unconfirmed");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
