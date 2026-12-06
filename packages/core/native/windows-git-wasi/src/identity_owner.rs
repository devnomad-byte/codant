//! Handle-only equivalent of Git 2.55.0 compat/mingw.c ownership checks.
//! Bounded SID copying follows the existing windows-sandbox token_user module.

use anyhow::{Result, ensure};
use std::ffi::c_void;
use std::fs::File;
use std::mem::{offset_of, size_of};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Win32::Foundation::{
    ERROR_INSUFFICIENT_BUFFER, ERROR_NO_TOKEN, GetLastError, HANDLE, LocalFree,
};
use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
use windows_sys::Win32::Security::{
    GetSecurityDescriptorLength, GetTokenInformation, IsValidSecurityDescriptor, IsValidSid,
    IsWellKnownSid, OWNER_SECURITY_INFORMATION, SID_AND_ATTRIBUTES, TOKEN_ELEVATION_TYPE,
    TOKEN_GROUPS, TOKEN_INFORMATION_CLASS, TOKEN_LINKED_TOKEN, TOKEN_QUERY, TOKEN_USER,
    TokenElevationType, TokenElevationTypeLimited, TokenGroups, TokenLinkedToken,
    TokenRestrictedSids, TokenUser, WinBuiltinAdministratorsSid,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ID_INFO, FILE_TYPE_DISK, FileIdInfo, GetFileInformationByHandleEx, GetFileType,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentThread, OpenProcessToken, OpenThreadToken,
};

pub(super) struct OwnerIdentity {
    sid: Vec<u8>,
    administrator: bool,
    home: File,
    home_id: FileIdentity,
}

impl OwnerIdentity {
    pub(super) fn capture(home: File) -> Result<Self> {
        assert_no_impersonation()?;
        ensure!(
            home.metadata()?.is_dir(),
            "authorized HOME is not a directory"
        );
        let home_id = file_identity(&home)?;
        let mut raw = 0;
        ensure!(
            unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } != 0,
            "OpenProcessToken failed: {}",
            unsafe { GetLastError() }
        );
        let token = unsafe { OwnedHandle::from_raw_handle(raw as _) };
        let sid = token_user(raw)?;
        let mut administrator = token_is_admin(raw, &sid)?;
        let elevation: TOKEN_ELEVATION_TYPE = token_value(raw, TokenElevationType)?;
        if !administrator && elevation == TokenElevationTypeLimited {
            let linked: TOKEN_LINKED_TOKEN = token_value(raw, TokenLinkedToken)?;
            ensure!(
                linked.LinkedToken != 0 && linked.LinkedToken != -1,
                "invalid linked token"
            );
            let linked_handle = unsafe { OwnedHandle::from_raw_handle(linked.LinkedToken as _) };
            let linked_sid = token_user(linked.LinkedToken)?;
            ensure!(linked_sid == sid, "linked token user differs");
            administrator = token_is_admin(linked.LinkedToken, &linked_sid)?;
            drop(linked_handle);
        }
        drop(token);
        assert_no_impersonation()?;
        Ok(Self {
            sid,
            administrator,
            home,
            home_id,
        })
    }

    pub(super) fn owns(&self, file: &File) -> Result<bool> {
        assert_no_impersonation()?;
        ensure!(
            file_identity(&self.home)? == self.home_id,
            "HOME identity changed"
        );
        if file_identity(file)? == self.home_id {
            assert_no_impersonation()?;
            return Ok(true);
        }
        let mut sid = std::ptr::null_mut();
        let mut descriptor = std::ptr::null_mut();
        let error = unsafe {
            GetSecurityInfo(
                file.as_raw_handle() as HANDLE,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                &mut sid,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut descriptor,
            )
        };
        let owned_descriptor = Descriptor(descriptor);
        ensure!(error == 0, "GetSecurityInfo(owner) failed: {error}");
        ensure!(
            !descriptor.is_null() && unsafe { IsValidSecurityDescriptor(descriptor) } != 0,
            "invalid owner security descriptor"
        );
        let length = unsafe { GetSecurityDescriptorLength(descriptor) } as usize;
        ensure!(
            length > 0 && length <= 65536,
            "invalid owner descriptor size"
        );
        let bytes = unsafe { std::slice::from_raw_parts(descriptor.cast::<u8>(), length) };
        let owner_sid = copy_sid(bytes, sid)?;
        let result = owner_sid == self.sid || (self.administrator && is_admin(&owner_sid));
        // Everyone on a non-ACL filesystem is not ownership (same as MinGW).
        drop(owned_descriptor);
        assert_no_impersonation()?;
        Ok(result)
    }
}

pub(super) fn assert_no_impersonation() -> Result<()> {
    let mut raw = 0;
    let ok = unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut raw) };
    if ok != 0 {
        let token = unsafe { OwnedHandle::from_raw_handle(raw as _) };
        drop(token);
        anyhow::bail!("thread impersonation is not supported");
    }
    let error = unsafe { GetLastError() };
    ensure!(
        error == ERROR_NO_TOKEN,
        "thread identity is unknown: {error}"
    );
    Ok(())
}

#[derive(PartialEq, Eq)]
struct FileIdentity {
    volume: u64,
    id: [u8; 16],
}

fn file_identity(file: &File) -> Result<FileIdentity> {
    let handle = file.as_raw_handle() as HANDLE;
    ensure!(
        unsafe { GetFileType(handle) } == FILE_TYPE_DISK,
        "ownership requires a disk file"
    );
    let mut info: FILE_ID_INFO = unsafe { std::mem::zeroed() };
    ensure!(
        unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileIdInfo,
                (&mut info as *mut FILE_ID_INFO).cast(),
                size_of::<FILE_ID_INFO>() as u32,
            )
        } != 0,
        "GetFileInformationByHandleEx failed: {}",
        unsafe { GetLastError() }
    );
    ensure!(
        info.FileId.Identifier != [0; 16],
        "file identity is unavailable"
    );
    Ok(FileIdentity {
        volume: info.VolumeSerialNumber,
        id: info.FileId.Identifier,
    })
}

struct Descriptor(*mut c_void);
impl Drop for Descriptor {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

// All callers use POD Windows information structures with a fixed result size.
fn token_value<T: Copy>(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Result<T> {
    let mut value: T = unsafe { std::mem::zeroed() };
    let mut length = 0;
    ensure!(
        unsafe {
            GetTokenInformation(
                token,
                class,
                (&mut value as *mut T).cast(),
                size_of::<T>() as u32,
                &mut length,
            )
        } != 0,
        "GetTokenInformation({class}) failed: {}",
        unsafe { GetLastError() }
    );
    ensure!(
        length as usize == size_of::<T>(),
        "invalid fixed token information size"
    );
    Ok(value)
}

struct TokenBuffer {
    words: Vec<usize>,
    length: usize,
}
impl TokenBuffer {
    fn read(token: HANDLE, class: TOKEN_INFORMATION_CLASS, maximum: u32) -> Result<Self> {
        let mut needed = 0;
        let ok = unsafe { GetTokenInformation(token, class, std::ptr::null_mut(), 0, &mut needed) };
        ensure!(
            ok == 0 && unsafe { GetLastError() } == ERROR_INSUFFICIENT_BUFFER,
            "invalid token information size query"
        );
        ensure!(
            needed > 0 && needed <= maximum,
            "token information exceeds budget"
        );
        // Native alignment, with an exact byte length for all pointer bounds.
        let mut words = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
        let capacity = needed;
        ensure!(
            unsafe {
                GetTokenInformation(
                    token,
                    class,
                    words.as_mut_ptr().cast(),
                    capacity,
                    &mut needed,
                )
            } != 0,
            "GetTokenInformation({class}) failed: {}",
            unsafe { GetLastError() }
        );
        ensure!(
            needed > 0 && needed <= capacity,
            "invalid token information result size"
        );
        Ok(Self {
            words,
            length: needed as usize,
        })
    }
    fn bytes(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.words.as_ptr().cast(), self.length) }
    }
}

fn token_user(token: HANDLE) -> Result<Vec<u8>> {
    let buffer = TokenBuffer::read(token, TokenUser, 4096)?;
    let bytes = buffer.bytes();
    ensure!(
        bytes.len() >= size_of::<TOKEN_USER>(),
        "truncated token user"
    );
    let user = unsafe { std::ptr::read_unaligned(bytes.as_ptr().cast::<TOKEN_USER>()) };
    copy_sid(bytes, user.User.Sid)
}

fn copy_sid(buffer: &[u8], sid: *mut c_void) -> Result<Vec<u8>> {
    let offset = (sid as usize).wrapping_sub(buffer.as_ptr() as usize);
    ensure!(
        buffer.len() >= 8 && offset <= buffer.len() - 8,
        "SID pointer is outside result"
    );
    let length = 8 + usize::from(buffer[offset + 1]) * 4;
    ensure!(
        buffer[offset] == 1 && length <= 68 && length <= buffer.len() - offset,
        "invalid SID bounds"
    );
    ensure!(unsafe { IsValidSid(sid) } != 0, "invalid SID");
    Ok(buffer[offset..offset + length].to_vec())
}

fn is_admin(sid: &[u8]) -> bool {
    // All SID slices have already passed copy_sid's bounds and IsValidSid.
    unsafe { IsWellKnownSid(sid.as_ptr() as *mut c_void, WinBuiltinAdministratorsSid) != 0 }
}

fn token_is_admin(token: HANDLE, user: &[u8]) -> Result<bool> {
    // CheckTokenMembership requires an impersonation token. Query equivalent
    // enabled membership on this original token without duplication/elevation.
    let (_, enabled) = admin_group(token, TokenGroups)?;
    let (restricted_count, restricted) = admin_group(token, TokenRestrictedSids)?;
    Ok((is_admin(user) || enabled) && (restricted_count == 0 || restricted))
}

fn admin_group(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Result<(usize, bool)> {
    let buffer = TokenBuffer::read(token, class, 65536)?;
    let bytes = buffer.bytes();
    let offset = offset_of!(TOKEN_GROUPS, Groups);
    ensure!(
        bytes.len() >= size_of::<u32>(),
        "truncated token group count"
    );
    let count = u32::from_ne_bytes(bytes[..4].try_into()?) as usize;
    if count == 0 {
        return Ok((0, false));
    }
    ensure!(bytes.len() >= offset, "truncated token groups");
    ensure!(
        count <= 4096 && count <= (bytes.len() - offset) / size_of::<SID_AND_ATTRIBUTES>(),
        "invalid token group count"
    );
    let mut member = false;
    for index in 0..count {
        let start = offset + index * size_of::<SID_AND_ATTRIBUTES>();
        let group = unsafe {
            std::ptr::read_unaligned(bytes[start..].as_ptr().cast::<SID_AND_ATTRIBUTES>())
        };
        let sid = copy_sid(bytes, group.Sid)?;
        // SE_GROUP_ENABLED = 4; SE_GROUP_USE_FOR_DENY_ONLY = 16.
        let enabled = group.Attributes & 4 != 0 && group.Attributes & 16 == 0;
        if is_admin(&sid) && (class == TokenRestrictedSids || enabled) {
            member = true;
        }
    }
    Ok((count, member))
}
