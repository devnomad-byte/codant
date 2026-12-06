//! Native process creation adapted from Codex process.rs and elevated runner_client.rs.
use anyhow::{Result, ensure};
use std::{
    collections::BTreeMap,
    fs::File,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    path::Path,
};
use windows_sys::Win32::{
    Foundation::*,
    Security::SECURITY_ATTRIBUTES,
    System::{Pipes::CreatePipe, Threading::*},
};
pub struct Process {
    pub process: OwnedHandle,
    pub thread: OwnedHandle,
    pub pid: u32,
}
impl Process {
    pub fn resume(&self) -> Result<()> {
        ensure!(
            unsafe { ResumeThread(self.thread.as_raw_handle() as _) } != u32::MAX,
            "native resume failed"
        );
        Ok(())
    }
    pub fn code(&self) -> Result<Option<u32>> {
        let state = unsafe { WaitForSingleObject(self.process.as_raw_handle() as _, 0) };
        if state == WAIT_TIMEOUT {
            return Ok(None);
        }
        ensure!(state == WAIT_OBJECT_0, "query process wait failed");
        let mut code = 0;
        ensure!(
            unsafe { GetExitCodeProcess(self.process.as_raw_handle() as _, &mut code) } != 0,
            "query process failed"
        );
        Ok(Some(code))
    }
}
fn owned(info: PROCESS_INFORMATION) -> Result<Process> {
    Ok(Process {
        process: crate::security::owned_handle(info.hProcess)?,
        thread: crate::security::owned_handle(info.hThread)?,
        pid: info.dwProcessId,
    })
}
pub fn environment(values: &BTreeMap<String, String>) -> Vec<u16> {
    let mut items = values.iter().collect::<Vec<_>>();
    items.sort_by_key(|(k, _)| k.to_uppercase());
    let mut result = Vec::new();
    for (key, value) in items {
        result.extend(crate::to_wide(format!("{key}={value}")))
    }
    result.push(0);
    if result.len() == 1 {
        result.push(0)
    }
    result
}
pub fn logon(
    registered: &mut Option<Process>,
    account: &crate::identity::Account,
    executable: &Path,
    args: &[String],
    desktop: &str,
    host: &str,
    job: &crate::job::Job,
) -> Result<()> {
    ensure!(registered.is_none(), "runner already registered");
    let password = crate::identity::password(account)?;
    let user = crate::to_wide(&account.name);
    let domain = crate::to_wide(".");
    let mut secret = crate::to_wide(&password);
    let app = crate::to_wide(executable);
    let mut argv = vec![executable.to_string_lossy().into_owned()];
    argv.extend_from_slice(args);
    let mut command = crate::to_wide(crate::winutil::argv_to_command_line(&argv));
    let mut desktop = crate::to_wide(desktop);
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of_val(&startup) as u32;
    startup.lpDesktop = desktop.as_mut_ptr();
    let runner_cwd = crate::to_wide(
        executable
            .parent()
            .ok_or_else(|| anyhow::anyhow!("runner directory missing"))?,
    );
    let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        CreateProcessWithLogonW(
            user.as_ptr(),
            domain.as_ptr(),
            secret.as_ptr(),
            0,
            app.as_ptr(),
            command.as_mut_ptr(),
            CREATE_SUSPENDED | CREATE_NO_WINDOW,
            std::ptr::null(),
            runner_cwd.as_ptr(),
            &startup,
            &mut info,
        )
    };
    secret.fill(0);
    ensure!(ok != 0, "dedicated runner logon failed");
    // Successful CreateProcessWithLogonW transfers both valid handles immediately.
    *registered = Some(Process {
        process: unsafe { OwnedHandle::from_raw_handle(info.hProcess as _) },
        thread: unsafe { OwnedHandle::from_raw_handle(info.hThread as _) },
        pid: info.dwProcessId,
    });
    let process = registered.as_ref().expect("registered suspended runner");
    if unsafe {
        windows_sys::Win32::System::JobObjects::AssignProcessToJobObject(
            job.handle(),
            process.process.as_raw_handle() as _,
        )
    } == 0
    {
        anyhow::bail!("runner containment failed")
    }
    // No target has run. The unrestricted runner cannot be opened by its account's
    // later restricted descendants for injection or token duplication.
    crate::security::protect(
        process.process.as_raw_handle() as _,
        windows_sys::Win32::Security::Authorization::SE_KERNEL_OBJECT,
        host,
        "",
        false,
    )?;
    crate::security::protect(
        process.thread.as_raw_handle() as _,
        windows_sys::Win32::Security::Authorization::SE_KERNEL_OBJECT,
        host,
        "",
        false,
    )?;
    process.resume()?;
    Ok(())
}
pub fn pipe() -> Result<(File, File)> {
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: std::ptr::null_mut(),
        bInheritHandle: 1,
    };
    let mut read = 0;
    let mut write = 0;
    ensure!(
        unsafe { CreatePipe(&mut read, &mut write, &attributes, 65536) } != 0,
        "target pipe failed"
    );
    Ok((unsafe { File::from_raw_handle(read as _) }, unsafe {
        File::from_raw_handle(write as _)
    }))
}
pub fn target(
    token: isize,
    request: &crate::protocol::Launch,
    desktop: &str,
    job: &crate::job::Job,
    input: &File,
    out: &File,
    err: &File,
) -> Result<Process> {
    let mut attributes = crate::proc_thread_attr::ProcThreadAttributeList::new(2)?;
    attributes.set_job(job.handle())?;
    let handles = vec![
        input.as_raw_handle() as _,
        out.as_raw_handle() as _,
        err.as_raw_handle() as _,
    ];
    attributes.set_handle_list(handles)?;
    let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    startup.StartupInfo.cb = std::mem::size_of_val(&startup) as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = input.as_raw_handle() as _;
    startup.StartupInfo.hStdOutput = out.as_raw_handle() as _;
    startup.StartupInfo.hStdError = err.as_raw_handle() as _;
    let mut desktop = crate::to_wide(desktop);
    startup.StartupInfo.lpDesktop = desktop.as_mut_ptr();
    startup.lpAttributeList = attributes.as_mut_ptr();
    let application = resolve_program(&request.command[0], request)?;
    let source = match &request.shell_command {
        Some(raw) => format!("\"{}\" /d /s /c {}", application.display(), raw),
        None => crate::winutil::argv_to_command_line(&request.command),
    };
    let app = crate::to_wide(&application);
    let mut command = crate::to_wide(source);
    let env = environment(&request.environment);
    let cwd = crate::to_wide(&request.cwd);
    let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    ensure!(
        unsafe {
            CreateProcessAsUserW(
                token,
                app.as_ptr(),
                command.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
                CREATE_UNICODE_ENVIRONMENT
                    | EXTENDED_STARTUPINFO_PRESENT
                    | CREATE_NO_WINDOW
                    | CREATE_SUSPENDED,
                env.as_ptr().cast(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut info,
            )
        } != 0,
        "restricted target creation failed"
    );
    owned(info)
}

fn resolve_program(program: &str, request: &crate::protocol::Launch) -> Result<std::path::PathBuf> {
    let value = Path::new(program);
    let bases = if value.is_absolute() {
        vec![value.to_owned()]
    } else if value.components().count() > 1 {
        vec![request.cwd.join(value)]
    } else {
        let path = request
            .environment
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
            .map(|(_, v)| v.as_str())
            .unwrap_or("");
        std::env::split_paths(path)
            .filter(|p| p.is_absolute())
            .take(128)
            .map(|p| p.join(value))
            .collect()
    };
    for base in bases {
        for candidate in [
            base.clone(),
            base.with_extension("exe"),
            base.with_extension("com"),
        ] {
            if candidate.is_file() {
                return Ok(dunce::canonicalize(candidate)?);
            }
        }
    }
    anyhow::bail!("target executable not found in original environment")
}
