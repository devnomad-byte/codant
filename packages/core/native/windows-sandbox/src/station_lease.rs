//! Exact, temporary WinSta0 access for a verified bootstrap logon only.
use crate::security::OwnedDescriptor;
use anyhow::{Result, ensure};
use std::os::windows::io::AsRawHandle;
use std::time::Instant;
use windows_sys::Win32::Security::Authorization::{
    GetSecurityInfo, SE_WINDOW_OBJECT, SetSecurityInfo,
};
use windows_sys::Win32::Security::{
    ACL, ACL_REVISION, ACL_REVISION_DS, AddAce, DACL_SECURITY_INFORMATION, GetAce, GetLengthSid,
    GetTokenInformation, InitializeAcl, IsValidAcl, TOKEN_QUERY, TokenSessionId,
};
use windows_sys::Win32::System::StationsAndDesktops::{
    GetProcessWindowStation, GetUserObjectInformationW, UOI_NAME,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

pub struct StationLease {
    // Borrowed from GetProcessWindowStation; never close this handle.
    handle: isize,
    owned: Option<Vec<u8>>,
    responsible: bool,
}

impl StationLease {
    pub fn capture() -> Result<Self> {
        let handle = unsafe { GetProcessWindowStation() };
        ensure!(handle != 0, "original window station unavailable");
        let mut name = [0u16; 256];
        let mut needed = 0;
        ensure!(
            unsafe {
                GetUserObjectInformationW(
                    handle,
                    UOI_NAME,
                    name.as_mut_ptr().cast(),
                    std::mem::size_of_val(&name) as u32,
                    &mut needed,
                )
            } != 0,
            "original window station name unavailable"
        );
        ensure!(
            needed >= 2 && needed as usize <= std::mem::size_of_val(&name) && needed % 2 == 0,
            "invalid original station name size"
        );
        let length = needed as usize / 2;
        ensure!(
            name[length - 1] == 0 && !name[..length - 1].contains(&0),
            "invalid original station name"
        );
        ensure!(
            String::from_utf16(&name[..length - 1])?.eq_ignore_ascii_case("WinSta0"),
            "unexpected original window station"
        );
        Ok(Self {
            handle,
            owned: None,
            responsible: false,
        })
    }

    pub fn grant(&mut self, logon_sid: &str, deadline: Instant) -> Result<()> {
        ensure!(
            self.owned.is_none() && !self.responsible,
            "station lease already used"
        );
        let addition = allow_ace(logon_sid)?;
        crate::acl_lock::transaction_until(deadline, || {
            let (revision, mut current) = read_acl(self.handle)?;
            // Preserve all original ACE bytes, including other masks/flags for this SID.
            // An already present exact fingerprint cannot be claimed by this owner.
            ensure!(
                !current.contains(&addition),
                "station lease fingerprint already present"
            );
            current.push(addition.clone());
            let acl = build_acl(revision, &current)?;
            ensure!(
                Instant::now() < deadline,
                "station bootstrap deadline expired"
            );
            self.owned = Some(addition.clone());
            self.responsible = true; // A failed write/readback still requires explicit cleanup.
            write_acl(self.handle, &acl)?;
            let (_, actual) = read_acl(self.handle)?;
            ensure!(
                actual == current && actual.iter().filter(|ace| **ace == addition).count() == 1,
                "station lease grant unconfirmed"
            );
            Ok(())
        })
    }

    pub fn close(&mut self) -> Result<()> {
        self.close_with_deadline(None)
    }
    pub fn close_until(&mut self, end: Instant) -> Result<()> {
        self.close_with_deadline(Some(end))
    }
    fn close_with_deadline(&mut self, end: Option<Instant>) -> Result<()> {
        if !self.responsible {
            return Ok(());
        }
        let owned = self
            .owned
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("station lease cleanup identity missing"))?;
        let operation = || {
            let (revision, current) = read_acl(self.handle)?;
            ensure!(
                current.iter().filter(|ace| *ace == owned).count() <= 1,
                "station lease fingerprint is ambiguous"
            );
            let retained = current
                .iter()
                .filter(|ace| *ace != owned)
                .cloned()
                .collect::<Vec<_>>();
            if retained.len() != current.len() {
                write_acl(self.handle, &build_acl(revision, &retained)?)?;
            }
            let (_, actual) = read_acl(self.handle)?;
            ensure!(
                actual == retained && !actual.contains(owned),
                "station lease close unconfirmed"
            );
            Ok(())
        };
        let result = match end {
            Some(end) => crate::acl_lock::transaction_until(end, operation),
            None => crate::acl_lock::transaction(operation),
        };
        // The original mutex release/close must succeed too. A retry retains this fingerprint.
        if result.is_ok() {
            self.responsible = false;
        }
        result
    }
}

impl Drop for StationLease {
    fn drop(&mut self) {
        // Best effort only; callers need a successful explicit close before opening Commit.
        let _ = self.close();
    }
}

pub fn runner_logon_sid(runner: &crate::process::Process, expected_user: &str) -> Result<String> {
    let mut raw = 0;
    ensure!(
        unsafe { OpenProcessToken(runner.process.as_raw_handle() as _, TOKEN_QUERY, &mut raw) }
            != 0,
        "open bootstrap runner token failed"
    );
    let token = crate::security::owned_handle(raw)?;
    let raw = token.as_raw_handle() as isize;
    let user = unsafe { crate::token_user::get_user_sid_bytes(raw)? };
    ensure!(
        crate::winutil::string_from_sid_bytes(&user).map_err(anyhow::Error::msg)? == expected_user,
        "bootstrap runner token account mismatch"
    );
    let mut current = 0;
    ensure!(
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut current) } != 0,
        "open original host session token failed"
    );
    let host = crate::security::owned_handle(current)?;
    let host_raw = host.as_raw_handle() as isize;
    let mut sessions = [0u32; 2];
    for (index, handle) in [raw, host_raw].into_iter().enumerate() {
        let mut returned = 0;
        ensure!(
            unsafe {
                GetTokenInformation(
                    handle,
                    TokenSessionId,
                    (&mut sessions[index] as *mut u32).cast(),
                    std::mem::size_of::<u32>() as u32,
                    &mut returned,
                )
            } != 0
                && returned == std::mem::size_of::<u32>() as u32,
            "read original token session failed"
        );
    }
    ensure!(
        sessions[0] == sessions[1],
        "bootstrap runner session mismatch"
    );
    let runner_logon = logon_sid(raw)?;
    ensure!(
        runner_logon != logon_sid(host_raw)?,
        "bootstrap runner must have a distinct logon identity"
    );
    Ok(runner_logon)
}

fn logon_sid(token: isize) -> Result<String> {
    // Query only this original token, never a linked-token fallback.
    let groups = unsafe { crate::token::token_groups(token, 65536)? };
    let mut logons = groups
        .iter()
        .filter(|group| group.attributes & 0xc0000000 == 0xc0000000);
    let logon = logons
        .next()
        .ok_or_else(|| anyhow::anyhow!("original token logon identity missing"))?;
    ensure!(
        logons.next().is_none() && logon.attributes & 4 != 0 && logon.attributes & 16 == 0,
        "original token logon identity is ambiguous or disabled"
    );
    let text = crate::winutil::string_from_sid_bytes(&logon.sid).map_err(anyhow::Error::msg)?;
    ensure!(
        logon.sid.len() == 20 && text.starts_with("S-1-5-5-"),
        "invalid original token logon SID"
    );
    Ok(text)
}

fn allow_ace(text: &str) -> Result<Vec<u8>> {
    let sid = crate::token::LocalSid::from_string(text)?;
    let length = unsafe { GetLengthSid(sid.as_ptr()) } as usize;
    ensure!(
        length == 20 && text.starts_with("S-1-5-5-"),
        "invalid bootstrap logon identity"
    );
    let mut ace = vec![0u8; 8 + length]; // ACCESS_ALLOWED_ACE, flags=0, no inheritance.
    let size = ace.len() as u16;
    ace[2..4].copy_from_slice(&size.to_le_bytes());
    // GENERIC_EXECUTE's specific rights plus READATTRIBUTES. This includes EXITWINDOWS;
    // only the verified trusted bootstrap logon may receive it before any target exists.
    ace[4..8].copy_from_slice(&0x0002_0062u32.to_le_bytes());
    ace[8..]
        .copy_from_slice(unsafe { std::slice::from_raw_parts(sid.as_ptr().cast::<u8>(), length) });
    Ok(ace)
}

fn read_acl(handle: isize) -> Result<(u32, Vec<Vec<u8>>)> {
    let mut acl = std::ptr::null_mut();
    let mut sd = std::ptr::null_mut();
    let status = unsafe {
        GetSecurityInfo(
            handle,
            SE_WINDOW_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut acl,
            std::ptr::null_mut(),
            &mut sd,
        )
    };
    let _owned = OwnedDescriptor(sd);
    ensure!(
        status == 0 && !acl.is_null() && !sd.is_null(),
        "read original station DACL failed"
    );
    ensure!(
        unsafe { IsValidAcl(acl) } != 0,
        "invalid original station DACL"
    );
    let header = unsafe { &*acl };
    let revision = header.AclRevision as u32;
    let size = header.AclSize as usize;
    ensure!(
        (revision == ACL_REVISION || revision == ACL_REVISION_DS)
            && size >= 8
            && header.AceCount <= 1024,
        "station DACL exceeds bounds"
    );
    let mut entries = Vec::with_capacity(header.AceCount as usize);
    for index in 0..header.AceCount as u32 {
        let mut pointer = std::ptr::null_mut();
        ensure!(
            unsafe { GetAce(acl, index, &mut pointer) } != 0 && !pointer.is_null(),
            "read station ACE failed"
        );
        let offset = (pointer as usize).wrapping_sub(acl as usize);
        ensure!(
            offset >= 8 && offset <= size - 4,
            "station ACE is outside original DACL"
        );
        let bytes = unsafe { std::slice::from_raw_parts(pointer.cast::<u8>(), size - offset) };
        let length = u16::from_le_bytes([bytes[2], bytes[3]]) as usize;
        ensure!(
            length >= 4 && length % 4 == 0 && length <= bytes.len(),
            "invalid station ACE size"
        );
        entries.push(bytes[..length].to_vec());
    }
    Ok((revision, entries))
}

fn build_acl(revision: u32, entries: &[Vec<u8>]) -> Result<Vec<u32>> {
    let size = 8 + entries.iter().map(Vec::len).sum::<usize>();
    ensure!(
        size <= u16::MAX as usize && entries.len() <= 1024,
        "station lease DACL exceeds bounds"
    );
    let mut buffer = vec![0u32; size.div_ceil(4)];
    let acl = buffer.as_mut_ptr().cast::<ACL>();
    ensure!(
        unsafe { InitializeAcl(acl, size as u32, revision) } != 0,
        "initialize station DACL failed"
    );
    for ace in entries {
        ensure!(
            unsafe {
                AddAce(
                    acl,
                    revision,
                    u32::MAX,
                    ace.as_ptr().cast(),
                    ace.len() as u32,
                )
            } != 0,
            "append original station ACE failed"
        );
    }
    Ok(buffer)
}

fn write_acl(handle: isize, acl: &[u32]) -> Result<()> {
    ensure!(
        unsafe {
            SetSecurityInfo(
                handle,
                SE_WINDOW_OBJECT,
                DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                acl.as_ptr().cast::<ACL>(),
                std::ptr::null_mut(),
            )
        } == 0,
        "write station lease DACL failed"
    );
    Ok(())
}
