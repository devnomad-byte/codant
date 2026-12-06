use crate::backend::{CallContext, pixel_bytes};
use crate::protocol::*;
use objc2_app_kit::{
    NSPasteboard, NSPasteboardTypePNG, NSPasteboardTypeString, NSPasteboardTypeTIFF,
};
use objc2_core_foundation::{CFBoolean, CFData, CFDictionary, CFNumber, CFString, CFType};
use objc2_foundation::NSString;
use objc2_image_io::{
    CGImageSource, kCGImagePropertyPixelHeight, kCGImagePropertyPixelWidth,
    kCGImageSourceShouldCache, kCGImageSourceShouldCacheImmediately,
};

fn image(pasteboard: &NSPasteboard, ctx: &CallContext) -> Result<Payload> {
    let data = pasteboard
        .dataForType(unsafe { NSPasteboardTypePNG })
        .or_else(|| pasteboard.dataForType(unsafe { NSPasteboardTypeTIFF }))
        .ok_or(Failure::Rejected(RejectReason::Unavailable))?;
    if data.length() == 0 || data.length() > 64 * 1024 * 1024 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    ctx.check()?;
    let bytes = CFData::from_bytes(&data.to_vec());
    let options = CFDictionary::<CFString, CFBoolean>::from_slices(
        &[unsafe { kCGImageSourceShouldCache }, unsafe {
            kCGImageSourceShouldCacheImmediately
        }],
        &[CFBoolean::new(false), CFBoolean::new(false)],
    );
    let source = unsafe { CGImageSource::with_data(&bytes, Some(options.as_opaque())) }
        .ok_or(Failure::Rejected(RejectReason::Unavailable))?;
    if unsafe { source.count() } != 1 {
        return Err(Failure::Rejected(RejectReason::Unsupported));
    }
    let properties = unsafe { source.properties_at_index(0, Some(options.as_opaque())) }
        .ok_or(Failure::Rejected(RejectReason::Unavailable))?;
    // ImageIO documents string keys and CF property-list values for this dictionary.
    let properties = unsafe { properties.cast_unchecked::<CFString, CFType>() };
    let dimension = |key: &CFString| -> Result<u32> {
        properties
            .get(key)
            .and_then(|value| value.downcast_ref::<CFNumber>().and_then(CFNumber::as_i64))
            .and_then(|value| u32::try_from(value).ok())
            .ok_or(Failure::Rejected(RejectReason::TooLarge))
    };
    let width = dimension(unsafe { kCGImagePropertyPixelWidth })?;
    let height = dimension(unsafe { kCGImagePropertyPixelHeight })?;
    pixel_bytes(width, height)?;
    ctx.check()?;
    let image = unsafe { source.image_at_index(0, Some(options.as_opaque())) }
        .ok_or(Failure::Rejected(RejectReason::Unavailable))?;
    let result = super::capture::encode(&image, (width, height))?;
    ctx.check()?;
    Ok(result)
}

pub fn action(action: &Action, ctx: &CallContext) -> ActionReport {
    ActionReport::settled((|| {
        ctx.check()?;
        let pasteboard = NSPasteboard::generalPasteboard();
        match action {
            Action::ClipboardRead { format, .. } => {
                let before = pasteboard.changeCount();
                let result = match format {
                    ClipboardFormat::Text => {
                        let text = pasteboard
                            .stringForType(unsafe { NSPasteboardTypeString })
                            .ok_or(Failure::Rejected(RejectReason::Unavailable))?;
                        if text.length() > 8192 {
                            return Err(Failure::Rejected(RejectReason::TooLarge));
                        }
                        let text = text.to_string();
                        if text.len() > 8192 || text.contains('\0') {
                            return Err(Failure::Rejected(RejectReason::TooLarge));
                        }
                        Payload::Text { text }
                    }
                    ClipboardFormat::Image => image(&pasteboard, ctx)?,
                };
                ctx.check()?;
                if pasteboard.changeCount() != before {
                    return Err(Failure::Rejected(RejectReason::InvalidTarget));
                }
                Ok(result)
            }
            Action::ClipboardWrite { text, .. } => {
                let text = NSString::from_str(text);
                ctx.check()?;
                // Explicit write permission: never read the old clipboard for rollback.
                pasteboard.clearContents();
                if !pasteboard.setString_forType(&text, unsafe { NSPasteboardTypeString }) {
                    return Err(Failure::Unknown(UnknownReason::Communication));
                }
                Ok(Payload::Effect {
                    acceptance: "apiReturned",
                })
            }
            _ => Err(Failure::Rejected(RejectReason::Unsupported)),
        }
    })())
}
