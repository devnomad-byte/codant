//! One operation's deadline, sticky failure and cumulative resource accounting.

use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;
use tokio::sync::Notify;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Failure {
    Cancelled,
    Deadline,
    OutputLimit,
    MemoryLimit,
    ReadBoundary,
    Unconfirmed,
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Cancelled => "Git operation cancelled",
            Self::Deadline => "Git operation deadline exceeded",
            Self::OutputLimit => "Git operation output budget exceeded",
            Self::MemoryLimit => "Git operation memory budget exceeded",
            Self::ReadBoundary => "Git operation read boundary or source identity failed",
            Self::Unconfirmed => "Git operation resource state unconfirmed",
        })
    }
}
impl std::error::Error for Failure {}

struct State {
    output_used: usize,
    memory_used: usize,
    next_instance: i32,
    failure: Option<Failure>,
}

/// Share this exact owner with every child Store and every output stream.
pub struct Budget {
    deadline: Instant,
    output_limit: usize,
    memory_limit: usize,
    state: Mutex<State>,
    changed: Notify,
}

impl Budget {
    pub fn new(deadline: Instant, output_limit: usize, memory_limit: usize) -> Arc<Self> {
        Arc::new(Self {
            deadline,
            output_limit,
            memory_limit,
            state: Mutex::new(State {
                output_used: 0,
                memory_used: 0,
                next_instance: 1,
                failure: None,
            }),
            changed: Notify::new(),
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| {
            let mut state = poisoned.into_inner();
            state.failure.get_or_insert(Failure::Unconfirmed);
            self.changed.notify_waiters();
            state
        })
    }

    fn guard(&self, state: &mut State) -> Result<(), Failure> {
        if state.failure.is_none() && Instant::now() >= self.deadline {
            state.failure = Some(Failure::Deadline);
            self.changed.notify_waiters();
        }
        state.failure.map_or(Ok(()), Err)
    }

    pub fn check(&self) -> Result<(), Failure> {
        self.guard(&mut self.state())
    }

    /// Includes intermediate child stdout, not just the root's delivered bytes.
    pub fn output_used(&self) -> usize {
        self.state().output_used
    }

    pub fn fail(&self, reason: Failure) -> Failure {
        let actual = *self.state().failure.get_or_insert(reason);
        self.changed.notify_waiters();
        actual
    }

    /// Waiters register before inspecting state, so cancellation cannot be lost.
    pub async fn failed(&self) -> Failure {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if let Err(reason) = self.check() {
                return reason;
            }
            tokio::select! {
                _ = changed => {},
                _ = tokio::time::sleep_until(self.deadline.into()) => {},
            }
        }
    }

    /// Charge only bytes actually accepted by an output buffer, never its reads.
    pub fn charge_output(&self, bytes: usize) -> Result<(), Failure> {
        let mut state = self.state();
        self.guard(&mut state)?;
        if bytes > self.output_limit - state.output_used {
            state.failure = Some(Failure::OutputLimit);
            self.changed.notify_waiters();
            return Err(Failure::OutputLimit);
        }
        state.output_used += bytes;
        Ok(())
    }

    pub fn next_instance(&self) -> Result<i32, Failure> {
        let mut state = self.state();
        self.guard(&mut state)?;
        let id = state.next_instance;
        let Some(next) = id.checked_add(1) else {
            state.failure = Some(Failure::Unconfirmed);
            self.changed.notify_waiters();
            return Err(Failure::Unconfirmed);
        };
        state.next_instance = next;
        Ok(id)
    }

    pub(crate) fn reserve_memory(&self, bytes: usize) -> Result<(), Failure> {
        let mut state = self.state();
        self.guard(&mut state)?;
        if bytes > self.memory_limit - state.memory_used {
            state.failure = Some(Failure::MemoryLimit);
            self.changed.notify_waiters();
            return Err(Failure::MemoryLimit);
        }
        state.memory_used += bytes;
        Ok(())
    }

    pub(crate) fn release_memory(&self, bytes: usize) {
        let mut state = self.state();
        match state.memory_used.checked_sub(bytes) {
            Some(remaining) => state.memory_used = remaining,
            None => {
                state.failure.get_or_insert(Failure::Unconfirmed);
                self.changed.notify_waiters();
            }
        }
    }
}
