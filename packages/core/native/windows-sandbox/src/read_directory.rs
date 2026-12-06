//! Bounded enumeration of one original directory handle; no pathname is reopened.
use crate::{checker_code_node::stamp, no_reparse_dir::ListDirectoryHandle};
use anyhow::{Context, Result, ensure};
use std::{io, mem::offset_of, os::windows::io::AsRawHandle};
use windows_sys::Win32::{
    Foundation::{ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_FILES},
    Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_ID_EXTD_DIR_INFO, FileIdExtdDirectoryInfo,
        FileIdExtdDirectoryRestartInfo, GetFileInformationByHandleEx,
    },
};

const BUFFER: usize = 64 * 1024;
const LIMIT: usize = 32 * 1024 * 1024;
const HEADER: usize = offset_of!(FILE_ID_EXTD_DIR_INFO, FileName);

/// The mutable borrow serializes the directory cursor within its original owner.
pub(crate) fn capture(
    directory: &mut ListDirectoryHandle,
    guard: &impl Fn() -> Result<()>,
) -> Result<Vec<String>> {
    let handle = directory.original();
    guard()?;
    let before = stamp(handle)?;
    ensure!(
        before.directory && before.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "directory capture requires an original direct directory"
    );
    let mut buffer = vec![0u64; BUFFER / 8];
    let mut names = Vec::new();
    let mut total = 0usize;
    let mut first = true;
    loop {
        guard()?;
        buffer.fill(0);
        let class = if first {
            FileIdExtdDirectoryRestartInfo
        } else {
            FileIdExtdDirectoryInfo
        };
        let result = unsafe {
            GetFileInformationByHandleEx(
                handle.as_raw_handle() as _,
                class,
                buffer.as_mut_ptr().cast(),
                BUFFER as u32,
            )
        };
        if result == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_NO_MORE_FILES as i32)
                && !(first && error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32))
            {
                return Err(error).context("original directory enumeration failed");
            }
            break;
        }
        guard()?;
        let bytes = unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), BUFFER) };
        let (page, consumed) = decode_page(bytes, guard)?;
        total = total
            .checked_add(consumed)
            .context("directory metadata overflow")?;
        ensure!(total <= LIMIT, "directory metadata budget exceeded");
        ensure!(
            names.len() + page.len() <= 100_000,
            "directory member budget exceeded"
        );
        names.extend(page);
        first = false;
    }
    guard()?;
    ensure!(
        stamp(handle)? == before,
        "original directory changed during capture"
    );
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    ensure!(
        names.windows(2).all(|pair| pair[0] != pair[1]),
        "duplicate directory member"
    );
    guard()?;
    Ok(names)
}

/// Decode only bounded records; final structure padding is not part of its filename.
pub(crate) fn decode_page(
    bytes: &[u8],
    guard: &impl Fn() -> Result<()>,
) -> Result<(Vec<String>, usize)> {
    let mut names = Vec::new();
    let mut offset = 0usize;
    loop {
        guard()?;
        ensure!(offset % 8 == 0, "unaligned directory record");
        let header_end = offset
            .checked_add(HEADER)
            .context("directory header overflow")?;
        ensure!(header_end <= bytes.len(), "truncated directory header");
        let number = |field: usize| -> Result<usize> {
            let start = offset
                .checked_add(field)
                .context("directory field overflow")?;
            let end = start
                .checked_add(4)
                .context("directory field end overflow")?;
            let raw = bytes.get(start..end).context("truncated directory field")?;
            Ok(u32::from_le_bytes(raw.try_into()?) as usize)
        };
        let next = number(offset_of!(FILE_ID_EXTD_DIR_INFO, NextEntryOffset))?;
        let length = number(offset_of!(FILE_ID_EXTD_DIR_INFO, FileNameLength))?;
        let end = header_end
            .checked_add(length)
            .context("directory filename overflow")?;
        let bound = if next == 0 {
            bytes.len()
        } else {
            ensure!(
                next % 8 == 0 && next >= HEADER,
                "invalid directory next offset"
            );
            offset
                .checked_add(next)
                .context("directory next offset overflow")?
        };
        ensure!(
            length > 0 && length % 2 == 0 && end <= bound && bound <= bytes.len(),
            "truncated or invalid directory filename"
        );
        let units: Vec<u16> = bytes[header_end..end]
            .chunks_exact(2)
            .map(|unit| u16::from_le_bytes([unit[0], unit[1]]))
            .collect();
        let name = String::from_utf16(&units)?;
        ensure!(
            !name.contains(['/', '\\', '\0']),
            "invalid directory member name"
        );
        if name != "." && name != ".." {
            ensure!(
                names.len() < 100_000,
                "directory page member budget exceeded"
            );
            names.push(name);
        }
        if next == 0 {
            return Ok((names, end));
        }
        offset = bound;
    }
}
