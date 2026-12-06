//! Finite input plans shared by the explicitly selected Linux desktop transports.
use crate::protocol::*;
use std::time::Duration;

#[derive(Clone, Copy)]
pub(super) enum Event {
    Move(Point),
    Button(u32, bool),
    Key(u32, bool),
    Wheel(i32, i32),
    Pause(Duration),
}

pub(super) fn plan(action: &Action) -> Result<Vec<Event>> {
    let mut events = Vec::new();
    match action {
        Action::Click {
            point,
            button,
            count,
            ..
        } => {
            events.push(Event::Move(*point));
            for _ in 0..*count {
                events.push(Event::Button(button_code(*button), true));
                events.push(Event::Button(button_code(*button), false));
            }
        }
        Action::Drag {
            from,
            to,
            button,
            duration_ms,
            ..
        } => {
            let steps = duration_ms.div_ceil(16).max(1);
            events.push(Event::Move(*from));
            events.push(Event::Button(button_code(*button), true));
            for step in 1..=steps {
                events.push(Event::Pause(Duration::from_millis(
                    u64::from(*duration_ms) / u64::from(steps),
                )));
                events.push(Event::Move(Point {
                    x: (i64::from(from.x)
                        + (i64::from(to.x) - i64::from(from.x)) * i64::from(step)
                            / i64::from(steps)) as i32,
                    y: (i64::from(from.y)
                        + (i64::from(to.y) - i64::from(from.y)) * i64::from(step)
                            / i64::from(steps)) as i32,
                }));
            }
            events.push(Event::Button(button_code(*button), false));
        }
        Action::Scroll {
            point,
            horizontal,
            vertical,
            ..
        } => {
            events.push(Event::Move(*point));
            if *horizontal != 0 {
                events.push(Event::Wheel(*horizontal, 0));
            }
            if *vertical != 0 {
                events.push(Event::Wheel(0, *vertical));
            }
        }
        Action::Type { text, .. } => {
            let mut characters = text.chars().peekable();
            while let Some(character) = characters.next() {
                if character == '\r' && characters.peek() == Some(&'\n') {
                    characters.next();
                }
                let key = match character {
                    '\n' | '\r' => 0xff0d,
                    '\t' => 0xff09,
                    character if !character.is_control() => unicode_keysym(character),
                    _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
                };
                events.push(Event::Key(key, true));
                events.push(Event::Key(key, false));
            }
        }
        Action::Key { key, modifiers, .. } => {
            for modifier in modifiers {
                events.push(Event::Key(modifier_key(*modifier), true));
            }
            let key = key_name(key)?;
            events.push(Event::Key(key, true));
            events.push(Event::Key(key, false));
            for modifier in modifiers.iter().rev() {
                events.push(Event::Key(modifier_key(*modifier), false));
            }
        }
        _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
    }
    if events.len() > 32_768 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    Ok(events)
}

pub(super) fn requested(events: &[Event]) -> u32 {
    events
        .iter()
        .filter(|event| !matches!(event, Event::Pause(_)))
        .count() as u32
}

fn button_code(button: Button) -> u32 {
    match button {
        Button::Left => 0x110,
        Button::Right => 0x111,
        Button::Middle => 0x112,
    }
}
fn modifier_key(modifier: Modifier) -> u32 {
    match modifier {
        Modifier::Control => 0xffe3,
        Modifier::Alt => 0xffe9,
        Modifier::Shift => 0xffe1,
        Modifier::Meta => 0xffeb,
    }
}
fn unicode_keysym(character: char) -> u32 {
    let value = u32::from(character);
    if value <= 0xff {
        value
    } else {
        0x0100_0000 | value
    }
}
fn key_name(key: &str) -> Result<u32> {
    let value = match key {
        "Enter" | "Return" => 0xff0d,
        "Escape" => 0xff1b,
        "Tab" => 0xff09,
        "Backspace" => 0xff08,
        "Delete" => 0xffff,
        "Insert" => 0xff63,
        "Home" => 0xff50,
        "End" => 0xff57,
        "PageUp" => 0xff55,
        "PageDown" => 0xff56,
        "ArrowLeft" => 0xff51,
        "ArrowUp" => 0xff52,
        "ArrowRight" => 0xff53,
        "ArrowDown" => 0xff54,
        "Space" => 0x20,
        key if key.starts_with('F') && key.len() > 1 => {
            let index: u32 = key[1..]
                .parse()
                .map_err(|_| Failure::Rejected(RejectReason::Unsupported))?;
            if !(1..=24).contains(&index) {
                return Err(Failure::Rejected(RejectReason::Unsupported));
            }
            0xffbd + index
        }
        key if key.chars().count() == 1 => unicode_keysym(
            key.chars()
                .next()
                .ok_or(Failure::Rejected(RejectReason::Unsupported))?
                .to_ascii_lowercase(),
        ),
        _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
    };
    Ok(value)
}
