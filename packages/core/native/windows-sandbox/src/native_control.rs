//! One Commit worker and one cancellable, sole reader of the original host pipe.
use crate::{
    desktop_bootstrap::{BOOTSTRAPPING, COMMITTED, READY, STOPPED},
    framed_io::write_frame,
    protocol::{Frame, Launch, MAX_FRAME, Message},
};
use anyhow::{Context, Error, Result, ensure};
use std::{
    any::Any,
    fmt,
    fs::File,
    io::{self, Read},
    os::windows::io::AsRawHandle,
    panic::{AssertUnwindSafe, catch_unwind},
    ptr,
    sync::{
        Arc, Mutex, TryLockError,
        atomic::{AtomicBool, AtomicU8, Ordering},
        mpsc::{self, Sender},
    },
    thread::{self, JoinHandle},
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED},
    System::Pipes::PeekNamedPipe,
};

#[derive(Debug)]
struct Failures(Vec<Error>);
impl fmt::Display for Failures {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "native control failures: {:?}", self.0)
    }
}
impl std::error::Error for Failures {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.0.first().map(|e| e.as_ref())
    }
}
fn combined(results: impl IntoIterator<Item = Result<()>>) -> Result<()> {
    let mut errors: Vec<Error> = results.into_iter().filter_map(Result::err).collect();
    match errors.len() {
        0 => Ok(()),
        1 => Err(errors.remove(0)),
        _ => Err(Error::new(Failures(errors))),
    }
}
pub(crate) fn contains_close_failure(cause: &(dyn std::error::Error + 'static)) -> bool {
    cause.downcast_ref::<Failures>().is_some_and(|errors| {
        errors
            .0
            .iter()
            .any(crate::broker_retirement::has_unconfirmed_close)
    })
}
#[derive(Debug)]
struct ThreadPanic(Mutex<Box<dyn Any + Send>>);
impl fmt::Display for ThreadPanic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let value = self.0.lock().map_err(|_| fmt::Error)?;
        let text = value
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| value.downcast_ref::<String>().map(String::as_str));
        write!(
            f,
            "original native control thread panicked: {}",
            text.unwrap_or("opaque payload retained")
        )
    }
}
impl std::error::Error for ThreadPanic {}
fn caught(operation: impl FnOnce() -> Result<()>) -> Result<()> {
    catch_unwind(AssertUnwindSafe(operation)).map_err(|p| Error::new(ThreadPanic(Mutex::new(p))))?
}
fn joined(handle: Option<JoinHandle<Result<()>>>) -> Result<()> {
    match handle {
        Some(handle) => handle
            .join()
            .map_err(|p| Error::new(ThreadPanic(Mutex::new(p))))?,
        None => Ok(()),
    }
}

struct State {
    input: Mutex<Option<File>>,
    input_close_failed: AtomicBool,
    output: Arc<Mutex<File>>,
    gate: Arc<AtomicU8>,
    sender: Arc<Mutex<Option<Sender<()>>>>,
    shutdown: AtomicBool,
    terminate: Box<dyn Fn() -> Result<()> + Send + Sync>,
}
impl State {
    fn close_sender(&self) -> Result<()> {
        match self.sender.lock() {
            Ok(mut sender) => {
                sender.take();
                Ok(())
            }
            Err(poisoned) => {
                poisoned.into_inner().take();
                anyhow::bail!("original Commit sender lock poisoned")
            }
        }
    }
    fn force_stop(&self) -> Result<()> {
        // Termination must not wait behind a blocked Commit pipe write or ACL call.
        self.shutdown.store(true, Ordering::SeqCst);
        let terminated = caught(&*self.terminate);
        let revoked = match self.output.lock() {
            Ok(_writer) => {
                self.gate.store(STOPPED, Ordering::SeqCst);
                Ok(())
            }
            Err(poisoned) => {
                let _writer = poisoned.into_inner();
                self.gate.store(STOPPED, Ordering::SeqCst);
                Err(anyhow::anyhow!("original control writer lock poisoned"))
            }
        };
        combined([terminated, revoked])
    }
    fn stop(&self, request: &Launch) -> Result<()> {
        match self.output.try_lock() {
            Ok(mut writer) => {
                let previous = self.gate.swap(STOPPED, Ordering::SeqCst);
                if previous == BOOTSTRAPPING {
                    drop(writer);
                    caught(&*self.terminate)
                } else {
                    write_frame(&mut *writer, &Frame::new(request, Message::Stop))
                }
            }
            Err(TryLockError::WouldBlock) => self.force_stop(),
            Err(TryLockError::Poisoned(poisoned)) => {
                self.gate.store(STOPPED, Ordering::SeqCst);
                drop(poisoned.into_inner());
                combined([
                    Err(anyhow::anyhow!("original control writer lock poisoned")),
                    caught(&*self.terminate),
                ])
            }
        }
    }
    fn message(&self, frame: Frame, request: &Launch) -> Result<bool> {
        frame.matches(request)?;
        match frame.message {
            Message::Commit => {
                ensure!(
                    self.gate
                        .compare_exchange(READY, COMMITTED, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok(),
                    "duplicate or out-of-phase Commit"
                );
                let sender = self
                    .sender
                    .lock()
                    .map_err(|_| anyhow::anyhow!("original Commit sender lock poisoned"))?
                    .take()
                    .context("original Commit sender already consumed")?;
                sender
                    .send(())
                    .context("original Commit worker unavailable")?;
                Ok(true)
            }
            Message::Stop => {
                self.stop(request)?;
                Ok(false)
            }
            _ => anyhow::bail!("invalid original host control message"),
        }
    }
    fn read(&self, input: &mut File, request: &Launch) -> Result<()> {
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 65536];
        loop {
            if self.shutdown.load(Ordering::SeqCst) {
                return Ok(());
            }
            if bytes.len() >= 4 {
                let length =
                    u32::from_le_bytes(bytes[..4].try_into().expect("frame header")) as usize;
                ensure!(length <= MAX_FRAME, "original control frame exceeds budget");
                if bytes.len() >= length + 4 {
                    let frame = serde_json::from_slice(&bytes[4..length + 4])?;
                    bytes.drain(..length + 4);
                    if !self.message(frame, request)? {
                        return Ok(());
                    }
                    continue;
                }
            }
            let mut available = 0;
            let peek = unsafe {
                PeekNamedPipe(
                    input.as_raw_handle() as _,
                    ptr::null_mut(),
                    0,
                    ptr::null_mut(),
                    &mut available,
                    ptr::null_mut(),
                )
            };
            if peek == 0 {
                let error = io::Error::last_os_error();
                if matches!(error.raw_os_error(), Some(code) if code == ERROR_BROKEN_PIPE as i32 || code == ERROR_PIPE_NOT_CONNECTED as i32)
                {
                    if !bytes.is_empty() {
                        return Err(error).context("original control EOF inside frame");
                    }
                    return self.force_stop();
                }
                return Err(error).context("peek original host control pipe");
            }
            if available == 0 {
                thread::sleep(Duration::from_millis(5));
                continue;
            }
            let count = (available as usize)
                .min(chunk.len())
                .min(MAX_FRAME + 4 - bytes.len());
            ensure!(count > 0, "original control buffer exceeds budget");
            let received = input.read(&mut chunk[..count])?;
            if received == 0 {
                ensure!(bytes.is_empty(), "original control EOF inside frame");
                return self.force_stop();
            }
            bytes.extend_from_slice(&chunk[..received]);
        }
    }
}

#[must_use]
pub struct NativeControl {
    state: Arc<State>,
    commit: Option<JoinHandle<Result<()>>>,
    reader: Option<JoinHandle<Result<()>>>,
}
impl NativeControl {
    pub fn start<A, T>(
        input: File,
        output: Arc<Mutex<File>>,
        request: Launch,
        gate: Arc<AtomicU8>,
        apply: A,
        terminate: T,
    ) -> Result<Self>
    where
        A: FnOnce() -> Result<()> + Send + 'static,
        T: Fn() -> Result<()> + Send + Sync + 'static,
    {
        let mut registered = None;
        match Self::start_registered(
            &mut registered,
            input,
            output,
            request,
            gate,
            apply,
            terminate,
        ) {
            Ok(()) => Ok(registered.expect("registered native control")),
            Err(error) => registered
                .expect("registered native control")
                .finish(Err(error))
                .map(|()| unreachable!("spawn failure retained")),
        }
    }
    pub fn start_registered<A, T>(
        registered: &mut Option<Self>,
        input: File,
        output: Arc<Mutex<File>>,
        request: Launch,
        gate: Arc<AtomicU8>,
        apply: A,
        terminate: T,
    ) -> Result<()>
    where
        A: FnOnce() -> Result<()> + Send + 'static,
        T: Fn() -> Result<()> + Send + Sync + 'static,
    {
        ensure!(registered.is_none(), "native control already registered");
        let (sender, receiver) = mpsc::channel();
        let state = Arc::new(State {
            input: Mutex::new(Some(input)),
            input_close_failed: AtomicBool::new(false),
            output,
            gate,
            sender: Arc::new(Mutex::new(Some(sender))),
            shutdown: AtomicBool::new(false),
            terminate: Box::new(terminate),
        });
        *registered = Some(Self {
            state,
            commit: None,
            reader: None,
        });
        let control = registered.as_mut().expect("registered native control");
        let worker_state = Arc::clone(&control.state);
        let original = request.clone();
        control.commit = Some(thread::Builder::new().name("native-commit".into()).spawn(
            move || {
                let result = caught(|| {
                    if receiver.recv().is_err() {
                        return Ok(());
                    }
                    if worker_state.shutdown.load(Ordering::SeqCst)
                        || worker_state.gate.load(Ordering::SeqCst) != COMMITTED
                    {
                        return Ok(());
                    }
                    apply()?;
                    let mut writer = worker_state
                        .output
                        .lock()
                        .map_err(|_| anyhow::anyhow!("original control writer lock poisoned"))?;
                    if !worker_state.shutdown.load(Ordering::SeqCst)
                        && worker_state.gate.load(Ordering::SeqCst) == COMMITTED
                    {
                        write_frame(&mut *writer, &Frame::new(&original, Message::Commit))?;
                    }
                    Ok(())
                });
                if result.is_err() {
                    combined([result, worker_state.force_stop()])
                } else {
                    result
                }
            },
        )?);
        let reader_state = Arc::clone(&control.state);
        control.reader = Some(thread::Builder::new().name("native-control".into()).spawn(
            move || {
                let mut input = reader_state
                    .input
                    .lock()
                    .map_err(|_| anyhow::anyhow!("original input ownership lock poisoned"))?
                    .take()
                    .context("original input already consumed")?;
                let result = caught(|| reader_state.read(&mut input, &request));
                let closed = crate::broker_retirement::close_file(input);
                reader_state
                    .input_close_failed
                    .store(closed.is_err(), Ordering::SeqCst);
                let revoked = if result.is_err() {
                    reader_state.force_stop()
                } else {
                    Ok(())
                };
                combined([result, revoked, reader_state.close_sender(), closed])
            },
        )?);
        Ok(())
    }
    pub fn join_commit(&mut self) -> Result<()> {
        joined(self.commit.take())
    }
    pub(crate) fn begin_retirement(&self) -> Result<()> {
        self.state.shutdown.store(true, Ordering::SeqCst);
        // Close admission immediately, including a currently running ACL guard.
        // A write already in flight is still covered by the original Job/exit proof.
        self.state.gate.store(STOPPED, Ordering::SeqCst);
        self.state.close_sender()
    }
    pub fn retire_until(&mut self, end: std::time::Instant) -> Result<Vec<Error>> {
        self.begin_retirement()?;
        while [&self.reader, &self.commit]
            .iter()
            .any(|task| task.as_ref().is_some_and(|task| !task.is_finished()))
        {
            ensure!(
                std::time::Instant::now() < end,
                "original control retirement expired"
            );
            thread::sleep(Duration::from_millis(5));
        }
        let mut errors: Vec<_> = [joined(self.reader.take()), joined(self.commit.take())]
            .into_iter()
            .filter_map(Result::err)
            .collect();
        let closure = (|| -> Result<()> {
            ensure!(
                !self.state.input_close_failed.load(Ordering::SeqCst),
                "original input first close failed"
            );
            if let Some(input) = self
                .state
                .input
                .lock()
                .map_err(|_| anyhow::anyhow!("original input ownership lock poisoned"))?
                .take()
            {
                crate::broker_retirement::close_file(input)?;
            }
            let _writer = self
                .state
                .output
                .try_lock()
                .map_err(|_| anyhow::anyhow!("original control writer not retired"))?;
            self.state.gate.store(STOPPED, Ordering::SeqCst);
            ensure!(
                std::time::Instant::now() < end,
                "original control retirement expired"
            );
            Ok(())
        })();
        if let Err(cause) = closure {
            errors.push(cause);
            return Err(Error::new(Failures(errors)));
        }
        Ok(errors)
    }
    pub fn finish(mut self, body_result: Result<()>) -> Result<()> {
        let revoked = if body_result.is_err() {
            self.state.force_stop()
        } else {
            Ok(())
        };
        self.state.shutdown.store(true, Ordering::SeqCst);
        let sender = self.state.close_sender();
        combined([
            body_result,
            revoked,
            sender,
            joined(self.reader.take()),
            joined(self.commit.take()),
        ])
    }
}
