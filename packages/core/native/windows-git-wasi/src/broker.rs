//! The only issuer of tree-settled: original Job zero, process exit and IO joins.
use crate::broker_process::{Pump, Worker, standard_file};
use crate::fixed_failure::FixedFailure;
use crate::protocol::{self, Frame, Message, SessionLimits};
use anyhow::{Result, bail, ensure};
use base64::Engine;
use std::fs::File;
use std::io::Read;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, SyncSender, TrySendError},
};
use std::time::{Duration, Instant};
use windows_sys::Win32::System::Console::{STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};

enum Event {
    Host(Option<Frame>),
    Guest(Option<Frame>),
    StderrClosed,
    Failed,
}
fn deliver(tx: &SyncSender<Event>, mut event: Event, stop: &AtomicBool) -> Result<()> {
    loop {
        if stop.load(Ordering::Acquire) {
            return Ok(());
        }
        match tx.try_send(event) {
            Ok(()) => return Ok(()),
            Err(TrySendError::Full(value)) => {
                event = value;
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(TrySendError::Disconnected(_)) => bail!("original broker receiver closed"),
        }
    }
}
fn reader(
    file: File,
    events: SyncSender<Event>,
    host: bool,
    cancelled: Arc<AtomicBool>,
) -> Result<Pump> {
    Pump::start(
        if host {
            "git-host-input"
        } else {
            "git-worker-output"
        },
        move |stop| {
            let mut file = file;
            while !stop.load(Ordering::Acquire) {
                match protocol::read_frame(&mut file) {
                    Ok(frame) => {
                        let end = frame.is_none();
                        deliver(
                            &events,
                            if host {
                                Event::Host(frame)
                            } else {
                                Event::Guest(frame)
                            },
                            &stop,
                        )?;
                        if end {
                            return Ok(());
                        }
                    }
                    Err(error) => {
                        if stop.load(Ordering::Acquire) {
                            return Ok(());
                        }
                        if !host && cancelled.load(Ordering::Acquire) {
                            deliver(&events, Event::Guest(None), &stop)?;
                            return Ok(());
                        }
                        deliver(&events, Event::Failed, &stop)?;
                        return Err(error);
                    }
                }
            }
            Ok(())
        },
    )
}
fn writer(
    file: File,
    events: SyncSender<Event>,
    cancelled: Option<Arc<AtomicBool>>,
) -> Result<(Pump, SyncSender<Frame>)> {
    let (tx, rx) = mpsc::sync_channel::<Frame>(4);
    let pump = Pump::start("git-control-write", move |stop| {
        let mut file = file;
        loop {
            if stop.load(Ordering::Acquire) {
                return Ok(());
            }
            match rx.recv_timeout(Duration::from_millis(10)) {
                Ok(frame) => {
                    if let Err(error) = protocol::write_frame(&mut file, &frame) {
                        if stop.load(Ordering::Acquire)
                            || cancelled
                                .as_ref()
                                .is_some_and(|flag| flag.load(Ordering::Acquire))
                        {
                            return Ok(());
                        }
                        deliver(&events, Event::Failed, &stop)?;
                        return Err(error);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            }
        }
    })?;
    Ok((pump, tx))
}
fn send(tx: &SyncSender<Frame>, frame: Frame) -> Result<()> {
    tx.try_send(frame)
        .map_err(|_| anyhow::anyhow!("bounded control writer unavailable"))
}
fn final_send(tx: &SyncSender<Frame>, mut frame: Frame, deadline: Instant) -> Result<()> {
    loop {
        match tx.try_send(frame) {
            Ok(()) => return Ok(()),
            Err(TrySendError::Full(value)) => frame = value,
            Err(TrySendError::Disconnected(_)) => bail!("original output writer closed"),
        }
        ensure!(
            Instant::now() < deadline,
            "original output write unconfirmed"
        );
        std::thread::sleep(Duration::from_millis(2));
    }
}
fn diagnostic_reader(mut file: File, events: SyncSender<Event>) -> Result<Pump> {
    Pump::start("git-worker-stderr", move |stop| {
        let mut buffer = [0u8; 4096];
        let mut total = 0usize;
        while !stop.load(Ordering::Acquire) {
            match file.read(&mut buffer) {
                Ok(0) => {
                    deliver(&events, Event::StderrClosed, &stop)?;
                    return Ok(());
                }
                Ok(count) => {
                    total += count;
                    if total > 65536 {
                        deliver(&events, Event::Failed, &stop)?;
                        bail!("worker diagnostics exceeded limit");
                    }
                    // Native diagnostics are never interpreted as protocol frames.
                }
                Err(error) => {
                    if stop.load(Ordering::Acquire) {
                        return Ok(());
                    }
                    deliver(&events, Event::Failed, &stop)?;
                    return Err(error.into());
                }
            }
        }
        Ok(())
    })
}

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Preparing,
    Prepared,
    Committed,
    Running,
    Idle,
    Finishing,
    Exited,
}
impl Phase {
    fn diagnostic_stage(self) -> &'static str {
        match self {
            Self::Preparing => "broker-preparing",
            Self::Prepared => "broker-prepared",
            Self::Committed => "broker-committed",
            Self::Running => "broker-running",
            Self::Idle => "broker-idle",
            Self::Finishing => "broker-finishing",
            Self::Exited => "broker-exited",
        }
    }
}
struct Outcome {
    code: u32,
    stopped: bool,
    input_done: bool,
}

fn supervise(
    original: &mut Frame,
    worker: &Worker,
    job: &crate::job::Job,
    input: &SyncSender<Frame>,
    output: &SyncSender<Frame>,
    host_events: &Receiver<Event>,
    guest_events: &Receiver<Event>,
    deadline: Instant,
    output_limit: usize,
    cancelled: &AtomicBool,
    failure: &mut Option<FixedFailure>,
    last_phase: &mut Phase,
) -> Result<Outcome> {
    let first = original.first_request()?;
    let mut limits = original
        .seq
        .map(|_| SessionLimits::new(first))
        .transpose()?;
    let mut invocation_output_limit = first.output_limit;
    let mut invocation_deadline = deadline;
    let mut phase = Phase::Preparing;
    let (mut stopped, mut input_done, mut stdout_closed, mut stderr_closed) =
        (false, false, false, false);
    let mut input_forwarded = false;
    let (mut usage, mut target_exit) = (None, None);
    let mut bytes = 0u64;
    let mut pending: Option<Frame> = None;
    let mut closing: Option<Instant> = None;
    loop {
        let active_deadline = if phase == Phase::Idle || phase == Phase::Finishing {
            deadline
        } else {
            invocation_deadline
        };
        if Instant::now() >= active_deadline && !stopped {
            failure.get_or_insert(FixedFailure {
                stage: phase.diagnostic_stage(),
                code: "broker_timeout".into(),
            });
            stopped = true;
            cancelled.store(true, Ordering::Release);
            closing = Some(Instant::now() + Duration::from_secs(10));
            job.terminate()?;
        }
        if stopped {
            pending = None;
        }
        if let Some(frame) = pending.take() {
            let input_complete = matches!(frame.message, Message::InputComplete);
            match output.try_send(frame) {
                Ok(()) => {
                    input_forwarded |= input_complete;
                }
                Err(TrySendError::Full(frame)) => pending = Some(frame),
                Err(TrySendError::Disconnected(_)) => bail!("original output writer closed"),
            }
        }
        // A blocked output never prevents original host Stop/EOF from being read.
        let event = match host_events.try_recv() {
            Ok(event) => Some(event),
            Err(mpsc::TryRecvError::Disconnected) => bail!("original host IO disconnected"),
            Err(mpsc::TryRecvError::Empty) if pending.is_some() => {
                std::thread::sleep(Duration::from_millis(2));
                None
            }
            Err(mpsc::TryRecvError::Empty) => {
                match guest_events.recv_timeout(Duration::from_millis(5)) {
                    Ok(event) => Some(event),
                    Err(mpsc::RecvTimeoutError::Timeout) => None,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        bail!("original worker IO disconnected")
                    }
                }
            }
        };
        match event {
            Some(Event::Host(Some(frame))) => {
                frame.same_session(original)?;
                match &frame.message {
                    Message::Prepare { .. }
                        if !stopped
                            && limits.is_some()
                            && phase == Phase::Idle
                            && pending.is_none()
                            && !stdout_closed
                            && !stderr_closed =>
                    {
                        let request = frame.next_request(original)?;
                        limits
                            .as_ref()
                            .expect("serial limits held")
                            .check_request(request)?;
                        let remaining = request
                            .deadline_unix_ms
                            .checked_sub(protocol::now_ms()?)
                            .ok_or_else(|| {
                            anyhow::anyhow!("next invocation deadline expired")
                        })?;
                        invocation_deadline =
                            deadline.min(Instant::now() + Duration::from_millis(remaining));
                        invocation_output_limit = request.output_limit;
                        send(input, frame.clone())?;
                        *original = frame;
                        phase = Phase::Preparing;
                        *last_phase = phase;
                        input_done = false;
                        input_forwarded = false;
                        usage = None;
                        target_exit = None;
                        bytes = 0;
                    }
                    Message::Commit
                        if !stopped
                            && phase == Phase::Prepared
                            && !stdout_closed
                            && !stderr_closed =>
                    {
                        frame.matches(original)?;
                        ensure!(
                            Instant::now() < invocation_deadline,
                            "commit after deadline"
                        );
                        send(input, original.reply(Message::Commit))?;
                        phase = Phase::Committed;
                        *last_phase = phase;
                    }
                    Message::Finish if stopped && limits.is_some() => {
                        frame.matches(original)?;
                    }
                    Message::Finish
                        if !stopped
                            && limits.is_some()
                            && phase == Phase::Idle
                            && pending.is_none()
                            && !stdout_closed
                            && !stderr_closed =>
                    {
                        frame.matches(original)?;
                        send(input, frame)?;
                        phase = Phase::Finishing;
                        *last_phase = phase;
                        // Invocation codes belong to callers. Finish only closes this session.
                        target_exit = Some(0);
                    }
                    Message::Stop => {
                        frame.matches(original)?;
                        if !stopped {
                            stopped = true;
                            cancelled.store(true, Ordering::Release);
                            closing = Some(Instant::now() + Duration::from_secs(10));
                            // Stop is advisory to guest; the original Job is the hard boundary.
                            let _ = send(input, original.reply(Message::Stop));
                            job.terminate()?;
                        }
                    }
                    _ => bail!("unexpected host control transition"),
                }
            }
            Some(Event::Host(None)) => {
                if !stopped && !(limits.is_some() && phase == Phase::Finishing) {
                    stopped = true;
                    cancelled.store(true, Ordering::Release);
                    closing = Some(Instant::now() + Duration::from_secs(10));
                    job.terminate()?;
                }
            }
            Some(Event::Guest(Some(frame))) => {
                frame.matches(original)?;
                // Queued actual output after Stop is not authority to resume.
                if !stopped {
                    match &frame.message {
                        Message::Prepared if phase == Phase::Preparing => {
                            phase = Phase::Prepared;
                            *last_phase = phase;
                            pending = Some(frame);
                        }
                        Message::Spawned { pid }
                            if phase == Phase::Committed && *pid == worker.pid =>
                        {
                            phase = Phase::Running;
                            *last_phase = phase;
                            pending = Some(frame);
                        }
                        Message::InputComplete if phase == Phase::Running && !input_done => {
                            input_done = true;
                            pending = Some(frame);
                        }
                        Message::Output { stream, data }
                            if phase == Phase::Running && input_done && usage.is_none() =>
                        {
                            ensure!(
                                matches!(stream.as_str(), "stdout" | "stderr")
                                    && data.len() <= 32768,
                                "invalid output envelope"
                            );
                            let raw = base64::engine::general_purpose::STANDARD.decode(data)?;
                            ensure!(
                                !raw.is_empty() && raw.len() <= 16384,
                                "invalid output chunk"
                            );
                            bytes = bytes
                                .checked_add(raw.len() as u64)
                                .ok_or_else(|| anyhow::anyhow!("output overflow"))?;
                            ensure!(
                                bytes <= invocation_output_limit as u64
                                    && bytes
                                        <= limits
                                            .as_ref()
                                            .map_or(output_limit, SessionLimits::remaining_output)
                                            as u64,
                                "output exceeded original allowance"
                            );
                            pending = Some(frame);
                        }
                        Message::Usage { bytes: total }
                            if phase == Phase::Running && input_done && usage.is_none() =>
                        {
                            ensure!(
                                *total >= bytes && *total <= invocation_output_limit as u64,
                                "invalid invocation usage"
                            );
                            if let Some(limits) = limits.as_mut() {
                                limits.charge_output(*total)?;
                            }
                            usage = Some(*total);
                            pending = Some(frame);
                        }
                        Message::InvocationDone { code }
                            if limits.is_some()
                                && phase == Phase::Running
                                && input_done
                                && usage.is_some()
                                && *code <= 255 =>
                        {
                            phase = Phase::Idle;
                            *last_phase = phase;
                            pending = Some(frame);
                        }
                        Message::TargetExit { code }
                            if limits.is_none()
                                && phase == Phase::Running
                                && input_done
                                && usage.is_some()
                                && *code <= 255 =>
                        {
                            target_exit = Some(*code);
                            phase = Phase::Exited;
                            *last_phase = phase;
                        }
                        Message::Failure { stage, code } if phase == Phase::Preparing => {
                            let diagnostic =
                                FixedFailure::from_guest(stage, code).ok_or_else(|| {
                                    anyhow::anyhow!("invalid fixed preparation failure")
                                })?;
                            ensure!(
                                !diagnostic.stage.starts_with("guest-"),
                                "running failure before commit"
                            );
                            // Process exit may race the original queued error frame.
                            // The actual guest cause replaces only a broker fallback.
                            if failure
                                .as_ref()
                                .is_none_or(|value| value.stage.starts_with("broker-"))
                            {
                                *failure = Some(diagnostic);
                            }
                            bail!("original worker preparation failed");
                        }
                        Message::Failure { stage, code }
                            if phase == Phase::Committed || phase == Phase::Running =>
                        {
                            let diagnostic = FixedFailure::from_guest(stage, code)
                                .ok_or_else(|| anyhow::anyhow!("invalid fixed running failure"))?;
                            ensure!(
                                (phase == Phase::Committed && diagnostic.stage == "guest-start")
                                    || (phase == Phase::Running
                                        && matches!(
                                            diagnostic.stage,
                                            "guest-stdout" | "guest-stderr" | "guest-completion"
                                        )),
                                "running failure stage differs from original phase"
                            );
                            if failure
                                .as_ref()
                                .is_none_or(|value| value.stage.starts_with("broker-"))
                            {
                                *failure = Some(diagnostic);
                            }
                            bail!("original worker invocation failed");
                        }
                        _ => bail!("unexpected worker control transition"),
                    }
                }
            }
            Some(Event::Guest(None)) => {
                stdout_closed = true;
            }
            Some(Event::StderrClosed) => {
                stderr_closed = true;
            }
            Some(Event::Failed) => bail!("original IO failed"),
            None => {}
        }
        if let Some(code) = worker.code()? {
            let finished =
                phase == Phase::Exited || (limits.is_some() && phase == Phase::Finishing);
            if !stopped && (code != 0 || !finished || target_exit.is_none()) {
                failure.get_or_insert(FixedFailure {
                    stage: phase.diagnostic_stage(),
                    code: format!("worker-exit-{code}"),
                });
            }
            closing.get_or_insert_with(|| Instant::now() + Duration::from_secs(10));
            if job.active()? == 0 && stdout_closed && stderr_closed && pending.is_none() {
                if !stopped {
                    ensure!(
                        code == 0 && finished && target_exit.is_some(),
                        "worker completion unconfirmed"
                    );
                }
                return Ok(Outcome {
                    code: if stopped { 1 } else { target_exit.unwrap_or(1) },
                    stopped,
                    input_done: input_forwarded,
                });
            }
        }
        ensure!(
            closing.is_none_or(|limit| Instant::now() < limit),
            "original Job/IO closure unconfirmed"
        );
    }
}

pub fn run() -> Result<()> {
    let (events, incoming) = mpsc::sync_channel(16);
    let (guest_events, guest_incoming) = mpsc::sync_channel(16);
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut pumps = Vec::new();
    let (mut original, mut job, mut worker) = (None, None, None);
    let (mut worker_input, mut host_output) = (None, None);
    let mut host_writer = None;
    let mut failure = None;
    let mut last_phase = Phase::Preparing;
    let outcome = (|| -> Result<Outcome> {
        pumps.push(reader(
            standard_file(STD_INPUT_HANDLE)?,
            events.clone(),
            true,
            cancelled.clone(),
        )?);
        let first = match incoming.recv_timeout(Duration::from_secs(10))? {
            Event::Host(Some(frame)) => frame,
            _ => bail!("missing original prepare"),
        };
        let request = first.first_request_for_broker()?;
        let remaining = request.deadline_unix_ms.checked_sub(protocol::now_ms()?);
        ensure!(
            remaining.is_none_or(|value| value <= 10_000),
            "original deadline exceeds its allowance"
        );
        let deadline = Instant::now() + Duration::from_millis(remaining.unwrap_or(0));
        let output_limit = request.session_output_limit.unwrap_or(request.output_limit);
        original = Some(first);
        let (pump, tx) = writer(standard_file(STD_OUTPUT_HANDLE)?, events.clone(), None)?;
        host_writer = Some(pumps.len());
        pumps.push(pump);
        host_output = Some(tx);
        if remaining.is_none_or(|value| value == 0) || Instant::now() >= deadline {
            // No Job, Worker, target or business filesystem is admitted after expiry.
            // Prepared is only the original control identity; the host must still Stop/EOF.
            let close_deadline = Instant::now() + Duration::from_secs(10);
            let original = original.as_ref().expect("original prepare held");
            final_send(
                host_output.as_ref().expect("original output held"),
                original.reply(Message::Prepared),
                close_deadline,
            )?;
            loop {
                let remaining = close_deadline
                    .checked_duration_since(Instant::now())
                    .ok_or_else(|| anyhow::anyhow!("expired prepare Stop/EOF unconfirmed"))?;
                match incoming.recv_timeout(remaining)? {
                    Event::Host(Some(frame)) => {
                        frame.matches(original)?;
                        ensure!(
                            matches!(frame.message, Message::Stop),
                            "expired prepare only accepts original Stop"
                        );
                        break;
                    }
                    Event::Host(None) => break,
                    _ => bail!("expired prepare control failed"),
                }
            }
            return Ok(Outcome {
                code: 1,
                stopped: true,
                input_done: false,
            });
        }
        job = Some(crate::job::Job::create()?);
        let actual_job = job.as_ref().expect("original Job held");
        let (child, pipes) = Worker::spawn(actual_job)?;
        worker = Some(child);
        worker
            .as_ref()
            .expect("original worker held")
            .assert_contained(actual_job)?;
        let (pump, tx) = writer(pipes.input, events.clone(), Some(cancelled.clone()))?;
        pumps.push(pump);
        worker_input = Some(tx);
        pumps.push(reader(
            pipes.output,
            guest_events.clone(),
            false,
            cancelled.clone(),
        )?);
        pumps.push(diagnostic_reader(pipes.errors, guest_events.clone())?);
        let original = original.as_mut().expect("prepare held");
        let child = worker.as_ref().expect("original worker held");
        send(worker_input.as_ref().expect("input held"), original.clone())?;
        child.resume()?;
        supervise(
            original,
            child,
            actual_job,
            worker_input.as_ref().expect("input held"),
            host_output.as_ref().expect("output held"),
            &incoming,
            &guest_incoming,
            deadline,
            output_limit,
            &cancelled,
            &mut failure,
            &mut last_phase,
        )
    })();
    // All paths, including partial setup, settle only original owners. No target is reopened.
    let mut errors = Vec::new();
    let abnormal = outcome.is_err();
    if abnormal {
        cancelled.store(true, Ordering::Release);
        if let Some(job) = &job {
            if let Err(error) = job.terminate() {
                errors.push(error);
            }
        }
        // Even a failed membership check keeps the original suspended process.
        // Job termination alone cannot prove closure of an unconfirmed member.
        if let Some(worker) = &worker {
            if let Err(error) = worker.terminate() {
                errors.push(error);
            }
        }
    }
    worker_input.take();
    let cleanup = Instant::now() + Duration::from_secs(10);
    if abnormal {
        if let (Some(job), Some(worker)) = (&job, &worker) {
            loop {
                match (worker.code(), job.active()) {
                    (Ok(Some(_)), Ok(0)) => break,
                    (Err(error), _) | (_, Err(error)) => {
                        errors.push(error);
                        break;
                    }
                    _ if Instant::now() >= cleanup => {
                        errors.push(anyhow::anyhow!("worker termination unconfirmed"));
                        break;
                    }
                    _ => std::thread::sleep(Duration::from_millis(5)),
                }
            }
        }
    }
    for (index, pump) in pumps.iter_mut().enumerate() {
        if Some(index) == host_writer {
            continue;
        }
        // Host input may remain open after completion. Cancelling that original
        // read is cleanup, not cancellation of an already completed Git command.
        let cancel = abnormal || index == 0 || outcome.as_ref().is_ok_and(|v| v.stopped);
        if let Err(error) = pump.finish(cleanup, cancel) {
            errors.push(error);
        }
    }
    if let (Some(original), Some(output)) = (&original, &host_output) {
        let result = (|| -> Result<()> {
            if let Ok(done) = &outcome {
                if errors.is_empty() {
                    if !done.input_done {
                        final_send(output, original.reply(Message::InputComplete), cleanup)?;
                    }
                    final_send(
                        output,
                        original.reply(Message::TargetExit { code: done.code }),
                        cleanup,
                    )?;
                    final_send(
                        output,
                        original.reply(Message::TreeSettled {
                            code: done.code,
                            active: 0,
                            stopped: done.stopped,
                        }),
                        cleanup,
                    )?;
                    return Ok(());
                }
            }
            final_send(
                output,
                original.reply(Message::Failure {
                    stage: failure
                        .as_ref()
                        .map_or(last_phase.diagnostic_stage(), |value| value.stage)
                        .into(),
                    code: failure.as_ref().map_or_else(
                        || "isolation_or_close_unconfirmed".into(),
                        |value| value.code.clone(),
                    ),
                }),
                cleanup,
            )
        })();
        if let Err(error) = result {
            errors.push(error);
        }
    }
    host_output.take();
    if let Some(index) = host_writer {
        if let Err(error) = pumps[index].finish(cleanup, false) {
            errors.push(error);
        }
    }
    if let Err(error) = outcome {
        errors.insert(0, error);
    }
    if !errors.is_empty() {
        bail!("Git broker did not confirm completion: {errors:?}");
    }
    Ok(())
}
