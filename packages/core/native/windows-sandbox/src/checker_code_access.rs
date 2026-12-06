//! Read-only checks use the actual runner's restricted token, never a host-created SID model.
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    io,
    os::windows::io::{AsRawHandle, OwnedHandle},
    ptr,
};
use windows_sys::Win32::{
    Security::*, Storage::FileSystem::*, System::SystemServices::MAXIMUM_ALLOWED,
};

pub(crate) fn impersonation(original: isize) -> Result<OwnedHandle> {
    let mut duplicate = 0;
    if unsafe {
        DuplicateTokenEx(
            original,
            TOKEN_QUERY,
            ptr::null(),
            SecurityImpersonation,
            TokenImpersonation,
            &mut duplicate,
        )
    } == 0
    {
        return Err(io::Error::last_os_error())
            .context("duplicate original restricted proof token");
    }
    crate::security::owned_handle(duplicate)
}
pub(crate) fn maximum(token: &OwnedHandle, descriptor: &[u32]) -> Result<u32> {
    ensure!(!descriptor.is_empty(), "missing original code SD");
    let mapping = GENERIC_MAPPING {
        GenericRead: FILE_GENERIC_READ,
        GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE,
        GenericAll: FILE_ALL_ACCESS,
    };
    let mut length = 512;
    let (mut granted, mut allowed) = (0, 0);
    let mut privileges = vec![0u32; (length as usize).div_ceil(4)];
    let first = unsafe {
        AccessCheck(
            descriptor.as_ptr() as _,
            token.as_raw_handle() as _,
            MAXIMUM_ALLOWED,
            &mapping,
            privileges.as_mut_ptr().cast(),
            &mut length,
            &mut granted,
            &mut allowed,
        )
    };
    if first == 0 {
        let error = io::Error::last_os_error();
        ensure!(
            error.raw_os_error()
                == Some(windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER as i32)
                && length >= std::mem::size_of::<PRIVILEGE_SET>() as u32
                && length <= 65536,
            "AccessCheck sizing failed: {error}"
        );
        privileges.resize((length as usize).div_ceil(4), 0);
        if unsafe {
            AccessCheck(
                descriptor.as_ptr() as _,
                token.as_raw_handle() as _,
                MAXIMUM_ALLOWED,
                &mapping,
                privileges.as_mut_ptr().cast(),
                &mut length,
                &mut granted,
                &mut allowed,
            )
        } == 0
        {
            return Err(io::Error::last_os_error()).context("AccessCheck original code rights");
        }
    }
    ensure!(
        allowed != 0 || granted == 0,
        "AccessCheck returned inconsistent denied mask"
    );
    ensure!(granted & !FILE_ALL_ACCESS == 0, "unknown code access bit");
    Ok(granted)
}
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ReadAccess {
    Immutable,
    Attributes,
    ReadExecute,
}

// Win10 libuv opens the directory synchronously to read its metadata.
pub(crate) const DIRECTORY_STAT_ACCESS: u32 = FILE_READ_ATTRIBUTES | SYNCHRONIZE;

pub(crate) fn readonly(token: &OwnedHandle, descriptor: &[u32], access: ReadAccess) -> Result<()> {
    let granted = maximum(token, descriptor)?;
    let mutation = FILE_WRITE_DATA
        | FILE_APPEND_DATA
        | FILE_WRITE_EA
        | FILE_WRITE_ATTRIBUTES
        | DELETE
        | FILE_DELETE_CHILD
        | WRITE_DAC
        | WRITE_OWNER;
    ensure!(
        granted & mutation == 0,
        "actual restricted token can mutate code or replace a child"
    );
    match access {
        ReadAccess::Immutable => {},
        ReadAccess::Attributes => ensure!(
            granted & DIRECTORY_STAT_ACCESS == DIRECTORY_STAT_ACCESS,
            "actual restricted token lacks synchronous checker installation attributes"
        ),
        ReadAccess::ReadExecute => ensure!(
            granted & (FILE_GENERIC_READ | FILE_GENERIC_EXECUTE)
                == FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
            "actual restricted token lacks complete code RX"
        ),
    }
    Ok(())
}
