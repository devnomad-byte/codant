//! Independent control/event pipes, ACL-restricted and bound to the original peer PID.
use anyhow::{Result, ensure};
use rand::RngCore;
use std::{
    fs::File,
    os::windows::io::{AsRawHandle, FromRawHandle},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*, Security::SECURITY_ATTRIBUTES, Storage::FileSystem::*, System::Pipes::*,
};

const PREFIX: &str = r"\\.\pipe\codant-sandbox-";
// CreateFileW also requests attribute reads, so the account ACL must include them.
const CONTROL_ACCESS: u32 = FILE_READ_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
// GENERIC_WRITE also grants FILE_CREATE_PIPE_INSTANCE; the runner only sends bytes.
const EVENT_ACCESS: u32 = FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE;

pub struct Server {
    pub control_name: String,
    pub event_name: String,
    pub control: Option<File>,
    pub event: Option<File>,
}

impl Server {
    pub fn create(host: &str, account: &str) -> Result<Self> {
        let mut registered = None;
        Self::create_registered(&mut registered, host, account)?;
        Ok(registered.expect("registered pipe server"))
    }
    pub(crate) fn create_registered(
        registered: &mut Option<Self>,
        host: &str,
        account: &str,
    ) -> Result<()> {
        ensure!(registered.is_none(), "pipe server already registered");
        let mut random = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut random);
        let base = format!("{PREFIX}{:032x}", u128::from_le_bytes(random));
        let control_name = format!("{base}-control");
        let event_name = format!("{base}-event");
        // Separate file objects are essential: synchronous I/O on a duplicated
        // duplex handle is serialized, so a pending read can block Commit/Stop.
        *registered = Some(Self {
            control_name,
            event_name,
            control: None,
            event: None,
        });
        let server = registered.as_mut().expect("registered pipe server");
        server.control = Some(create(&server.control_name, host, account, CONTROL_ACCESS)?);
        server.event = Some(create(&server.event_name, host, account, EVENT_ACCESS)?);
        Ok(())
    }

    pub fn connect(&self, pid: u32, end: Instant) -> Result<()> {
        for pipe in [self.control.as_ref(), self.event.as_ref()] {
            let pipe = pipe.ok_or_else(|| anyhow::anyhow!("original server pipe missing"))?;
            loop {
                ensure!(Instant::now() < end, "runner did not connect");
                let ok =
                    unsafe { ConnectNamedPipe(pipe.as_raw_handle() as _, std::ptr::null_mut()) };
                let error = unsafe { GetLastError() };
                if ok != 0 || error == ERROR_PIPE_CONNECTED {
                    break;
                }
                ensure!(error == ERROR_PIPE_LISTENING, "runner did not connect");
                std::thread::sleep(Duration::from_millis(5));
            }
            let mut actual = 0;
            ensure!(
                unsafe { GetNamedPipeClientProcessId(pipe.as_raw_handle() as _, &mut actual) } != 0
                    && actual == pid,
                "runner pipe PID mismatch"
            );
            let mode = PIPE_READMODE_BYTE | PIPE_WAIT;
            ensure!(
                unsafe {
                    SetNamedPipeHandleState(
                        pipe.as_raw_handle() as _,
                        &mode,
                        std::ptr::null(),
                        std::ptr::null(),
                    )
                } != 0,
                "runner pipe mode failed"
            );
        }
        Ok(())
    }
}

fn create(name: &str, host: &str, account: &str, client_access: u32) -> Result<File> {
    let sd = crate::security::descriptor(&format!(
        "D:P(A;;GA;;;SY)(A;;GA;;;{host})(A;;0x{client_access:08x};;;{account})"
    ))?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    };
    // The trusted server needs FILE_WRITE_ATTRIBUTES to switch NOWAIT to WAIT
    // after the bounded connect. Client ACLs and opens remain one-directional.
    let raw = unsafe {
        CreateNamedPipeW(
            crate::to_wide(name).as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            65536,
            65536,
            20000,
            &attributes,
        )
    };
    ensure!(raw != INVALID_HANDLE_VALUE, "create runner pipe failed");
    Ok(unsafe { File::from_raw_handle(raw as _) })
}

pub fn client(control_name: &str, event_name: &str, broker: u32) -> Result<(File, File)> {
    let base = control_name
        .strip_suffix("-control")
        .ok_or_else(|| anyhow::anyhow!("invalid runner control name"))?;
    let nonce = base
        .strip_prefix(PREFIX)
        .ok_or_else(|| anyhow::anyhow!("invalid runner control name"))?;
    ensure!(
        nonce.len() == 32
            && nonce.bytes().all(|byte| byte.is_ascii_hexdigit())
            && event_name == format!("{base}-event")
            && broker != 0,
        "invalid runner pipe pair"
    );
    let control = open(control_name, CONTROL_ACCESS)?;
    let event = open(event_name, EVENT_ACCESS)?;
    for pipe in [&control, &event] {
        let mut actual = 0;
        ensure!(
            unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle() as _, &mut actual) } != 0
                && actual == broker,
            "control server PID mismatch"
        );
    }
    Ok((control, event))
}

fn open(name: &str, access: u32) -> Result<File> {
    let raw = unsafe {
        CreateFileW(
            crate::to_wide(name).as_ptr(),
            access,
            0,
            std::ptr::null(),
            OPEN_EXISTING,
            0,
            0,
        )
    };
    ensure!(raw != INVALID_HANDLE_VALUE, "open runner pipe failed");
    Ok(unsafe { File::from_raw_handle(raw as _) })
}
