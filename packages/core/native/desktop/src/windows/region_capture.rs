use super::{png, unavailable};
use crate::{
    backend::{CallContext, pixel_bytes},
    protocol::*,
};
use ::windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::*,
};
use std::{ffi::c_void, mem::size_of};

/// The only source read is the selected physical rectangle; there is no whole-screen bitmap.
#[derive(Default)]
pub struct RegionCapture {
    screen: HDC,
    memory: HDC,
    bitmap: HBITMAP,
    original: HGDIOBJ,
    pixels: *mut c_void,
}
impl RegionCapture {
    pub fn run(&mut self, rect: RECT, ctx: &CallContext) -> Result<Payload> {
        ctx.check()?;
        let width = u32::try_from(rect.right - rect.left).map_err(|_| unavailable())?;
        let height = u32::try_from(rect.bottom - rect.top).map_err(|_| unavailable())?;
        let bytes = pixel_bytes(width, height)?;
        unsafe {
            self.screen = GetDC(HWND::default());
            if self.screen.is_invalid() {
                return Err(unavailable());
            }
            self.memory = CreateCompatibleDC(self.screen);
            if self.memory.is_invalid() {
                return Err(unavailable());
            }
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            self.bitmap = CreateDIBSection(
                self.screen,
                &info,
                DIB_RGB_COLORS,
                &mut self.pixels,
                None,
                0,
            )
            .map_err(|_| unavailable())?;
            if self.pixels.is_null() {
                return Err(unavailable());
            }
            self.original = SelectObject(self.memory, self.bitmap);
            if self.original.is_invalid() || self.original.0 as isize == -1 {
                return Err(unavailable());
            }
            ctx.check()?;
            BitBlt(
                self.memory,
                0,
                0,
                width as i32,
                height as i32,
                self.screen,
                rect.left,
                rect.top,
                SRCCOPY | CAPTUREBLT,
            )
            .map_err(|_| unavailable())?;
            ctx.check()?;
            let pixels = std::slice::from_raw_parts(self.pixels as *const u8, bytes);
            png::encode(width, height, width as usize * 4, pixels, true, ctx)
        }
    }
    pub fn close(&mut self) -> bool {
        unsafe {
            if !self.original.is_invalid() && self.original.0 as isize != -1 {
                let replaced = SelectObject(self.memory, self.original);
                if replaced.is_invalid() || replaced.0 as isize == -1 {
                    return false;
                }
                self.original = HGDIOBJ::default();
            }
            if !self.bitmap.is_invalid() {
                if !DeleteObject(self.bitmap).as_bool() {
                    return false;
                }
                self.bitmap = HBITMAP::default();
                self.pixels = std::ptr::null_mut();
            }
            if !self.memory.is_invalid() {
                if !DeleteDC(self.memory).as_bool() {
                    return false;
                }
                self.memory = HDC::default();
            }
            if !self.screen.is_invalid() {
                if ReleaseDC(HWND::default(), self.screen) != 1 {
                    return false;
                }
                self.screen = HDC::default();
            }
        }
        true
    }
}
impl Drop for RegionCapture {
    fn drop(&mut self) {
        self.close();
    }
}
