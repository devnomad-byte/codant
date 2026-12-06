//! Strict same-FD symlink/junction facts and Node 24.18's lstat projection.
use crate::{
    checker_code_node::{CodeStamp, stamp},
    no_reparse_dir::ChildHandle,
};
use anyhow::{Context, Result, ensure};
use std::{io, mem::MaybeUninit, os::windows::io::AsRawHandle, ptr};
use windows_sys::Win32::{
    Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_READONLY, GetFileInformationByHandle,
    },
    System::{
        IO::DeviceIoControl,
        Ioctl::FSCTL_GET_REPARSE_POINT,
        SystemServices::{IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK},
    },
};
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LinkTarget {
    pub target: String,
    pub relative: bool,
    pub tag: u32,
}
fn short(raw: &[u8], offset: usize) -> usize {
    u16::from_le_bytes([raw[offset], raw[offset + 1]]) as usize
}
fn long(raw: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(
        raw[offset..offset + 4]
            .try_into()
            .expect("checked reparse header"),
    )
}
fn name(raw: &[u8], base: usize, offset: usize, length: usize) -> Result<String> {
    ensure!(offset % 2 == 0 && length % 2 == 0, "unaligned reparse name");
    let begin = base
        .checked_add(offset)
        .context("reparse offset overflow")?;
    let end = begin
        .checked_add(length)
        .context("reparse length overflow")?;
    let bytes = raw
        .get(begin..end)
        .context("reparse name outside original payload")?;
    let wide: Vec<_> = bytes
        .chunks_exact(2)
        .map(|v| u16::from_le_bytes([v[0], v[1]]))
        .collect();
    ensure!(!wide.contains(&0), "NUL in reparse name");
    String::from_utf16(&wide).context("invalid UTF16 reparse name")
}
pub(crate) fn decode(raw: &[u8], expected_tag: u32) -> Result<LinkTarget> {
    ensure!(
        (8..=16384).contains(&raw.len()),
        "invalid original reparse length"
    );
    let tag = long(raw, 0);
    ensure!(
        tag == expected_tag && short(raw, 4) + 8 == raw.len(),
        "reparse tag/length mismatch"
    );
    let base = match tag {
        IO_REPARSE_TAG_SYMLINK => 20,
        IO_REPARSE_TAG_MOUNT_POINT => 16,
        _ => anyhow::bail!("unsupported original reparse tag"),
    };
    ensure!(raw.len() >= base, "truncated reparse header");
    let relative = if tag == IO_REPARSE_TAG_SYMLINK {
        let flags = long(raw, 16);
        ensure!(flags & !1 == 0, "unknown symbolic link flags");
        flags & 1 != 0
    } else {
        false
    };
    let substitute = name(raw, base, short(raw, 8), short(raw, 10))?;
    name(raw, base, short(raw, 12), short(raw, 14))?;
    ensure!(!substitute.is_empty(), "empty reparse substitute");
    let drive = |text: &str| {
        text.as_bytes().get(0).is_some_and(u8::is_ascii_alphabetic)
            && text.as_bytes().get(1) == Some(&b':')
            && (text.len() == 2 || text.as_bytes().get(2) == Some(&b'\\'))
    };
    // Exactly the supported libuv substitute-prefix conversion, before UTF8 size.
    let target = if let Some(rest) = substitute.strip_prefix("\\??\\") {
        if drive(rest) {
            rest.to_owned()
        } else if tag == IO_REPARSE_TAG_SYMLINK
            && rest
                .get(..4)
                .is_some_and(|v| v.eq_ignore_ascii_case("UNC\\"))
        {
            format!("\\\\{}", &rest[4..])
        } else {
            ensure!(
                tag != IO_REPARSE_TAG_MOUNT_POINT,
                "unsupported junction substitute"
            );
            substitute
        }
    } else {
        ensure!(
            tag != IO_REPARSE_TAG_MOUNT_POINT,
            "junction lacks original NT drive prefix"
        );
        substitute
    };
    Ok(LinkTarget {
        target,
        relative,
        tag,
    })
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LinkVersion {
    pub stamp: CodeStamp,
    pub raw: Vec<u8>,
    pub target: String,
    pub relative: bool,
    pub tag: u32,
    pub node_version: [String; 9],
}
impl LinkVersion {
    pub fn read(child: &ChildHandle, guard: &impl Fn() -> Result<()>) -> Result<Self> {
        guard()?;
        let handle = child.original();
        let before = stamp(handle)?;
        let tag = crate::original_child::tag(handle)?;
        ensure!(tag != 0, "original child is not a link");
        let mut raw = vec![0u8; 16384];
        let mut returned = 0;
        guard()?;
        let result = unsafe {
            DeviceIoControl(
                handle.as_raw_handle() as _,
                FSCTL_GET_REPARSE_POINT,
                ptr::null(),
                0,
                raw.as_mut_ptr().cast(),
                raw.len() as _,
                &mut returned,
                ptr::null_mut(),
            )
        };
        let error = (result == 0).then(io::Error::last_os_error);
        let current = guard();
        if let Some(error) = error {
            return Err(error).context("read original reparse payload");
        }
        current?;
        ensure!(
            returned as usize <= raw.len(),
            "reparse response exceeds original buffer"
        );
        raw.truncate(returned as usize);
        let link = decode(&raw, tag)?;
        let mut legacy = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        if unsafe { GetFileInformationByHandle(handle.as_raw_handle() as _, legacy.as_mut_ptr()) }
            == 0
        {
            return Err(io::Error::last_os_error()).context("read original link legacy identity");
        }
        let legacy = unsafe { legacy.assume_init() };
        guard()?;
        ensure!(
            stamp(handle)? == before && crate::original_child::tag(handle)? == tag,
            "original link changed during capture"
        );
        let ino =
            ((u64::from(legacy.nFileIndexHigh) << 32) | u64::from(legacy.nFileIndexLow)) as i64;
        let mode = 0o120000
            | if before.attributes & FILE_ATTRIBUTE_READONLY != 0 {
                0o444
            } else {
                0o666
            };
        let (write, change) = before.write_and_change();
        let node_version = [
            legacy.dwVolumeSerialNumber.to_string(),
            ino.to_string(),
            "0".into(),
            "0".into(),
            mode.to_string(),
            before.links.to_string(),
            link.target.len().to_string(),
            crate::read_only_file::node_time(write),
            crate::read_only_file::node_time(change),
        ];
        guard()?;
        Ok(Self {
            stamp: before,
            raw,
            target: link.target,
            relative: link.relative,
            tag,
            node_version,
        })
    }
}
