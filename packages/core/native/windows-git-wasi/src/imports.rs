//! Actual fixed-Git identity/path imports and the per-Store execution context.

use crate::budget::Failure;
use crate::identity::Identity;
use crate::memory::{AccountedStore, StoreData};
use crate::namespace::{MapOperation, Namespace};
use crate::runtime::ChildContext;
use crate::windows_path::{LogicalPath, MAX_PATH_BYTES};
use std::io;
use std::ops::Range;
use std::sync::Arc;
use wasmtime::{Caller, Engine, Error, Linker, Result};
use wasmtime_wasi::p1::{self, WasiP1Ctx};

// WASI SDK 34 wasi/wasip1.h values, not Windows or native CRT errno values.
const EACCES: i32 = 2;
const EFAULT: i32 = 21;
const EILSEQ: i32 = 25;
const EINVAL: i32 = 28;
const EIO: i32 = 29;
const ENAMETOOLONG: i32 = 37;
const ENOBUFS: i32 = 42;
const ENOENT: i32 = 44;
const ENOTDIR: i32 = 54;
const ENOTSUP: i32 = 58;
const RESPONSE_LIMIT: usize = 24 + 2 * MAX_PATH_BYTES;
const MODULE: &str = "codant_git_v1";

/// Only the trusted runtime builds this state. No guest request can replace its
/// original namespace, identity, deadline, or initial working directory.
pub struct Instance {
    wasi: WasiP1Ctx,
    namespace: Arc<Namespace>,
    identity: Arc<Identity>,
    initial_cwd: String,
    id: i32,
    pub(crate) execution: ChildContext,
}

/// The supplied P1 context must have been built with this namespace's readonly
/// handles and the operation's bounded IO. No ambient environment is inherited here.
pub(crate) fn create_store(
    engine: &Engine,
    wasi: WasiP1Ctx,
    namespace: Arc<Namespace>,
    identity: Arc<Identity>,
    initial_cwd: &str,
    execution: ChildContext,
) -> Result<AccountedStore<Instance>> {
    let logical = LogicalPath::absolute(initial_cwd)?;
    if logical.text() != initial_cwd {
        return Err(Error::msg("Git initial cwd is not canonical"));
    }
    let cwd = namespace.resolve(initial_cwd, "", ".", MapOperation::Chdir)?;
    let budget = namespace.budget.clone();
    let id = budget.next_instance().map_err(Error::msg)?;
    AccountedStore::new(
        engine,
        budget,
        Instance {
            wasi,
            namespace,
            identity,
            initial_cwd: cwd.response.logical,
            id,
            execution,
        },
    )
}

/// Register the original P1 implementation and all four real identity/path
/// imports. The runtime also registers the four status imports before linking.
pub fn add_to_linker(linker: &mut Linker<StoreData<Instance>>) -> Result<()> {
    p1::add_to_linker_async(linker, |state| &mut state.data.wasi)?;
    // Upstream P1 rejects statuses >=126. Git legitimately uses 128, including
    // ordinary exits that its early submodule detection is allowed to ignore.
    linker.allow_shadowing(true);
    let exit_registration = linker
        .func_wrap(
            "wasi_snapshot_preview1",
            "proc_exit",
            |caller: Caller<'_, StoreData<Instance>>, status: i32| -> Result<()> {
                let budget = &caller.data().data.namespace.budget;
                budget.check().map_err(Error::msg)?;
                if status as u32 > 255 {
                    return Err(Error::msg(budget.fail(Failure::Unconfirmed)));
                }
                Err(wasmtime_wasi::I32Exit(status).into())
            },
        )
        .map(|_| ());
    linker.allow_shadowing(false);
    exit_registration?;
    linker.func_wrap(
        MODULE,
        "instance_id",
        |caller: Caller<'_, StoreData<Instance>>| {
            let instance = &caller.data().data;
            instance.namespace.budget.check().map_err(Error::msg)?;
            let id = instance.id;
            instance.namespace.budget.check().map_err(Error::msg)?;
            Ok::<i32, Error>(id)
        },
    )?;
    linker.func_wrap(MODULE, "identity_get", identity_get)?;
    linker.func_wrap(MODULE, "path_owned", path_owned)?;
    linker.func_wrap(MODULE, "path_map", path_map)?;
    Ok(())
}

/// The memory is obtained from this Caller, so it always belongs to this Store.
/// No reference escapes this synchronous call or survives a guest memory growth.
fn invoke(
    mut caller: Caller<'_, StoreData<Instance>>,
    operation: impl FnOnce(&mut [u8], &Instance) -> std::result::Result<i32, i32>,
) -> Result<i32> {
    caller
        .data()
        .data
        .namespace
        .budget
        .check()
        .map_err(Error::msg)?;
    let memory = caller
        .get_export("memory")
        .and_then(|value| value.into_memory());
    let memory = memory.ok_or_else(|| {
        Error::msg(
            caller
                .data()
                .data
                .namespace
                .budget
                .fail(Failure::Unconfirmed),
        )
    })?;
    let (bytes, state) = memory.data_and_store_mut(&mut caller);
    let result = operation(bytes, &state.data).unwrap_or_else(|errno| -errno);
    // A swallowed Git filesystem error cannot turn a boundary or budget failure
    // into success. The same rule applies after an identity/file system call.
    state.data.namespace.budget.check().map_err(Error::msg)?;
    Ok(result)
}

pub(crate) fn region(
    memory: &[u8],
    pointer: i32,
    length: i32,
) -> std::result::Result<Range<usize>, i32> {
    let start = pointer as u32 as usize;
    let size = length as u32 as usize;
    let end = start.checked_add(size).ok_or(EFAULT)?;
    if end > memory.len() {
        return Err(EFAULT);
    }
    Ok(start..end)
}

pub(crate) fn text(
    memory: &[u8],
    pointer: i32,
    length: i32,
    empty_allowed: bool,
) -> std::result::Result<&str, i32> {
    let length_unsigned = length as u32 as usize;
    if length_unsigned > MAX_PATH_BYTES {
        return Err(ENAMETOOLONG);
    }
    let bytes = &memory[region(memory, pointer, length)?];
    if (!empty_allowed && bytes.is_empty()) || bytes.contains(&0) {
        return Err(EINVAL);
    }
    std::str::from_utf8(bytes).map_err(|_| EILSEQ)
}

fn identity_get(
    caller: Caller<'_, StoreData<Instance>>,
    field: i32,
    pointer: i32,
    capacity: i32,
) -> Result<i32> {
    invoke(caller, |memory, instance| {
        if capacity as u32 as usize > MAX_PATH_BYTES {
            return Err(EINVAL);
        }
        let output = region(memory, pointer, capacity)?;
        let value = instance
            .identity
            .field(field as u32)
            .map_err(|_| EINVAL)?
            .as_bytes();
        if value.len() > output.len() {
            return Err(ENOBUFS);
        }
        memory[output.start..output.start + value.len()].copy_from_slice(value);
        Ok(value.len() as i32)
    })
}

fn path_owned(caller: Caller<'_, StoreData<Instance>>, pointer: i32, length: i32) -> Result<i32> {
    invoke(caller, |memory, instance| {
        let path = text(memory, pointer, length, false)?;
        // The guest has already resolved its own changing cwd. Never resolve
        // an ambiguous relative ownership request against only the launch cwd.
        let logical = LogicalPath::absolute(path).map_err(|_| EINVAL)?;
        if logical.text() != path {
            return Err(EINVAL);
        }
        let resolved = instance
            .namespace
            .resolve(&instance.initial_cwd, "", path, MapOperation::Stat)
            .map_err(errno)?;
        let Some(file) = resolved.as_file() else {
            instance.namespace.budget.fail(Failure::ReadBoundary);
            return Err(EACCES);
        };
        match instance.identity.owns(file) {
            Ok(owned) => Ok(i32::from(owned)),
            Err(_) => {
                instance.namespace.budget.fail(Failure::ReadBoundary);
                Err(EACCES)
            }
        }
    })
}

#[allow(clippy::too_many_arguments)] // Fixed, reviewed seven-parameter guest ABI.
fn path_map(
    caller: Caller<'_, StoreData<Instance>>,
    cwd_pointer: i32,
    cwd_length: i32,
    path_pointer: i32,
    path_length: i32,
    operation: i32,
    output_pointer: i32,
    output_capacity: i32,
) -> Result<i32> {
    invoke(caller, |memory, instance| {
        if output_capacity as u32 as usize > RESPONSE_LIMIT {
            return Err(EINVAL);
        }
        let output = region(memory, output_pointer, output_capacity)?;
        let operation = MapOperation::try_from(operation as u32).map_err(errno)?;
        let cwd = text(memory, cwd_pointer, cwd_length, true)?;
        let path = text(memory, path_pointer, path_length, false)?;
        let resolved = instance
            .namespace
            .resolve(&instance.initial_cwd, cwd, path, operation)
            .map_err(errno)?;
        // Resolving consumes all input before writing: overlapping guest input
        // and output regions are safe, and encode rejects a short buffer first.
        let size = resolved
            .response
            .encode(&mut memory[output])
            .map_err(|_| ENOBUFS)?;
        Ok(size as i32)
    })
}

fn errno(error: io::Error) -> i32 {
    match error.kind() {
        io::ErrorKind::NotFound => ENOENT,
        io::ErrorKind::NotADirectory => ENOTDIR,
        io::ErrorKind::PermissionDenied => EACCES,
        io::ErrorKind::InvalidInput => EINVAL,
        io::ErrorKind::InvalidData => EILSEQ,
        io::ErrorKind::Unsupported => ENOTSUP,
        _ => EIO,
    }
}
