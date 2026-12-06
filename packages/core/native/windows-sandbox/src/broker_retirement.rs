//! The original broker resources survive every unconfirmed retirement.
use crate::{
    desktop::Desktop, job::Job, native_control::NativeControl, pipe::Server, policy::Policy,
    private_desktop::PrivateDesktop, process::Process, station_lease::StationLease,
};
use anyhow::{Context, Error, Result, ensure};
use std::{
    fmt,
    fs::File,
    io,
    mem::ManuallyDrop,
    os::windows::io::{AsRawHandle, OwnedHandle},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::{JobObjects::IsProcessInJob, Threading::TerminateProcess},
};

#[derive(Debug)]
struct FirstClose {
    original: ManuallyDrop<OwnedHandle>,
    error: io::Error,
}
impl fmt::Display for FirstClose {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "original handle {:?} first close failed: {}",
            self.original, self.error
        )
    }
}
impl std::error::Error for FirstClose {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.error)
    }
}
pub(crate) fn close_handle(original: OwnedHandle) -> Result<()> {
    let original = ManuallyDrop::new(original);
    if unsafe { CloseHandle(original.as_raw_handle() as _) } == 0 {
        return Err(Error::new(FirstClose {
            original,
            error: io::Error::last_os_error(),
        }));
    }
    Ok(())
}
pub(crate) fn close_file(original: File) -> Result<()> {
    close_handle(original.into())
}

#[derive(Debug)]
struct Failures(Vec<Error>);
impl fmt::Display for Failures {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "original broker failures: {:?}", self.0)
    }
}
impl std::error::Error for Failures {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.0.first().map(|e| e.as_ref())
    }
}
pub(crate) fn combined(results: impl IntoIterator<Item = Result<()>>) -> Result<()> {
    let mut errors: Vec<_> = results.into_iter().filter_map(Result::err).collect();
    match errors.len() {
        0 => Ok(()),
        1 => Err(errors.remove(0)),
        _ => Err(Error::new(Failures(errors))),
    }
}
pub(crate) fn has_unconfirmed_close(cause: &Error) -> bool {
    cause.chain().any(|item| {
        item.is::<FirstClose>()
            || item
                .downcast_ref::<Failures>()
                .is_some_and(|errors| errors.0.iter().any(has_unconfirmed_close))
            || crate::native_control::contains_close_failure(item)
    })
}

pub enum Retirement {
    Succeeded,
    Failed(Error),
    Retained,
}
pub struct BrokerRetirement {
    pub policy: Option<Arc<Mutex<Policy>>>,
    pub job: Option<Arc<Job>>,
    pub runner: Option<Process>,
    pub incoming: Option<File>,
    pub outgoing: Option<Arc<Mutex<File>>>,
    pub control: Option<NativeControl>,
    pub(crate) host_input: Option<File>,
    pub(crate) desktop: Option<Desktop>,
    pub(crate) isolated: Option<PrivateDesktop>,
    pub(crate) station: Option<StationLease>,
    pub(crate) server: Option<Server>,
    pub(crate) runner_installation: Option<crate::identity::SetupRunner>,
    pub(crate) uncertain_builder: bool,
    end: Option<Instant>,
    errors: Vec<Error>,
}
impl Default for BrokerRetirement {
    fn default() -> Self {
        Self::new()
    }
}
impl BrokerRetirement {
    pub fn new() -> Self {
        Self {
            policy: None,
            job: None,
            runner: None,
            incoming: None,
            outgoing: None,
            control: None,
            host_input: None,
            desktop: None,
            isolated: None,
            station: None,
            server: None,
            runner_installation: None,
            uncertain_builder: false,
            end: None,
            errors: Vec::new(),
        }
    }
    pub fn retire(&mut self, body: Result<()>) -> Retirement {
        self.retire_until(body, Instant::now() + Duration::from_secs(10))
    }
    pub(crate) fn retire_until(&mut self, body: Result<()>, end: Instant) -> Retirement {
        if self.end.is_some() {
            return Retirement::Retained;
        }
        self.end = Some(end);
        if let Err(cause) = body {
            self.errors.push(cause);
        }
        if let Err(cleanup) = self.retire_original(end) {
            self.errors.push(cleanup);
            return Retirement::Retained;
        }
        if self.errors.is_empty() {
            Retirement::Succeeded
        } else if self.errors.len() == 1 {
            Retirement::Failed(self.errors.remove(0))
        } else {
            Retirement::Failed(Error::new(Failures(std::mem::take(&mut self.errors))))
        }
    }
    fn retire_original(&mut self, end: Instant) -> Result<()> {
        let current = || -> Result<()> {
            ensure!(Instant::now() < end, "original broker retirement expired");
            Ok(())
        };
        if let Some(control) = &self.control {
            control.begin_retirement()?;
        }
        if !self.errors.is_empty() {
            let contained = if let (Some(runner), Some(job)) = (&self.runner, &self.job) {
                let mut inside = 0;
                if unsafe {
                    IsProcessInJob(
                        runner.process.as_raw_handle() as _,
                        job.handle(),
                        &mut inside,
                    )
                } == 0
                {
                    return Err(io::Error::last_os_error())
                        .context("query original runner containment");
                }
                inside != 0
            } else {
                false
            };
            let terminated_job = self.job.as_ref().map_or(Ok(()), |job| job.terminate());
            let terminated_runner = (|| -> Result<()> {
                if let Some(runner) = &self.runner {
                    if !contained && runner.code()?.is_none() {
                        if unsafe { TerminateProcess(runner.process.as_raw_handle() as _, 1) } == 0
                        {
                            Err(io::Error::last_os_error())
                                .context("terminate original uncontained runner")
                        } else {
                            Ok(())
                        }
                    } else {
                        Ok(())
                    }
                } else {
                    Ok(())
                }
            })();
            combined([terminated_job, terminated_runner])?;
        }
        loop {
            current()?;
            let exited = self
                .runner
                .as_ref()
                .map_or(Ok(true), |runner| runner.code().map(|code| code.is_some()))?;
            let active = self.job.as_ref().map_or(Ok(0), |job| job.active())?;
            if exited && active == 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        if let Some(control) = &mut self.control {
            self.errors.extend(control.retire_until(end)?);
        }
        ensure!(
            !self.errors.iter().any(has_unconfirmed_close),
            "original first handle close was unconfirmed"
        );
        self.control.take(); // Both original threads and their input first close are confirmed.
        ensure!(
            !self.uncertain_builder,
            "original local resource construction was unconfirmed"
        );
        current()?;
        let mut files = Vec::new();
        if let Some(outgoing) = self.outgoing.take() {
            let mutex = match Arc::try_unwrap(outgoing) {
                Ok(mutex) => mutex,
                Err(original) => {
                    self.outgoing = Some(original);
                    anyhow::bail!("original control pipe still shared");
                }
            };
            match mutex.into_inner() {
                Ok(file) => files.push(file),
                Err(poisoned) => {
                    return combined([
                        Err(anyhow::anyhow!("original control pipe lock poisoned")),
                        close_file(poisoned.into_inner()),
                    ]);
                }
            }
        }
        if let Some(input) = self.incoming.take() {
            files.push(input);
        }
        if let Some(input) = self.host_input.take() {
            files.push(input);
        }
        if let Some(server) = &mut self.server {
            files.extend(server.control.take());
            files.extend(server.event.take());
        }
        combined(files.into_iter().map(close_file))?;
        self.server.take();
        current()?;
        if let Some(station) = &mut self.station {
            station.close_until(end)?;
        }
        if let Some(isolated) = &mut self.isolated {
            isolated.close()?;
        }
        if let Some(desktop) = &mut self.desktop {
            desktop.close()?;
        }
        current()?;
        if let Some(policy) = &self.policy {
            policy
                .try_lock()
                .map_err(|_| anyhow::anyhow!("original policy owner not retired"))?
                .close_until(end)?;
        }
        current()?;
        if let Some(runner) = self.runner.take() {
            combined([close_handle(runner.thread), close_handle(runner.process)])?;
        }
        if let Some(installation) = &mut self.runner_installation {
            installation.close()?;
            self.runner_installation = None;
        }
        if let Some(job) = self.job.take() {
            match Arc::try_unwrap(job) {
                Ok(job) => close_handle(job.into_handle())?,
                Err(original) => {
                    self.job = Some(original);
                    anyhow::bail!("original Job still shared");
                }
            }
        }
        current()?;
        if let Some(policy) = &self.policy {
            policy
                .try_lock()
                .map_err(|_| anyhow::anyhow!("original admission owner not retired"))?
                .finish_admission_until(end)?;
        }
        Ok(())
    }
    pub fn park(self) -> ! {
        let original = self;
        loop {
            std::hint::black_box(&original);
            std::thread::park();
        }
    }
    pub(crate) fn retain_error(&mut self, cause: Error) {
        self.errors.push(cause);
    }
}
