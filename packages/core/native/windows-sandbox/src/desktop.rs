//! Private per-execution desktop, adapted from Codex desktop.rs.
use crate::security::descriptor;
use crate::winutil::to_wide;
use anyhow::{Result, ensure};
use rand::RngCore;
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::StationsAndDesktops::{CloseDesktop, CreateDesktopW};

pub struct Desktop {
    handle: isize,
    name: Vec<u16>,
}
impl Desktop {
    pub fn create(account_sid: &str, capability_sid: &str, host_sid: &str) -> Result<Self> {
        let mut registered = None;
        Self::create_registered(&mut registered, account_sid, capability_sid, host_sid)?;
        Ok(registered.expect("registered bootstrap desktop"))
    }
    pub(crate) fn create_registered(
        registered: &mut Option<Self>,
        account_sid: &str,
        capability_sid: &str,
        host_sid: &str,
    ) -> Result<()> {
        ensure!(registered.is_none(), "bootstrap desktop already registered");
        *registered = Some(Self {
            handle: 0,
            name: Vec::new(),
        });
        let this = registered.as_mut().expect("registered bootstrap desktop");
        let sd = descriptor(&format!(
            "D:P(A;;GA;;;SY)(A;;GA;;;{host_sid})(A;;GA;;;{account_sid})(A;;GA;;;{capability_sid})"
        ))?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: 0,
        };
        let mut bytes = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let name = format!("Codant-{:032x}", u128::from_le_bytes(bytes));
        this.handle = unsafe {
            CreateDesktopW(
                to_wide(&name).as_ptr(),
                std::ptr::null(),
                std::ptr::null_mut(),
                0,
                0x01ff | 0x000f0000,
                &attributes,
            )
        };
        ensure!(this.handle != 0, "private desktop creation failed");
        this.name = to_wide(format!("Winsta0\\{name}"));
        Ok(())
    }
    pub fn text(&self) -> String {
        String::from_utf16_lossy(&self.name[..self.name.len() - 1])
    }
    pub fn close(&mut self) -> Result<()> {
        if self.handle != 0 {
            ensure!(
                unsafe { CloseDesktop(self.handle) } != 0,
                "private desktop close unconfirmed"
            );
            self.handle = 0;
        }
        Ok(())
    }
}
impl Drop for Desktop {
    fn drop(&mut self) {
        if self.handle != 0 {
            unsafe { CloseDesktop(self.handle) };
        }
    }
}
