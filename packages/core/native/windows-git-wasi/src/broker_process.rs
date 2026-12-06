//! Original Windows process, pipe, and synchronous IO thread ownership.
use anyhow::{Result, ensure};
use std::ffi::OsStr;
use std::fs::File;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use windows_sys::Win32::{
    Foundation::*,
    Security::SECURITY_ATTRIBUTES,
    System::{
        Console::GetStdHandle, IO::CancelSynchronousIo, JobObjects::IsProcessInJob,
        Pipes::CreatePipe, SystemInformation::GetWindowsDirectoryW, Threading::*,
    },
};

pub struct Worker {
    process: OwnedHandle,
    thread: OwnedHandle,
    pub pid: u32,
}
pub struct Pipes {
    pub input: File,
    pub output: File,
    pub errors: File,
}

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(Some(0)).collect()
}
fn pipe() -> Result<(File, File)> {
    let attrs = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: std::ptr::null_mut(),
        bInheritHandle: 1,
    };
    let (mut read, mut write) = (0, 0);
    ensure!(
        unsafe { CreatePipe(&mut read, &mut write, &attrs, 65536) } != 0,
        "create pipe failed"
    );
    Ok(unsafe {
        (
            File::from_raw_handle(read as _),
            File::from_raw_handle(write as _),
        )
    })
}
fn private(file: &File) -> Result<()> {
    ensure!(
        unsafe { SetHandleInformation(file.as_raw_handle() as _, HANDLE_FLAG_INHERIT, 0) } != 0,
        "clear pipe inheritance failed"
    );
    Ok(())
}
pub fn standard_file(which: u32) -> Result<File> {
    let raw = unsafe { GetStdHandle(which) };
    ensure!(
        raw != 0 && raw != INVALID_HANDLE_VALUE,
        "missing original stdio"
    );
    let current = unsafe { GetCurrentProcess() };
    let mut copy = 0;
    ensure!(
        unsafe {
            DuplicateHandle(
                current,
                raw,
                current,
                &mut copy,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        } != 0,
        "duplicate original stdio failed"
    );
    Ok(unsafe { File::from_raw_handle(copy as _) })
}

impl Worker {
    /// JOB_LIST admits the suspended child atomically. No PID reopening or fallback.
    pub fn spawn(job: &crate::job::Job) -> Result<(Self, Pipes)> {
        let executable = std::env::current_exe()?;
        let directory = executable
            .parent()
            .ok_or_else(|| anyhow::anyhow!("helper parent missing"))?;
        let application = wide(executable.as_os_str());
        ensure!(
            !application[..application.len() - 1].contains(&(b'"' as u16)),
            "invalid helper name"
        );
        let mut command = vec![b'"' as u16];
        command.extend_from_slice(&application[..application.len() - 1]);
        command.extend("\" --guest".encode_utf16());
        command.push(0);
        let cwd = wide(directory.as_os_str());
        let mut system = vec![0u16; 32768];
        let len =
            unsafe { GetWindowsDirectoryW(system.as_mut_ptr(), system.len() as u32) } as usize;
        ensure!(
            len > 0 && len < system.len(),
            "Windows directory unavailable"
        );
        let mut environment = Vec::new();
        for key in ["SystemRoot=", "WINDIR="] {
            environment.extend(key.encode_utf16());
            environment.extend_from_slice(&system[..len]);
            environment.push(0);
        }
        environment.push(0);
        let (child_input, input) = pipe()?;
        let (output, child_output) = pipe()?;
        let (errors, child_errors) = pipe()?;
        for file in [&input, &output, &errors] {
            private(file)?;
        }
        let mut attributes = crate::proc_thread_attr::ProcThreadAttributeList::new(2)?;
        attributes.set_job(job.handle())?;
        attributes.set_handle_list(vec![
            child_input.as_raw_handle() as _,
            child_output.as_raw_handle() as _,
            child_errors.as_raw_handle() as _,
        ])?;
        let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
        startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = child_input.as_raw_handle() as _;
        startup.StartupInfo.hStdOutput = child_output.as_raw_handle() as _;
        startup.StartupInfo.hStdError = child_errors.as_raw_handle() as _;
        startup.lpAttributeList = attributes.as_mut_ptr();
        let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        ensure!(
            unsafe {
                CreateProcessW(
                    application.as_ptr(),
                    command.as_mut_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    1,
                    EXTENDED_STARTUPINFO_PRESENT
                        | CREATE_SUSPENDED
                        | CREATE_NO_WINDOW
                        | CREATE_UNICODE_ENVIRONMENT,
                    environment.as_ptr().cast(),
                    cwd.as_ptr(),
                    &startup.StartupInfo,
                    &mut info,
                )
            } != 0,
            "fixed worker creation failed"
        );
        let worker = Self {
            process: unsafe { OwnedHandle::from_raw_handle(info.hProcess as _) },
            thread: unsafe { OwnedHandle::from_raw_handle(info.hThread as _) },
            pid: info.dwProcessId,
        };
        Ok((
            worker,
            Pipes {
                input,
                output,
                errors,
            },
        ))
    }
    /// The broker first takes ownership of this suspended process so a failed
    /// membership query still follows its original process/Job cleanup path.
    pub fn assert_contained(&self, job: &crate::job::Job) -> Result<()> {
        let mut member = 0;
        ensure!(
            unsafe { IsProcessInJob(self.process.as_raw_handle() as _, job.handle(), &mut member) }
                != 0
                && member != 0,
            "worker Job membership unconfirmed"
        );
        Ok(())
    }
    /// Partial preparation can fail before Job membership has been confirmed.
    /// Terminate only the held process, never a reopened PID, and leave exit
    /// confirmation to the broker's wait on this same owner.
    pub fn terminate(&self) -> Result<()> {
        if unsafe { TerminateProcess(self.process.as_raw_handle() as _, 1) } != 0 {
            return Ok(());
        }
        let cause = std::io::Error::last_os_error();
        if self.code()?.is_some() {
            return Ok(());
        }
        Err(cause.into())
    }
    pub fn resume(&self) -> Result<()> {
        ensure!(
            unsafe { ResumeThread(self.thread.as_raw_handle() as _) } == 1,
            "worker resume failed"
        );
        Ok(())
    }
    pub fn code(&self) -> Result<Option<u32>> {
        let state = unsafe { WaitForSingleObject(self.process.as_raw_handle() as _, 0) };
        if state == WAIT_TIMEOUT {
            return Ok(None);
        }
        ensure!(state == WAIT_OBJECT_0, "worker wait failed");
        let mut code = 0;
        ensure!(
            unsafe { GetExitCodeProcess(self.process.as_raw_handle() as _, &mut code) } != 0,
            "worker exit unavailable"
        );
        Ok(Some(code))
    }
}

/// Cancellation addresses this exact IO thread; a dropped JoinHandle is never closure proof.
pub struct Pump {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<Result<()>>>,
}
impl Pump {
    pub fn start(
        name: &str,
        run: impl FnOnce(Arc<AtomicBool>) -> Result<()> + Send + 'static,
    ) -> Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let original = stop.clone();
        Ok(Self {
            stop,
            handle: Some(
                thread::Builder::new()
                    .name(name.into())
                    .spawn(move || run(original))?,
            ),
        })
    }
    pub fn finish(&mut self, deadline: Instant, cancel: bool) -> Result<()> {
        if cancel {
            self.stop.store(true, Ordering::Release);
        }
        let Some(handle) = self.handle.as_ref() else {
            return Ok(());
        };
        while !handle.is_finished() {
            if cancel {
                unsafe {
                    CancelSynchronousIo(handle.as_raw_handle() as _);
                }
            }
            ensure!(
                Instant::now() < deadline,
                "original IO thread closure unconfirmed"
            );
            thread::sleep(Duration::from_millis(2));
        }
        self.handle
            .take()
            .expect("original thread held")
            .join()
            .map_err(|_| anyhow::anyhow!("original IO thread panicked"))?
    }
}
impl Drop for Pump {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            unsafe {
                CancelSynchronousIo(handle.as_raw_handle() as _);
            }
            // Only finish() supplies proof. On an unrecoverable broker failure the
            // original OS process exit closes these threads; no settled frame is sent.
            if handle.is_finished() {
                let _ = handle.join();
            } else {
                std::mem::forget(handle);
            }
        }
    }
}
