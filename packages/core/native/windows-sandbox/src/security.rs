//! Handle-based DACL and directory pinning, using Codex no-reparse primitives.
use crate::no_reparse_dir::{open_directory_no_reparse, DirectoryOpenDisposition};
use crate::winutil::{to_wide, string_from_sid_bytes};
use anyhow::{Result, ensure};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use windows_sys::Win32::Foundation::{GetLastError, LocalFree, ERROR_INVALID_OWNER, ERROR_NO_TOKEN};
use windows_sys::Win32::Security::*;
use windows_sys::Win32::Security::Authorization::*;
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetCurrentThread, OpenProcessToken, OpenThreadToken};

pub fn current_user() -> Result<String> {
    // Identity lookup does not duplicate, assign or adjust the process token.
    let mut raw = 0;
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let token = owned_handle(raw)?;
    let sid = unsafe { crate::token_user::get_user_sid_bytes(token.as_raw_handle() as _) }?;
    string_from_sid_bytes(&sid).map_err(anyhow::Error::msg)
}

/// This check uses the effective token: a thread token takes precedence over the process token.
pub(crate) fn require_elevated_effective_token() -> Result<()> {
    let mut raw = 0;
    if unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut raw) } == 0 {
        let error = unsafe { GetLastError() };
        ensure!(error == ERROR_NO_TOKEN, "effective token query failed");
        ensure!(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } != 0,
            "process token query failed");
    }
    let token = owned_handle(raw)?;
    let mut elevation = TOKEN_ELEVATION { TokenIsElevated: 0 };
    let mut returned = 0;
    ensure!(unsafe { GetTokenInformation(token.as_raw_handle() as _, TokenElevation,
        (&mut elevation as *mut TOKEN_ELEVATION).cast(), std::mem::size_of::<TOKEN_ELEVATION>() as u32,
        &mut returned) } != 0 && returned as usize == std::mem::size_of::<TOKEN_ELEVATION>(),
        "effective token elevation query failed");
    ensure!(elevation.TokenIsElevated != 0, "setup requires an elevated effective token");
    Ok(())
}

pub fn pin(path: &Path, writable_acl: bool) -> Result<OwnedHandle> {
    open_directory_no_reparse(path, FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL | if writable_acl {WRITE_DAC|WRITE_OWNER} else {0}, FILE_SHARE_READ | FILE_SHARE_WRITE, DirectoryOpenDisposition::OpenExisting)
}

pub fn descriptor(sddl: &str) -> Result<OwnedDescriptor> {
    let mut raw = std::ptr::null_mut();
    ensure!(unsafe {ConvertStringSecurityDescriptorToSecurityDescriptorW(to_wide(sddl).as_ptr(), 1, &mut raw, std::ptr::null_mut())} != 0, "invalid native security descriptor");
    Ok(OwnedDescriptor(raw))
}
pub struct OwnedDescriptor(pub PSECURITY_DESCRIPTOR);
impl Drop for OwnedDescriptor {fn drop(&mut self) {unsafe {LocalFree(self.0 as _) };}}

pub fn protect(handle: isize, object_type: SE_OBJECT_TYPE, user: &str, extra: &str, inherit_to_children: bool) -> Result<()> {
    protect_object(handle, object_type, user, extra, inherit_to_children, false)
}

pub(crate) fn protect_setup(held: &dyn AsRawHandle, user: &str, inherit: bool) -> Result<()> {
    ensure!(
        owner_matches(held, user)?
            || owner_matches(held, &current_user()?)?
            || owner_matches(held, "S-1-5-32-544")?,
        "setup object has an unexpected owner"
    );
    protect_object(held.as_raw_handle() as _, SE_FILE_OBJECT, user, "", inherit, true)?;
    ensure!(owner_matches(held, user)?, "setup ownership update did not match the original user");
    verify_private_handle(held, user)
}

fn protect_object(
    handle: isize,
    object_type: SE_OBJECT_TYPE,
    user: &str,
    extra: &str,
    inherit_to_children: bool,
    allow_setup_owner_retry: bool,
) -> Result<()> {
    let inheritance = if inherit_to_children { "OICI" } else { "" };
    let sd = descriptor(&format!("D:P(A;{inheritance};GA;;;SY)(A;{inheritance};GA;;;BA)(A;{inheritance};GA;;;{user}){extra}"))?;
    let mut dacl = std::ptr::null_mut();
    let mut present = 0;
    let mut defaulted = 0;
    ensure!(unsafe {GetSecurityDescriptorDacl(sd.0, &mut present, &mut dacl, &mut defaulted)} != 0 && present != 0, "missing protected DACL");
    let owner=crate::token::LocalSid::from_string(user)?;
    let apply = || unsafe {
        SetSecurityInfo(
            handle,
            object_type,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            owner.as_ptr(),
            std::ptr::null_mut(),
            dacl,
            std::ptr::null_mut(),
        )
    };
    let first = apply();
    let result = if allow_setup_owner_retry && first == ERROR_INVALID_OWNER {
        with_setup_restore_privilege(apply)?
    } else {
        first
    };
    ensure!(result == 0, "protect native object failed");
    Ok(())
}

fn with_setup_restore_privilege(update: impl FnOnce() -> u32) -> Result<u32> {
    require_elevated_effective_token()?;
    let mut raw = 0;
    if unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut raw) } != 0 {
        let _existing = owned_handle(raw)?;
        anyhow::bail!("setup already has a thread token");
    }
    ensure!(unsafe { GetLastError() } == ERROR_NO_TOKEN, "setup thread token query failed");
    ensure!(
        unsafe { ImpersonateSelf(SecurityImpersonation) } != 0,
        "setup token duplication failed"
    );
    let result = (|| {
        ensure!(
            unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, 1, &mut raw) } != 0,
            "setup restore token unavailable"
        );
        let token = owned_handle(raw)?;
        // The new thread token affects one write on the already-open object.
        unsafe { crate::token::enable_single_privilege(token.as_raw_handle() as _, "SeRestorePrivilege")? };
        Ok(update())
    })();
    if unsafe { RevertToSelf() } == 0 {
        // Stop the elevated worker before it can provision anything else.
        std::process::exit(41);
    }
    result
}

pub(crate) fn private_directory(parent: &OwnedHandle, name: &str, user: &str) -> Result<OwnedHandle> {
    let held = crate::no_reparse_dir::open_setup_directory_for_provision(parent, name)?;
    protect_setup(&held, user, true)?;
    Ok(held)
}

pub fn owned_handle(raw: isize) -> Result<OwnedHandle> {
    ensure!(raw != 0 && raw != -1, "native handle unavailable");
    Ok(unsafe {OwnedHandle::from_raw_handle(raw as _)})
}

/// Do not trust a marker when the protected directory's DACL has changed.
pub fn verify_private(path: &Path, user: &str) -> Result<OwnedHandle> {
    let held = pin(path, false)?;
    verify_private_handle(&held, user)?;
    Ok(held)
}

/// Validate the already registered original directory, without reopening its path.
pub(crate) fn verify_private_handle(held: &dyn AsRawHandle, user: &str) -> Result<()> {
    let mut dacl = std::ptr::null_mut();
    let mut sd = std::ptr::null_mut();
    ensure!(unsafe {GetSecurityInfo(held.as_raw_handle() as _, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, std::ptr::null_mut(), std::ptr::null_mut(), &mut dacl, std::ptr::null_mut(), &mut sd)} == 0, "read private DACL failed");
    let _sd = OwnedDescriptor(sd);
    ensure!(!dacl.is_null(), "private resource has null DACL");
    let mut control=0;let mut revision=0;
    ensure!(unsafe{GetSecurityDescriptorControl(sd,&mut control,&mut revision)}!=0&&control&SE_DACL_PROTECTED!=0,"private resource lost protected DACL");
    let allowed = [user, "S-1-5-18", "S-1-5-32-544"].into_iter().map(crate::winutil::sid_bytes_from_string).collect::<Result<Vec<_>>>()?;
    let mut info: ACL_SIZE_INFORMATION = unsafe {std::mem::zeroed()};
    ensure!(unsafe {GetAclInformation(dacl, (&mut info as *mut ACL_SIZE_INFORMATION).cast(), std::mem::size_of_val(&info) as u32, AclSizeInformation)} != 0, "read private ACE count failed");
    for i in 0..info.AceCount {
        let mut ace = std::ptr::null_mut();
        ensure!(unsafe {GetAce(dacl, i, &mut ace)} != 0, "read private ACE failed");
        let header = unsafe {&*(ace as *const ACE_HEADER)};
        if header.AceType == 0 {
            let sid = unsafe {(ace as *const u8).add(8)} as *mut _;
            ensure!(allowed.iter().any(|x| unsafe {EqualSid(sid, x.as_ptr() as _)} != 0), "private directory grants another principal");
        } else {ensure!(header.AceType == 1, "unsupported private ACE type")}
    }
    Ok(())
}

/// The host ingress can inspect process/token identity but cannot inject via this grant.
pub fn grant_query(handle:isize,user:&str,mask:u32)->Result<()> {
 let sid=crate::token::LocalSid::from_string(user)?;let mut dacl=std::ptr::null_mut();let mut sd=std::ptr::null_mut();
 ensure!(unsafe{GetSecurityInfo(handle,SE_KERNEL_OBJECT,DACL_SECURITY_INFORMATION,std::ptr::null_mut(),std::ptr::null_mut(),&mut dacl,std::ptr::null_mut(),&mut sd)}==0,"read object query DACL failed");
 let _held=OwnedDescriptor(sd);let mut access:EXPLICIT_ACCESS_W=unsafe{std::mem::zeroed()};access.grfAccessPermissions=mask;access.grfAccessMode=GRANT_ACCESS;access.Trustee.TrusteeForm=TRUSTEE_IS_SID;access.Trustee.TrusteeType=TRUSTEE_IS_UNKNOWN;access.Trustee.ptstrName=sid.as_ptr().cast();
 let mut next=std::ptr::null_mut();ensure!(unsafe{SetEntriesInAclW(1,&access,dacl,&mut next)}==0,"grant identity query failed");
 let status=unsafe{SetSecurityInfo(handle,SE_KERNEL_OBJECT,DACL_SECURITY_INFORMATION,std::ptr::null_mut(),std::ptr::null_mut(),next,std::ptr::null_mut())};unsafe{LocalFree(next as _)};ensure!(status==0,"persist identity query failed");Ok(())
}

/// A negative answer requires a readable and valid owner SID; errors stay unknown.
pub(crate) fn owner_matches(held: &dyn AsRawHandle, user: &str) -> Result<bool> {
    let mut owner = std::ptr::null_mut();
    let mut sd = std::ptr::null_mut();
    let status = unsafe {
        GetSecurityInfo(held.as_raw_handle() as _, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
            &mut owner, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), &mut sd)
    };
    let _descriptor = OwnedDescriptor(sd);
    ensure!(status == 0 && !owner.is_null() && unsafe { IsValidSid(owner) } != 0,
        "read setup root owner failed");
    let expected = crate::token::LocalSid::from_string(user)?;
    Ok(unsafe { EqualSid(owner, expected.as_ptr()) } != 0)
}

pub fn verify_owner(path:&Path,user:&str)->Result<()> {
 let held=pin(path,false)?;
 ensure!(owner_matches(&held,user)?,"setup data root is not owned by the requesting user");Ok(())
}

pub struct HelperAccess {
    pub ready: bool,
    pub host_owned: bool,
}

struct HelperDescriptor {
    _owned: OwnedDescriptor,
    dacl: *mut ACL,
    owner: *mut std::ffi::c_void,
}

fn helper_descriptor(handle: isize) -> Result<HelperDescriptor> {
    let mut dacl = std::ptr::null_mut();
    let mut owner = std::ptr::null_mut();
    let mut raw = std::ptr::null_mut();
    let status = unsafe {
        GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner, std::ptr::null_mut(), &mut dacl, std::ptr::null_mut(), &mut raw)
    };
    let owned = OwnedDescriptor(raw);
    ensure!(status == 0 && !owner.is_null() && !dacl.is_null(), "helper security descriptor unavailable");
    ensure!(unsafe { IsValidAcl(dacl) } != 0, "invalid helper DACL");
    Ok(HelperDescriptor { _owned: owned, dacl, owner })
}

pub(crate) fn helper_owner_identity(handle: isize) -> Result<Vec<u8>> {
    let descriptor = helper_descriptor(handle)?;
    ensure!(unsafe { IsValidSid(descriptor.owner) } != 0, "invalid helper owner SID");
    let length = unsafe { GetLengthSid(descriptor.owner) } as usize;
    ensure!((8..=68).contains(&length), "invalid helper owner SID length");
    Ok(unsafe { std::slice::from_raw_parts(descriptor.owner.cast::<u8>(), length) }.to_vec())
}

/// Inspect the actual object. Unsupported or denied access never means "needs elevation".
pub fn helper_access(handle: isize, user: &str, accounts: &[crate::token::LocalSid]) -> Result<HelperAccess> {
    let descriptor = helper_descriptor(handle)?;
    let trusted = [user, "S-1-5-18", "S-1-5-32-544"].into_iter()
        .map(crate::token::LocalSid::from_string).collect::<Result<Vec<_>>>()?;
    ensure!(trusted.iter().any(|sid| unsafe { EqualSid(descriptor.owner, sid.as_ptr()) } != 0),
        "helper owner is not trusted");
    let host_owned = unsafe { EqualSid(descriptor.owner, trusted[0].as_ptr()) } != 0;
    let mut info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
    ensure!(unsafe { GetAclInformation(descriptor.dacl, (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
        std::mem::size_of_val(&info) as u32, AclSizeInformation) } != 0, "helper ACE count unavailable");
    let mapping = GENERIC_MAPPING { GenericRead: FILE_GENERIC_READ, GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE, GenericAll: FILE_ALL_ACCESS };
    let required = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
    let mut grants = vec![0u32; accounts.len()];
    for index in 0..info.AceCount {
        let mut raw = std::ptr::null_mut();
        ensure!(unsafe { GetAce(descriptor.dacl, index, &mut raw) } != 0 && !raw.is_null(), "helper ACE unavailable");
        let header = unsafe { &*raw.cast::<ACE_HEADER>() };
        // Without a complete logon token, conservatively reject every deny and unknown ACE.
        // This also protects children against an inherit-only deny during an RX refresh.
        ensure!(header.AceType == 0 && header.AceSize >= 16, "helper DACL contains denied or unsupported access");
        let bytes = unsafe { std::slice::from_raw_parts(raw.cast::<u8>(), header.AceSize as usize) };
        ensure!(bytes[8] == 1 && bytes[9] <= 15 && 16 + usize::from(bytes[9]) * 4 <= bytes.len(), "invalid helper ACE SID");
        let sid = unsafe { raw.cast::<u8>().add(8) }.cast();
        let mut mask = unsafe { (*raw.cast::<ACCESS_ALLOWED_ACE>()).Mask };
        unsafe { MapGenericMask(&mut mask, &mapping) };
        ensure!(trusted.iter().any(|value| unsafe { EqualSid(sid, value.as_ptr()) } != 0) || mask & !required == 0,
            "helper DACL allows mutation by another identity");
        if header.AceFlags & INHERIT_ONLY_ACE as u8 != 0 { continue; }
        for (index, account) in accounts.iter().enumerate() {
            if unsafe { EqualSid(sid, account.as_ptr()) } != 0 { grants[index] |= mask; }
        }
    }
    Ok(HelperAccess { ready: grants.iter().all(|mask| mask & required == required), host_owned })
}

/// Merge exact account RX on a pinned host-owned object, without changing owner or protection.
pub fn grant_helper_read(handle: isize, user: &str, accounts: &[crate::token::LocalSid], inherit: bool) -> Result<()> {
    ensure!(helper_access(handle, user, accounts)?.host_owned, "helper refresh requires the original host owner");
    merge_helper_read(handle, user, accounts, inherit)
}

/// Elevated installation only. The caller must bind this handle to the preflight directory.
pub(crate) fn grant_setup_helper_directory_read(handle: isize, user: &str, accounts: &[crate::token::LocalSid]) -> Result<()> {
    require_elevated_effective_token()?;
    helper_access(handle, user, accounts)?;
    merge_helper_read(handle, user, accounts, true)?;
    ensure!(helper_inheritable_read_ready(handle, user, accounts)?, "helper inheritable RX incomplete");
    Ok(())
}

fn merge_helper_read(handle: isize, user: &str, accounts: &[crate::token::LocalSid], inherit: bool) -> Result<()> {
    let original = helper_descriptor(handle)?;
    let next = merged_helper_read(original.dacl, accounts.iter(), inherit)?;
    ensure!(unsafe { SetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
        std::ptr::null_mut(), std::ptr::null_mut(), next.0.cast(), std::ptr::null_mut()) } == 0, "helper RX update failed");
    ensure!(helper_access(handle, user, accounts)?.ready, "helper RX update was not confirmed");
    Ok(())
}

fn merged_helper_read<'a>(
    dacl: *mut ACL,
    accounts: impl Iterator<Item = &'a crate::token::LocalSid>,
    inherit: bool,
) -> Result<OwnedDescriptor> {
    let entries = accounts.map(|sid| {
        let mut entry: EXPLICIT_ACCESS_W = unsafe { std::mem::zeroed() };
        entry.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        entry.grfAccessMode = GRANT_ACCESS;
        entry.grfInheritance = if inherit { OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE } else { NO_INHERITANCE };
        entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        entry.Trustee.TrusteeType = TRUSTEE_IS_USER;
        entry.Trustee.ptstrName = sid.as_ptr().cast();
        entry
    }).collect::<Vec<_>>();
    let mut next = std::ptr::null_mut();
    let status = unsafe { SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), dacl, &mut next) };
    let allocation = OwnedDescriptor(next.cast());
    ensure!(status == 0 && !next.is_null(), "helper RX merge failed");
    Ok(allocation)
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtSetSecurityObject(handle: isize, information: u32, descriptor: *const SECURITY_DESCRIPTOR) -> i32;
}

/// Refresh just the pinned object. SetSecurityInfo reapplies inheritable ACEs to descendants.
pub(crate) fn grant_local_helper_read(
    handle: isize,
    user: &str,
    accounts: &[crate::token::LocalSid],
) -> Result<()> {
    let access = helper_access(handle, user, accounts)?;
    if access.ready {
        return Ok(());
    }
    ensure!(access.host_owned, "helper refresh requires the original host owner");
    let mut missing = Vec::new();
    for sid in accounts {
        if !helper_access(handle, user, std::slice::from_ref(sid))?.ready {
            missing.push(sid);
        }
    }
    let original = helper_descriptor(handle)?;
    let owner = helper_owner_identity(handle)?;
    let next = merged_helper_read(original.dacl, missing.into_iter(), false)?;
    let control = |value| {
        let (mut bits, mut revision) = (0, 0);
        ensure!(unsafe { GetSecurityDescriptorControl(value, &mut bits, &mut revision) } != 0,
            "helper DACL control unavailable");
        Ok::<_, anyhow::Error>(bits)
    };
    let original_control = control(original._owned.0)?;
    set_local_dacl(handle, next.0.cast(), original_control)?;
    let observed = helper_descriptor(handle)?;
    let protection = SE_DACL_PROTECTED | SE_DACL_DEFAULTED;
    ensure!(control(observed._owned.0)? & protection == original_control & protection,
        "fixed helper DACL protection changed");
    ensure!(helper_owner_identity(handle)? == owner &&
        helper_access(handle, user, accounts)?.ready, "fixed helper RX update was not confirmed");
    Ok(())
}

/// Replace the pinned object's DACL without propagating inheritable ACEs.
pub(crate) fn set_local_dacl(handle: isize, acl: *mut ACL, control: u16) -> Result<()> {
    let preserved = SE_DACL_PROTECTED | SE_DACL_AUTO_INHERITED;
    let mut descriptor: SECURITY_DESCRIPTOR = unsafe { std::mem::zeroed() };
    let raw = (&mut descriptor as *mut SECURITY_DESCRIPTOR).cast();
    unsafe {
        ensure!(InitializeSecurityDescriptor(raw, 1) != 0, "initialize helper descriptor failed");
        ensure!(SetSecurityDescriptorDacl(raw, 1, acl, i32::from(control & SE_DACL_DEFAULTED != 0)) != 0,
            "attach merged helper DACL failed");
        ensure!(SetSecurityDescriptorControl(raw, preserved, control & preserved) != 0,
            "preserve helper DACL control failed");
        let status = NtSetSecurityObject(handle, DACL_SECURITY_INFORMATION, &descriptor);
        ensure!(status >= 0, "fixed helper DACL update failed (NTSTATUS {status:#010x})");
    }
    Ok(())
}

/// Verify actual OI/CI rights, not merely current-directory access.
fn helper_inheritable_read_ready(handle: isize, user: &str, accounts: &[crate::token::LocalSid]) -> Result<bool> {
    helper_access(handle, user, accounts)?;
    let descriptor = helper_descriptor(handle)?;
    let mut info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
    ensure!(unsafe { GetAclInformation(descriptor.dacl, (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
        std::mem::size_of_val(&info) as u32, AclSizeInformation) } != 0, "helper ACE count unavailable");
    let mut grants = vec![0u32; accounts.len()];
    let required = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
    let mapping = GENERIC_MAPPING { GenericRead: FILE_GENERIC_READ, GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE, GenericAll: FILE_ALL_ACCESS };
    for index in 0..info.AceCount {
        let mut raw = std::ptr::null_mut();
        ensure!(unsafe { GetAce(descriptor.dacl, index, &mut raw) } != 0 && !raw.is_null(), "helper ACE unavailable");
        let header = unsafe { &*raw.cast::<ACE_HEADER>() };
        ensure!(header.AceType == 0 && header.AceSize >= 16, "helper DACL contains denied or unsupported access");
        let bytes = unsafe { std::slice::from_raw_parts(raw.cast::<u8>(), header.AceSize as usize) };
        ensure!(bytes[8] == 1 && bytes[9] <= 15 && 16 + usize::from(bytes[9]) * 4 <= bytes.len(), "invalid helper ACE SID");
        let flags = header.AceFlags as u32;
        if flags & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) != (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)
            || flags & NO_PROPAGATE_INHERIT_ACE != 0 { continue; }
        let sid = unsafe { raw.cast::<u8>().add(8) }.cast();
        let mut mask = unsafe { (*raw.cast::<ACCESS_ALLOWED_ACE>()).Mask };
        unsafe { MapGenericMask(&mut mask, &mapping) };
        for (index, account) in accounts.iter().enumerate() {
            if unsafe { EqualSid(sid, account.as_ptr()) } != 0 { grants[index] |= mask; }
        }
    }
    Ok(grants.iter().all(|mask| mask & required == required))
}
