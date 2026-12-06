//! One bounded fresh frame from the original portal stream, on the backend's OS thread.
use super::region_picker::Crop;
use crate::{
    backend::{CallContext, pixel_bytes, png_payload},
    protocol::*,
};
use pipewire as pw;
use pw::{
    properties::properties,
    spa::{
        self,
        buffer::DataType,
        param::video::{VideoFormat, VideoInfoRaw},
        pod::{ChoiceValue, Pod, Property, Value},
        utils::{Choice, ChoiceEnum, ChoiceFlags},
    },
};
use std::{
    cell::RefCell,
    io::Write,
    os::fd::OwnedFd,
    rc::Rc,
    sync::Once,
    time::{Duration, Instant},
};

#[derive(Clone, Copy)]
struct FrameFormat {
    pixels: VideoFormat,
    size: spa::utils::Rectangle,
}

struct FrameData {
    format: Option<FrameFormat>,
    result: Option<Result<Payload>>,
    ctx: CallContext,
    crop: Option<Crop>,
}

pub(super) struct FrameOwner {
    // Listeners are unregistered before their original stream and main loop are dropped.
    _listener: pw::stream::StreamListener<Rc<RefCell<FrameData>>>,
    stream: pw::stream::StreamRc,
    mainloop: pw::main_loop::MainLoopRc,
    data: Rc<RefCell<FrameData>>,
    connected: bool,
}

fn unavailable(_: impl std::fmt::Display) -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}
fn unknown(_: impl std::fmt::Display) -> Failure {
    Failure::Unknown(UnknownReason::Communication)
}

impl FrameOwner {
    pub fn new(fd: OwnedFd, serial: u64, crop: Option<Crop>, ctx: &CallContext) -> Result<Self> {
        static INITIALIZED: Once = Once::new();
        INITIALIZED.call_once(pw::init);
        let mainloop = pw::main_loop::MainLoopRc::new(None).map_err(unavailable)?;
        let context = pw::context::ContextRc::new(&mainloop, None).map_err(unavailable)?;
        let core = context.connect_fd_rc(fd, None).map_err(unavailable)?;
        let stream = pw::stream::StreamRc::new(
            core,
            "Codant selected screen frame",
            properties! {
                *pw::keys::MEDIA_TYPE => "Video",
                *pw::keys::MEDIA_CATEGORY => "Capture",
                *pw::keys::MEDIA_ROLE => "Screen",
                *pw::keys::TARGET_OBJECT => serial.to_string(),
            },
        )
        .map_err(unavailable)?;
        let data = Rc::new(RefCell::new(FrameData {
            format: None,
            result: None,
            crop,
            ctx: CallContext {
                cancelled: ctx.cancelled.clone(),
                deadline: ctx.deadline,
            },
        }));
        let listener = stream
            .add_local_listener_with_user_data(data.clone())
            .param_changed(|stream, state, id, pod| {
                if id != spa::param::ParamType::Format.as_raw() {
                    return;
                }
                let mut data = state.borrow_mut();
                data.format = None;
                if data.result.is_some() {
                    return;
                }
                let Some(pod) = pod else {
                    return;
                };
                let mut raw = VideoInfoRaw::new();
                if let Err(error) = raw.parse(pod) {
                    data.result = Some(Err(unknown(error)));
                    return;
                }
                let format = FrameFormat {
                    pixels: raw.format(),
                    size: raw.size(),
                };
                if !matches!(
                    format.pixels,
                    VideoFormat::RGBA | VideoFormat::RGBx | VideoFormat::BGRA | VideoFormat::BGRx
                ) {
                    data.result = Some(Err(Failure::Rejected(RejectReason::Unsupported)));
                    return;
                }
                if let Err(error) = pixel_bytes(format.size.width, format.size.height) {
                    data.result = Some(Err(error));
                    return;
                }
                data.format = Some(format);
                drop(data);
                if let Err(error) = configure_buffers(stream) {
                    let mut data = state.borrow_mut();
                    data.format = None;
                    data.result.get_or_insert(Err(error));
                }
            })
            .process(|stream, data| {
                let mut data = data.borrow_mut();
                let Some(mut buffer) = stream.dequeue_buffer() else {
                    return;
                };
                if data.result.is_some() {
                    return;
                }
                let Some(format) = data.format else {
                    return;
                };
                let planes = buffer.datas_mut();
                if planes.len() != 1 {
                    data.result = Some(Err(Failure::Rejected(RejectReason::Unsupported)));
                    return;
                }
                let plane = &mut planes[0];
                if !matches!(plane.type_(), DataType::MemFd | DataType::MemPtr) {
                    data.result = Some(Err(Failure::Rejected(RejectReason::Unsupported)));
                    return;
                }
                let offset = plane.chunk().offset() as usize;
                let size = plane.chunk().size() as usize;
                let stride = plane.chunk().stride();
                let result = match plane.data() {
                    Some(bytes) => encode(
                        bytes,
                        offset,
                        size,
                        stride,
                        format,
                        data.crop,
                        &data.ctx,
                    ),
                    None => Err(Failure::Rejected(RejectReason::Unavailable)),
                };
                data.result = Some(result);
                // Buffer's RAII return happens before the caller sees this result.
            })
            .register()
            .map_err(unavailable)?;
        Ok(Self {
            _listener: listener,
            stream,
            mainloop,
            data,
            connected: false,
        })
    }

    pub fn capture(&mut self, ctx: &CallContext) -> Result<Payload> {
        ctx.check()?;
        let object = spa::pod::object!(
            spa::utils::SpaTypes::ObjectParamFormat,
            spa::param::ParamType::EnumFormat,
            spa::pod::property!(
                spa::param::format::FormatProperties::MediaType,
                Id,
                spa::param::format::MediaType::Video
            ),
            spa::pod::property!(
                spa::param::format::FormatProperties::MediaSubtype,
                Id,
                spa::param::format::MediaSubtype::Raw
            ),
            spa::pod::property!(
                spa::param::format::FormatProperties::VideoFormat,
                Choice,
                Enum,
                Id,
                VideoFormat::RGBA,
                VideoFormat::RGBA,
                VideoFormat::RGBx,
                VideoFormat::BGRA,
                VideoFormat::BGRx
            ),
        );
        let bytes = pod_bytes(object)?;
        let pod = Pod::from_bytes(&bytes).ok_or(Failure::Rejected(RejectReason::Unavailable))?;
        self.connected = true;
        self.stream
            .connect(
                spa::utils::Direction::Input,
                None,
                pw::stream::StreamFlags::AUTOCONNECT
                    | pw::stream::StreamFlags::MAP_BUFFERS
                    | pw::stream::StreamFlags::DONT_RECONNECT,
                &mut [pod],
            )
            .map_err(unknown)?;
        loop {
            ctx.check()?;
            self.mainloop
                .loop_()
                .iterate(pw::loop_::Timeout::Finite(Duration::from_millis(20)));
            if let Some(result) = self.data.borrow_mut().result.take() {
                return result;
            }
            if matches!(self.stream.state(), pw::stream::StreamState::Error(_)) {
                return Err(Failure::Unknown(UnknownReason::Communication));
            }
        }
    }

    pub fn close(&mut self) -> bool {
        if !self.connected {
            return true;
        }
        if self.stream.state() == pw::stream::StreamState::Unconnected {
            self.connected = false;
            return true;
        }
        if self.stream.disconnect().is_err() {
            return false;
        }
        let deadline = Instant::now() + Duration::from_millis(500);
        while self.stream.state() != pw::stream::StreamState::Unconnected {
            if Instant::now() >= deadline {
                return false;
            }
            self.mainloop
                .loop_()
                .iterate(pw::loop_::Timeout::Finite(Duration::from_millis(10)));
        }
        self.connected = false;
        true
    }
}

fn configure_buffers(stream: &pw::stream::Stream) -> Result<()> {
    let cpu_memory = (1 << spa::sys::SPA_DATA_MemFd) | (1 << spa::sys::SPA_DATA_MemPtr);
    // The producer supplies the buffer size and stride, including any row padding.
    let object = spa::pod::object!(
        spa::utils::SpaTypes::ObjectParamBuffers,
        spa::param::ParamType::Buffers,
        Property::new(spa::sys::SPA_PARAM_BUFFERS_blocks, Value::Int(1)),
        Property::new(
            spa::sys::SPA_PARAM_BUFFERS_buffers,
            Value::Choice(ChoiceValue::Int(Choice(
                ChoiceFlags::empty(),
                ChoiceEnum::Range {
                    default: 2,
                    min: 2,
                    max: 8,
                },
            ))),
        ),
        Property::new(
            spa::sys::SPA_PARAM_BUFFERS_dataType,
            Value::Choice(ChoiceValue::Int(Choice(
                ChoiceFlags::empty(),
                ChoiceEnum::Flags {
                    default: cpu_memory,
                    flags: vec![],
                },
            ))),
        ),
    );
    let bytes = pod_bytes(object)?;
    let pod = Pod::from_bytes(&bytes).ok_or(Failure::Rejected(RejectReason::Unavailable))?;
    stream.update_params(&mut [pod]).map_err(unknown)
}

fn pod_bytes(object: spa::pod::Object) -> Result<Vec<u8>> {
    let (cursor, _) = spa::pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &Value::Object(object),
    )
    .map_err(unavailable)?;
    Ok(cursor.into_inner())
}

struct BoundedPng(Vec<u8>);
impl Write for BoundedPng {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.0.len().saturating_add(bytes.len()) > MAX_IMAGE {
            return Err(std::io::Error::other("image budget"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn encode(
    bytes: &[u8],
    offset: usize,
    size: usize,
    stride: i32,
    format: FrameFormat,
    crop: Option<Crop>,
    ctx: &CallContext,
) -> Result<Payload> {
    let (width, height) = (format.size.width, format.size.height);
    pixel_bytes(width, height)?;
    let row = width as usize * 4;
    if stride < 0 || (stride as usize) < row {
        return Err(Failure::Rejected(RejectReason::Unsupported));
    }
    let used = (stride as usize)
        .checked_mul(height.saturating_sub(1) as usize)
        .and_then(|value| value.checked_add(row))
        .ok_or(Failure::Rejected(RejectReason::TooLarge))?;
    if used > size || offset.checked_add(used).is_none_or(|end| end > bytes.len()) {
        return Err(Failure::Rejected(RejectReason::Unavailable));
    }
    let crop = crop.unwrap_or(Crop {
        x: 0,
        y: 0,
        width,
        height,
        source_width: width,
        source_height: height,
    });
    if crop.source_width != width
        || crop.source_height != height
        || crop.x.checked_add(crop.width).is_none_or(|end| end > width)
        || crop
            .y
            .checked_add(crop.height)
            .is_none_or(|end| end > height)
    {
        return Err(Failure::Rejected(RejectReason::InvalidTarget));
    }
    pixel_bytes(crop.width, crop.height)?;
    let (red, blue, preserve_alpha) = match format.pixels {
        VideoFormat::RGBA => (0, 2, true),
        VideoFormat::RGBx => (0, 2, false),
        VideoFormat::BGRA => (2, 0, true),
        VideoFormat::BGRx => (2, 0, false),
        _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
    };
    let cropped_row = crop.width as usize * 4;
    let mut rgba = Vec::new();
    if format.pixels != VideoFormat::RGBA {
        rgba.resize(cropped_row, 0);
    }
    let mut output = BoundedPng(Vec::new());
    let mut encoder = png::Encoder::new(&mut output, crop.width, crop.height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(unavailable)?;
    {
        let mut stream = writer.stream_writer().map_err(unavailable)?;
        for y in crop.y as usize..(crop.y + crop.height) as usize {
            ctx.check()?;
            let start = offset + y * stride as usize + crop.x as usize * 4;
            let source = &bytes[start..start + cropped_row];
            let output_row = if rgba.is_empty() {
                source
            } else {
                for (pixel, out) in source.chunks_exact(4).zip(rgba.chunks_exact_mut(4)) {
                    let alpha = if preserve_alpha { pixel[3] } else { u8::MAX };
                    out.copy_from_slice(&[pixel[red], pixel[1], pixel[blue], alpha]);
                }
                &rgba
            };
            stream
                .write_all(output_row)
                .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
        }
        stream
            .finish()
            .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
    }
    writer
        .finish()
        .map_err(|_| Failure::Rejected(RejectReason::TooLarge))?;
    ctx.check()?;
    png_payload(&output.0, crop.width, crop.height)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::{io::Cursor, sync::Arc};

    #[test]
    fn packed_video_formats_preserve_cropped_pixel_channels() {
        let ctx = CallContext::new(Arc::default(), Duration::from_secs(5));
        let crop = Crop {
            x: 1,
            y: 1,
            width: 2,
            height: 1,
            source_width: 3,
            source_height: 2,
        };
        for (format, pixels, alpha) in [
            (VideoFormat::RGBA, [121, 37, 68, 9, 108, 22, 51, 33], [9, 33]),
            (VideoFormat::RGBx, [121, 37, 68, 9, 108, 22, 51, 33], [255, 255]),
            (VideoFormat::BGRA, [68, 37, 121, 9, 51, 22, 108, 33], [9, 33]),
            (VideoFormat::BGRx, [68, 37, 121, 9, 51, 22, 108, 33], [255, 255]),
        ] {
            let mut bytes = [17; 40];
            bytes[24..32].copy_from_slice(&pixels);
            let payload = encode(
                &bytes,
                4,
                28,
                16,
                FrameFormat {
                    pixels: format,
                    size: spa::utils::Rectangle { width: 3, height: 2 },
                },
                Some(crop),
                &ctx,
            )
            .unwrap();
            let Payload::Image {
                data_b64,
                width: 2,
                height: 1,
                ..
            } = payload else {
                panic!("Expected a cropped PNG for {format:?}");
            };
            let png = STANDARD.decode(data_b64).unwrap();
            let mut reader = png::Decoder::new(Cursor::new(png)).read_info().unwrap();
            let mut rgba = [0; 8];
            reader.next_frame(&mut rgba).unwrap();
            assert_eq!(
                rgba,
                [121, 37, 68, alpha[0], 108, 22, 51, alpha[1]],
                "{format:?}"
            );
        }
    }
}
