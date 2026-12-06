//! Classification and case matching from the original synchronous child handles.
use anyhow::{Context, Result, ensure};
use std::{
    io,
    mem::{MaybeUninit, size_of},
    os::windows::io::{AsRawHandle, OwnedHandle},
};
use windows_sys::Win32::{
    Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_TYPE_DISK,
        FileAttributeTagInfo, FileCaseSensitiveInfo, GetFileInformationByHandleEx, GetFileType,
    },
    System::{
        SystemServices::{
            FILE_CS_FLAG_CASE_SENSITIVE_DIR, IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK,
        },
        WindowsProgramming::FILE_CASE_SENSITIVE_INFO,
    },
};
fn query<T>(handle: &OwnedHandle, kind: i32) -> Result<T> {
    let mut value = MaybeUninit::<T>::zeroed();
    if unsafe {
        GetFileInformationByHandleEx(
            handle.as_raw_handle() as _,
            kind,
            value.as_mut_ptr().cast(),
            size_of::<T>() as _,
        )
    } == 0
    {
        return Err(io::Error::last_os_error()).context("query original child handle");
    }
    Ok(unsafe { value.assume_init() })
}
pub(crate) fn case_sensitive(parent: &OwnedHandle) -> Result<bool> {
    let info: FILE_CASE_SENSITIVE_INFO = query(parent, FileCaseSensitiveInfo)?;
    ensure!(
        info.Flags & !FILE_CS_FLAG_CASE_SENSITIVE_DIR == 0,
        "unknown original directory case flags"
    );
    Ok(info.Flags & FILE_CS_FLAG_CASE_SENSITIVE_DIR != 0)
}
pub(crate) fn tag(handle: &OwnedHandle) -> Result<u32> {
    ensure!(
        unsafe { GetFileType(handle.as_raw_handle() as _) } == FILE_TYPE_DISK,
        "original child is not a disk object"
    );
    let info: FILE_ATTRIBUTE_TAG_INFO = query(handle, FileAttributeTagInfo)?;
    if info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return Ok(0);
    }
    ensure!(
        matches!(
            info.ReparseTag,
            IO_REPARSE_TAG_SYMLINK | IO_REPARSE_TAG_MOUNT_POINT
        ),
        "unsupported original child reparse tag"
    );
    Ok(info.ReparseTag)
}
pub(crate) fn names_equal(left: &str, right: &str, sensitive: bool) -> Result<bool> {
    let left: Vec<u16> = left.encode_utf16().collect();
    let right: Vec<u16> = right.encode_utf16().collect();
    if sensitive || left.is_empty() || right.is_empty() {
        return Ok(left == right);
    }
    let result = unsafe {
        windows_sys::Win32::Globalization::CompareStringOrdinal(
            left.as_ptr(),
            left.len().try_into()?,
            right.as_ptr(),
            right.len().try_into()?,
            1,
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error()).context("compare original child names");
    }
    Ok(result == windows_sys::Win32::Globalization::CSTR_EQUAL)
}
