use super::unavailable;
use crate::{
    backend::{CallContext, pixel_bytes, png_payload},
    protocol::*,
};
use ::windows::{
    Win32::{
        Foundation::{STG_E_MEDIUMFULL, WINCODEC_ERR_INSUFFICIENTBUFFER},
        Graphics::Imaging::*,
        System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
    },
    core::Error,
};

fn encode_error(error: Error) -> Failure {
    if error.code() == STG_E_MEDIUMFULL || error.code() == WINCODEC_ERR_INSUFFICIENTBUFFER {
        Failure::Rejected(RejectReason::TooLarge)
    } else {
        unavailable()
    }
}

/// WIC's fixed memory stream cannot grow past 5MiB. COM references end before buffer access.
pub fn encode(
    width: u32,
    height: u32,
    pitch: usize,
    pixels: &[u8],
    opaque: bool,
    ctx: &CallContext,
) -> Result<Payload> {
    pixel_bytes(width, height)?;
    let stride = width as usize * 4;
    if pitch < stride
        || pitch
            .checked_mul(height as usize)
            .is_none_or(|n| n > pixels.len())
    {
        return Err(unavailable());
    }
    let buffer = vec![0u8; MAX_IMAGE];
    {
        ctx.check()?;
        unsafe {
            let factory: IWICImagingFactory =
                CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER)
                    .map_err(|_| unavailable())?;
            let stream = factory.CreateStream().map_err(|_| unavailable())?;
            // The backing allocation is not moved, resized or inspected while WIC owns its pointer.
            stream
                .InitializeFromMemory(&buffer)
                .map_err(|_| unavailable())?;
            let encoder = factory
                .CreateEncoder(&GUID_ContainerFormatPng, std::ptr::null())
                .map_err(|_| unavailable())?;
            encoder
                .Initialize(&stream, WICBitmapEncoderNoCache)
                .map_err(encode_error)?;
            let mut frame = None;
            let mut properties = None;
            encoder
                .CreateNewFrame(&mut frame, &mut properties)
                .map_err(encode_error)?;
            let frame = frame.ok_or_else(unavailable)?;
            frame
                .Initialize(properties.as_ref())
                .map_err(encode_error)?;
            frame.SetSize(width, height).map_err(encode_error)?;
            let mut format = GUID_WICPixelFormat32bppBGRA;
            frame.SetPixelFormat(&mut format).map_err(encode_error)?;
            if format != GUID_WICPixelFormat32bppBGRA {
                return Err(unavailable());
            }
            let mut row = vec![0u8; stride];
            for y in 0..height as usize {
                ctx.check()?;
                let source = &pixels[y * pitch..y * pitch + stride];
                if opaque {
                    row.copy_from_slice(source);
                    for pixel in row.chunks_exact_mut(4) {
                        pixel[3] = 255;
                    }
                    frame
                        .WritePixels(1, stride as u32, &row)
                        .map_err(encode_error)?;
                } else {
                    frame
                        .WritePixels(1, stride as u32, source)
                        .map_err(encode_error)?;
                }
            }
            frame.Commit().map_err(encode_error)?;
            encoder.Commit().map_err(encode_error)?;
        }
    }
    ctx.check()?;
    if &buffer[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err(unavailable());
    }
    // The fixed stream's capacity is not its encoded length; use the actual complete PNG end.
    let mut offset = 8usize;
    while offset + 12 <= buffer.len() {
        ctx.check()?;
        let length = u32::from_be_bytes(
            buffer[offset..offset + 4]
                .try_into()
                .map_err(|_| unavailable())?,
        ) as usize;
        let next = offset
            .checked_add(12)
            .and_then(|n| n.checked_add(length))
            .filter(|n| *n <= buffer.len())
            .ok_or_else(unavailable)?;
        if &buffer[offset + 4..offset + 8] == b"IEND" {
            if length != 0 {
                return Err(unavailable());
            }
            return png_payload(&buffer[..next], width, height);
        }
        offset = next;
    }
    Err(unavailable())
}
