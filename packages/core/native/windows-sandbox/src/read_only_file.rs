//! One original no-reparse file lease, retained independently of ACL mutation.
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    ffi::c_void,
    io,
    mem::{MaybeUninit, size_of},
    os::windows::io::{AsRawHandle, BorrowedHandle, IntoRawHandle},
    path::Path,
    ptr,
    time::Instant,
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, GetLastError, HANDLE},
    Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_READONLY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO, FILE_BEGIN, FILE_ID_INFO,
        FILE_INFO_BY_HANDLE_CLASS, FILE_STANDARD_INFO, FileBasicInfo, FileIdInfo, FileStandardInfo,
        GetFileInformationByHandle, GetFileInformationByHandleEx, ReadFile, SetFilePointerEx,
    },
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileVersion {
    pub volume_serial_number: u64,
    pub file_id: [u8; 16],
    pub legacy_volume_serial_number: u32,
    pub legacy_index_number: i64,
    pub size: u64,
    pub allocation_size: i64,
    pub creation_time: i64,
    pub last_write_time: i64,
    pub change_time: i64,
    pub attributes: u32,
    pub links: u32,
}

fn information<T>(handle: HANDLE, class: FILE_INFO_BY_HANDLE_CLASS) -> Result<T> {
    let mut value = MaybeUninit::<T>::zeroed();
    let result = unsafe {
        GetFileInformationByHandleEx(
            handle,
            class,
            value.as_mut_ptr().cast(),
            size_of::<T>() as u32,
        )
    };
    if result == 0 {
        return Err(io::Error::last_os_error()).context("read original file handle information");
    }
    Ok(unsafe { value.assume_init() })
}

impl FileVersion {
    /// Also accepts the original metadata pin; no pathname stat signs this identity.
    pub fn read(handle: BorrowedHandle<'_>) -> Result<Self> {
        let handle = handle.as_raw_handle() as HANDLE;
        let id: FILE_ID_INFO = information(handle, FileIdInfo)?;
        let basic: FILE_BASIC_INFO = information(handle, FileBasicInfo)?;
        let standard: FILE_STANDARD_INFO = information(handle, FileStandardInfo)?;
        let mut legacy = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        if unsafe { GetFileInformationByHandle(handle, legacy.as_mut_ptr()) } == 0 {
            return Err(io::Error::last_os_error()).context("read original legacy file identity");
        }
        let legacy = unsafe { legacy.assume_init() };
        ensure!(
            basic.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) == 0
                && standard.Directory == 0
                && standard.DeletePending == 0
                && standard.NumberOfLinks == 1
                && standard.EndOfFile >= 0
                && standard.AllocationSize >= 0,
            "read-only lease is not one original regular file"
        );
        Ok(Self {
            volume_serial_number: id.VolumeSerialNumber,
            file_id: id.FileId.Identifier,
            legacy_volume_serial_number: legacy.dwVolumeSerialNumber,
            legacy_index_number: ((u64::from(legacy.nFileIndexHigh) << 32)
                | u64::from(legacy.nFileIndexLow)) as i64,
            size: standard.EndOfFile as u64,
            allocation_size: standard.AllocationSize,
            creation_time: basic.CreationTime,
            last_write_time: basic.LastWriteTime,
            change_time: basic.ChangeTime,
            attributes: basic.FileAttributes,
            links: standard.NumberOfLinks,
        })
    }

    /// Node 24.18.0's Windows BigIntStats projection; full identity stays above.
    pub fn node_version(&self) -> [String; 9] {
        let mode = 0o100000
            | if self.attributes & FILE_ATTRIBUTE_READONLY != 0 {
                0o444
            } else {
                0o666
            };
        [
            self.legacy_volume_serial_number.to_string(),
            self.legacy_index_number.to_string(),
            "0".into(),
            "0".into(),
            mode.to_string(),
            self.links.to_string(),
            self.size.to_string(),
            node_time(self.last_write_time),
            node_time(self.change_time),
        ]
    }
}

pub(crate) fn node_time(ticks: i64) -> String {
    let ns = (i128::from(ticks) - 116_444_736_000_000_000) * 100;
    // libuv normalizes first; Node then casts seconds to Windows unsigned long.
    let seconds = ns.div_euclid(1_000_000_000) as u32;
    (i128::from(seconds) * 1_000_000_000 + ns.rem_euclid(1_000_000_000)).to_string()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileCapture {
    pub version: FileVersion,
    pub node_version: [String; 9],
    pub sha256: [u8; 32],
}

/// The Policy must retain this object before capture and explicitly close it.
/// An unconfirmed close retains its raw handle and code; Drop never retries it.
#[must_use]
pub struct ReadOnlyFileLease {
    handle: Option<HANDLE>,
    close_error: Option<u32>,
}

impl ReadOnlyFileLease {
    pub fn open(path: &Path) -> Result<Self> {
        let handle = crate::no_reparse_dir::open_read_only_file_no_reparse(path)?;
        Ok(Self {
            handle: Some(handle.into_raw_handle() as HANDLE),
            close_error: None,
        })
    }

    pub(crate) fn reopen(original: &std::os::windows::io::OwnedHandle) -> Result<Self> {
        let handle = crate::no_reparse_dir::reopen_original_read(original, true)?;
        Ok(Self {
            handle: Some(handle.into_original().into_raw_handle() as HANDLE),
            close_error: None,
        })
    }

    pub(crate) fn open_relative(
        parent: &std::os::windows::io::OwnedHandle,
        name: &str,
        sensitive: bool,
    ) -> Result<Self> {
        let handle = crate::no_reparse_dir::open_relative_child(parent, name, sensitive, 0, true)?;
        Ok(Self {
            handle: Some(handle.into_original().into_raw_handle() as HANDLE),
            close_error: None,
        })
    }

    pub(crate) fn borrowed_handle(&self) -> Result<BorrowedHandle<'_>> {
        ensure!(
            self.close_error.is_none(),
            "original read-only close already failed"
        );
        let handle = self
            .handle
            .context("original read-only lease already closed")?;
        Ok(unsafe { BorrowedHandle::borrow_raw(handle as *mut c_void) })
    }

    pub fn capture(
        &mut self,
        deadline: Instant,
        assert_current: &impl Fn() -> Result<()>,
    ) -> Result<FileCapture> {
        let check = || {
            assert_current()?;
            ensure!(
                Instant::now() < deadline,
                "original read-only capture deadline expired"
            );
            Ok(())
        };
        check()?;
        ensure!(
            self.close_error.is_none(),
            "original read-only close already failed"
        );
        let handle = self
            .handle
            .context("original read-only lease already closed")?;
        let borrowed = unsafe { BorrowedHandle::borrow_raw(handle as *mut c_void) };
        let original = FileVersion::read(borrowed);
        let current = check();
        let original = original?;
        current?;
        let rewind = unsafe { SetFilePointerEx(handle, 0, ptr::null_mut(), FILE_BEGIN) };
        let rewind_error = (rewind == 0).then(io::Error::last_os_error);
        let current = check();
        if let Some(error) = rewind_error {
            return Err(error).context("rewind original read-only file");
        }
        current?;
        let mut hash = Sha256::new();
        let mut buffer = [0u8; 64 * 1024];
        let mut remaining = original.size;
        loop {
            check()?;
            // One final byte probes EOF without ever hashing beyond the original size.
            let count = if remaining == 0 {
                1
            } else {
                remaining.min(buffer.len() as u64) as u32
            };
            let mut received = 0;
            let read = unsafe {
                ReadFile(
                    handle,
                    buffer.as_mut_ptr(),
                    count,
                    &mut received,
                    ptr::null_mut(),
                )
            };
            let read_error = (read == 0).then(io::Error::last_os_error);
            let current = check();
            if let Some(error) = read_error {
                return Err(error).context("read original read-only file");
            }
            current?;
            ensure!(
                received <= count,
                "original read-only read exceeded request"
            );
            if remaining == 0 {
                ensure!(received == 0, "original read-only file grew during capture");
                break;
            }
            ensure!(received != 0, "original read-only file ended early");
            hash.update(&buffer[..received as usize]);
            remaining -= u64::from(received);
        }
        check()?;
        let final_version = FileVersion::read(borrowed);
        let current = check();
        ensure!(
            final_version? == original,
            "original read-only file changed during capture"
        );
        current?;
        Ok(FileCapture {
            node_version: original.node_version(),
            version: original,
            sha256: hash.finalize().into(),
        })
    }

    pub fn close(&mut self) -> Result<()> {
        if let Some(code) = self.close_error {
            return Err(io::Error::from_raw_os_error(code as i32))
                .context("original read-only file first close failed");
        }
        let Some(handle) = self.handle else {
            return Ok(());
        };
        if unsafe { CloseHandle(handle) } == 0 {
            let code = unsafe { GetLastError() };
            self.close_error = Some(code);
            return Err(io::Error::from_raw_os_error(code as i32))
                .context("original read-only file first close failed");
        }
        self.handle = None;
        Ok(())
    }
}
