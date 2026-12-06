//! Locked windows-sys 0.52.0 declarations; only FILE_OPEN and read rights.
//! https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-ntcreatefile

use super::{FileIdentity, ReadNodeKind, invalid};
use std::fs::File;
use std::io;
use std::mem::{MaybeUninit, size_of};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::ptr;
use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem::{
    FILE_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
    NtCreateFile,
};
use windows_sys::Win32::Foundation::{
    HANDLE, INVALID_HANDLE_VALUE, RtlNtStatusToDosError, UNICODE_STRING,
};
use windows_sys::Win32::Globalization::{CSTR_EQUAL, CompareStringOrdinal};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO,
    FILE_GENERIC_READ, FILE_ID_INFO, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK,
    FileAttributeTagInfo, FileCaseSensitiveInfo, FileIdInfo, GetFileInformationByHandleEx,
    GetFileType, READ_CONTROL,
};
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;
use windows_sys::Win32::System::Kernel::OBJ_CASE_INSENSITIVE;
use windows_sys::Win32::System::SystemServices::{
    FILE_CS_FLAG_CASE_SENSITIVE_DIR, IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK,
};
use windows_sys::Win32::System::WindowsProgramming::FILE_CASE_SENSITIVE_INFO;

#[derive(Clone, Copy, Eq, PartialEq)]
pub(super) struct Info {
    pub identity: FileIdentity,
    pub kind: ReadNodeKind,
    pub tag: u32,
    // Keep the directory attribute even when the object is a link.
    directory: bool,
}

// Only the three fixed C output structures below instantiate this function.
fn query<T>(file: &File, class: i32) -> io::Result<T> {
    let mut result = MaybeUninit::<T>::zeroed();
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle() as HANDLE,
            class,
            result.as_mut_ptr().cast(),
            size_of::<T>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { result.assume_init() })
}

pub(super) fn inspect(file: &File) -> io::Result<Info> {
    if unsafe { GetFileType(file.as_raw_handle() as HANDLE) } != FILE_TYPE_DISK {
        return Err(invalid("read capability requires a disk object"));
    }
    let identity: FILE_ID_INFO = query(file, FileIdInfo)?;
    let attributes: FILE_ATTRIBUTE_TAG_INFO = query(file, FileAttributeTagInfo)?;
    let directory = attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    let tag = if attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        attributes.ReparseTag
    } else {
        0
    };
    let kind = if tag & 0x2000_0000 != 0 {
        if tag != IO_REPARSE_TAG_SYMLINK && tag != IO_REPARSE_TAG_MOUNT_POINT {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "unknown name-surrogate tag",
            ));
        }
        ReadNodeKind::Link
    } else if directory {
        ReadNodeKind::Directory
    } else {
        ReadNodeKind::File
    };
    Ok(Info {
        identity: FileIdentity {
            volume: identity.VolumeSerialNumber,
            id: identity.FileId.Identifier,
        },
        kind,
        tag,
        directory,
    })
}

pub(super) fn case_sensitive(file: &File) -> io::Result<bool> {
    let info: FILE_CASE_SENSITIVE_INFO = query(file, FileCaseSensitiveInfo)?;
    if info.Flags & !FILE_CS_FLAG_CASE_SENSITIVE_DIR != 0 {
        return Err(invalid("unknown directory case-sensitivity flags"));
    }
    Ok(info.Flags & FILE_CS_FLAG_CASE_SENSITIVE_DIR != 0)
}

fn wide(text: &str) -> io::Result<Vec<u16>> {
    if text.len() > 131068 || text.contains('\0') {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let value: Vec<u16> = text.encode_utf16().collect();
    if value.len() > 32767 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(value)
}

/// Directory ReOpenFile rejects the actual pinned object on Windows. An empty
/// name relative to that original handle opens the same object, not a path.
pub(super) fn reopen_directory(original: &File) -> io::Result<File> {
    let mut empty = UNICODE_STRING {
        Length: 0,
        MaximumLength: 0,
        Buffer: ptr::null_mut(),
    };
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: original.as_raw_handle() as HANDLE,
        ObjectName: &mut empty,
        Attributes: 0,
        SecurityDescriptor: ptr::null_mut(),
        SecurityQualityOfService: ptr::null_mut(),
    };
    let mut result = 0;
    let mut status: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
    let code = unsafe {
        NtCreateFile(
            &mut result,
            FILE_GENERIC_READ | READ_CONTROL,
            &attributes,
            &mut status,
            ptr::null(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN,
            FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
            ptr::null(),
            0,
        )
    };
    if code < 0 {
        return Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(code) } as i32,
        ));
    }
    if result == 0 || result == INVALID_HANDLE_VALUE {
        return Err(invalid("NtCreateFile returned no directory read handle"));
    }
    Ok(unsafe { File::from_raw_handle(result as _) })
}

pub(super) fn child(parent: &File, name: &str, sensitive: bool) -> io::Result<File> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', ':']) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut wide = wide(name)?;
    let mut name = UNICODE_STRING {
        Length: (wide.len() * 2) as u16,
        MaximumLength: (wide.len() * 2) as u16,
        Buffer: wide.as_mut_ptr(),
    };
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.as_raw_handle() as HANDLE,
        ObjectName: &mut name,
        Attributes: if sensitive {
            0
        } else {
            OBJ_CASE_INSENSITIVE as u32
        },
        SecurityDescriptor: ptr::null_mut(),
        SecurityQualityOfService: ptr::null_mut(),
    };
    let mut result = 0;
    let mut status: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
    let code = unsafe {
        NtCreateFile(
            &mut result,
            FILE_GENERIC_READ | READ_CONTROL,
            &attributes,
            &mut status,
            ptr::null(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN,
            FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT,
            ptr::null(),
            0,
        )
    };
    if code < 0 {
        return Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(code) } as i32,
        ));
    }
    if result == 0 || result == INVALID_HANDLE_VALUE {
        return Err(invalid("NtCreateFile returned no read handle"));
    }
    Ok(unsafe { File::from_raw_handle(result as _) })
}

pub(super) fn names_equal(left: &str, right: &str, sensitive: bool) -> io::Result<bool> {
    let left = wide(left)?;
    let right = wide(right)?;
    if sensitive || left.is_empty() || right.is_empty() {
        return Ok(left == right);
    }
    let result = unsafe {
        CompareStringOrdinal(
            left.as_ptr(),
            left.len() as i32,
            right.as_ptr(),
            right.len() as i32,
            1,
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(result == CSTR_EQUAL)
}
