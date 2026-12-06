//! Four real parent-owned status imports for the fixed Git module.

use crate::budget::Failure;
use crate::imports::{Instance, region, text};
use crate::memory::StoreData;
use crate::runtime::{ChildContext, Runtime};
use wasmtime::{Caller, Error, Linker, Memory, Result};

type GitCaller<'a> = Caller<'a, StoreData<Instance>>;

fn context(caller: &GitCaller<'_>) -> Result<ChildContext> {
    let context = caller.data().data.execution.clone();
    context.runtime.budget().check().map_err(Error::msg)?;
    Ok(context)
}

fn malformed(context: &ChildContext) -> Error {
    Error::msg(context.runtime.budget().fail(Failure::Unconfirmed))
}

fn memory(caller: &mut GitCaller<'_>, context: &ChildContext) -> Result<Memory> {
    caller
        .get_export("memory")
        .and_then(|value| value.into_memory())
        .ok_or_else(|| malformed(context))
}

pub(crate) fn add_to_linker(linker: &mut Linker<StoreData<Instance>>) -> Result<()> {
    linker.func_wrap("codant_git_v1", "status_start", start)?;
    linker.func_wrap_async(
        "codant_git_v1",
        "status_read",
        |mut caller, (id, pointer, capacity): (i32, i32, i32)| {
            Box::new(async move {
                let context = context(&caller)?;
                if !(1..=4096).contains(&capacity) {
                    return Err(malformed(&context));
                }
                let memory = memory(&mut caller, &context)?;
                region(memory.data(&caller), pointer, capacity).map_err(|_| malformed(&context))?;
                let mut buffer = [0u8; 4096];
                let count = context
                    .children
                    .read(id, &mut buffer[..capacity as usize])
                    .await
                    .map_err(Error::msg)?;
                context.runtime.budget().check().map_err(Error::msg)?;
                // Re-borrow only after await; no guest memory reference is retained.
                let output = region(memory.data(&caller), pointer, count as i32)
                    .map_err(|_| malformed(&context))?;
                memory.data_mut(&mut caller)[output].copy_from_slice(&buffer[..count]);
                context.runtime.budget().check().map_err(Error::msg)?;
                Ok::<i32, Error>(count as i32)
            })
        },
    )?;
    linker.func_wrap_async(
        "codant_git_v1",
        "status_close_output",
        |caller, (id,): (i32,)| {
            Box::new(async move {
                let context = context(&caller)?;
                context
                    .children
                    .close_output(id)
                    .await
                    .map_err(Error::msg)?;
                context.runtime.budget().check().map_err(Error::msg)?;
                Ok::<i32, Error>(0)
            })
        },
    )?;
    linker.func_wrap_async("codant_git_v1", "status_wait", |caller, (id,): (i32,)| {
        Box::new(async move {
            let context = context(&caller)?;
            let exit = context.children.wait(id).await.map_err(Error::msg)?;
            context.runtime.budget().check().map_err(Error::msg)?;
            Ok::<i32, Error>(exit)
        })
    })?;
    Ok(())
}

fn start(
    mut caller: GitCaller<'_>,
    cwd_pointer: i32,
    cwd_length: i32,
    env_pointer: i32,
    env_length: i32,
    ignore_untracked: i32,
) -> Result<i32> {
    let context = context(&caller)?;
    if !(0..=1).contains(&ignore_untracked) || env_length as u32 > 65536 {
        return Err(malformed(&context));
    }
    let memory = memory(&mut caller, &context)?;
    let bytes = memory.data(&caller);
    let cwd = text(bytes, cwd_pointer, cwd_length, false).map_err(|_| malformed(&context))?;
    let environment =
        &bytes[region(bytes, env_pointer, env_length).map_err(|_| malformed(&context))?];
    let id = Runtime::start_child(&context, cwd, environment, ignore_untracked != 0)?;
    context.runtime.budget().check().map_err(Error::msg)?;
    Ok(id)
}
