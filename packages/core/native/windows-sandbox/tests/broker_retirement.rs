#![cfg(windows)]
use anyhow::{Context, Result, ensure};
use codant_windows_sandbox::{
    acl,
    acl_transition::AclSnapshot,
    broker_retirement::{BrokerRetirement, Retirement},
    desktop_bootstrap::{READY, STOPPED},
    job::Job,
    native_control::NativeControl,
    policy::Policy,
    proc_thread_attr::ProcThreadAttributeList,
    process::{self, Process},
    protocol::{Frame, Launch, Message, NetworkIdentity},
    security, to_wide,
    token::LocalSid,
    winutil::argv_to_command_line,
};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::Write,
    mem::ManuallyDrop,
    os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Storage::FileSystem::FILE_ALL_ACCESS,
    System::Threading::*,
};

fn first_close(handle: OwnedHandle) -> Result<()> {
    let original = ManuallyDrop::new(handle);
    ensure!(
        unsafe { CloseHandle(original.as_raw_handle() as _) } != 0,
        "fixture original first close failed: {}",
        std::io::Error::last_os_error()
    );
    Ok(())
}
fn close_file(file: File) -> Result<()> {
    first_close(file.into())
}
fn snapshot(path: &Path) -> Result<AclSnapshot> {
    let file = File::open(path)?;
    let result = AclSnapshot::read(file.as_handle(), &|| Ok(()));
    let closed = close_file(file);
    result.and_then(|value| {
        closed?;
        Ok(value)
    })
}
fn fixture() -> Result<(Launch, PathBuf, String, String)> {
    let temp = std::env::temp_dir();
    ensure!(
        temp.is_absolute() && temp.starts_with(Path::new("D:/")),
        "fixture must stay on D:"
    );
    let root = temp.join(format!(
        "codant-retirement-{}-{:032x}",
        std::process::id(),
        rand::random::<u128>()
    ));
    fs::create_dir(&root)?;
    let host_text = security::current_user()?;
    let host = LocalSid::from_string(&host_text)?;
    security::verify_owner(&root, &host_text)?;
    // Only this new, empty, current-user-owned fixture root gets owner FullControl.
    unsafe {
        acl::ensure_allow_mask_aces_with_inheritance(&root, &[host.as_ptr()], FILE_ALL_ACCESS, 3)?;
    }
    let data = root.join("data");
    let workspace = root.join("workspace");
    let private_temp = data.join("sandbox/runtime/owner-12345678/execution-12345678");
    for path in [
        &workspace,
        &private_temp,
        &data.join("sandbox/secrets"),
        &data.join("sandbox/state"),
    ] {
        fs::create_dir_all(path)?;
    }
    let input = root.join("input.txt");
    let mut writer = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&input)?;
    let written = writer
        .write_all(b"original retirement input\n")
        .and_then(|()| writer.sync_all());
    close_file(writer)?;
    written?;
    let full = OpenOptions::new().read(true).write(true).open(&input)?;
    close_file(full)?;
    let account = Policy::capture()?.capability;
    let group = Policy::capture()?.capability;
    ensure!(account != group, "fixture unused SIDs must differ");
    let mut environment = BTreeMap::new();
    for key in ["SystemRoot", "WINDIR"] {
        environment.insert(
            key.into(),
            std::env::var(key).context("missing Windows runtime root")?,
        );
    }
    environment.insert("TEMP".into(), private_temp.to_string_lossy().into_owned());
    environment.insert("TMP".into(), private_temp.to_string_lossy().into_owned());
    Ok((
        Launch {
            owner_id: "owner-12345678".into(),
            execution_id: "execution-12345678".into(),
            identity: None,
            data_directory: dunce::canonicalize(data)?,
            workspace_root: dunce::canonicalize(&workspace)?,
            temp_dir: dunce::canonicalize(private_temp)?,
            cwd: dunce::canonicalize(workspace)?,
            mode: "read-only".into(),
            // This fixture child consumes RAM input and lives at most 30s after resume.
            // It performs no filesystem, network, model, shell or tool operation.
            command: vec![
                "D:/nodejs/node.exe".into(),
                "-e".into(),
                "process.stdin.resume();setTimeout(()=>{process.exit(0)},30000)".into(),
            ],
            shell_command: None,
            environment,
            stdin: None,
            read_only_roots: vec![dunce::canonicalize(&input)?],
            writable_roots: vec![],
            missing_read_only_roots: vec![],
            network: NetworkIdentity {
                owner_id: "owner-12345678".into(),
                policy_id: "policy-12345678".into(),
                mode: "off".into(),
                proxy_port: 0,
                route_sid: "unused".into(),
            },
        },
        input,
        account,
        group,
    ))
}

fn spawn_original(
    owner: &mut BrokerRetirement,
    request: &Launch,
    contained: bool,
    guardian: &mut Option<OwnedHandle>,
) -> Result<()> {
    let (child_input, host_output) = process::pipe()?;
    owner.outgoing = Some(Arc::new(Mutex::new(host_output)));
    let (host_input, child_output) = process::pipe()?;
    owner.incoming = Some(host_input);
    let created = (|| -> Result<()> {
        let mut attributes = ProcThreadAttributeList::new(if contained { 2 } else { 1 })?;
        attributes.set_handle_list(vec![
            child_input.as_raw_handle() as _,
            child_output.as_raw_handle() as _,
        ])?;
        if contained {
            attributes.set_job(owner.job.as_ref().context("original Job missing")?.handle())?;
        }
        let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
        startup.StartupInfo.cb = std::mem::size_of_val(&startup) as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = child_input.as_raw_handle() as _;
        startup.StartupInfo.hStdOutput = child_output.as_raw_handle() as _;
        startup.StartupInfo.hStdError = child_output.as_raw_handle() as _;
        startup.lpAttributeList = attributes.as_mut_ptr();
        let application = to_wide(&request.command[0]);
        let mut command = to_wide(argv_to_command_line(&request.command));
        let environment = process::environment(&request.environment);
        let cwd = to_wide(&request.cwd);
        let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        ensure!(
            unsafe {
                CreateProcessW(
                    application.as_ptr(),
                    command.as_mut_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    1,
                    CREATE_SUSPENDED
                        | CREATE_NO_WINDOW
                        | CREATE_UNICODE_ENVIRONMENT
                        | EXTENDED_STARTUPINFO_PRESENT,
                    environment.as_ptr().cast(),
                    cwd.as_ptr(),
                    &startup.StartupInfo,
                    &mut info,
                )
            } != 0,
            "fixture CreateProcessW failed: {}",
            std::io::Error::last_os_error()
        );
        // Register BOTH successful original handles before another fallible call.
        owner.runner = Some(Process {
            process: unsafe { OwnedHandle::from_raw_handle(info.hProcess as _) },
            thread: unsafe { OwnedHandle::from_raw_handle(info.hThread as _) },
            pid: info.dwProcessId,
        });
        let mut duplicate = 0;
        ensure!(
            unsafe {
                DuplicateHandle(
                    GetCurrentProcess(),
                    info.hProcess,
                    GetCurrentProcess(),
                    &mut duplicate,
                    0,
                    0,
                    DUPLICATE_SAME_ACCESS,
                )
            } != 0,
            "fixture guardian duplication failed"
        );
        *guardian = Some(unsafe { OwnedHandle::from_raw_handle(duplicate as _) });
        if contained {
            owner
                .runner
                .as_ref()
                .context("registered runner missing")?
                .resume()?;
        }
        // The second case deliberately leaves the original unassigned child suspended.
        Ok(())
    })();
    let child_closed = [close_file(child_input), close_file(child_output)];
    created?;
    for result in child_closed {
        result?;
    }
    Ok(())
}

fn close_guardian(guardian: Option<OwnedHandle>) -> Result<()> {
    let Some(guardian) = guardian else {
        return Ok(());
    };
    let cleanup = (|| -> Result<()> {
        let state = unsafe { WaitForSingleObject(guardian.as_raw_handle() as _, 0) };
        if state == WAIT_TIMEOUT {
            // Only this exact fixture child's duplicate handle, never a PID reopen.
            ensure!(
                unsafe { TerminateProcess(guardian.as_raw_handle() as _, 1) } != 0,
                "fixture own-child emergency termination failed"
            );
            ensure!(
                unsafe { WaitForSingleObject(guardian.as_raw_handle() as _, 3000) }
                    == WAIT_OBJECT_0,
                "fixture own-child emergency wait unconfirmed"
            );
        } else {
            ensure!(state == WAIT_OBJECT_0, "fixture guardian wait failed");
        }
        Ok(())
    })();
    let closed = first_close(guardian);
    cleanup.and(closed)
}

fn scenario(contained: bool) -> Result<()> {
    let (request, input, account, group) = fixture()?;
    let mut owner = BrokerRetirement::new();
    owner.policy = Some(Arc::new(Mutex::new(Policy::capture()?)));
    let policy = Arc::clone(owner.policy.as_ref().context("original Policy missing")?);
    let cap = LocalSid::from_string(
        &policy
            .lock()
            .map_err(|_| anyhow::anyhow!("fixture policy poisoned"))?
            .capability,
    )?;
    snapshot(&input)?.ensure_cap_absent(&cap)?;
    let mut guardian = None;
    let mut host_control: Option<File> = None;
    let mut retired = false;
    let mut product_closed = false;
    let outcome = (|| -> Result<()> {
        policy
            .lock()
            .map_err(|_| anyhow::anyhow!("fixture policy poisoned"))?
            .prepare_read_only(
                &request,
                &account,
                &group,
                Instant::now() + Duration::from_secs(20),
                &|| Ok(()),
            )?;
        owner.job = Some(Arc::new(Job::create()?));
        spawn_original(&mut owner, &request, contained, &mut guardian)?;
        if contained {
            let (control_input, control_writer) = process::pipe()?;
            host_control = Some(control_writer);
            let gate = Arc::new(AtomicU8::new(READY));
            let apply_gate = Arc::clone(&gate);
            let apply_policy = Arc::clone(&policy);
            let apply_request = request.clone();
            let terminate = Arc::clone(owner.job.as_ref().context("original Job missing")?);
            let output = Arc::clone(owner.outgoing.as_ref().context("original pipe missing")?);
            let (applied, receiver) = mpsc::sync_channel(1);
            NativeControl::start_registered(
                &mut owner.control,
                control_input,
                output,
                request.clone(),
                gate,
                move || {
                    apply_policy
                        .lock()
                        .map_err(|_| anyhow::anyhow!("fixture policy poisoned"))?
                        .apply(&apply_request, &account, &group, &|| {
                            ensure!(
                                apply_gate.load(Ordering::SeqCst) != STOPPED,
                                "original Commit revoked"
                            );
                            Ok(())
                        })?;
                    applied.send(()).context("fixture apply observer closed")?;
                    Ok(())
                },
                move || terminate.terminate(),
            )?;
            let frame = serde_json::to_vec(&Frame::new(&request, Message::Commit))?;
            let writer = host_control
                .as_mut()
                .context("fixture control writer missing")?;
            writer.write_all(&(frame.len() as u32).to_le_bytes())?;
            writer.write_all(&frame)?;
            receiver
                .recv_timeout(Duration::from_secs(3))
                .context("actual original Commit did not apply")?;
            ensure!(
                snapshot(&input)?.ensure_cap_absent(&cap).is_err(),
                "actual Policy did not install cap"
            );
        }
        ensure!(
            OpenOptions::new().write(true).open(&input).is_err(),
            "original input lease not held"
        );
        retired = true;
        match owner.retire(Err(anyhow::anyhow!("fixture original body failure"))) {
            Retirement::Failed(error) => {
                product_closed = true;
                ensure!(
                    format!("{error:#}").contains("fixture original body failure"),
                    "original business cause lost: {error:#}"
                );
            }
            Retirement::Succeeded => anyhow::bail!("failed execution became success"),
            Retirement::Retained => anyhow::bail!("original failure retirement unconfirmed"),
        }
        ensure!(
            owner.runner.is_none()
                && owner.job.is_none()
                && owner.control.is_none()
                && owner.incoming.is_none()
                && owner.outgoing.is_none(),
            "original owner did not retire resources"
        );
        ensure!(
            unsafe {
                WaitForSingleObject(
                    guardian
                        .as_ref()
                        .context("guardian missing")?
                        .as_raw_handle() as _,
                    0,
                )
            } == WAIT_OBJECT_0,
            "original runner was not observed exited"
        );
        snapshot(&input)?.ensure_cap_absent(&cap)?;
        let writer = OpenOptions::new()
            .write(true)
            .open(&input)
            .context("original Policy lease was not first-closed")?;
        close_file(writer)?;
        ensure!(
            fs::read(&input)? == b"original retirement input\n",
            "fixture original input changed"
        );
        Ok(())
    })();
    if !retired {
        // Cleanup the same registered resources on setup/assertion failure as well.
        if matches!(
            owner.retire(Err(anyhow::anyhow!("fixture aborted before retirement"))),
            Retirement::Retained
        ) {
            eprintln!("fixture original abort retirement unconfirmed");
        }
    }
    let guardian_closed = close_guardian(guardian);
    let writer_closed = host_control.map(close_file).unwrap_or(Ok(()));
    // Failure-only fixture cleanup is separate from (and cannot certify) product retirement.
    let end = Instant::now() + Duration::from_secs(3);
    let control_closed = owner
        .control
        .as_mut()
        .map(|control| control.retire_until(end).map(|_| ()))
        .unwrap_or(Ok(()));
    let policy_closed = if !product_closed {
        policy
            .try_lock()
            .map_err(|_| anyhow::anyhow!("fixture Policy still owned by worker"))
            .and_then(|mut policy| policy.close_until(end))
    } else {
        Ok(())
    };
    let cleanup = [
        guardian_closed,
        writer_closed,
        control_closed,
        policy_closed,
    ]
    .into_iter()
    .filter_map(Result::err)
    .map(|error| format!("{error:#}"))
    .collect::<Vec<_>>();
    match outcome {
        Err(error) => Err(error.context(format!("fixture cleanup errors: {cleanup:?}"))),
        Ok(()) => {
            ensure!(cleanup.is_empty(), "fixture cleanup errors: {cleanup:?}");
            Ok(())
        }
    }
}

#[test]
fn original_failure_retires_contained_and_unassigned_runner() -> Result<()> {
    scenario(true).context("actual contained runner and original Commit worker")?;
    scenario(false).context("actual unassigned suspended runner")
}
