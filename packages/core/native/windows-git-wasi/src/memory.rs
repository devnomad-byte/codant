//! A Store limiter charging the shared operation, including failed allocations.

use crate::budget::{Budget, Failure};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use wasmtime::{
    AsContext, AsContextMut, Engine, Error, ResourceLimiter, Result, Store, StoreContext,
    StoreContextMut,
};

struct Reservation {
    budget: Arc<Budget>,
    bytes: AtomicUsize,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.budget.release_memory(*self.bytes.get_mut());
    }
}

/// Wasmtime drops Store data before freeing instance allocations (48.0.5).
/// Keep a second reservation owner after the Store field, so quota cannot be
/// reused during that interval. Lending a context never lets callers move Store out.
pub struct AccountedStore<T: 'static> {
    store: Store<StoreData<T>>,
    _reservation: Arc<Reservation>,
}

pub struct StoreData<T> {
    pub data: T,
    limits: MemoryLimits,
}

impl<T: 'static> AccountedStore<T> {
    /// The owning runtime enables epoch instrumentation on this exact Engine.
    /// Keep the Store private, and derive interruption from its original budget.
    pub fn configure_epoch(&mut self) {
        let budget = self._reservation.budget.clone();
        self.store.epoch_deadline_callback(move |_| {
            budget.check().map_err(Error::msg)?;
            Ok(wasmtime::UpdateDeadline::Yield(1))
        });
        self.store.set_epoch_deadline(1);
    }

    pub fn new(engine: &Engine, budget: Arc<Budget>, data: T) -> Result<Self> {
        budget.check().map_err(Error::msg)?;
        let reservation = Arc::new(Reservation {
            budget: budget.clone(),
            bytes: AtomicUsize::new(0),
        });
        let limits = MemoryLimits {
            budget,
            reservation: reservation.clone(),
            linear: 0,
            table: 0,
            pending_linear: 0,
            pending_table: 0,
        };
        let mut store = Store::new(engine, StoreData { data, limits });
        store.limiter(|state| &mut state.limits);
        Ok(Self {
            store,
            _reservation: reservation,
        })
    }
}

impl<T: 'static> AsContext for AccountedStore<T> {
    type Data = StoreData<T>;
    fn as_context(&self) -> StoreContext<'_, Self::Data> {
        self.store.as_context()
    }
}

impl<T: 'static> AsContextMut for AccountedStore<T> {
    fn as_context_mut(&mut self) -> StoreContextMut<'_, Self::Data> {
        self.store.as_context_mut()
    }
}

/// One fixed Git instance, one memory and one function table per Store.
/// This accounts linear memory/table storage, not all Wasmtime/host allocations.
struct MemoryLimits {
    budget: Arc<Budget>,
    reservation: Arc<Reservation>,
    linear: usize,
    table: usize,
    pending_linear: usize,
    pending_table: usize,
}

impl MemoryLimits {
    fn reject(&self, reason: Failure) -> Error {
        Error::msg(self.budget.fail(reason))
    }
}

impl ResourceLimiter for MemoryLimits {
    fn memory_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> Result<bool> {
        self.budget.check().map_err(Error::msg)?;
        if current != self.linear || desired < current {
            return Err(self.reject(Failure::Unconfirmed));
        }
        if maximum.is_some_and(|max| desired > max) {
            return Err(self.reject(Failure::MemoryLimit));
        }
        let delta = desired - current;
        self.budget.reserve_memory(delta).map_err(Error::msg)?;
        self.reservation.bytes.fetch_add(delta, Ordering::Relaxed);
        self.pending_linear = delta;
        self.linear = desired;
        Ok(true)
    }

    fn memory_grow_failed(&mut self, _error: Error) -> Result<()> {
        self.budget.release_memory(self.pending_linear);
        self.reservation
            .bytes
            .fetch_sub(self.pending_linear, Ordering::Relaxed);
        self.linear -= self.pending_linear;
        self.pending_linear = 0;
        Err(self.reject(Failure::MemoryLimit))
    }

    fn table_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> Result<bool> {
        self.budget.check().map_err(Error::msg)?;
        let element = std::mem::size_of::<usize>();
        let old = current.checked_mul(element);
        let new = desired.checked_mul(element);
        let (Some(old), Some(new)) = (old, new) else {
            return Err(self.reject(Failure::MemoryLimit));
        };
        if old != self.table || new < old {
            return Err(self.reject(Failure::Unconfirmed));
        }
        if maximum.is_some_and(|max| desired > max) {
            return Err(self.reject(Failure::MemoryLimit));
        }
        let delta = new - old;
        self.budget.reserve_memory(delta).map_err(Error::msg)?;
        self.reservation.bytes.fetch_add(delta, Ordering::Relaxed);
        self.pending_table = delta;
        self.table = new;
        Ok(true)
    }

    fn table_grow_failed(&mut self, _error: Error) -> Result<()> {
        self.budget.release_memory(self.pending_table);
        self.reservation
            .bytes
            .fetch_sub(self.pending_table, Ordering::Relaxed);
        self.table -= self.pending_table;
        self.pending_table = 0;
        Err(self.reject(Failure::MemoryLimit))
    }

    fn instances(&self) -> usize {
        1
    }
    fn tables(&self) -> usize {
        1
    }
    fn memories(&self) -> usize {
        1
    }
}
