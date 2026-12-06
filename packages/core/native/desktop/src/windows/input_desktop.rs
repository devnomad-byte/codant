use super::{target_identity::invalid, unavailable};
use crate::protocol::Result;
use ::windows::Win32::{
    Foundation::{BOOL, HANDLE},
    System::StationsAndDesktops::{
        CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW, HDESK,
        OpenInputDesktop, UOI_IO,
    },
};
use std::mem::size_of;

/// Hold the actual interactive desktop object. Never switch desktops or modify its DACL.
pub struct InputDesktop(HDESK);
impl InputDesktop {
    pub fn open() -> Result<Self> {
        let handle =
            unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) }
                .map_err(|_| unavailable())?;
        Ok(Self(handle))
    }
    pub fn validate(&self) -> Result<()> {
        let mut active = BOOL(0);
        unsafe {
            GetUserObjectInformationW(
                HANDLE(self.0.0),
                UOI_IO,
                Some(&mut active as *mut _ as _),
                size_of::<BOOL>() as u32,
                None,
            )
            .map_err(|_| invalid())?;
        }
        if active.as_bool() {
            Ok(())
        } else {
            Err(invalid())
        }
    }
    pub fn close(&mut self) -> bool {
        if self.0.0.is_null() {
            return true;
        }
        if unsafe { CloseDesktop(self.0) }.is_err() {
            return false;
        }
        self.0 = HDESK::default();
        true
    }
}
impl Drop for InputDesktop {
    fn drop(&mut self) {
        self.close();
    }
}
