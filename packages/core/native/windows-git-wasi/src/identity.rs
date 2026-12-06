//! Immutable Windows identity for the fixed codant_git_v1 guest ABI.
//! Ownership is checked separately against already-authorized open files.

#[path = "identity_owner.rs"]
mod owner;

use anyhow::{Result, bail, ensure};
use std::fs::File;
use std::mem::size_of;
use windows_sys::Wdk::System::SystemServices::RtlGetVersion;
use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::System::SystemInformation::{
    ComputerNameDnsHostname, GetComputerNameExW, GetNativeSystemInfo, OSVERSIONINFOW,
    PROCESSOR_ARCHITECTURE_AMD64, PROCESSOR_ARCHITECTURE_ARM, PROCESSOR_ARCHITECTURE_ARM64,
    PROCESSOR_ARCHITECTURE_IA64, PROCESSOR_ARCHITECTURE_INTEL, SYSTEM_INFO,
};
use windows_sys::Win32::System::WindowsProgramming::GetUserNameW;

pub struct Identity {
    fields: [String; 9],
    owner: owner::OwnerIdentity,
}

impl Identity {
    /// The trusted namespace must authorize HOME before passing its directory
    /// handle and canonical guest path. This method does not grant file access.
    /// guest_uid is a host-assigned namespace ID, never proof of ownership.
    pub fn capture(authorized_home: File, guest_home: String, guest_uid: u32) -> Result<Self> {
        validate_home(&guest_home)?;
        ensure!(guest_uid != 0 && guest_uid != u32::MAX, "invalid guest UID");
        owner::assert_no_impersonation()?;
        let owner = owner::OwnerIdentity::capture(authorized_home)?;
        let username = user_name()?;
        let hostname = host_name()?;
        let (release, version, machine) = system_version()?;
        owner::assert_no_impersonation()?;
        Ok(Self {
            fields: [
                guest_uid.to_string(),
                username,
                String::new(), // Original Git's '&' fallback uses the login name.
                guest_home,
                hostname,
                "Windows".to_owned(),
                release,
                version,
                machine,
            ],
            owner,
        })
    }

    /// Field IDs are exactly those in guest/compat/wasi/git-identity.h.
    /// Strings are UTF-8 without a trailing or embedded NUL.
    pub fn field(&self, id: u32) -> Result<&str> {
        let index = id
            .checked_sub(1)
            .ok_or_else(|| anyhow::anyhow!("invalid identity field"))?;
        self.fields
            .get(index as usize)
            .map(String::as_str)
            .ok_or_else(|| anyhow::anyhow!("invalid identity field"))
    }

    /// A short caller buffer is an error, never a truncated identity.
    pub fn write_field(&self, id: u32, output: &mut [u8]) -> Result<usize> {
        let bytes = self.field(id)?.as_bytes();
        ensure!(bytes.len() <= output.len(), "identity buffer is too small");
        output[..bytes.len()].copy_from_slice(bytes);
        Ok(bytes.len())
    }

    /// Borrow only the namespace's already-authorized READ_CONTROL file handle.
    /// Errors must remain errors at the import boundary; they never mean owned.
    pub fn owns(&self, file: &File) -> Result<bool> {
        self.owner.owns(file)
    }
}

fn validate_home(home: &str) -> Result<()> {
    if !home.starts_with('/') || home.starts_with("//") {
        let logical = crate::windows_path::LogicalPath::absolute(home)?;
        ensure!(
            logical.text() == home,
            "Windows logical HOME is not canonical"
        );
        return Ok(());
    }
    ensure!(
        home.len() > 1 && home.len() <= 4096 && home.starts_with('/'),
        "invalid guest HOME"
    );
    ensure!(
        !home.contains('\\') && !home.chars().any(char::is_control),
        "invalid guest HOME characters"
    );
    ensure!(
        home[1..]
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != ".."),
        "guest HOME is not canonical"
    );
    Ok(())
}

fn user_name() -> Result<String> {
    // UNLEN is 256 UTF-16 code units. GetUserNameW includes NUL in its count.
    owner::assert_no_impersonation()?;
    let mut buffer = [0u16; 257];
    let mut length = buffer.len() as u32;
    let ok = unsafe { GetUserNameW(buffer.as_mut_ptr(), &mut length) };
    let error = if ok == 0 {
        unsafe { GetLastError() }
    } else {
        0
    };
    owner::assert_no_impersonation()?;
    ensure!(ok != 0, "GetUserNameW failed: {error}");
    ensure!(
        length > 1 && length as usize <= buffer.len(),
        "invalid username size"
    );
    ensure!(buffer[length as usize - 1] == 0, "unterminated username");
    let text = strict_text(&buffer[..length as usize - 1])?;
    ensure!(text.len() <= 512, "username exceeds guest ABI budget");
    Ok(text)
}

fn host_name() -> Result<String> {
    // Local configured hostname only; no LookupAccountName, DNS, or domain RPC.
    let mut buffer = [0u16; 256];
    let mut length = buffer.len() as u32;
    let ok =
        unsafe { GetComputerNameExW(ComputerNameDnsHostname, buffer.as_mut_ptr(), &mut length) };
    ensure!(ok != 0, "GetComputerNameExW failed: {}", unsafe {
        GetLastError()
    });
    ensure!(
        length > 0 && (length as usize) < buffer.len(),
        "invalid hostname size"
    );
    ensure!(buffer[length as usize] == 0, "unterminated hostname");
    strict_text(&buffer[..length as usize])
}

fn strict_text(wide: &[u16]) -> Result<String> {
    ensure!(!wide.contains(&0), "embedded identity NUL");
    Ok(String::from_utf16(wide)?)
}

fn system_version() -> Result<(String, String, String)> {
    let mut version: OSVERSIONINFOW = unsafe { std::mem::zeroed() };
    version.dwOSVersionInfoSize = size_of::<OSVERSIONINFOW>() as u32;
    let status = unsafe { RtlGetVersion(&mut version) };
    ensure!(status >= 0, "RtlGetVersion failed: {status}");
    let mut system: SYSTEM_INFO = unsafe { std::mem::zeroed() };
    unsafe { GetNativeSystemInfo(&mut system) };
    let architecture = unsafe { system.Anonymous.Anonymous.wProcessorArchitecture };
    let machine = match architecture {
        PROCESSOR_ARCHITECTURE_AMD64 => "x86_64",
        PROCESSOR_ARCHITECTURE_ARM64 => "aarch64",
        PROCESSOR_ARCHITECTURE_INTEL => "i686",
        PROCESSOR_ARCHITECTURE_ARM => "arm",
        PROCESSOR_ARCHITECTURE_IA64 => "ia64",
        _ => bail!("unsupported native architecture: {architecture}"),
    };
    Ok((
        format!("{}.{}", version.dwMajorVersion, version.dwMinorVersion),
        version.dwBuildNumber.to_string(),
        machine.to_owned(),
    ))
}
