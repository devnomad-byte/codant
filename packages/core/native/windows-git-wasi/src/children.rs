//! Original owners for fixed-Git child instances; no native processes are started.

use crate::budget::{Budget, Failure};
use crate::output::{OutputOwner, OutputReader, OutputWriter, bounded_output};
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::runtime::Handle;
use tokio::sync::{Mutex as AsyncMutex, Notify};
use tokio::task::{AbortHandle, JoinHandle};

const MAX_CHILDREN: usize = 128;
const OUTPUT_CAPACITY: usize = 64 * 1024;
const MAX_READ: usize = 4096;

type Exit = Result<i32, Failure>;

struct Joined {
    task: Option<JoinHandle<Exit>>,
    result: Option<Exit>,
}

struct Entry {
    reader: AsyncMutex<OutputReader>,
    closed: AtomicBool,
    closing: Notify,
    joined: AsyncMutex<Joined>,
    abort: AbortHandle,
}

impl Entry {
    fn request_close(&self) {
        self.closed.store(true, Ordering::Release);
        self.closing.notify_waiters();
    }

    async fn close(&self) {
        // Wake a read before waiting for its reader lock. Closing the read side
        // never cancels the execution task or attests that it has terminated.
        self.request_close();
        self.reader.lock().await.close();
    }
}

#[derive(Default)]
struct State {
    entries: BTreeMap<i32, Arc<Entry>>,
    draining: bool,
}

/// Keep an Arc to this object outside the parent's Store. Drop the Store first,
/// then drive drain to completion before finishing that parent's OutputOwner.
pub struct Children {
    budget: Arc<Budget>,
    state: Mutex<State>,
    drain_lock: AsyncMutex<()>,
}

impl Children {
    pub fn new(budget: Arc<Budget>) -> Self {
        Self {
            budget,
            state: Mutex::new(State::default()),
            drain_lock: AsyncMutex::new(()),
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| {
            self.budget.fail(Failure::Unconfirmed);
            poisoned.into_inner()
        })
    }

    fn invalid(&self) -> Failure {
        self.budget.fail(Failure::Unconfirmed)
    }

    fn entry(&self, id: i32) -> Result<Arc<Entry>, Failure> {
        self.state()
            .entries
            .get(&id)
            .cloned()
            .ok_or_else(|| self.invalid())
    }

    /// The trusted runner owns Store termination, descendant drain, and only
    /// then OutputOwner::finish. No guest-selected executable is accepted here.
    pub fn start<F>(&self, run: F) -> Result<i32, Failure>
    where
        F: FnOnce(OutputOwner, OutputWriter) -> Pin<Box<dyn Future<Output = Exit> + Send>>,
    {
        let runtime = Handle::try_current().map_err(|_| self.invalid())?;
        let mut state = self.state();
        self.budget.check()?;
        if state.draining {
            return Err(self.invalid());
        }
        if state.entries.len() >= MAX_CHILDREN {
            return Err(self.budget.fail(Failure::MemoryLimit));
        }
        let id = self.budget.next_instance()?;
        let (owner, reader, writer) = bounded_output(self.budget.clone(), OUTPUT_CAPACITY)?;
        let task = runtime.spawn(run(owner, writer));
        let abort = task.abort_handle();
        state.entries.insert(
            id,
            Arc::new(Entry {
                reader: AsyncMutex::new(reader),
                closed: AtomicBool::new(false),
                closing: Notify::new(),
                joined: AsyncMutex::new(Joined {
                    task: Some(task),
                    result: None,
                }),
                abort,
            }),
        );
        // Even if cancellation arrived during spawn, the original task is now
        // in the table and must be joined by drain, not detached on error.
        self.budget.check()?;
        Ok(id)
    }

    pub async fn read(&self, id: i32, out: &mut [u8]) -> Result<usize, Failure> {
        self.budget.check()?;
        if out.is_empty() || out.len() > MAX_READ {
            return Err(self.invalid());
        }
        let entry = self.entry(id)?;
        let closing = entry.closing.notified();
        tokio::pin!(closing);
        closing.as_mut().enable();
        if entry.closed.load(Ordering::Acquire) {
            return Err(self.invalid());
        }
        let mut reader = tokio::select! {
            reason = self.budget.failed() => return Err(reason),
            _ = closing.as_mut() => return Err(self.invalid()),
            reader = entry.reader.lock() => reader,
        };
        if entry.closed.load(Ordering::Acquire) {
            return Err(self.invalid());
        }
        let result = tokio::select! {
            reason = self.budget.failed() => return Err(reason),
            _ = closing.as_mut() => return Err(self.invalid()),
            result = reader.read(out) => result,
        };
        // OutputReader propagates the shared budget. Other IO failures cannot
        // become ordinary EOF or a successful submodule status result.
        self.budget.check()?;
        result.map_err(|_| self.invalid())
    }

    pub async fn close_output(&self, id: i32) -> Result<(), Failure> {
        let entry = self.entry(id)?;
        entry.close().await;
        self.budget.check()
    }

    async fn join(&self, entry: &Entry, cancellable: bool) -> Exit {
        let mut joined = if cancellable {
            tokio::select! {
                reason = self.budget.failed() => return Err(reason),
                joined = entry.joined.lock() => joined,
            }
        } else {
            entry.joined.lock().await
        };
        if let Some(result) = joined.result {
            return result;
        }
        let Some(task) = joined.task.as_mut() else {
            return Err(self.invalid());
        };
        // Tokio documents &mut JoinHandle as cancellation safe. The handle
        // stays in this Entry while select waits and if its waiter is dropped.
        let terminal = if cancellable {
            tokio::select! {
                reason = self.budget.failed() => return Err(reason),
                result = task => result,
            }
        } else {
            task.await
        };
        let result = match terminal {
            Ok(Ok(code)) if (0..=255).contains(&code) => Ok(code),
            Ok(Err(reason)) => Err(self.budget.fail(reason)),
            _ => Err(self.invalid()),
        };
        // No await separates terminal observation from retaining its result.
        // A later drain can use this fact if another waiter won the race.
        joined.task = None;
        joined.result = Some(result);
        result
    }

    fn remove_terminal(&self, id: i32, entry: &Arc<Entry>) {
        let mut state = self.state();
        if state
            .entries
            .get(&id)
            .is_some_and(|current| Arc::ptr_eq(current, entry))
        {
            state.entries.remove(&id);
        }
    }

    pub async fn wait(&self, id: i32) -> Exit {
        self.budget.check()?;
        let entry = self.entry(id)?;
        let result = self.join(&entry, true).await;
        // A budget interruption leaves task=Some. It is not an exit receipt.
        // try_lock avoids another await between checking that fact and removal.
        if let Ok(joined) = entry.joined.try_lock() {
            if joined.result.is_some() {
                self.remove_terminal(id, &entry);
            }
        }
        self.budget.check()?;
        result
    }

    /// Stop admission, close every pipe before joining any child, and join even
    /// after cancellation/deadline. Calling this again continues the same owners.
    pub async fn drain(&self) -> Result<(), Failure> {
        let _drain = self.drain_lock.lock().await;
        let entries = {
            let mut state = self.state();
            state.draining = true;
            state
                .entries
                .iter()
                .map(|(&id, entry)| (id, entry.clone()))
                .collect::<Vec<_>>()
        };
        for (_, entry) in &entries {
            entry.request_close();
        }
        for (_, entry) in &entries {
            entry.close().await;
        }
        let mut failure = None;
        for (id, entry) in entries {
            if let Err(reason) = self.join(&entry, false).await {
                failure.get_or_insert(reason);
            }
            self.remove_terminal(id, &entry);
        }
        self.budget.check()?;
        failure.map_or(Ok(()), Err)
    }
}

impl Drop for Children {
    fn drop(&mut self) {
        let state = self
            .state
            .get_mut()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.entries.is_empty() {
            self.budget.fail(Failure::Unconfirmed);
            for entry in state.entries.values() {
                entry.request_close();
                entry.abort.abort();
            }
        }
        // Abort is only best effort on this erroneous Drop path. No output is
        // marked finished, no join is invented, and the budget stays failed.
    }
}
