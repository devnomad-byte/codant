use crate::protocol::{Failure, Modifier, RejectReason, Result};
use objc2_core_foundation::{CFData, CFRetained, CFString, CFType};
use std::{ffi::c_ulong, ptr::NonNull};

// HIToolbox has no generated objc2 Carbon bindings. These four read-only declarations use
// Apple's TextInputSources.h/UnicodeUtilities.h/MacTypes.h ABI (OptionBits=u32,
// UniCharCount=unsigned long). Keep the copied input source alive during translation.
// https://developer.apple.com/documentation/coreservices/1390584-uckeytranslate
#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    fn TISCopyCurrentKeyboardLayoutInputSource() -> *mut CFType;
    fn TISGetInputSourceProperty(source: &CFType, key: &CFString) -> *const CFType;
    static kTISPropertyUnicodeKeyLayoutData: &'static CFString;
    fn LMGetKbdType() -> u8;
    fn UCKeyTranslate(
        layout: *const u8,
        key: u16,
        action: u16,
        modifiers: u32,
        keyboard: u32,
        options: u32,
        dead: *mut u32,
        capacity: c_ulong,
        length: *mut c_ulong,
        output: *mut u16,
    ) -> i32;
}

pub fn key_code(key: &str, modifiers: &[Modifier]) -> Result<(u16, bool)> {
    let fixed = match key {
        "Enter" => Some(36),
        "Tab" => Some(48),
        "Escape" => Some(53),
        "Backspace" => Some(51),
        "Delete" => Some(117),
        "Insert" => Some(114),
        "Home" => Some(115),
        "End" => Some(119),
        "PageUp" => Some(116),
        "PageDown" => Some(121),
        "ArrowLeft" => Some(123),
        "ArrowRight" => Some(124),
        "ArrowDown" => Some(125),
        "ArrowUp" => Some(126),
        "F1" => Some(122),
        "F2" => Some(120),
        "F3" => Some(99),
        "F4" => Some(118),
        "F5" => Some(96),
        "F6" => Some(97),
        "F7" => Some(98),
        "F8" => Some(100),
        "F9" => Some(101),
        "F10" => Some(109),
        "F11" => Some(103),
        "F12" => Some(111),
        _ => None,
    };
    if let Some(code) = fixed {
        return Ok((code, false));
    }
    if key.len() != 1 || !(b' '..=b'~').contains(&key.as_bytes()[0]) {
        return Err(Failure::Rejected(RejectReason::Unsupported));
    }
    let source = NonNull::new(unsafe { TISCopyCurrentKeyboardLayoutInputSource() })
        .ok_or(Failure::Rejected(RejectReason::Unavailable))?;
    let source = unsafe { CFRetained::from_raw(source) };
    let property = unsafe { TISGetInputSourceProperty(&source, kTISPropertyUnicodeKeyLayoutData) };
    let data = unsafe { property.as_ref() }
        .and_then(|value| value.downcast_ref::<CFData>())
        .ok_or(Failure::Rejected(RejectReason::Unsupported))?;
    if data.length() <= 0 || data.byte_ptr().is_null() {
        return Err(Failure::Rejected(RejectReason::Unavailable));
    }
    // Command-sensitive layouts (e.g. Dvorak-QWERTY Command) must use their actual table.
    let command = u32::from(modifiers.contains(&Modifier::Meta));
    for shift in [false, true] {
        for code in 0..128 {
            let mut dead = 0;
            let mut length = 0;
            let mut output = [0u16; 4];
            let status = unsafe {
                UCKeyTranslate(
                    data.byte_ptr(),
                    code,
                    0,
                    command | if shift { 2 } else { 0 },
                    u32::from(LMGetKbdType()),
                    1,
                    &mut dead,
                    4,
                    &mut length,
                    output.as_mut_ptr(),
                )
            };
            if status == 0 && length == 1 && output[0] == u16::from(key.as_bytes()[0]) {
                return Ok((code, shift));
            }
        }
    }
    // Do not silently substitute a US physical key or type text for an unsupported shortcut.
    Err(Failure::Rejected(RejectReason::Unsupported))
}
