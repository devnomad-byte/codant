use super::{clipboard_image, target_identity::Entry, unavailable, unclosed};
use crate::{backend::CallContext, protocol::*};
use ::windows::{
    Win32::{
        Foundation::*,
        System::{DataExchange::*, LibraryLoader::GetModuleHandleW, Memory::*},
        UI::WindowsAndMessaging::*,
    },
    core::w,
};
use std::mem::size_of;

// windows 0.58's generated GlobalFree Result treats NULL as failure; its Win32 contract is inverse.
#[link(name = "kernel32")]
unsafe extern "system" {
    #[link_name = "GlobalFree"]
    fn free_global(memory: HGLOBAL) -> HGLOBAL;
}
const TEXT: u32 = 13;
const DIB: u32 = 8;
const DIBV5: u32 = 17;
#[derive(Default)]
pub struct Clipboard {
    window: HWND,
    opened: bool,
    locked: Option<HGLOBAL>,
    allocated: Option<HGLOBAL>,
}
impl Clipboard {
    pub fn pending(&self) -> bool {
        self.opened || self.locked.is_some() || self.allocated.is_some()
    }
    fn open(&mut self, ctx: &CallContext) -> Result<()> {
        ctx.check()?;
        if self.opened || self.locked.is_some() || self.allocated.is_some() {
            return Err(unclosed());
        }
        if self.window.0.is_null() {
            self.window = unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    w!("STATIC"),
                    w!("Codant clipboard owner"),
                    WINDOW_STYLE(0),
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    None,
                    GetModuleHandleW(None).map_err(|_| unavailable())?,
                    None,
                )
            }
            .map_err(|_| unavailable())?;
        }
        unsafe { OpenClipboard(self.window) }.map_err(|_| Failure::Rejected(RejectReason::Busy))?;
        self.opened = true;
        ctx.check()
    }
    fn unlock(&mut self) -> bool {
        let Some(handle) = self.locked else {
            return true;
        };
        unsafe {
            SetLastError(ERROR_SUCCESS);
            if GlobalUnlock(handle).is_err() && GetLastError() != ERROR_SUCCESS {
                return false;
            }
        }
        self.locked = None;
        true
    }
    pub fn finish(&mut self) -> bool {
        if !self.unlock() {
            return false;
        }
        if let Some(handle) = self.allocated {
            if !unsafe { free_global(handle) }.0.is_null() {
                return false;
            }
            self.allocated = None;
        }
        if self.opened {
            if unsafe { CloseClipboard() }.is_err() {
                return false;
            }
            self.opened = false;
        }
        true
    }
    fn bytes(&mut self, format: u32, max: usize) -> Result<Vec<u8>> {
        unsafe {
            let handle = HGLOBAL(GetClipboardData(format).map_err(|_| unavailable())?.0);
            let size = GlobalSize(handle);
            if size == 0 {
                return Err(unavailable());
            }
            if size > max {
                return Err(Failure::Rejected(RejectReason::TooLarge));
            }
            let pointer = GlobalLock(handle);
            if pointer.is_null() {
                return Err(unavailable());
            }
            self.locked = Some(handle);
            let data = std::slice::from_raw_parts(pointer.cast::<u8>(), size).to_vec();
            if !self.unlock() {
                return Err(unclosed());
            }
            Ok(data)
        }
    }
    pub fn read(
        &mut self,
        format: ClipboardFormat,
        target: &Entry,
        ctx: &CallContext,
    ) -> Result<Payload> {
        self.open(ctx)?;
        target.validate()?;
        ctx.check()?;
        match format {
            ClipboardFormat::Text => {
                let data = self.bytes(TEXT, (8192 + 1) * size_of::<u16>())?;
                if data.len() % 2 != 0 {
                    return Err(unavailable());
                }
                let mut units = Vec::new();
                let mut terminated = false;
                for bytes in data.chunks_exact(2) {
                    let unit = u16::from_le_bytes([bytes[0], bytes[1]]);
                    if unit == 0 {
                        terminated = true;
                        break;
                    }
                    units.push(unit);
                }
                if !terminated {
                    return Err(unavailable());
                }
                let text = String::from_utf16(&units).map_err(|_| unavailable())?;
                if text.len() > 8192 {
                    return Err(Failure::Rejected(RejectReason::TooLarge));
                }
                ctx.check()?;
                Ok(Payload::Text { text })
            }
            ClipboardFormat::Image => {
                let png = unsafe { RegisterClipboardFormatW(w!("PNG")) };
                if png != 0 && unsafe { IsClipboardFormatAvailable(png) }.is_ok() {
                    let data = self.bytes(png, MAX_IMAGE)?;
                    if !self.finish() {
                        return Err(unclosed());
                    }
                    clipboard_image::png(&data, ctx)
                } else {
                    let format = if unsafe { IsClipboardFormatAvailable(DIBV5) }.is_ok() {
                        DIBV5
                    } else {
                        DIB
                    };
                    let data = self.bytes(format, MAX_PIXELS as usize * 4 + 4096)?;
                    if !self.finish() {
                        return Err(unclosed());
                    }
                    clipboard_image::dib(&data, ctx)
                }
            }
        }
    }
    pub fn write(&mut self, text: &str, target: &Entry, ctx: &CallContext) -> Result<Payload> {
        self.open(ctx)?;
        let units = text.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE, units.len() * size_of::<u16>())
                .map_err(|_| unavailable())?;
            self.allocated = Some(memory);
            let pointer = GlobalLock(memory);
            if pointer.is_null() {
                return Err(unavailable());
            }
            self.locked = Some(memory);
            std::ptr::copy_nonoverlapping(units.as_ptr(), pointer.cast::<u16>(), units.len());
            if !self.unlock() {
                return Err(unclosed());
            }
            target.validate()?;
            ctx.check()?;
            EmptyClipboard().map_err(|_| Failure::Unknown(UnknownReason::Communication))?;
            // Do not report rejection after EmptyClipboard: a visible effect has already happened.
            SetClipboardData(TEXT, HANDLE(memory.0))
                .map_err(|_| Failure::Unknown(UnknownReason::Communication))?;
            self.allocated = None; // Win32 now owns this exact HGLOBAL; never free it ourselves.
        }
        Ok(Payload::Effect {
            acceptance: "apiReturned",
        })
    }
    pub fn close(&mut self) -> bool {
        if !self.finish() {
            return false;
        }
        if !self.window.0.is_null() {
            if unsafe { DestroyWindow(self.window) }.is_err() {
                return false;
            }
            self.window = HWND::default();
        }
        true
    }
}
impl Drop for Clipboard {
    fn drop(&mut self) {
        self.close();
    }
}
