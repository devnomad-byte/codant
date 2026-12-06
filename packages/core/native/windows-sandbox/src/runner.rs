//! Dedicated-account runner. Target creation happens only after the original host commit.
use crate::{
    framed_io::{read_frame, wait_for_complete_frame, write_frame},
    protocol::{Frame, Message, RunnerSetup},
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    fs::File,
    io::{Read, Write},
    os::windows::io::AsRawHandle,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Security::TOKEN_QUERY,
    Storage::FileSystem::{READ_CONTROL, WRITE_DAC},
    System::Threading::OpenProcessToken,
};
type Output = Arc<Mutex<File>>;
pub(crate) const TARGET_INITIALIZATION_FAILURE: &str = "native_target_initialization_failed";

#[derive(Debug)]
pub(crate) struct TargetInitializationFailed;
impl std::fmt::Display for TargetInitializationFailed {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(TARGET_INITIALIZATION_FAILURE)
    }
}
impl std::error::Error for TargetInitializationFailed {}

fn emit(output: &Output, request: &crate::protocol::Launch, message: Message) -> Result<()> {
    write_frame(
        &mut *output
            .lock()
            .map_err(|_| anyhow::anyhow!("control writer poisoned"))?,
        &Frame::new(request, message),
    )
}
fn copy(
    mut input: File,
    output: Output,
    request: crate::protocol::Launch,
    stream: &str,
) -> Result<()> {
    let mut data = [0u8; 16384];
    loop {
        let count = input.read(&mut data)?;
        if count == 0 {
            return Ok(());
        }
        emit(
            &output,
            &request,
            Message::Output {
                stream: stream.to_owned(),
                data: STANDARD.encode(&data[..count]),
            },
        )?;
    }
}
pub fn main() -> Result<()> {
    let args = std::env::args().collect::<Vec<_>>();
    if args.get(1).is_some_and(|value| value == "code-proof") {
        return crate::checker_code_runner::execute(&args);
    }
    ensure!(
        args.len() == 4,
        "runner requires original control/event pipes and broker PID"
    );
    let broker: u32 = args[3].parse()?;
    let (mut pipe, event) = crate::pipe::client(&args[1], &args[2], broker)?;
    wait_for_complete_frame(&pipe, Instant::now() + Duration::from_secs(20))?;
    let setup: RunnerSetup =
        read_frame(&mut pipe)?.ok_or_else(|| anyhow::anyhow!("missing runner setup"))?;
    setup.request.validate()?;
    ensure!(
        crate::security::current_user()? == setup.account_sid,
        "runner account mismatch"
    );
    let output = Arc::new(Mutex::new(event));
    let result = run(&mut pipe, &output, &setup);
    if let Err(cause) = &result {
        let code = if cause.is::<TargetInitializationFailed>() {
            TARGET_INITIALIZATION_FAILURE
        } else {
            cause
                .downcast_ref::<crate::checker_code_proof::ProofFailure>()
                .map_or("native_execution_failed", |failure| failure.code())
        };
        let _ = emit(
            &output,
            &setup.request,
            Message::Failure {
                stage: "runner".into(),
                code: code.into(),
            },
        );
    }
    result
}
fn run(pipe: &mut File, output: &Output, setup: &RunnerSetup) -> Result<()> {
    let request = &setup.request;
    let prepare_deadline = crate::desktop_bootstrap::runner_deadline(setup)?;
    let cap = crate::token::LocalSid::from_string(&setup.capability)?;
    let route = crate::token::LocalSid::from_string(&request.network.route_sid)?;
    let base = crate::security::owned_handle(unsafe {
        crate::token::get_current_token_for_restriction(true)?
    })?;
    crate::security::grant_query(base.as_raw_handle() as _, &setup.host_sid, TOKEN_QUERY)?;
    let mut desktop = crate::desktop_bootstrap::runner(pipe, output, setup, prepare_deadline)?;
    let restricted = unsafe {
        crate::token::create_execution_token(
            base.as_raw_handle() as _,
            &[cap.as_ptr()],
            route.as_ptr(),
        )
    }
    .and_then(crate::security::owned_handle);
    let restricted = if setup.code_domain.is_some() || !setup.input_domains.is_empty() {
        restricted.context(crate::checker_code_proof::ProofFailure::Token)?
    } else {
        restricted?
    };
    if let Some(domain) = &setup.code_domain {
        crate::checker_code_proof::runner(
            pipe,
            output,
            restricted.as_raw_handle() as _,
            domain,
            &request.owner_id,
            &request.execution_id,
            prepare_deadline,
        )?;
    }
    if !setup.input_domains.is_empty() {
        let seal = crate::checker_input_domain::seal(request, &setup.input_domains)?;
        crate::checker_code_proof::runner_inputs(
            pipe,
            output,
            restricted.as_raw_handle() as _,
            &seal,
            &request.owner_id,
            &request.execution_id,
            prepare_deadline,
        )?;
    }
    let job = crate::job::Job::create()?;
    let (target_in, mut input) = crate::process::pipe()?;
    let (stdout, target_out) = crate::process::pipe()?;
    let (stderr, target_err) = crate::process::pipe()?;
    emit(output, request, Message::Prepared)?;
    let commit: Frame =
        read_frame(&mut *pipe)?.ok_or_else(|| anyhow::anyhow!("host withdrew before commit"))?;
    commit.matches(request)?;
    if matches!(commit.message, Message::Stop) {
        desktop.close()?;
        emit(output, request, Message::InputComplete)?;
        return emit(
            output,
            request,
            Message::TreeSettled {
                code: 1,
                active: 0,
                stopped: true,
            },
        );
    }
    ensure!(
        matches!(commit.message, Message::Commit),
        "expected host commit"
    );
    let target = (|| -> Result<_> {
        let target = crate::process::target(
            restricted.as_raw_handle() as _,
            request,
            desktop.text(),
            &job,
            &target_in,
            &target_out,
            &target_err,
        )?;
        drop(target_in);
        drop(target_out);
        drop(target_err);
        crate::security::grant_query(target.process.as_raw_handle() as _, &setup.host_sid, 0x1000)?;
        {
            // Ingress inspects the actual primary token, not the input token used at creation.
            let mut token = 0;
            ensure!(
                unsafe {
                    OpenProcessToken(
                        target.process.as_raw_handle() as _,
                        TOKEN_QUERY | READ_CONTROL | WRITE_DAC,
                        &mut token,
                    )
                } != 0,
                "open target primary token failed: {}",
                std::io::Error::last_os_error()
            );
            let token = crate::security::owned_handle(token)?;
            crate::security::grant_query(token.as_raw_handle() as _, &setup.host_sid, TOKEN_QUERY)?;
        }
        target.resume()?;
        Ok(target)
    })()
    .context(TargetInitializationFailed)?;
    emit(output, request, Message::Spawned { pid: target.pid })?;
    let out = Arc::clone(output);
    let original = request.clone();
    let left = thread::spawn(move || copy(stdout, out, original, "stdout"));
    let out = Arc::clone(output);
    let original = request.clone();
    let right = thread::spawn(move || copy(stderr, out, original, "stderr"));
    let out = Arc::clone(output);
    let original = request.clone();
    let incoming = thread::spawn(move || -> Result<()> {
        if let Some(text) = &original.stdin {
            input.write_all(text.as_bytes())?;
            input.flush()?
        }
        drop(input);
        emit(&out, &original, Message::InputComplete)
    });
    let mut stopped = false;
    let code = loop {
        if let Some(code) = target.code()? {
            break code;
        }
        match wait_for_complete_frame(pipe, Instant::now() + Duration::from_millis(5)) {
            Ok(()) => {
                let control: Frame = read_frame(&mut *pipe)?
                    .ok_or_else(|| anyhow::anyhow!("host channel closed"))?;
                control.matches(request)?;
                ensure!(
                    matches!(control.message, Message::Stop),
                    "invalid post-commit message"
                );
                stopped = true;
                job.terminate()?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => {
                stopped = true;
                job.terminate()?;
            }
        }
    };
    emit(output, request, Message::TargetExit { code })?;
    // A shell exit is not completion: terminate any remaining descendants and prove zero.
    job.settle()?;
    for task in [left, right, incoming] {
        task.join()
            .map_err(|_| anyhow::anyhow!("target IO owner panicked"))??;
    }
    ensure!(job.active()? == 0, "target tree is still active");
    drop(target);
    drop(job);
    drop(restricted);
    drop(base);
    desktop.close()?;
    emit(
        output,
        request,
        Message::TreeSettled {
            code,
            active: 0,
            stopped,
        },
    )
}
