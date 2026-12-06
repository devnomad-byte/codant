use crate::protocol::*;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

/// Shared stop is set by the bounded stdin reader, even while the OS thread is in a picker.
pub struct CallContext {
    pub cancelled: Arc<AtomicBool>,
    pub deadline: Instant,
}
impl CallContext {
    pub fn new(cancelled: Arc<AtomicBool>, timeout: Duration) -> Self {
        Self {
            cancelled,
            deadline: Instant::now() + timeout,
        }
    }
    pub fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Acquire) {
            Err(Failure::Rejected(RejectReason::Cancelled))
        } else if Instant::now() >= self.deadline {
            Err(Failure::Unknown(UnknownReason::Timeout))
        } else {
            Ok(())
        }
    }
    pub fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }
}

/// Construct and hold on the original OS/main thread. COM, AppKit and portal objects stay owned.
pub trait Backend {
    fn targets(&mut self, kind: TargetKind, ctx: &CallContext) -> Result<TargetList>;
    fn select(
        &mut self,
        kind: TargetKind,
        purpose: Purpose,
        target_id: Option<&str>,
        ctx: &CallContext,
    ) -> Result<Target>;
    fn confirm(
        &mut self,
        request: &GrantRequest,
        targets: &[Target],
        ctx: &CallContext,
    ) -> Result<bool>;
    fn validate(&mut self, target: &Target) -> Result<()>;
    fn action(&mut self, action: &Action, ctx: &CallContext) -> ActionReport;
    /// Stop admission first. Do not clear failed-to-close original resources.
    fn close(&mut self, ctx: &CallContext) -> ClosureProof;
    /// An explicit Stop may still be able to settle one unconfirmed initial selection.
    fn finish_pending_selection(&mut self, _ctx: &CallContext) -> Option<ClosureProof> {
        None
    }
}

pub fn new_id() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

pub fn pixel_bytes(width: u32, height: u32) -> Result<usize> {
    let pixels = u64::from(width) * u64::from(height);
    if width == 0 || height == 0 || width > 16_384 || height > 16_384 || pixels > MAX_PIXELS {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    Ok((pixels * 4) as usize)
}

/// Encoders must also enforce MAX_IMAGE while writing, not only after allocating the PNG.
pub fn png_payload(bytes: &[u8], width: u32, height: u32) -> Result<Payload> {
    use base64::Engine;
    pixel_bytes(width, height)?;
    if bytes.len() > MAX_IMAGE
        || bytes.len() < 33
        || &bytes[..8] != b"\x89PNG\r\n\x1a\n"
        || bytes[12..16] != *b"IHDR"
        || bytes[16..20] != width.to_be_bytes()
        || bytes[20..24] != height.to_be_bytes()
    {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    Ok(Payload::Image {
        mime: "image/png",
        data_b64: base64::engine::general_purpose::STANDARD.encode(bytes),
        width,
        height,
    })
}
