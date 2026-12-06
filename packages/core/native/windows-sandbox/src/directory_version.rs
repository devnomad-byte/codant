//! Exact directory metadata from the original synchronous listing handle.
use crate::{
    checker_code_node::{CodeStamp, stamp},
    no_reparse_dir::ListDirectoryHandle,
    read_only_file::node_time,
};
use anyhow::{Context, Result, ensure};
use std::{io, mem::MaybeUninit, os::windows::io::AsRawHandle};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT,
    GetFileInformationByHandle,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DirectoryVersion {
    pub stamp: CodeStamp,
    pub legacy_volume: u32,
    pub legacy_index: i64,
    pub node_version: [String; 9],
}
impl DirectoryVersion {
    pub fn read(directory: &ListDirectoryHandle, guard: &impl Fn() -> Result<()>) -> Result<Self> {
        guard()?;
        let handle = directory.original();
        let before = stamp(handle)?;
        ensure!(
            before.directory && before.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "directory version requires an original direct directory"
        );
        guard()?;
        let mut legacy = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        if unsafe { GetFileInformationByHandle(handle.as_raw_handle() as _, legacy.as_mut_ptr()) }
            == 0
        {
            return Err(io::Error::last_os_error())
                .context("read original directory legacy identity");
        }
        let legacy = unsafe { legacy.assume_init() };
        guard()?;
        ensure!(
            stamp(handle)? == before,
            "original directory changed during version capture"
        );
        let legacy_volume = legacy.dwVolumeSerialNumber;
        let legacy_index =
            ((u64::from(legacy.nFileIndexHigh) << 32) | u64::from(legacy.nFileIndexLow)) as i64;
        let mode = 0o040000
            | if before.attributes & FILE_ATTRIBUTE_READONLY != 0 {
                0o444
            } else {
                0o666
            };
        let (write, change) = before.write_and_change();
        let node_version = [
            legacy_volume.to_string(),
            legacy_index.to_string(),
            "0".into(),
            "0".into(),
            mode.to_string(),
            before.links.to_string(),
            "0".into(),
            node_time(write),
            node_time(change),
        ];
        guard()?;
        Ok(Self {
            stamp: before,
            legacy_volume,
            legacy_index,
            node_version,
        })
    }
}
