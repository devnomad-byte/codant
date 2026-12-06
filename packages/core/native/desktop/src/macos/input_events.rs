use crate::protocol::*;
use objc2_core_foundation::{CFRetained, CGPoint};
use objc2_core_graphics::{
    CGEvent, CGEventField, CGEventFlags, CGEventSource, CGEventType, CGMouseButton,
    CGScrollEventUnit,
};
use std::time::Duration;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Held {
    Key(u16),
    Mouse(u32),
}
pub struct Step {
    pub event: CFRetained<CGEvent>,
    pub press: Option<(Held, CFRetained<CGEvent>)>,
    pub release: Option<Held>,
    pub delay: Duration,
}
fn step(event: CFRetained<CGEvent>) -> Step {
    Step {
        event,
        press: None,
        release: None,
        delay: Duration::ZERO,
    }
}
fn allocated(event: Option<CFRetained<CGEvent>>) -> Result<CFRetained<CGEvent>> {
    event.ok_or(Failure::Rejected(RejectReason::Unavailable))
}
fn key(
    source: &CGEventSource,
    code: u16,
    down: bool,
    flags: CGEventFlags,
    text: Option<char>,
) -> Result<CFRetained<CGEvent>> {
    let event = allocated(CGEvent::new_keyboard_event(Some(source), code, down))?;
    CGEvent::set_flags(Some(&event), flags);
    if let Some(text) = text {
        let mut units = [0u16; 2];
        let utf16 = text.encode_utf16(&mut units);
        unsafe {
            CGEvent::keyboard_set_unicode_string(Some(&event), utf16.len() as _, utf16.as_ptr());
        }
    }
    Ok(event)
}
fn key_pair(
    source: &CGEventSource,
    code: u16,
    flags: CGEventFlags,
    text: Option<char>,
    output: &mut Vec<Step>,
) -> Result<()> {
    let down = key(source, code, true, flags, text)?;
    let up = key(source, code, false, flags, text)?;
    let mut press = step(down);
    press.press = Some((Held::Key(code), up.clone()));
    output.push(press);
    let mut release = step(up);
    release.release = Some(Held::Key(code));
    output.push(release);
    Ok(())
}
fn mouse(
    source: &CGEventSource,
    kind: CGEventType,
    at: Point,
    button: CGMouseButton,
    count: i64,
) -> Result<CFRetained<CGEvent>> {
    let event = allocated(CGEvent::new_mouse_event(
        Some(source),
        kind,
        CGPoint::new(at.x as f64, at.y as f64),
        button,
    ))?;
    CGEvent::set_flags(Some(&event), CGEventFlags::empty());
    CGEvent::set_integer_value_field(Some(&event), CGEventField::MouseEventClickState, count);
    Ok(event)
}
fn button(button: Button) -> (CGMouseButton, CGEventType, CGEventType, CGEventType) {
    match button {
        Button::Left => (
            CGMouseButton::Left,
            CGEventType::LeftMouseDown,
            CGEventType::LeftMouseUp,
            CGEventType::LeftMouseDragged,
        ),
        Button::Right => (
            CGMouseButton::Right,
            CGEventType::RightMouseDown,
            CGEventType::RightMouseUp,
            CGEventType::RightMouseDragged,
        ),
        Button::Middle => (
            CGMouseButton::Center,
            CGEventType::OtherMouseDown,
            CGEventType::OtherMouseUp,
            CGEventType::OtherMouseDragged,
        ),
    }
}
pub fn modifier(value: Modifier) -> (u16, CGEventFlags) {
    match value {
        Modifier::Control => (59, CGEventFlags::MaskControl),
        Modifier::Alt => (58, CGEventFlags::MaskAlternate),
        Modifier::Shift => (56, CGEventFlags::MaskShift),
        Modifier::Meta => (55, CGEventFlags::MaskCommand),
    }
}

// Allocate the complete bounded plan and every emergency key/button-up before any dispatch.
pub fn plan(source: &CGEventSource, action: &Action) -> Result<Vec<Step>> {
    let mut output = Vec::new();
    match action {
        Action::Click {
            point,
            button: choice,
            count,
            ..
        } => {
            let (button, down, up, _) = button(*choice);
            for index in 1..=*count {
                let mut press = step(mouse(source, down, *point, button, i64::from(index))?);
                let release_event = mouse(source, up, *point, button, i64::from(index))?;
                press.press = Some((Held::Mouse(button.0), release_event.clone()));
                output.push(press);
                let mut release = step(release_event);
                release.release = Some(Held::Mouse(button.0));
                if index < *count {
                    release.delay = Duration::from_millis(20);
                }
                output.push(release);
            }
        }
        Action::Drag {
            from,
            to,
            button: choice,
            duration_ms,
            ..
        } => {
            let (button, down, up, dragged) = button(*choice);
            let release_event = mouse(source, up, *to, button, 1)?;
            let mut press = step(mouse(source, down, *from, button, 1)?);
            // Emergency release starts at the original point; owner updates it after each move.
            press.press = Some((Held::Mouse(button.0), mouse(source, up, *from, button, 1)?));
            output.push(press);
            let count = (*duration_ms / 10).clamp(1, 500);
            for index in 1..=count {
                let ratio = f64::from(index) / f64::from(count);
                let at = Point {
                    x: (f64::from(from.x) + f64::from(to.x - from.x) * ratio).round() as i32,
                    y: (f64::from(from.y) + f64::from(to.y - from.y) * ratio).round() as i32,
                };
                let mut movement = step(mouse(source, dragged, at, button, 1)?);
                movement.delay =
                    Duration::from_secs_f64(f64::from(*duration_ms) / f64::from(count) / 1000.0);
                output.push(movement);
            }
            let mut release = step(release_event);
            release.release = Some(Held::Mouse(button.0));
            output.push(release);
        }
        Action::Scroll {
            point,
            horizontal,
            vertical,
            ..
        } => {
            // Protocol positive values mean right/down; Quartz positive values mean left/up.
            let event = allocated(CGEvent::new_scroll_wheel_event2(
                Some(source),
                CGScrollEventUnit::Line,
                2,
                -*vertical,
                -*horizontal,
                0,
            ))?;
            CGEvent::set_location(Some(&event), CGPoint::new(point.x as f64, point.y as f64));
            CGEvent::set_flags(Some(&event), CGEventFlags::empty());
            output.push(step(event));
        }
        Action::Type { text, .. } => {
            let mut characters = text.chars().peekable();
            while let Some(character) = characters.next() {
                // A CRLF text line is one native Return keystroke, not two blank lines.
                if character == '\r' && characters.peek() == Some(&'\n') {
                    characters.next();
                }
                match character {
                    '\n' | '\r' => key_pair(source, 36, CGEventFlags::empty(), None, &mut output)?,
                    '\t' => key_pair(source, 48, CGEventFlags::empty(), None, &mut output)?,
                    value => key_pair(source, 0, CGEventFlags::empty(), Some(value), &mut output)?,
                }
            }
        }
        Action::Key {
            key: value,
            modifiers,
            ..
        } => {
            let (code, shift) = super::keyboard::key_code(value, modifiers)?;
            let mut modifiers = modifiers.clone();
            if shift && !modifiers.contains(&Modifier::Shift) {
                modifiers.push(Modifier::Shift);
            }
            let mut flags = CGEventFlags::empty();
            let mut releases = Vec::new();
            for value in modifiers {
                let (code, flag) = modifier(value);
                let release = key(source, code, false, flags, None)?;
                flags |= flag;
                let mut press = step(key(source, code, true, flags, None)?);
                press.press = Some((Held::Key(code), release.clone()));
                output.push(press);
                let mut release = step(release);
                release.release = Some(Held::Key(code));
                releases.push(release);
            }
            key_pair(source, code, flags, None, &mut output)?;
            output.extend(releases.into_iter().rev());
        }
        _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
    }
    if output.len() > 20_000 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    Ok(output)
}
