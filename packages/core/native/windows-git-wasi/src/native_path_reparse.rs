//! Decode only symlink/junction substitute names, never their display names.
//! https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_reparse_data_buffer

use super::{LinkTarget, invalid};
use std::ffi::OsString;
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::io::AsRawHandle;
use std::ptr;
use windows_sys::Wdk::Storage::FileSystem::SYMLINK_FLAG_RELATIVE;
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::IO::DeviceIoControl;
use windows_sys::Win32::System::Ioctl::FSCTL_GET_REPARSE_POINT;
use windows_sys::Win32::System::SystemServices::{
    IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK,
};

fn short(bytes: &[u8], offset: usize) -> usize {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]]) as usize
}

fn long(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

fn field(bytes: &[u8], base: usize, offset: usize, length: usize) -> io::Result<&[u8]> {
    if offset % 2 != 0 || length % 2 != 0 {
        return Err(invalid("unaligned reparse name"));
    }
    let begin = base
        .checked_add(offset)
        .ok_or_else(|| invalid("reparse offset overflow"))?;
    let end = begin
        .checked_add(length)
        .ok_or_else(|| invalid("reparse length overflow"))?;
    bytes
        .get(begin..end)
        .ok_or_else(|| invalid("reparse name outside returned buffer"))
}

pub(super) fn read(file: &File, expected_tag: u32) -> io::Result<LinkTarget> {
    let mut bytes = vec![0_u8; 16 * 1024];
    let mut returned = 0;
    let ok = unsafe {
        DeviceIoControl(
            file.as_raw_handle() as HANDLE,
            FSCTL_GET_REPARSE_POINT,
            ptr::null(),
            0,
            bytes.as_mut_ptr().cast(),
            bytes.len() as u32,
            &mut returned,
            ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let returned = returned as usize;
    if returned < 8 || returned > bytes.len() {
        return Err(invalid("invalid reparse response length"));
    }
    bytes.truncate(returned);
    let tag = long(&bytes, 0);
    if tag != expected_tag || short(&bytes, 4) + 8 != returned {
        return Err(invalid("reparse tag or declared length changed"));
    }
    let base = match tag {
        IO_REPARSE_TAG_SYMLINK => 20,
        IO_REPARSE_TAG_MOUNT_POINT => 16,
        _ => return Err(io::ErrorKind::Unsupported.into()),
    };
    if returned < base {
        return Err(invalid("truncated reparse name header"));
    }
    let relative = if tag == IO_REPARSE_TAG_SYMLINK {
        let flags = long(&bytes, 16);
        if flags & !SYMLINK_FLAG_RELATIVE != 0 {
            return Err(invalid("unknown symbolic link flags"));
        }
        flags & SYMLINK_FLAG_RELATIVE != 0
    } else {
        false
    };
    let substitute = field(&bytes, base, short(&bytes, 8), short(&bytes, 10))?;
    field(&bytes, base, short(&bytes, 12), short(&bytes, 14))?;
    let target: Vec<u16> = substitute
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    if target.is_empty() || target.contains(&0) {
        return Err(invalid("empty or NUL-containing reparse target"));
    }
    Ok(LinkTarget {
        target: OsString::from_wide(&target),
        relative,
    })
}
