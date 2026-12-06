use super::{png, target_identity::CaptureItem, unavailable};
use crate::{
    backend::{CallContext, pixel_bytes},
    protocol::*,
};
use ::windows::{
    Foundation::{EventRegistrationToken, TypedEventHandler},
    Graphics::{
        Capture::*,
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::HMODULE,
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::*,
            Dxgi::{Common::DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_ERROR_WAS_STILL_DRAWING, IDXGIDevice},
        },
        System::WinRT::Direct3D11::{
            CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
        },
        UI::WindowsAndMessaging::*,
    },
    core::Interface,
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

/// Every partially-created capture stays here until its original close calls return.
#[derive(Default)]
pub struct Capture {
    device: Option<ID3D11Device>,
    context: Option<ID3D11DeviceContext>,
    winrt: Option<IDirect3DDevice>,
    pool: Option<Direct3D11CaptureFramePool>,
    session: Option<GraphicsCaptureSession>,
    event: Option<EventRegistrationToken>,
    frame: Option<Direct3D11CaptureFrame>,
    staging: Option<ID3D11Texture2D>,
    mapped: bool,
}
impl Capture {
    pub fn run(&mut self, source: &CaptureItem, ctx: &CallContext) -> Result<Payload> {
        ctx.check()?;
        source.check()?;
        if !GraphicsCaptureSession::IsSupported().map_err(|_| unavailable())? {
            return Err(unavailable());
        }
        let size = source.item.Size().map_err(|_| unavailable())?;
        let width = u32::try_from(size.Width).map_err(|_| unavailable())?;
        let height = u32::try_from(size.Height).map_err(|_| unavailable())?;
        pixel_bytes(width, height)?;
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut self.device),
                None,
                Some(&mut self.context),
            )
            .map_err(|_| unavailable())?;
        }
        let dxgi: IDXGIDevice = self
            .device
            .as_ref()
            .ok_or_else(unavailable)?
            .cast()
            .map_err(|_| unavailable())?;
        self.winrt = Some(
            unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
                .map_err(|_| unavailable())?
                .cast()
                .map_err(|_| unavailable())?,
        );
        self.pool = Some(
            Direct3D11CaptureFramePool::CreateFreeThreaded(
                self.winrt.as_ref().ok_or_else(unavailable)?,
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                1,
                size,
            )
            .map_err(|_| unavailable())?,
        );
        let pool = self.pool.as_ref().ok_or_else(unavailable)?;
        let arrived = Arc::new(AtomicBool::new(false));
        let signal = arrived.clone();
        self.event = Some(
            pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
                signal.store(true, Ordering::Release);
                Ok(())
            }))
            .map_err(|_| unavailable())?,
        );
        self.session = Some(
            pool.CreateCaptureSession(&source.item)
                .map_err(|_| unavailable())?,
        );
        ctx.check()?;
        source.check()?;
        // Keep the OS capture indicator. No borderless-access request or hidden-border setter.
        self.session
            .as_ref()
            .ok_or_else(unavailable)?
            .StartCapture()
            .map_err(|_| unavailable())?;
        while !arrived.swap(false, Ordering::AcqRel) {
            source.check()?;
            wait(ctx)?;
        }
        self.frame = Some(pool.TryGetNextFrame().map_err(|_| unavailable())?);
        ctx.check()?;
        source.check()?;
        let frame = self.frame.as_ref().ok_or_else(unavailable)?;
        let actual = frame.ContentSize().map_err(|_| unavailable())?;
        if actual != size {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        let access: IDirect3DDxgiInterfaceAccess = frame
            .Surface()
            .map_err(|_| unavailable())?
            .cast()
            .map_err(|_| unavailable())?;
        let texture: ID3D11Texture2D =
            unsafe { access.GetInterface() }.map_err(|_| unavailable())?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe {
            texture.GetDesc(&mut desc);
        }
        if desc.Width != width
            || desc.Height != height
            || desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
            || desc.ArraySize != 1
            || desc.MipLevels != 1
            || desc.SampleDesc.Count != 1
        {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.MiscFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
        unsafe {
            self.device
                .as_ref()
                .ok_or_else(unavailable)?
                .CreateTexture2D(&desc, None, Some(&mut self.staging))
        }
        .map_err(|_| unavailable())?;
        let staging = self.staging.as_ref().ok_or_else(unavailable)?;
        let context = self.context.as_ref().ok_or_else(unavailable)?;
        unsafe {
            context.CopyResource(staging, &texture);
        }
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        loop {
            ctx.check()?;
            source.check()?;
            match unsafe {
                context.Map(
                    staging,
                    0,
                    D3D11_MAP_READ,
                    D3D11_MAP_FLAG_DO_NOT_WAIT.0 as u32,
                    Some(&mut mapped),
                )
            } {
                Ok(()) => {
                    self.mapped = true;
                    break;
                }
                Err(error) if error.code() == DXGI_ERROR_WAS_STILL_DRAWING => wait(ctx)?,
                Err(_) => return Err(unavailable()),
            }
        }
        let pitch = mapped.RowPitch as usize;
        let bytes = pitch
            .checked_mul(height as usize)
            .filter(|bytes| *bytes <= 128 * 1024 * 1024)
            .ok_or(Failure::Rejected(RejectReason::TooLarge))?;
        if pitch < width as usize * 4 || mapped.pData.is_null() {
            return Err(unavailable());
        }
        // OS-owned staging allocation remains mapped through the bounded row encoder.
        let pixels = unsafe { std::slice::from_raw_parts(mapped.pData as *const u8, bytes) };
        let result = png::encode(width, height, pitch, pixels, false, ctx);
        source.check()?;
        ctx.check()?;
        result
    }
    pub fn close(&mut self) -> bool {
        let mut closed = true;
        if self.mapped {
            if let (Some(context), Some(staging)) = (&self.context, &self.staging) {
                unsafe {
                    context.Unmap(staging, 0);
                }
                self.mapped = false;
            } else {
                return false;
            }
        }
        if let Some(session) = &self.session {
            if session.Close().is_ok() {
                self.session = None;
            } else {
                closed = false;
            }
        }
        if let Some(frame) = &self.frame {
            if frame.Close().is_ok() {
                self.frame = None;
            } else {
                closed = false;
            }
        }
        if let (Some(pool), Some(token)) = (&self.pool, self.event) {
            if pool.RemoveFrameArrived(token).is_ok() {
                self.event = None;
            } else {
                closed = false;
            }
        }
        if self.event.is_none() {
            if let Some(pool) = &self.pool {
                if pool.Close().is_ok() {
                    self.pool = None;
                } else {
                    closed = false;
                }
            }
        }
        if closed {
            self.staging = None;
            self.winrt = None;
            self.context = None;
            self.device = None;
        }
        closed
    }
}
fn wait(ctx: &CallContext) -> Result<()> {
    ctx.check()?;
    unsafe {
        let mut message = MSG::default();
        for _ in 0..64 {
            if !PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                break;
            }
            if message.message == WM_QUIT {
                return Err(Failure::Rejected(RejectReason::Cancelled));
            }
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        MsgWaitForMultipleObjectsEx(None, 10, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    }
    ctx.check()
}
impl Drop for Capture {
    fn drop(&mut self) {
        self.close();
    }
}
