//! Bounded output shared by one Store's handles and its original execution owner.

#[path = "output_stream.rs"]
mod stream;

use crate::budget::{Budget, Failure};
use std::io;
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::Notify;

const MAX_CAPACITY: usize = 64 * 1024;

struct State {
    bytes: Vec<u8>,
    head: usize,
    length: usize,
    reader_closed: bool,
    finished: bool,
}

struct Shared {
    budget: Arc<Budget>,
    state: Mutex<State>,
    changed: Notify,
    reserved: usize,
}

/// The only object allowed to attest that this Store and its descendants ended.
pub struct OutputOwner {
    shared: Arc<Shared>,
    finished: bool,
}

/// The parent consumes accepted bytes here; reads never charge output again.
pub struct OutputReader {
    shared: Arc<Shared>,
}

/// Cloning or dropping a stream handle never declares execution complete.
#[derive(Clone)]
pub struct OutputWriter {
    shared: Arc<Shared>,
}

pub fn bounded_output(
    budget: Arc<Budget>,
    capacity: usize,
) -> Result<(OutputOwner, OutputReader, OutputWriter), Failure> {
    if capacity == 0 || capacity > MAX_CAPACITY {
        return Err(budget.fail(Failure::Unconfirmed));
    }
    budget.reserve_memory(capacity)?;
    let mut bytes = Vec::new();
    if bytes.try_reserve_exact(capacity).is_err() {
        budget.release_memory(capacity);
        return Err(budget.fail(Failure::MemoryLimit));
    }
    let reserved = bytes.capacity();
    if let Err(reason) = budget.reserve_memory(reserved - capacity) {
        drop(bytes);
        budget.release_memory(capacity);
        return Err(reason);
    }
    bytes.resize(capacity, 0);
    let shared = Arc::new(Shared {
        budget,
        state: Mutex::new(State {
            bytes,
            head: 0,
            length: 0,
            reader_closed: false,
            finished: false,
        }),
        changed: Notify::new(),
        reserved,
    });
    Ok((
        OutputOwner {
            shared: shared.clone(),
            finished: false,
        },
        OutputReader {
            shared: shared.clone(),
        },
        OutputWriter { shared },
    ))
}

fn broken_pipe() -> io::Error {
    // Wasmtime 48's P1 conversion recognizes raw OS errors, but does not map
    // ErrorKind::BrokenPipe or StreamError::Closed to EPIPE on Windows.
    #[cfg(windows)]
    return io::Error::from_raw_os_error(windows_sys::Win32::Foundation::ERROR_BROKEN_PIPE as i32);
    #[cfg(not(windows))]
    io::Error::new(io::ErrorKind::BrokenPipe, "output reader closed")
}

impl Shared {
    fn state(&self) -> io::Result<MutexGuard<'_, State>> {
        self.state
            .lock()
            .map_err(|_| io::Error::other(self.budget.fail(Failure::Unconfirmed)))
    }

    fn check(&self, state: &State) -> io::Result<()> {
        self.budget.check().map_err(io::Error::other)?;
        if state.reader_closed || state.finished {
            return Err(broken_pipe());
        }
        Ok(())
    }

    fn capacity(&self) -> io::Result<usize> {
        let state = self.state()?;
        self.check(&state)?;
        Ok(state.bytes.len() - state.length)
    }

    fn write(&self, bytes: &[u8], partial: bool) -> io::Result<usize> {
        let mut state = self.state()?;
        self.check(&state)?;
        let free = state.bytes.len() - state.length;
        let length = if partial {
            bytes.len().min(free)
        } else {
            bytes.len()
        };
        if length > free || (length == 0 && !bytes.is_empty()) {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        // Acceptance, accounting and insertion form one synchronous operation.
        self.budget
            .charge_output(length)
            .map_err(io::Error::other)?;
        let start = (state.head + state.length) % state.bytes.len();
        let first = length.min(state.bytes.len() - start);
        state.bytes[start..start + first].copy_from_slice(&bytes[..first]);
        state.bytes[..length - first].copy_from_slice(&bytes[first..length]);
        state.length += length;
        drop(state);
        self.changed.notify_waiters();
        Ok(length)
    }

    fn flush(&self) -> io::Result<()> {
        let state = self.state()?;
        self.check(&state)
    }

    async fn writable(&self) {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            match self.capacity() {
                Ok(0) => {}
                _ => return,
            }
            tokio::select! {
                _ = changed => {},
                _ = self.budget.failed() => return,
            }
        }
    }
}

impl OutputOwner {
    /// Call only after actual Store termination and all descendant joins.
    pub fn finish(&mut self) {
        if let Ok(mut state) = self.shared.state() {
            state.finished = true;
            self.finished = true;
        }
        self.shared.changed.notify_waiters();
    }
}

impl Drop for OutputOwner {
    fn drop(&mut self) {
        if !self.finished {
            self.shared.budget.fail(Failure::Unconfirmed);
            self.shared.changed.notify_waiters();
        }
    }
}

impl OutputReader {
    /// Zero means confirmed EOF, never temporarily empty or failed execution.
    pub async fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        self.shared.budget.check().map_err(io::Error::other)?;
        if out.is_empty() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        loop {
            let changed = self.shared.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let mut state = self.shared.state()?;
                self.shared.budget.check().map_err(io::Error::other)?;
                if state.reader_closed {
                    return Err(broken_pipe());
                }
                if state.length != 0 {
                    let length = out.len().min(state.length);
                    let first = length.min(state.bytes.len() - state.head);
                    out[..first].copy_from_slice(&state.bytes[state.head..state.head + first]);
                    out[first..length].copy_from_slice(&state.bytes[..length - first]);
                    state.head = (state.head + length) % state.bytes.len();
                    state.length -= length;
                    drop(state);
                    self.shared.changed.notify_waiters();
                    return Ok(length);
                }
                if state.finished {
                    return Ok(0);
                }
            }
            tokio::select! {
                _ = changed => {},
                _ = self.shared.budget.failed() => {},
            }
        }
    }

    /// Early stop closes only this pipe's reader, not its execution owner.
    pub fn close(&mut self) {
        if let Ok(mut state) = self.shared.state() {
            state.reader_closed = true;
        }
        self.shared.changed.notify_waiters();
    }
}

impl Drop for OutputReader {
    fn drop(&mut self) {
        self.close();
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        let state = self
            .state
            .get_mut()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        drop(std::mem::take(&mut state.bytes));
        self.budget.release_memory(self.reserved);
    }
}
