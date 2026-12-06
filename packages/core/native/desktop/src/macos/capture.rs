use crate::backend::{CallContext, pixel_bytes, png_payload};
use crate::protocol::{Failure, MAX_IMAGE, Payload, RejectReason, Result, UnknownReason};
use block2::RcBlock;
use objc2::{MainThreadMarker, Message, rc::Retained};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    CGBitmapContextCreate, CGColorSpace, CGContext, CGImage, CGImageAlphaInfo, CGImageByteOrderInfo,
};
use objc2_foundation::NSError;
use objc2_screen_capture_kit::{SCContentFilter, SCScreenshotManager, SCStreamConfiguration};
use std::io::{self, Write};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

struct BoundedPng(Vec<u8>);
impl Write for BoundedPng {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_IMAGE.saturating_sub(self.0.len()) {
            return Err(io::Error::other("PNG exceeds image budget"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn encode(image: &CGImage, expected: (u32, u32)) -> Result<Payload> {
    let width = u32::try_from(CGImage::width(Some(image)))
        .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
    let height = u32::try_from(CGImage::height(Some(image)))
        .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
    if (width, height) != expected {
        return Err(Failure::Rejected(RejectReason::InvalidTarget));
    }
    let mut pixels = vec![0u8; pixel_bytes(width, height)?];
    let color =
        CGColorSpace::new_device_rgb().ok_or(Failure::Rejected(RejectReason::Unavailable))?;
    // The context borrows this bounded buffer, and is dropped before any PNG encoder reads it.
    let context = unsafe {
        CGBitmapContextCreate(
            pixels.as_mut_ptr().cast(),
            width as usize,
            height as usize,
            8,
            width as usize * 4,
            Some(&color),
            CGImageAlphaInfo::NoneSkipLast.0 | CGImageByteOrderInfo::Order32Big.0,
        )
    }
    .ok_or(Failure::Rejected(RejectReason::Unavailable))?;
    CGContext::draw_image(
        Some(&context),
        CGRect::new(
            CGPoint::new(0.0, 0.0),
            CGSize::new(width as f64, height as f64),
        ),
        Some(image),
    );
    drop(context);
    for pixel in pixels.chunks_exact_mut(4) {
        pixel[3] = 255;
    }
    let mut output = BoundedPng(Vec::new());
    {
        let mut encoder = png::Encoder::new(&mut output, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
        writer
            .write_image_data(&pixels)
            .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
        writer
            .finish()
            .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
    }
    png_payload(&output.0, width, height)
}

pub struct Capture {
    // The original request retains both objects until the actual callback has finished.
    _filter: Retained<SCContentFilter>,
    _configuration: Retained<SCStreamConfiguration>,
    _callback: RcBlock<dyn Fn(*mut CGImage, *mut NSError)>,
    completed: Arc<AtomicBool>,
    result: Arc<Mutex<Option<Result<Payload>>>>,
}

impl Capture {
    pub fn begin(
        filter: &SCContentFilter,
        crop: Option<CGRect>,
        ctx: &CallContext,
    ) -> Result<Self> {
        Self::start(filter, crop, false, ctx)
    }
    /// Reduced preview is shown only in the user's region selector; final capture keeps its pixels.
    pub fn preview(filter: &SCContentFilter, ctx: &CallContext) -> Result<Self> {
        Self::start(filter, None, true, ctx)
    }
    fn start(
        filter: &SCContentFilter,
        crop: Option<CGRect>,
        preview: bool,
        ctx: &CallContext,
    ) -> Result<Self> {
        ctx.check()?;
        let rect = crop.unwrap_or_else(|| unsafe { filter.contentRect() });
        let scale = f64::from(unsafe { filter.pointPixelScale() });
        let mut wf = (rect.size.width * scale).ceil();
        let mut hf = (rect.size.height * scale).ceil();
        if preview {
            let ratio = (1280.0 / wf).min(800.0 / hf).min(1.0);
            wf = (wf * ratio).ceil();
            hf = (hf * ratio).ceil();
        }
        if !scale.is_finite()
            || scale <= 0.0
            || !wf.is_finite()
            || !hf.is_finite()
            || wf < 1.0
            || hf < 1.0
            || wf > 16_384.0
            || hf > 16_384.0
        {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        let (width, height) = (wf as u32, hf as u32);
        pixel_bytes(width, height)?;
        let config = unsafe { SCStreamConfiguration::new() };
        unsafe {
            config.setWidth(width as usize);
            config.setHeight(height as usize);
            config.setShowsCursor(false);
            config.setScalesToFit(false);
            config.setCapturesAudio(false);
            if let Some(crop) = crop {
                config.setSourceRect(crop);
            }
        }
        let completed = Arc::new(AtomicBool::new(false));
        let result = Arc::new(Mutex::new(None));
        let done = completed.clone();
        let slot = result.clone();
        let cancelled = ctx.cancelled.clone();
        let callback = RcBlock::new(move |image: *mut CGImage, error: *mut NSError| {
            let value = if cancelled.load(Ordering::Acquire) {
                Err(Failure::Rejected(RejectReason::Cancelled))
            } else if !error.is_null() || image.is_null() {
                Err(Failure::Rejected(RejectReason::Unavailable))
            } else {
                // Borrowed only for this native completion; no CGImage escapes its lifetime.
                encode(unsafe { &*image }, (width, height))
            };
            if let Ok(mut guard) = slot.lock() {
                *guard = Some(value);
            }
            done.store(true, Ordering::Release);
        });
        let pending = Self {
            _filter: filter.retain(),
            _configuration: config,
            _callback: callback,
            completed,
            result,
        };
        ctx.check()?;
        unsafe {
            SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
                &pending._filter,
                &pending._configuration,
                Some(&pending._callback),
            );
        }
        Ok(pending)
    }
    pub fn complete(&self) -> bool {
        self.completed.load(Ordering::Acquire)
    }
    pub fn wait(&self, ctx: &CallContext, mtm: MainThreadMarker) -> Result<Payload> {
        while !self.complete() {
            ctx.check()?;
            super::pump::once(mtm);
        }
        ctx.check()?;
        self.result
            .lock()
            .map_err(|_| Failure::Unknown(UnknownReason::Communication))?
            .take()
            .ok_or(Failure::Unknown(UnknownReason::Communication))?
    }
    pub fn close(&self, ctx: &CallContext, mtm: MainThreadMarker) -> bool {
        while !self.complete() {
            if ctx.remaining().is_zero() {
                return false;
            }
            super::pump::once(mtm);
        }
        true
    }
}
