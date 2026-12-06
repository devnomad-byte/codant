//! Complete ordered security-descriptor facts; reading never changes an ACL.
use crate::security::OwnedDescriptor;
use anyhow::{Context, Result, ensure};
use std::{
    ffi::c_void,
    io,
    mem::size_of,
    os::windows::io::{AsRawHandle, BorrowedHandle},
    ptr,
};
use windows_sys::Win32::Security::{
    ACL, ACL_SIZE_INFORMATION, AclSizeInformation,
    Authorization::{GetSecurityInfo, SE_FILE_OBJECT},
    DACL_SECURITY_INFORMATION, GROUP_SECURITY_INFORMATION, GetAce, GetAclInformation, GetLengthSid,
    GetSecurityDescriptorControl, GetSecurityDescriptorDacl, GetSecurityDescriptorGroup,
    GetSecurityDescriptorLength, GetSecurityDescriptorOwner, IsValidAcl, IsValidSecurityDescriptor,
    IsValidSid, OWNER_SECURITY_INFORMATION,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AclSd {
    pub raw: Vec<u32>,
    pub owner: Option<Vec<u8>>,
    pub group: Option<Vec<u8>>,
    pub control: u16,
    pub revision: u32,
    pub dacl_present: bool,
    pub dacl_null: bool,
    pub dacl_defaulted: bool,
    pub acl_revision: Option<u8>,
    pub aces: Vec<Vec<u8>>,
}

impl AclSd {
    pub(crate) fn read(
        handle: BorrowedHandle<'_>,
        assert_current: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        assert_current()?;
        let (mut owner, mut group, mut dacl, mut raw) = (
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
        );
        let status = unsafe {
            GetSecurityInfo(
                handle.as_raw_handle() as _,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                &mut group,
                &mut dacl,
                ptr::null_mut(),
                &mut raw,
            )
        };
        let _descriptor = OwnedDescriptor(raw);
        if status != 0 {
            return Err(io::Error::from_raw_os_error(status as i32))
                .context("read original file ACL");
        }
        unsafe { Self::from_parts(raw, owner, group, None, assert_current) }
    }
    /// Native allocations use None; validated self-relative buffers supply their full extent.
    pub(crate) unsafe fn from_native(
        raw: *mut c_void,
        extent: Option<usize>,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        ensure!(
            !raw.is_null() && unsafe { IsValidSecurityDescriptor(raw) } != 0,
            "invalid native security descriptor"
        );
        let (mut owner, mut group, mut defaulted) = (ptr::null_mut(), ptr::null_mut(), 0);
        win32(
            unsafe { GetSecurityDescriptorOwner(raw, &mut owner, &mut defaulted) },
            "read descriptor owner",
        )?;
        win32(
            unsafe { GetSecurityDescriptorGroup(raw, &mut group, &mut defaulted) },
            "read descriptor group",
        )?;
        unsafe { Self::from_parts(raw, owner, group, extent, guard) }
    }
    unsafe fn from_parts(
        raw: *mut c_void,
        owner: *mut c_void,
        group: *mut c_void,
        extent: Option<usize>,
        assert_current: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        let mut dacl = ptr::null_mut();
        ensure!(
            !raw.is_null() && unsafe { IsValidSecurityDescriptor(raw) } != 0,
            "invalid original file security descriptor"
        );
        let (mut control, mut revision, mut present, mut defaulted) = (0, 0, 0, 0);
        win32(
            unsafe { GetSecurityDescriptorControl(raw, &mut control, &mut revision) },
            "read original security descriptor control",
        )?;
        win32(
            unsafe { GetSecurityDescriptorDacl(raw, &mut present, &mut dacl, &mut defaulted) },
            "read original DACL presence",
        )?;
        let owner = if owner.is_null() {
            None
        } else {
            Some(unsafe { sid_bytes(owner) }?)
        };
        let group = if group.is_null() {
            None
        } else {
            Some(unsafe { sid_bytes(group) }?)
        };
        let (acl_revision, aces) = if dacl.is_null() {
            (None, Vec::new())
        } else {
            let (revision, aces) = unsafe { dacl_facts(dacl, assert_current) }?;
            (Some(revision), aces)
        };
        assert_current()?;
        // The SDK length can exclude gaps in a valid self-relative buffer.
        let length = extent.unwrap_or_else(|| unsafe { GetSecurityDescriptorLength(raw) } as usize);
        let mut words = vec![0u32; length.div_ceil(size_of::<u32>())];
        unsafe { ptr::copy_nonoverlapping(raw.cast::<u8>(), words.as_mut_ptr().cast(), length) };
        assert_current()?;
        Ok(Self {
            raw: words,
            owner,
            group,
            control,
            revision,
            dacl_present: present != 0,
            dacl_null: dacl.is_null(),
            dacl_defaulted: defaulted != 0,
            acl_revision,
            aces,
        })
    }
}

/// The caller retains a kernel-allocated or validated native ACL for this call.
pub(crate) unsafe fn dacl_facts(
    dacl: *mut ACL,
    assert_current: &impl Fn() -> Result<()>,
) -> Result<(u8, Vec<Vec<u8>>)> {
    let mut aces = Vec::new();
    ensure!(unsafe { IsValidAcl(dacl) } != 0, "invalid original DACL");
    let mut info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
    win32(
        unsafe {
            GetAclInformation(
                dacl,
                (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
                size_of::<ACL_SIZE_INFORMATION>() as _,
                AclSizeInformation,
            )
        },
        "read original ACL size",
    )?;
    let base = dacl as usize;
    let end = base
        .checked_add(unsafe { (*dacl).AclSize } as usize)
        .context("ACL extent overflow")?;
    for index in 0..info.AceCount {
        assert_current()?;
        let mut ace = ptr::null_mut();
        win32(
            unsafe { GetAce(dacl, index, &mut ace) },
            "read original ACE",
        )?;
        ensure!(!ace.is_null(), "original ACE unavailable");
        let start = ace as usize;
        ensure!(
            start >= base + size_of::<windows_sys::Win32::Security::ACL>()
                && start.checked_add(4).is_some_and(|last| last <= end),
            "invalid ACE header extent"
        );
        let header = unsafe { std::slice::from_raw_parts(ace.cast::<u8>(), 4) };
        let length = usize::from(u16::from_le_bytes([header[2], header[3]]));
        ensure!(
            length >= 4 && start.checked_add(length).is_some_and(|last| last <= end),
            "invalid original ACE extent"
        );
        aces.push(unsafe { std::slice::from_raw_parts(ace.cast::<u8>(), length) }.to_vec());
    }
    Ok((unsafe { (*dacl).AclRevision }, aces))
}

fn win32(result: i32, operation: &'static str) -> Result<()> {
    if result == 0 {
        return Err(io::Error::last_os_error()).context(operation);
    }
    Ok(())
}

pub(crate) unsafe fn sid_bytes(sid: *mut c_void) -> Result<Vec<u8>> {
    ensure!(
        !sid.is_null() && unsafe { IsValidSid(sid) } != 0,
        "invalid original SID"
    );
    Ok(
        unsafe { std::slice::from_raw_parts(sid.cast::<u8>(), GetLengthSid(sid) as usize) }
            .to_vec(),
    )
}
