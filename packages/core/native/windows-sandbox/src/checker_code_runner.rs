//! No target process exists on this private proof path.
use crate::{
    checker_code_proof::{self, ProofSetup},
    framed_io::{read_frame, wait_for_complete_frame},
};
use anyhow::{Context, Result, ensure};
use std::{
    fs::File,
    os::windows::io::{AsRawHandle, OwnedHandle},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub(crate) fn execute(args: &[String]) -> Result<()> {
    ensure!(
        args.len() == 5,
        "code proof runner requires original pipe pair and PID"
    );
    let broker = args[4].parse::<u32>()?;
    let (input, output) = crate::pipe::client(&args[2], &args[3], broker)?;
    let mut owner = ProofOwner {
        input: Some(input),
        output: Some(Arc::new(Mutex::new(output))),
        base: None,
        restricted: None,
    };
    let result = run(&mut owner);
    let closed = owner.close();
    crate::broker_retirement::combined([result, closed])
}
struct ProofOwner {
    input: Option<File>,
    output: Option<Arc<Mutex<File>>>,
    base: Option<OwnedHandle>,
    restricted: Option<OwnedHandle>,
}
impl ProofOwner {
    fn close(&mut self) -> Result<()> {
        let mut results = Vec::new();
        if let Some(handle) = self.restricted.take() {
            results.push(crate::broker_retirement::close_handle(handle));
        }
        if let Some(handle) = self.base.take() {
            results.push(crate::broker_retirement::close_handle(handle));
        }
        if let Some(file) = self.input.take() {
            results.push(crate::broker_retirement::close_file(file));
        }
        if let Some(output) = self.output.take() {
            match Arc::try_unwrap(output) {
                Ok(mutex) => match mutex.into_inner() {
                    Ok(file) => results.push(crate::broker_retirement::close_file(file)),
                    Err(poisoned) => {
                        results.push(Err(anyhow::anyhow!("proof writer owner poisoned")));
                        results.push(crate::broker_retirement::close_file(poisoned.into_inner()));
                    }
                },
                Err(original) => {
                    self.output = Some(original);
                    results.push(Err(anyhow::anyhow!("proof writer still shared")));
                }
            }
        }
        crate::broker_retirement::combined(results)
    }
}
fn run(owner: &mut ProofOwner) -> Result<()> {
    let input = owner
        .input
        .as_mut()
        .context("original proof input missing")?;
    wait_for_complete_frame(input, Instant::now() + Duration::from_secs(20))?;
    let setup: ProofSetup = read_frame(&mut *input)?.context("missing no-target proof setup")?;
    setup.code_domain.validate()?;
    let now = unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() };
    let remaining = setup.deadline_ms.saturating_sub(now);
    ensure!(
        remaining > 0
            && remaining <= crate::checker_code_protocol::CODE_PREPARATION_MS
            && crate::security::current_user()? == setup.account_sid,
        "no-target proof identity/deadline mismatch"
    );
    let end = Instant::now() + Duration::from_millis(remaining);
    let cap = crate::token::LocalSid::from_string(&setup.capability)?;
    let route = crate::token::LocalSid::from_string(&setup.route_sid)?;
    owner.base = Some(crate::security::owned_handle(unsafe {
        crate::token::get_current_token_for_restriction(true)?
    })?);
    owner.restricted = Some(crate::security::owned_handle(unsafe {
        crate::token::create_execution_token(
            owner
                .base
                .as_ref()
                .context("original base token missing")?
                .as_raw_handle() as _,
            &[cap.as_ptr()],
            route.as_ptr(),
        )?
    })?);
    checker_code_proof::runner(
        input,
        owner
            .output
            .as_ref()
            .context("original proof output missing")?,
        owner
            .restricted
            .as_ref()
            .context("original restricted token missing")?
            .as_raw_handle() as _,
        &setup.code_domain,
        &setup.owner_id,
        &setup.execution_id,
        end,
    )
}
