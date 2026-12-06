//! Bounded PNG row encoder for the X11 native image layout.
use crate::{backend::CallContext, protocol::*};
use std::io::Write;
use x11rb::{image::Image, protocol::xproto::Visualtype};
fn unavailable(_: impl std::fmt::Display) -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}
struct BoundedPng(Vec<u8>);
impl Write for BoundedPng {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.0.len().saturating_add(data.len()) > MAX_IMAGE {
            return Err(std::io::Error::other("screenshot exceeds image budget"));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub(super) fn encode(image: &Image<'_>, visual: &Visualtype, ctx: &CallContext) -> Result<Vec<u8>> {
    let mut output = BoundedPng(Vec::new());
    let mut encoder = png::Encoder::new(&mut output, image.width().into(), image.height().into());
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(unavailable)?;
    {
        let mut stream = writer.stream_writer().map_err(unavailable)?;
        let mut row = vec![0; usize::from(image.width()) * 3];
        for y in 0..image.height() {
            ctx.check()?;
            for x in 0..image.width() {
                let pixel = image.get_pixel(x, y);
                for (channel, mask) in [visual.red_mask, visual.green_mask, visual.blue_mask]
                    .into_iter()
                    .enumerate()
                {
                    if mask == 0 {
                        return Err(Failure::Rejected(RejectReason::Unsupported));
                    }
                    let value = u64::from((pixel & mask) >> mask.trailing_zeros());
                    let maximum = u64::from(mask >> mask.trailing_zeros());
                    row[usize::from(x) * 3 + channel] = (value * 255 / maximum) as u8;
                }
            }
            stream
                .write_all(&row)
                .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
        }
        stream
            .finish()
            .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
    }
    writer
        .finish()
        .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
    Ok(output.0)
}
