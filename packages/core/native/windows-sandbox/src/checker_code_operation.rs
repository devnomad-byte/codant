//! Per-Hunt fixed-code owner. An issued lease survives every non-close control failure.
use crate::{
    broker_retirement::{BrokerRetirement, Retirement},
    checker_code::{CodeOwner, CodePreparation},
    checker_code_input::CodeInput,
    checker_code_proof::{self, ProofSetup},
    checker_code_protocol::{CodeFrame, CodeMessage},
    framed_io::{read_frame, wait_for_complete_frame, write_frame},
};
use anyhow::{Context, Result, ensure};
use std::{
    fs::File,
    io::Write,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

struct Operation {
    code: CodeOwner,
    input: Option<CodeInput>,
    first: Option<File>,
    proofs: Vec<BrokerRetirement>,
    runner_installation: Option<crate::identity::SetupRunner>,
    ready: bool,
    errors: Vec<anyhow::Error>,
}
impl Operation {
    fn new() -> Self {
        Self {
            code: CodeOwner::new(),
            input: None,
            first: None,
            proofs: Vec::new(),
            runner_installation: None,
            ready: false,
            errors: Vec::new(),
        }
    }
    fn active(&self, end: Instant) -> Result<()> {
        ensure!(
            Instant::now() < end && self.input.as_ref().is_none_or(|input| !input.stopped()),
            "original code preparation stopped or expired"
        );
        Ok(())
    }
    fn park(mut self, cause: anyhow::Error) -> ! {
        self.errors.push(cause);
        loop {
            std::hint::black_box(&self);
            thread::park();
        }
    }
    fn close(&mut self, end: Instant) -> Result<()> {
        if let Some(input) = &mut self.input {
            input.close_until(end)?;
        }
        self.input = None;
        if let Some(file) = self.first.take() {
            crate::broker_retirement::close_file(file)?;
        }
        while let Some(owner) = self.proofs.last_mut() {
            match owner.retire_until(
                Err(anyhow::anyhow!("original code proof preparation withdrew")),
                end,
            ) {
                Retirement::Retained => {
                    anyhow::bail!("original code proof resources remain unconfirmed")
                }
                Retirement::Failed(error) => self.errors.push(error),
                Retirement::Succeeded => {}
            }
            self.proofs.pop();
        }
        if let Some(installation) = &mut self.runner_installation {
            installation.close()?;
            self.runner_installation = None;
        }
        self.code.close_until(end)
    }
}
pub(crate) fn execute() -> Result<()> {
    let mut owner = Operation::new();
    let end =
        Instant::now() + Duration::from_millis(crate::checker_code_protocol::CODE_PREPARATION_MS);
    let first = (|| -> Result<CodeFrame> {
        let process = unsafe { windows_sys::Win32::System::Threading::GetCurrentProcess() };
        let mut raw = 0;
        ensure!(
            unsafe {
                windows_sys::Win32::Foundation::DuplicateHandle(
                    process,
                    windows_sys::Win32::System::Console::GetStdHandle(
                        windows_sys::Win32::System::Console::STD_INPUT_HANDLE,
                    ),
                    process,
                    &mut raw,
                    0,
                    0,
                    windows_sys::Win32::Foundation::DUPLICATE_SAME_ACCESS,
                )
            } != 0,
            "duplicate original code input failed"
        );
        owner.first = Some(File::from(crate::security::owned_handle(raw)?));
        let input = owner.first.as_mut().expect("registered code input");
        wait_for_complete_frame(input, end)?;
        let frame: CodeFrame = read_frame(input)?.context("missing code acquire")?;
        frame.validate()?;
        ensure!(
            matches!(frame.message, CodeMessage::CodeAcquire { .. }),
            "expected original code acquire"
        );
        Ok(frame)
    })();
    let original = match first {
        Ok(frame) => frame,
        Err(error) => {
            let close = owner.close(Instant::now() + Duration::from_secs(10));
            return match close {
                Ok(()) => Err(error),
                Err(cleanup) => owner.park(
                    crate::broker_retirement::combined([Err(error), Err(cleanup)])
                        .expect_err("original code input retirement failed"),
                ),
            };
        }
    };
    let prepared = (|| -> Result<()> {
        CodeInput::register(
            &mut owner.input,
            owner.first.take().expect("original code input"),
            original.clone(),
        )?;
        let CodeMessage::CodeAcquire {
            data_directory,
            config_source,
            host_executable,
            manifest_sha256,
        } = &original.message
        else {
            unreachable!()
        };
        let installation = crate::identity::load(data_directory)?;
        crate::wfp::verify(&installation)?;
        let input = owner.input.as_ref().expect("registered code reader");
        let guard = || {
            ensure!(
                Instant::now() < end && !input.stopped(),
                "code preparation stopped or expired"
            );
            Ok(())
        };
        let runner = crate::identity::SetupRunner::prepare(
            &mut owner.runner_installation, &installation, end, &guard,
        )?;
        owner.code.acquire(
            host_executable,
            manifest_sha256,
            &installation,
            CodePreparation::Prepare { config_source: config_source.as_deref() },
            end,
            &guard,
        )?;
        for account in [
            &installation.offline,
            &installation.proxy,
            &installation.online,
        ] {
            owner.active(end)?;
            owner.proofs.push(BrokerRetirement::new());
            let proof = owner.proofs.last_mut().expect("registered proof owner");
            let body = prove(
                proof,
                &mut owner.code,
                &original,
                &installation,
                account,
                &runner,
                end,
                &guard,
            );
            // Failed preparation is retired by the outer owner under its one close end.
            body?;
            match proof.retire_until(Ok(()), end) {
                Retirement::Succeeded => {
                    owner.proofs.pop();
                }
                Retirement::Failed(error) => {
                    owner.proofs.pop();
                    return Err(error);
                }
                Retirement::Retained => {
                    anyhow::bail!("original no-target runner retirement unconfirmed")
                }
            }
        }
        owner.active(end)?;
        owner.code.check(&guard)?;
        // Mark issued before attempting the write: a partial ready frame is also unknown.
        owner.ready = true;
        write_frame(
            std::io::stdout(),
            &original.reply(CodeMessage::CodeReady {
                code_domain: owner
                    .code
                    .domain
                    .clone()
                    .context("missing original code generation")?,
            }),
        )?;
        Ok(())
    })();
    if let Err(error) = prepared {
        if owner.ready {
            if let Err(sent) = write_frame(
                std::io::stdout(),
                &original.reply(CodeMessage::Failure {
                    stage: "broker".into(),
                    code: "isolation_or_close_unconfirmed".into(),
                }),
            ) {
                owner.errors.push(sent);
            }
            owner.park(error);
        }
        if let Err(cleanup) = owner.close(Instant::now() + Duration::from_secs(10)) {
            owner.park(
                crate::broker_retirement::combined([Err(error), Err(cleanup)])
                    .expect_err("original code preparation retirement failed"),
            );
        }
        write_frame(
            std::io::stdout(),
            &original.reply(CodeMessage::Failure {
                stage: "broker".into(),
                code: "native_execution_failed".into(),
            }),
        )?;
        write_frame(
            std::io::stdout(),
            &original.reply(CodeMessage::FailureSettled { active: 0 }),
        )?;
        return crate::broker_retirement::combined(
            std::iter::once(Err(error)).chain(owner.errors.drain(..).map(Err)),
        );
    }
    loop {
        let input = owner.input.as_ref().expect("original code reader");
        if input.explicit_close() {
            break;
        }
        if input.stopped() {
            owner.park(anyhow::anyhow!(
                "issued code lease lost its original close channel"
            ));
        }
        thread::sleep(Duration::from_millis(5));
    }
    if let Err(error) = owner.close(Instant::now() + Duration::from_secs(10)) {
        owner.park(error);
    }
    write_frame(
        std::io::stdout(),
        &original.reply(CodeMessage::CodeClosed { active: 0 }),
    )?;
    std::io::stdout().flush()?;
    Ok(())
}
fn prove(
    owner: &mut BrokerRetirement,
    code: &mut CodeOwner,
    original: &CodeFrame,
    installation: &crate::identity::Installation,
    account: &crate::identity::Account,
    executable: &std::path::Path,
    end: Instant,
    guard: &impl Fn() -> Result<()>,
) -> Result<()> {
    let capability = crate::policy::Policy::capture()?.capability;
    crate::desktop::Desktop::create_registered(
        &mut owner.desktop,
        &account.sid,
        &capability,
        &installation.user_sid,
    )?;
    crate::pipe::Server::create_registered(
        &mut owner.server,
        &installation.user_sid,
        &account.sid,
    )?;
    let created = crate::job::Job::create_registered(&mut owner.job);
    if created.is_err() && owner.job.is_none() {
        owner.uncertain_builder = true;
    }
    created?;
    let server = owner.server.as_ref().expect("registered proof pipes");
    let job = owner.job.as_ref().expect("registered proof Job");
    let logged = crate::process::logon(
        &mut owner.runner,
        account,
        executable,
        &[
            "code-proof".into(),
            server.control_name.clone(),
            server.event_name.clone(),
            std::process::id().to_string(),
        ],
        &owner
            .desktop
            .as_ref()
            .expect("registered proof desktop")
            .text(),
        &installation.user_sid,
        job,
    );
    if logged.is_err() && owner.runner.is_none() {
        owner.uncertain_builder = true;
    }
    logged?;
    guard()?;
    server.connect(
        owner.runner.as_ref().expect("registered proof runner").pid,
        end,
    )?;
    let server = owner.server.as_mut().expect("registered proof server");
    owner.incoming = server.event.take();
    owner.outgoing = Some(Arc::new(Mutex::new(
        server
            .control
            .take()
            .context("original proof control pipe missing")?,
    )));
    let setup = ProofSetup {
        owner_id: original.owner_id.clone(),
        execution_id: original.execution_id.clone(),
        account_sid: account.sid.clone(),
        capability: capability.clone(),
        route_sid: capability,
        code_domain: code
            .domain
            .clone()
            .context("missing prepared code domain")?,
        deadline_ms: unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() }
            .saturating_add(end.saturating_duration_since(Instant::now()).as_millis() as u64),
    };
    let outgoing = owner.outgoing.as_ref().expect("registered proof writer");
    write_frame(
        &mut *outgoing
            .lock()
            .map_err(|_| anyhow::anyhow!("proof writer poisoned"))?,
        &setup,
    )?;
    checker_code_proof::broker(
        code.tree.as_mut().context("original code tree missing")?,
        &setup.code_domain,
        &original.owner_id,
        &original.execution_id,
        owner
            .incoming
            .as_mut()
            .context("original proof events missing")?,
        outgoing,
        end,
        guard,
    )?;
    loop {
        guard()?;
        match owner
            .runner
            .as_ref()
            .expect("original proof runner")
            .code()?
        {
            Some(0) => break,
            Some(code) => anyhow::bail!("no-target proof runner failed with {code}"),
            None => thread::sleep(Duration::from_millis(5)),
        }
    }
    Ok(())
}
