//! Private broker/runner handshake. These messages never reach the host protocol.
use crate::{
    framed_io::{read_frame, wait_for_complete_frame, write_frame},
    private_desktop::PrivateDesktop,
    protocol::{Launch, RunnerSetup},
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    sync::{
        Mutex,
        atomic::{AtomicU8, Ordering},
    },
    time::{Duration, Instant},
};
use windows_sys::Win32::System::SystemInformation::GetTickCount64;

pub const BOOTSTRAPPING: u8 = 0;
pub const READY: u8 = 1;
pub const COMMITTED: u8 = 2;
pub const STOPPED: u8 = 3;

#[derive(Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "kebab-case", deny_unknown_fields)]
enum Step {
    Ready,
    Start,
    Created { desktop: String },
    Accepted,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Bootstrap {
    version: u8,
    owner_id: String,
    execution_id: String,
    step: Step,
}
fn send(pipe: &mut File, request: &Launch, step: Step) -> Result<()> {
    write_frame(
        pipe,
        &Bootstrap {
            version: 1,
            owner_id: request.owner_id.clone(),
            execution_id: request.execution_id.clone(),
            step,
        },
    )
}
fn receive(pipe: &mut File, request: &Launch, deadline: Instant) -> Result<Step> {
    wait_for_complete_frame(pipe, deadline)?;
    let message: Bootstrap =
        read_frame(pipe)?.ok_or_else(|| anyhow::anyhow!("bootstrap peer closed"))?;
    ensure!(
        Instant::now() < deadline
            && message.version == 1
            && message.owner_id == request.owner_id
            && message.execution_id == request.execution_id,
        "bootstrap deadline or identity mismatch"
    );
    Ok(message.step)
}
pub fn deadline_after_start() -> (u64, Instant) {
    (
        unsafe { GetTickCount64() }.saturating_add(20_000),
        Instant::now() + Duration::from_secs(20),
    )
}
pub fn runner_deadline(setup: &RunnerSetup) -> Result<Instant> {
    let remaining = setup
        .prepare_deadline_ms
        .saturating_sub(unsafe { GetTickCount64() });
    ensure!(
        remaining > 0 && remaining <= 20_000,
        "bootstrap preparation deadline expired"
    );
    Ok(Instant::now() + Duration::from_millis(remaining))
}
pub fn runner(
    pipe: &mut File,
    events: &Mutex<File>,
    setup: &RunnerSetup,
    deadline: Instant,
) -> Result<PrivateDesktop> {
    let request = &setup.request;
    send(
        &mut *events
            .lock()
            .map_err(|_| anyhow::anyhow!("bootstrap event lock"))?,
        request,
        Step::Ready,
    )?;
    ensure!(
        matches!(receive(pipe, request, deadline)?, Step::Start),
        "expected bootstrap start"
    );
    let desktop = PrivateDesktop::create(&setup.account_sid, &setup.capability, &setup.host_sid)?;
    ensure!(
        Instant::now() < deadline,
        "private desktop preparation expired"
    );
    send(
        &mut *events
            .lock()
            .map_err(|_| anyhow::anyhow!("bootstrap event lock"))?,
        request,
        Step::Created {
            desktop: desktop.text().to_owned(),
        },
    )?;
    ensure!(
        matches!(receive(pipe, request, deadline)?, Step::Accepted),
        "expected sealed desktop acceptance"
    );
    Ok(desktop)
}
pub fn broker(
    registered: &mut Option<PrivateDesktop>,
    uncertain_builder: &mut bool,
    lease: &mut crate::station_lease::StationLease,
    events: &mut File,
    control: &Mutex<File>,
    setup: &RunnerSetup,
    runner: &crate::process::Process,
    gate: &AtomicU8,
    deadline: Instant,
) -> Result<()> {
    let active = || -> Result<()> {
        ensure!(
            Instant::now() < deadline && gate.load(Ordering::SeqCst) == BOOTSTRAPPING,
            "desktop bootstrap stopped or expired"
        );
        Ok(())
    };
    let prepared = (|| -> Result<()> {
        ensure!(
            matches!(receive(events, &setup.request, deadline)?, Step::Ready),
            "expected bootstrap readiness"
        );
        active()?;
        let logon = crate::station_lease::runner_logon_sid(runner, &setup.account_sid)?;
        lease.grant(&logon, deadline)?;
        active()?;
        send(
            &mut *control
                .lock()
                .map_err(|_| anyhow::anyhow!("bootstrap control lock"))?,
            &setup.request,
            Step::Start,
        )?;
        let Step::Created { desktop } = receive(events, &setup.request, deadline)? else {
            anyhow::bail!("expected private desktop identity")
        };
        active()?;
        *uncertain_builder = true;
        let held = PrivateDesktop::hold_registered(
            registered,
            &desktop,
            &setup.account_sid,
            &setup.capability,
            &setup.host_sid,
        );
        if registered.is_some() {
            *uncertain_builder = false;
        }
        held?;
        active()?;
        Ok(())
    })();
    if prepared.is_err() {
        gate.store(STOPPED, Ordering::SeqCst);
    }
    prepared?; // The original owner retires partial resources after actual runner/Job zero.
    lease.close_until(deadline)?;
    active()?;
    send(
        &mut *control
            .lock()
            .map_err(|_| anyhow::anyhow!("bootstrap control lock"))?,
        &setup.request,
        Step::Accepted,
    )?;
    Ok(())
}
