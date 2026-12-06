// Policy only consumes original no-reparse pins. Paths here are diagnostic labels.
unsafe fn fetch_policy_dacl(handle: isize) -> Result<(*mut ACL, crate::security::OwnedDescriptor)> {
    let (mut dacl, mut sd) = (std::ptr::null_mut(), std::ptr::null_mut());
    let code = GetSecurityInfo(
        handle,
        1,
        DACL_SECURITY_INFORMATION,
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        &mut dacl,
        std::ptr::null_mut(),
        &mut sd,
    );
    let original = crate::security::OwnedDescriptor(sd);
    if code != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(code as i32))
            .context("read original policy handle ACL");
    }
    ensure!(
        !dacl.is_null() && IsValidAcl(dacl) != 0,
        "original policy DACL is absent or invalid"
    );
    Ok((dacl, original))
}
pub(crate) unsafe fn policy_allow(
    handle: isize,
    sids: &[*mut c_void],
    write: bool,
    receipt: Option<&mut crate::acl_write::AclWrite>,
    current: &impl Fn() -> Result<()>,
) -> Result<()> {
    let (dacl, _original) = fetch_policy_dacl(handle)?;
    let mask = if write {
        WRITE_ALLOW_MASK
    } else {
        FILE_GENERIC_READ | FILE_GENERIC_EXECUTE
    };
    let mode = if write { SET_ACCESS } else { GRANT_ACCESS };
    let mut entries = Vec::new();
    for sid in sids {
        if !policy_allow_needed(dacl, *sid, write) {
            continue;
        }
        entries.push(EXPLICIT_ACCESS_W {
            grfAccessPermissions: mask,
            grfAccessMode: mode,
            grfInheritance: 3,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation: 0,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: (*sid).cast(),
            },
        });
    }
    policy_merge(handle, dacl, &entries, receipt, current)
}
unsafe fn policy_allow_needed(dacl: *mut ACL, sid: *mut c_void, write: bool) -> bool {
    let mask = if write {
        WRITE_ALLOW_MASK
    } else {
        FILE_GENERIC_READ | FILE_GENERIC_EXECUTE
    };
    (write
        || !dacl_has_deny_mask(
            dacl,
            DenyAceScope::Any,
            mask | GENERIC_READ_MASK | GENERIC_WRITE_MASK | GENERIC_EXECUTE_MASK | GENERIC_ALL_MASK,
        ))
        && dacl_allow_mask_needs_refresh(dacl, sid, mask, if write { FILE_DELETE_CHILD } else { 0 })
}
pub(crate) unsafe fn policy_allow_changes(
    handle: isize,
    sids: &[*mut c_void],
    write: bool,
) -> Result<bool> {
    let (dacl, _original) = fetch_policy_dacl(handle)?;
    Ok(sids
        .iter()
        .any(|sid| policy_allow_needed(dacl, *sid, write)))
}
pub(crate) unsafe fn policy_deny_changes(
    handle: isize,
    sid: *mut c_void,
    read: bool,
) -> Result<bool> {
    let (dacl, _original) = fetch_policy_dacl(handle)?;
    Ok(!(if read {
        DenyAceKind::Read
    } else {
        DenyAceKind::Write
    })
    .already_present(dacl, sid))
}
pub(crate) unsafe fn policy_deny(
    handle: isize,
    sid: *mut c_void,
    read: bool,
    mut receipt: Option<&mut crate::acl_write::AclWrite>,
    current: &impl Fn() -> Result<()>,
) -> Result<()> {
    if read {
        let mut name = [0u16; 2];
        let length = GetFinalPathNameByHandleW(handle, name.as_mut_ptr(), 2, VOLUME_NAME_NONE);
        ensure!(
            length != 0 && (length != 1 || name[0] != b'\\' as u16),
            "refusing deny-read on original filesystem root"
        );
    }
    let (dacl, _original) = fetch_policy_dacl(handle)?;
    let kind = if read {
        DenyAceKind::Read
    } else {
        DenyAceKind::Write
    };
    if kind.already_present(dacl, sid) {
        if let Some(receipt) = receipt.as_mut() {
            receipt.prepare(handle, dacl, None, current)?;
        }
        return Ok(());
    }
    policy_merge(
        handle,
        dacl,
        &[EXPLICIT_ACCESS_W {
            grfAccessPermissions: kind.mask(),
            grfAccessMode: DENY_ACCESS,
            grfInheritance: 3,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation: 0,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: sid.cast(),
            },
        }],
        receipt,
        current,
    )
}
unsafe fn policy_merge(
    handle: isize,
    dacl: *mut ACL,
    entries: &[EXPLICIT_ACCESS_W],
    mut receipt: Option<&mut crate::acl_write::AclWrite>,
    current: &impl Fn() -> Result<()>,
) -> Result<()> {
    if entries.is_empty() {
        if let Some(receipt) = receipt.as_mut() {
            receipt.prepare(handle, dacl, None, current)?;
        }
        return Ok(());
    }
    let mut next = std::ptr::null_mut();
    let code = SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), dacl, &mut next);
    let _allocation = crate::security::OwnedDescriptor(next.cast());
    if code != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(code as i32))
            .context("merge original policy ACL");
    }
    if let Some(receipt) = receipt.as_mut() {
        receipt.prepare(handle, dacl, Some(next), current)?;
    }
    let code = SetSecurityInfo(
        handle,
        1,
        DACL_SECURITY_INFORMATION,
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        next,
        std::ptr::null_mut(),
    );
    if code != ERROR_SUCCESS {
        return Err(std::io::Error::from_raw_os_error(code as i32))
            .context("write original policy handle ACL");
    }
    if let Some(receipt) = receipt {
        receipt.state = crate::acl_write::WriteState::Committed;
    }
    Ok(())
}
