#![cfg(windows)]
use anyhow::{Result, ensure};
use codant_windows_sandbox::{
    desktop_bootstrap::{COMMITTED, READY, STOPPED},
    native_control::NativeControl,
    process::pipe,
    protocol::{Frame, Launch, Message, NetworkIdentity},
};
use std::{
    fs::File,
    io::{Read, Write},
    os::windows::io::AsRawHandle,
    ptr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{ERROR_BROKEN_PIPE, ERROR_NO_DATA},
    System::Pipes::PeekNamedPipe,
};

fn request() -> Launch {
    let root = std::env::temp_dir();
    Launch {
        owner_id: "owner-12345678".into(),
        execution_id: "execution-12345678".into(),
        identity: None,
        data_directory: root.clone(),
        workspace_root: root.clone(),
        temp_dir: root.clone(),
        cwd: root,
        mode: "read-only".into(),
        command: vec!["unused-protocol-fixture".into()],
        shell_command: None,
        environment: Default::default(),
        stdin: None,
        read_only_roots: vec![],
        writable_roots: vec![],
        missing_read_only_roots: vec![],
        network: NetworkIdentity {
            owner_id: "owner-12345678".into(),
            policy_id: "policy-12345678".into(),
            mode: "off".into(),
            proxy_port: 0,
            route_sid: "unused".into(),
        },
    }
}
fn send(pipe: &mut File, request: &Launch, message: Message) -> Result<()> {
    let payload = serde_json::to_vec(&Frame::new(request, message))?;
    pipe.write_all(&(payload.len() as u32).to_le_bytes())?;
    pipe.write_all(&payload)?;
    pipe.flush()?;
    Ok(())
}
fn receive(pipe: &mut File) -> Result<Frame> {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let (mut header, mut read, mut available) = ([0u8; 4], 0, 0);
        ensure!(
            unsafe {
                PeekNamedPipe(
                    pipe.as_raw_handle() as _,
                    header.as_mut_ptr().cast(),
                    4,
                    &mut read,
                    &mut available,
                    ptr::null_mut(),
                )
            } != 0,
            "fixture output closed before frame"
        );
        if read == 4 {
            let size = u32::from_le_bytes(header) as usize;
            ensure!(size <= 1024 * 1024, "oversized fixture frame");
            if available as usize >= size + 4 {
                pipe.read_exact(&mut header)?;
                let mut payload = vec![0; size];
                pipe.read_exact(&mut payload)?;
                return Ok(serde_json::from_slice(&payload)?);
            }
        }
        ensure!(
            Instant::now() < deadline,
            "fixture frame did not arrive while apply was held"
        );
        thread::sleep(Duration::from_millis(1));
    }
}
fn assert_eof(pipe: &File) {
    assert_eq!(
        unsafe {
            PeekNamedPipe(
                pipe.as_raw_handle() as _,
                ptr::null_mut(),
                0,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
            )
        },
        0
    );
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(ERROR_BROKEN_PIPE as i32)
    );
}
fn assert_host_closed(pipe: &mut File) {
    let error = pipe.write(&[0]).unwrap_err();
    assert!(
        matches!(error.raw_os_error(), Some(code) if code == ERROR_BROKEN_PIPE as i32 || code == ERROR_NO_DATA as i32),
        "host write pipe remained available: {error}"
    );
}

#[test]
fn one_original_commit_and_all_original_threads_close() -> Result<()> {
    let request = request();
    let (input, mut host) = pipe()?;
    let (mut events, output) = pipe()?;
    let gate = Arc::new(AtomicU8::new(READY));
    let (started, wait_started) = mpsc::channel();
    let terminated = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&terminated);
    let mut control = NativeControl::start(
        input,
        Arc::new(Mutex::new(output)),
        request.clone(),
        Arc::clone(&gate),
        move || {
            started.send(())?;
            Ok(())
        },
        move || {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        },
    )?;
    send(&mut host, &request, Message::Commit)?;
    wait_started.recv_timeout(Duration::from_secs(3))?;
    control.join_commit()?;
    let frame = receive(&mut events)?;
    frame.matches(&request)?;
    assert!(matches!(frame.message, Message::Commit));
    assert_eq!(gate.load(Ordering::SeqCst), COMMITTED);
    control.finish(Ok(()))?;
    assert_eq!(terminated.load(Ordering::SeqCst), 0);
    assert_eof(&events);
    assert_host_closed(&mut host);
    Ok(())
}

#[test]
fn stop_eof_and_busy_writer_revoke_while_original_apply_is_held() -> Result<()> {
    for mode in ["stop", "eof", "busy"] {
        let request = request();
        let (input, host) = pipe()?;
        let mut host = Some(host);
        let (mut events, output) = pipe()?;
        let output = Arc::new(Mutex::new(output));
        let gate = Arc::new(AtomicU8::new(READY));
        let (started, wait_started) = mpsc::channel();
        let (release, held) = mpsc::channel();
        let (terminated, wait_terminated) = mpsc::channel();
        let mut control = NativeControl::start(
            input,
            Arc::clone(&output),
            request.clone(),
            Arc::clone(&gate),
            move || {
                started.send(())?;
                held.recv()?;
                Ok(())
            },
            move || {
                terminated.send(())?;
                Ok(())
            },
        )?;
        send(host.as_mut().unwrap(), &request, Message::Commit)?;
        wait_started.recv_timeout(Duration::from_secs(3))?;
        if mode == "eof" {
            drop(host.take());
            wait_terminated.recv_timeout(Duration::from_secs(3))?;
        } else if mode == "busy" {
            let locked = output.lock().unwrap();
            send(host.as_mut().unwrap(), &request, Message::Stop)?;
            // Job termination must happen before the blocked writer lock is released.
            wait_terminated.recv_timeout(Duration::from_secs(3))?;
            drop(locked);
        } else {
            send(host.as_mut().unwrap(), &request, Message::Stop)?;
            assert!(matches!(receive(&mut events)?.message, Message::Stop));
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while gate.load(Ordering::SeqCst) != STOPPED {
            ensure!(Instant::now() < deadline, "original gate was not revoked");
            thread::sleep(Duration::from_millis(1));
        }
        release.send(())?;
        control.join_commit()?;
        control.finish(Ok(()))?;
        drop(output);
        // No late Commit remains after the original apply and reader have actually joined.
        assert_eof(&events);
    }
    Ok(())
}

#[test]
fn main_failure_before_commit_closes_actual_sender_without_host_eof() -> Result<()> {
    let request = request();
    let (input, mut host) = pipe()?;
    let (events, output) = pipe()?;
    let gate = Arc::new(AtomicU8::new(READY));
    let calls = Arc::new(AtomicUsize::new(0));
    let applied = Arc::clone(&calls);
    let terminated = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&terminated);
    let control = NativeControl::start(
        input,
        Arc::new(Mutex::new(output)),
        request,
        Arc::clone(&gate),
        move || {
            applied.fetch_add(1, Ordering::SeqCst);
            Ok(())
        },
        move || {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        },
    )?;
    // Keep the host open with only part of a frame: shutdown must not wait for read_exact.
    host.write_all(&[4, 0])?;
    let error = control
        .finish(Err(anyhow::anyhow!("original preparation rejected")))
        .unwrap_err();
    assert!(
        error
            .chain()
            .any(|cause| cause.to_string().contains("original preparation rejected"))
    );
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(terminated.load(Ordering::SeqCst) >= 1);
    assert_eq!(gate.load(Ordering::SeqCst), STOPPED);
    assert_host_closed(&mut host);
    assert_eof(&events);
    Ok(())
}
