/// Removes only one cap's explicit standard allow/deny ACEs, retaining inheritance.
///
/// # Safety
/// Caller must pass a valid SID and retain the original target pins and ACL transaction.
pub unsafe fn revoke_ace(path: &Path, psid: *mut c_void) -> Result<()> {
    revoke_original(path, psid, None, None, &|| Ok(()))
}
pub(crate) unsafe fn policy_revoke(
    handle: isize,
    path: &Path,
    psid: *mut c_void,
    receipt: Option<&mut crate::acl_write::AclWrite>,
    current: &impl Fn() -> Result<()>,
) -> Result<()> {
    revoke_original(path, psid, Some(handle), receipt, current)
}
unsafe fn revoke_original(
    path: &Path,
    psid: *mut c_void,
    handle: Option<isize>,
    mut receipt: Option<&mut crate::acl_write::AclWrite>,
    current: &impl Fn() -> Result<()>,
) -> Result<()> {
    ensure!(
        !psid.is_null() && windows_sys::Win32::Security::IsValidSid(psid) != 0,
        "invalid execution capability SID"
    );
    let (mut p_dacl, mut p_sd) = (std::ptr::null_mut(), std::ptr::null_mut());
    let status = if let Some(handle) = handle {
        GetSecurityInfo(
            handle,
            1,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut p_dacl,
            std::ptr::null_mut(),
            &mut p_sd,
        )
    } else {
        GetNamedSecurityInfoW(
            to_wide(path).as_ptr(),
            1,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut p_dacl,
            std::ptr::null_mut(),
            &mut p_sd,
        )
    };
    let _descriptor = crate::security::OwnedDescriptor(p_sd);
    if status != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(status as i32))
            .with_context(|| format!("read revoke ACL for {}", path.display()));
    }
    if p_dacl.is_null() {
        if let Some(receipt) = receipt.as_mut() {
            receipt.prepare(
                handle.expect("original receipt handle"),
                p_dacl,
                None,
                current,
            )?;
        }
        return Ok(()); // Never replace a null DACL with an empty, denying ACL.
    }
    ensure!(IsValidAcl(p_dacl) != 0, "invalid original revoke ACL");
    let length = usize::from((*p_dacl).AclSize);
    ensure!(length >= std::mem::size_of::<ACL>(), "truncated revoke ACL");
    // ACLs require DWORD alignment; copy the full declared extent, including free space.
    let mut storage = vec![0u32; length.div_ceil(std::mem::size_of::<u32>())];
    std::ptr::copy_nonoverlapping(
        p_dacl.cast::<u8>(),
        storage.as_mut_ptr().cast::<u8>(),
        length,
    );
    let acl = storage.as_mut_ptr().cast::<ACL>();
    let base = acl as usize;
    let end = base
        .checked_add(length)
        .context("revoke ACL extent overflow")?;
    let count = u32::from((*acl).AceCount);
    let mut removed = 0;
    for index in (0..count).rev() {
        let mut raw = std::ptr::null_mut();
        if GetAce(acl, index, &mut raw) == 0 {
            return Err(std::io::Error::last_os_error()).context("read revoke ACE");
        }
        let start = raw as usize;
        ensure!(
            !raw.is_null()
                && start >= base + std::mem::size_of::<ACL>()
                && start.checked_add(4).is_some_and(|last| last <= end),
            "revoke ACE header exceeds ACL"
        );
        let header = std::slice::from_raw_parts(raw.cast::<u8>(), 4);
        let size = usize::from(u16::from_le_bytes([header[2], header[3]]));
        ensure!(
            size >= 4 && start.checked_add(size).is_some_and(|last| last <= end),
            "revoke ACE exceeds ACL"
        );
        let (kind, flags) = (header[0], header[1]);
        if !matches!(kind, ACCESS_ALLOWED_ACE_TYPE | ACCESS_DENIED_ACE_TYPE) {
            continue; // Keep opaque ACEs byte-for-byte; the original postcondition rejects unknowns.
        }
        ensure!(size >= 16, "truncated standard revoke ACE");
        let bytes = std::slice::from_raw_parts(raw.cast::<u8>(), size);
        ensure!(
            bytes[8] == 1 && bytes[9] <= 15 && 16 + usize::from(bytes[9]) * 4 == size,
            "invalid standard revoke ACE SID extent"
        );
        let sid = raw.cast::<u8>().add(8).cast();
        ensure!(
            windows_sys::Win32::Security::IsValidSid(sid) != 0,
            "invalid revoke ACE SID"
        );
        if flags & INHERITED_ACE != 0 || EqualSid(sid, psid) == 0 {
            continue;
        }
        ensure!(flags & !0x1f == 0, "unsupported explicit cap ACE flags");
        if windows_sys::Win32::Security::DeleteAce(acl, index) == 0 {
            return Err(std::io::Error::last_os_error())
                .context("remove explicit execution cap ACE");
        }
        removed += 1;
    }
    if removed == 0 {
        if let Some(receipt) = receipt.as_mut() {
            receipt.prepare(
                handle.expect("original receipt handle"),
                p_dacl,
                None,
                current,
            )?;
        }
        return Ok(()); // Do not rewrite or propagate an unchanged ACL.
    }
    ensure!(
        IsValidAcl(acl) != 0 && u32::from((*acl).AceCount) == count - removed,
        "execution cap removal produced an invalid ACL"
    );
    if let Some(receipt) = receipt.as_mut() {
        receipt.prepare(
            handle.expect("original receipt handle"),
            p_dacl,
            Some(acl),
            current,
        )?;
    }
    let status = if let Some(handle) = handle {
        SetSecurityInfo(
            handle,
            1,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            acl,
            std::ptr::null_mut(),
        )
    } else {
        SetNamedSecurityInfoW(
            to_wide(path).as_ptr() as *mut u16,
            1,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            acl,
            std::ptr::null_mut(),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(status as i32))
            .with_context(|| format!("write revoked ACL for {}", path.display()));
    }
    if let Some(receipt) = receipt {
        receipt.state = crate::acl_write::WriteState::Committed;
    }
    Ok(())
}
