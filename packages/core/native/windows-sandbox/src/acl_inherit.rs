//! Windows computes expected inheritance in RAM; no ACL is written here.
use crate::{acl_sd::AclSd, checker_code_node::CodeNode, original_tree::RouteAncestor};
use anyhow::{Context, Result, ensure};
use std::{collections::BTreeMap, io, ptr};
use windows_sys::Win32::{
    Security::{
        CreatePrivateObjectSecurityEx, DACL_SECURITY_INFORMATION, DestroyPrivateObjectSecurity,
        GENERIC_MAPPING, SE_DACL_AUTO_INHERITED, SE_DACL_PROTECTED, SEF_AVOID_OWNER_CHECK,
        SEF_AVOID_PRIVILEGE_CHECK, SEF_DACL_AUTO_INHERIT, SetPrivateObjectSecurityEx,
    },
    Storage::FileSystem::{
        FILE_ALL_ACCESS, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
    },
    System::Memory::{GetProcessHeap, HeapAlloc},
};

// Validate every self-relative extent before any Win32 API without a size parameter.
fn bounds(words: &[u32]) -> Result<()> {
    let raw = unsafe { std::slice::from_raw_parts(words.as_ptr().cast::<u8>(), words.len() * 4) };
    ensure!(
        raw.len() >= 20 && raw[0] == 1 && words[0] >> 16 & 0x8000 != 0,
        "invalid self-relative descriptor header"
    );
    for (index, sid) in [(1, true), (2, true), (3, false), (4, false)] {
        let offset = words[index] as usize;
        if offset == 0 {
            continue;
        }
        ensure!(
            offset >= 20 && offset % 4 == 0,
            "unaligned descriptor offset"
        );
        let header = raw
            .get(
                offset
                    ..offset
                        .checked_add(8)
                        .context("descriptor offset overflow")?,
            )
            .context("descriptor extent unavailable")?;
        if sid {
            ensure!(
                header[0] == 1
                    && header[1] <= 15
                    && raw
                        .get(offset..offset + 8 + usize::from(header[1]) * 4)
                        .is_some(),
                "invalid descriptor SID extent"
            );
        } else {
            let length = u16::from_le_bytes([header[2], header[3]]) as usize;
            let acl = raw
                .get(offset..offset.checked_add(length).context("ACL extent overflow")?)
                .context("descriptor ACL outside buffer")?;
            ensure!(length >= 8, "truncated descriptor ACL");
            let mut next = 8usize;
            for _ in 0..u16::from_le_bytes([header[4], header[5]]) {
                let ace = acl
                    .get(next..next + 4)
                    .context("truncated descriptor ACE")?;
                let size = u16::from_le_bytes([ace[2], ace[3]]) as usize;
                ensure!(size >= 4 && size % 4 == 0, "invalid descriptor ACE size");
                let ace = acl
                    .get(next..next.checked_add(size).context("ACE extent overflow")?)
                    .context("ACE exceeds descriptor ACL")?;
                ensure!(
                    matches!(ace[0], 0 | 1 | 2 | 3)
                        && size >= 16
                        && ace[8] == 1
                        && ace[9] <= 15
                        && 16 + usize::from(ace[9]) * 4 == size,
                    "unsupported descriptor ACE or SID extent"
                );
                next += size;
            }
        }
    }
    Ok(())
}
pub(crate) fn saved(words: &[u32], guard: &impl Fn() -> Result<()>) -> Result<AclSd> {
    guard()?;
    bounds(words)?;
    unsafe {
        AclSd::from_native(
            words.as_ptr().cast_mut().cast(),
            Some(words.len() * 4),
            guard,
        )
    }
}
pub(crate) fn equal(a: &AclSd, b: &AclSd) -> bool {
    a.owner == b.owner
        && a.group == b.group
        && a.control == b.control
        && a.revision == b.revision
        && a.dacl_present == b.dacl_present
        && a.dacl_null == b.dacl_null
        && a.dacl_defaulted == b.dacl_defaulted
        && a.acl_revision == b.acl_revision
        && a.aces == b.aces
}
fn project(
    parent: Option<&AclSd>,
    child: &AclSd,
    directory: bool,
    auto: bool,
    guard: &impl Fn() -> Result<()>,
) -> Result<AclSd> {
    bounds(&child.raw)?;
    if let Some(parent) = parent {
        bounds(&parent.raw)?;
    }
    ensure!(
        child.owner.is_some() && child.group.is_some(),
        "inheritance source owner/group unavailable"
    );
    let mapping = GENERIC_MAPPING {
        GenericRead: FILE_GENERIC_READ,
        GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE,
        GenericAll: FILE_ALL_ACCESS,
    };
    let mut output = ptr::null_mut();
    guard()?;
    let status = unsafe {
        CreatePrivateObjectSecurityEx(
            parent.map_or(ptr::null_mut(), |p| p.raw.as_ptr().cast_mut().cast()),
            child.raw.as_ptr().cast_mut().cast(),
            &mut output,
            ptr::null(),
            directory as i32,
            SEF_AVOID_OWNER_CHECK
                | SEF_AVOID_PRIVILEGE_CHECK
                | if auto { SEF_DACL_AUTO_INHERIT } else { 0 },
            0,
            &mapping,
        )
    };
    if status == 0 {
        return Err(io::Error::last_os_error()).context("compute original Windows ACL inheritance");
    }
    let result = unsafe { AclSd::from_native(output, None, guard) };
    let cleanup = if unsafe { DestroyPrivateObjectSecurity(&mut output) } == 0 {
        Err(io::Error::last_os_error()).context("release projected Windows descriptor")
    } else {
        Ok(())
    };
    match (result, cleanup) {
        (Err(first), Err(other)) => Err(first.context(other)),
        (Err(error), _) | (_, Err(error)) => Err(error),
        (Ok(sd), Ok(())) => Ok(sd),
    }
}
pub(crate) fn inherit(
    parent: &AclSd,
    child: &AclSd,
    directory: bool,
    guard: &impl Fn() -> Result<()>,
) -> Result<AclSd> {
    ensure!(
        equal(&saved(&child.raw, guard)?, child) && equal(&saved(&parent.raw, guard)?, parent),
        "inheritance fact differs from its saved native descriptor"
    );
    if child.control & SE_DACL_PROTECTED != 0 {
        return Ok(child.clone());
    }
    project(Some(parent), child, directory, true, guard)
}
fn replace_dacl(before: &AclSd, acl: &[u32], guard: &impl Fn() -> Result<()>) -> Result<AclSd> {
    bounds(&before.raw)?;
    let mut words = before.raw.clone();
    words[4] = u32::try_from(words.len() * 4).context("planned descriptor offset overflow")?;
    words.extend_from_slice(acl);
    saved(&words, guard)
}
fn set_private(
    before: &AclSd,
    modification: &AclSd,
    guard: &impl Fn() -> Result<()>,
) -> Result<AclSd> {
    bounds(&before.raw)?;
    bounds(&modification.raw)?;
    guard()?;
    let heap = unsafe { GetProcessHeap() };
    if heap == 0 {
        return Err(io::Error::last_os_error()).context("obtain process heap for ACL projection");
    }
    let mut current = unsafe { HeapAlloc(heap, 0, before.raw.len() * 4) };
    if current.is_null() {
        return Err(io::Error::from(io::ErrorKind::OutOfMemory))
            .context("allocate current RAM descriptor");
    }
    // SetPrivateObjectSecurityEx owns/replaces this process-heap allocation.
    // This is only a RAM calculation; the real setter has already enforced access.
    let result = (|| -> Result<AclSd> {
        unsafe {
            ptr::copy_nonoverlapping(
                before.raw.as_ptr().cast::<u8>(),
                current.cast(),
                before.raw.len() * 4,
            )
        };
        guard()?;
        let mapping = GENERIC_MAPPING {
            GenericRead: FILE_GENERIC_READ,
            GenericWrite: FILE_GENERIC_WRITE,
            GenericExecute: FILE_GENERIC_EXECUTE,
            GenericAll: FILE_ALL_ACCESS,
        };
        if unsafe {
            SetPrivateObjectSecurityEx(
                DACL_SECURITY_INFORMATION,
                modification.raw.as_ptr().cast_mut().cast(),
                &mut current,
                SEF_DACL_AUTO_INHERIT | SEF_AVOID_OWNER_CHECK | SEF_AVOID_PRIVILEGE_CHECK,
                &mapping,
                0,
            )
        } == 0
        {
            return Err(io::Error::last_os_error())
                .context("project actual DACL update onto original RAM descriptor");
        }
        unsafe { AclSd::from_native(current, None, guard) }
    })();
    let cleanup = if unsafe { DestroyPrivateObjectSecurity(&mut current) } == 0 {
        Err(io::Error::last_os_error()).context("release updated RAM descriptor")
    } else {
        Ok(())
    };
    match (result, cleanup) {
        (Err(first), Err(other)) => Err(first.context(other)),
        (Err(error), _) | (_, Err(error)) => Err(error),
        (Ok(sd), Ok(())) => Ok(sd),
    }
}
pub(crate) fn direct(
    before: &AclSd,
    acl: &[u32],
    directory: bool,
    guard: &impl Fn() -> Result<()>,
) -> Result<AclSd> {
    let mut planned = replace_dacl(before, acl, guard)?;
    if !directory {
        bounds(&planned.raw)?;
        ensure!(
            planned.dacl_present && !planned.dacl_null && planned.raw[4] >= 20,
            "noncontainer update lost the original DACL"
        );
        // Normalize only this file's temporary modification copy before the
        // SDK maps generic rights, so it does not generate an inherit-only copy.
        // The actual helper payload and the directory path remain unchanged.
        let mut words = planned.raw.clone();
        let offset = words[4] as usize / 4;
        let mut next = offset + 2;
        for _ in 0..words[offset + 1] & 0xffff {
            guard()?;
            words[next] &= !(3 << 8);
            next += (words[next] >> 16) as usize / 4;
        }
        planned = saved(&words, guard)?;
    }
    set_private(before, &planned, guard)
}
pub(crate) fn assert_original(
    nodes: &[CodeNode],
    ancestors: &[RouteAncestor],
    guard: &impl Fn() -> Result<()>,
) -> Result<()> {
    let mut parents = BTreeMap::new();
    for (path, sd) in ancestors
        .iter()
        .map(|p| (&p.path, &p.sd))
        .chain(nodes.iter().map(|p| (&p.path, &p.sd)))
    {
        guard()?;
        parents.insert(path, sd);
    }
    for node in nodes {
        guard()?;
        let parent = node.path.parent().context("read-tree parent absent")?;
        let raw = parents
            .get(&parent.to_path_buf())
            .context("original ACL parent was not captured")?;
        let child = saved(&node.sd, guard)?;
        let mut expected = inherit(
            &saved(raw, guard)?,
            &child,
            node.version
                .as_ref()
                .context("read-tree version absent")?
                .directory,
            guard,
        )?;
        // CPSEx marks its newly allocated RAM descriptor as auto-inherited even
        // when the existing NTFS object has never acquired that conversion flag.
        // Only this source-calibration comparison projects the API marker back;
        // the original child and every actual transition remain unchanged.
        expected.control =
            (expected.control & !SE_DACL_AUTO_INHERITED) | (child.control & SE_DACL_AUTO_INHERITED);
        if !equal(&expected, &child) {
            let first_ace = (0..expected.aces.len().max(child.aces.len()))
                .find(|i| expected.aces.get(*i) != child.aces.get(*i))
                .map(|i| (i, expected.aces.get(i), child.aces.get(i)));
            ensure!(
                false,
                "original child descriptor is not the computed parent inheritance: path={}; expected header={:?}, actual header={:?}; owner/group expected={:?}/{:?}, actual={:?}/{:?}; ACE counts={}/{}, first difference={:?}",
                node.path.display(),
                (
                    expected.control,
                    expected.revision,
                    expected.dacl_present,
                    expected.dacl_null,
                    expected.dacl_defaulted,
                    expected.acl_revision
                ),
                (
                    child.control,
                    child.revision,
                    child.dacl_present,
                    child.dacl_null,
                    child.dacl_defaulted,
                    child.acl_revision
                ),
                expected.owner,
                expected.group,
                child.owner,
                child.group,
                expected.aces.len(),
                child.aces.len(),
                first_ace
            );
        }
    }
    Ok(())
}
