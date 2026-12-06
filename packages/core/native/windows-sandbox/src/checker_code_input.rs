//! Sole, interruptible reader for one concrete code-owner control pipe.
use crate::{
    checker_code_protocol::{CodeFrame, CodeMessage},
    protocol::MAX_FRAME,
};
use anyhow::{Context, Result, ensure};
use std::{
    fs::File,
    io::{self, Read},
    os::windows::io::AsRawHandle,
    ptr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED},
    System::Pipes::PeekNamedPipe,
};
struct State {
    input: Mutex<Option<File>>,
    stopped: AtomicBool,
    explicit: AtomicBool,
    shutdown: AtomicBool,
}
pub(crate) struct CodeInput {
    state: Arc<State>,
    reader: Option<JoinHandle<Result<()>>>,
}
impl CodeInput {
    pub fn register(slot: &mut Option<Self>, input: File, original: CodeFrame) -> Result<()> {
        ensure!(slot.is_none(), "code input already registered");
        *slot = Some(Self {
            state: Arc::new(State {
                input: Mutex::new(Some(input)),
                stopped: AtomicBool::new(false),
                explicit: AtomicBool::new(false),
                shutdown: AtomicBool::new(false),
            }),
            reader: None,
        });
        let owner = slot.as_mut().expect("registered code input");
        let state = Arc::clone(&owner.state);
        owner.reader = Some(
            thread::Builder::new()
                .name("checker-code-input".into())
                .spawn(move || {
                    let mut input = state
                        .input
                        .lock()
                        .map_err(|_| anyhow::anyhow!("code input lock poisoned"))?
                        .take()
                        .context("code input already consumed")?;
                    let result = read(&mut input, &state, &original);
                    if result.is_err() {
                        state.stopped.store(true, Ordering::SeqCst);
                    }
                    crate::broker_retirement::combined([
                        result,
                        crate::broker_retirement::close_file(input),
                    ])
                })?,
        );
        Ok(())
    }
    pub fn stopped(&self) -> bool {
        self.state.stopped.load(Ordering::SeqCst)
    }
    pub fn explicit_close(&self) -> bool {
        self.state.explicit.load(Ordering::SeqCst)
    }
    pub fn shutdown(&self) {
        self.state.shutdown.store(true, Ordering::SeqCst);
    }
    pub fn close_until(&mut self, end: Instant) -> Result<()> {
        self.shutdown();
        while self.reader.as_ref().is_some_and(|task| !task.is_finished()) {
            ensure!(
                Instant::now() < end,
                "original code input retirement expired"
            );
            thread::sleep(Duration::from_millis(5));
        }
        let joined = if let Some(task) = self.reader.take() {
            task.join()
                .map_err(|_| anyhow::anyhow!("original code reader panicked"))?
        } else {
            Ok(())
        };
        let leftover = self
            .state
            .input
            .lock()
            .map_err(|_| anyhow::anyhow!("original code input owner poisoned"))?
            .take();
        crate::broker_retirement::combined([
            joined,
            leftover.map_or(Ok(()), crate::broker_retirement::close_file),
        ])
    }
}
fn read(input: &mut File, state: &State, original: &CodeFrame) -> Result<()> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 65536];
    loop {
        if state.shutdown.load(Ordering::SeqCst) {
            return Ok(());
        }
        if bytes.len() >= 4 {
            let length =
                u32::from_le_bytes(bytes[..4].try_into().expect("code frame header")) as usize;
            ensure!(
                (1..=MAX_FRAME).contains(&length),
                "invalid code control frame size"
            );
            if bytes.len() >= length + 4 {
                let frame: CodeFrame = serde_json::from_slice(&bytes[4..length + 4])?;
                frame.matches(original)?;
                ensure!(
                    matches!(frame.message, CodeMessage::CodeClose) && bytes.len() == length + 4,
                    "invalid extra code control message"
                );
                state.explicit.store(true, Ordering::SeqCst);
                state.stopped.store(true, Ordering::SeqCst);
                return Ok(());
            }
        }
        let mut available = 0;
        if unsafe {
            PeekNamedPipe(
                input.as_raw_handle() as _,
                ptr::null_mut(),
                0,
                ptr::null_mut(),
                &mut available,
                ptr::null_mut(),
            )
        } == 0
        {
            let error = io::Error::last_os_error();
            ensure!(
                matches!(error.raw_os_error(), Some(v) if v == ERROR_BROKEN_PIPE as i32 || v == ERROR_PIPE_NOT_CONNECTED as i32)
                    && bytes.is_empty(),
                "code control EOF/error inside frame: {error}"
            );
            state.stopped.store(true, Ordering::SeqCst);
            return Ok(());
        }
        if available == 0 {
            thread::sleep(Duration::from_millis(5));
            continue;
        }
        let count = (available as usize)
            .min(chunk.len())
            .min(MAX_FRAME + 4 - bytes.len());
        ensure!(count > 0, "code control buffer exhausted");
        let received = input.read(&mut chunk[..count])?;
        ensure!(received > 0, "unexpected code control EOF");
        bytes.extend_from_slice(&chunk[..received]);
    }
}
