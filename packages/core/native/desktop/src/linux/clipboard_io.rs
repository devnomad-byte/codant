//! Bounded clipboard pipe I/O. No paths, shells, clipboard managers or temporary files.
use crate::{
    backend::{CallContext, pixel_bytes, png_payload},
    protocol::*,
};
use std::{
    fs::File,
    io::{Read, Write},
    os::fd::{AsRawFd, OwnedFd},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

fn unavailable(_: impl std::fmt::Display) -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}
pub(super) fn nonblocking(fd: OwnedFd) -> Result<File> {
    let file = File::from(fd);
    // fcntl changes only the exact received pipe's status flags; the original FD stays owned.
    let flags = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) };
    if flags < 0
        || unsafe { libc::fcntl(file.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0
    {
        return Err(unavailable("nonblocking pipe"));
    }
    Ok(file)
}
pub(super) async fn read(fd: OwnedFd, image: bool, ctx: &CallContext) -> Result<Payload> {
    let mut file = nonblocking(fd)?;
    let limit = if image { MAX_IMAGE } else { 8192 };
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        ctx.check()?;
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => {
                if bytes.len().saturating_add(count) > limit {
                    return Err(Failure::Rejected(RejectReason::TooLarge));
                }
                bytes.extend_from_slice(&buffer[..count]);
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                tokio::time::sleep(Duration::from_millis(10)).await
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(unavailable(error)),
        }
    }
    ctx.check()?;
    payload(bytes, image)
}
pub(super) fn payload(bytes: Vec<u8>, image: bool) -> Result<Payload> {
    if !image {
        if bytes.len() > 8192 {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        let text = String::from_utf8(bytes).map_err(unavailable)?;
        if !crate::validation::text(&text) {
            return Err(unavailable("text format"));
        }
        return Ok(Payload::Text { text });
    }
    if bytes.len() > MAX_IMAGE {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let mut decoder = png::Decoder::new(std::io::Cursor::new(&bytes));
    decoder.set_limits(png::Limits {
        bytes: MAX_PIXELS as usize * 4,
    });
    let mut reader = decoder.read_info().map_err(unavailable)?;
    let (width, height) = (reader.info().width, reader.info().height);
    pixel_bytes(width, height)?;
    let size = reader
        .output_buffer_size()
        .ok_or(Failure::Rejected(RejectReason::TooLarge))?;
    if size > MAX_PIXELS as usize * 4 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let mut decoded = vec![0u8; size];
    reader.next_frame(&mut decoded).map_err(unavailable)?;
    png_payload(&bytes, width, height)
}
pub(super) async fn write(fd: OwnedFd, text: &str, stop: &Arc<AtomicBool>) -> Result<()> {
    if text.len() > 8192 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let mut file = nonblocking(fd)?;
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut remaining = text.as_bytes();
    while !remaining.is_empty() {
        if stop.load(Ordering::Acquire) {
            return Err(Failure::Rejected(RejectReason::Cancelled));
        }
        if Instant::now() >= deadline {
            return Err(Failure::Unknown(UnknownReason::Timeout));
        }
        match file.write(remaining) {
            Ok(0) => return Err(unavailable("zero write")),
            Ok(count) => remaining = &remaining[count..],
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                tokio::time::sleep(Duration::from_millis(10)).await
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(unavailable(error)),
        }
    }
    Ok(()) // File drops here, closing the exact original transfer pipe before WriteDone.
}
