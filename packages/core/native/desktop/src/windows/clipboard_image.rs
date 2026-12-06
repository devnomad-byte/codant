use super::{png, unavailable};
use crate::{
    backend::{CallContext, pixel_bytes},
    protocol::*,
};
use ::windows::Win32::{
    Graphics::Imaging::*,
    System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
};

fn unsupported() -> Failure {
    Failure::Rejected(RejectReason::Unsupported)
}
fn u32_at(bytes: &[u8], at: usize) -> Result<u32> {
    let raw = bytes.get(at..at + 4).ok_or_else(unsupported)?;
    Ok(u32::from_le_bytes(
        raw.try_into().map_err(|_| unsupported())?,
    ))
}
/// Standard CF_DIB/CF_DIBV5 only; no file paths, device handles or external color-profile loading.
pub fn dib(bytes: &[u8], ctx: &CallContext) -> Result<Payload> {
    let header = u32_at(bytes, 0)? as usize;
    if !matches!(header, 40 | 108 | 124) || bytes.len() < header {
        return Err(unsupported());
    }
    let width = u32_at(bytes, 4)? as i32;
    let signed_height = u32_at(bytes, 8)? as i32;
    if width <= 0 || signed_height == i32::MIN {
        return Err(unsupported());
    }
    let height = signed_height.unsigned_abs();
    let length = pixel_bytes(width as u32, height)?;
    let packed = u32_at(bytes, 12)?;
    let bits = packed >> 16;
    let compression = u32_at(bytes, 16)?;
    if packed & 65_535 != 1
        || !matches!(bits, 24 | 32)
        || !matches!(compression, 0 | 3 | 6)
        || (bits == 24 && compression != 0)
    {
        return Err(unsupported());
    }
    let colors = u32_at(bytes, 32)? as usize;
    if colors > 256 {
        return Err(unsupported());
    }
    let mut offset = header + colors * 4;
    let mut opaque = true;
    if compression != 0 {
        if u32_at(bytes, 40)? != 0x00ff0000
            || u32_at(bytes, 44)? != 0x0000ff00
            || u32_at(bytes, 48)? != 0x000000ff
        {
            return Err(unsupported());
        }
        if header == 40 {
            offset += if compression == 6 { 16 } else { 12 };
        }
        if header > 40 || compression == 6 {
            let alpha = u32_at(bytes, 52)?;
            if alpha != 0 && alpha != 0xff000000 {
                return Err(unsupported());
            }
            opaque = alpha == 0;
        }
    }
    let stride = ((width as usize * bits as usize + 31) / 32) * 4;
    let end = offset
        .checked_add(stride * height as usize)
        .filter(|n| *n <= bytes.len())
        .ok_or_else(unsupported)?;
    let source = &bytes[offset..end];
    let mut pixels = vec![0u8; length];
    for y in 0..height as usize {
        ctx.check()?;
        let source_y = if signed_height < 0 {
            y
        } else {
            height as usize - y - 1
        };
        let row = &source[source_y * stride..(source_y + 1) * stride];
        for x in 0..width as usize {
            let dst = &mut pixels[(y * width as usize + x) * 4..][..4];
            let src = &row[x * (bits as usize / 8)..];
            dst[..3].copy_from_slice(&src[..3]);
            dst[3] = if bits == 32 && !opaque { src[3] } else { 255 };
        }
    }
    png::encode(
        width as u32,
        height,
        width as usize * 4,
        &pixels,
        false,
        ctx,
    )
}

/// Decode/re-encode an in-memory PNG with the system codec; never trust just its dimensions.
pub fn png(bytes: &[u8], ctx: &CallContext) -> Result<Payload> {
    if bytes.len() > MAX_IMAGE || bytes.len() < 33 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err(unsupported());
    }
    let (width, height, pixels) = unsafe {
        ctx.check()?;
        let factory: IWICImagingFactory =
            CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                .map_err(|_| unavailable())?;
        let stream = factory.CreateStream().map_err(|_| unavailable())?;
        stream
            .InitializeFromMemory(bytes)
            .map_err(|_| unavailable())?;
        let decoder = factory
            .CreateDecoderFromStream(&stream, std::ptr::null(), WICDecodeMetadataCacheOnDemand)
            .map_err(|_| unavailable())?;
        if decoder.GetFrameCount().map_err(|_| unavailable())? != 1 {
            return Err(unsupported());
        }
        let frame = decoder.GetFrame(0).map_err(|_| unavailable())?;
        let (mut width, mut height) = (0, 0);
        frame
            .GetSize(&mut width, &mut height)
            .map_err(|_| unavailable())?;
        let mut pixels = vec![0u8; pixel_bytes(width, height)?];
        let converter = factory.CreateFormatConverter().map_err(|_| unavailable())?;
        converter
            .Initialize(
                &frame,
                &GUID_WICPixelFormat32bppBGRA,
                WICBitmapDitherTypeNone,
                None,
                0.0,
                WICBitmapPaletteTypeCustom,
            )
            .map_err(|_| unavailable())?;
        for y in 0..height {
            ctx.check()?;
            let rect = WICRect {
                X: 0,
                Y: y as i32,
                Width: width as i32,
                Height: 1,
            };
            let start = y as usize * width as usize * 4;
            converter
                .CopyPixels(
                    &rect,
                    width * 4,
                    &mut pixels[start..start + width as usize * 4],
                )
                .map_err(|_| unavailable())?;
        }
        (width, height, pixels)
    };
    png::encode(width, height, width as usize * 4, &pixels, false, ctx)
}
