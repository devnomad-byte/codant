use super::target_identity::{desktop_bounds, invalid};
use crate::protocol::*;
use ::windows::Win32::UI::Input::KeyboardAndMouse::*;
use std::time::Duration;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Held {
    Key(u16, bool),
    Unicode(u16),
    Button(u16),
}
pub struct Step {
    pub input: INPUT,
    pub press: Option<Held>,
    pub release: Option<Held>,
    pub wait: Duration,
}
impl Held {
    pub fn state_key(self) -> Option<i32> {
        match self {
            Self::Key(key, _) | Self::Button(key) => Some(key as i32),
            // Unicode packets are not physical keys and GetAsyncKeyState cannot identify ownership.
            Self::Unicode(_) => None,
        }
    }
    pub fn event(self, up: bool) -> INPUT {
        match self {
            Self::Button(key) => mouse(
                match (key, up) {
                    (1, false) => MOUSEEVENTF_LEFTDOWN,
                    (1, true) => MOUSEEVENTF_LEFTUP,
                    (2, false) => MOUSEEVENTF_RIGHTDOWN,
                    (2, true) => MOUSEEVENTF_RIGHTUP,
                    (_, false) => MOUSEEVENTF_MIDDLEDOWN,
                    (_, true) => MOUSEEVENTF_MIDDLEUP,
                },
                0,
                0,
                0,
            ),
            Self::Key(key, extended) => keyboard(
                key,
                0,
                (if extended {
                    KEYEVENTF_EXTENDEDKEY
                } else {
                    KEYBD_EVENT_FLAGS(0)
                }) | (if up {
                    KEYEVENTF_KEYUP
                } else {
                    KEYBD_EVENT_FLAGS(0)
                }),
            ),
            Self::Unicode(unit) => keyboard(
                0,
                unit,
                KEYEVENTF_UNICODE
                    | (if up {
                        KEYEVENTF_KEYUP
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    }),
            ),
        }
    }
}
fn keyboard(key: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(key),
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}
fn mouse(flags: MOUSE_EVENT_FLAGS, data: u32, x: i32, y: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: x,
                dy: y,
                mouseData: data,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}
fn event(input: INPUT) -> Step {
    Step {
        input,
        press: None,
        release: None,
        wait: Duration::ZERO,
    }
}
fn key_step(key: Held, up: bool) -> Step {
    Step {
        input: key.event(up),
        press: (!up).then_some(key),
        release: up.then_some(key),
        wait: Duration::ZERO,
    }
}
fn at(point: Point) -> Result<Step> {
    let bounds = desktop_bounds();
    let width = i64::from(bounds.right) - i64::from(bounds.left);
    let height = i64::from(bounds.bottom) - i64::from(bounds.top);
    if width < 2
        || height < 2
        || point.x < bounds.left
        || point.x >= bounds.right
        || point.y < bounds.top
        || point.y >= bounds.bottom
    {
        return Err(invalid());
    }
    let x = (i64::from(point.x - bounds.left) * 65_535 / (width - 1)) as i32;
    let y = (i64::from(point.y - bounds.top) * 65_535 / (height - 1)) as i32;
    Ok(event(mouse(
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        0,
        x,
        y,
    )))
}
fn button(value: Button) -> Held {
    Held::Button(match value {
        Button::Left => VK_LBUTTON.0,
        Button::Right => VK_RBUTTON.0,
        Button::Middle => VK_MBUTTON.0,
    })
}
fn named_key(key: &str) -> Option<(u16, bool)> {
    let (key, extended) = match key {
        "Enter" => (VK_RETURN, false),
        "Tab" => (VK_TAB, false),
        "Escape" => (VK_ESCAPE, false),
        "Backspace" => (VK_BACK, false),
        "Delete" => (VK_DELETE, true),
        "Insert" => (VK_INSERT, true),
        "Home" => (VK_HOME, true),
        "End" => (VK_END, true),
        "PageUp" => (VK_PRIOR, true),
        "PageDown" => (VK_NEXT, true),
        "ArrowUp" => (VK_UP, true),
        "ArrowDown" => (VK_DOWN, true),
        "ArrowLeft" => (VK_LEFT, true),
        "ArrowRight" => (VK_RIGHT, true),
        _ => {
            let number = key.strip_prefix('F')?.parse::<u16>().ok()?;
            return (1..=12)
                .contains(&number)
                .then_some((VK_F1.0 + number - 1, false));
        }
    };
    Some((key.0, extended))
}
pub fn plan(action: &Action) -> Result<Vec<Step>> {
    let mut steps = Vec::new();
    match action {
        Action::Click {
            point,
            button: value,
            count,
            ..
        } => {
            steps.push(at(*point)?);
            for _ in 0..*count {
                steps.push(key_step(button(*value), false));
                steps.push(key_step(button(*value), true));
            }
        }
        Action::Drag {
            from,
            to,
            button: value,
            duration_ms,
            ..
        } => {
            steps.push(at(*from)?);
            steps.push(key_step(button(*value), false));
            // Bounded interpolation gives cancellation opportunities while the original button is held.
            let count = (*duration_ms / 16).clamp(1, 320);
            for index in 1..=count {
                let mut step = at(Point {
                    x: from.x
                        + ((i64::from(to.x - from.x) * i64::from(index)) / i64::from(count)) as i32,
                    y: from.y
                        + ((i64::from(to.y - from.y) * i64::from(index)) / i64::from(count)) as i32,
                })?;
                step.wait = Duration::from_millis(u64::from(*duration_ms / count));
                steps.push(step);
            }
            steps.push(key_step(button(*value), true));
        }
        Action::Scroll {
            point,
            horizontal,
            vertical,
            ..
        } => {
            steps.push(at(*point)?);
            if *horizontal != 0 {
                steps.push(event(mouse(MOUSEEVENTF_HWHEEL, *horizontal as u32, 0, 0)));
            }
            if *vertical != 0 {
                steps.push(event(mouse(MOUSEEVENTF_WHEEL, *vertical as u32, 0, 0)));
            }
        }
        Action::Type { text, .. } => {
            for unit in text.encode_utf16() {
                steps.push(key_step(Held::Unicode(unit), false));
                steps.push(key_step(Held::Unicode(unit), true));
            }
        }
        Action::Key { key, modifiers, .. } => {
            let mut held = modifiers
                .iter()
                .map(|m| match m {
                    Modifier::Control => Held::Key(VK_LCONTROL.0, false),
                    Modifier::Alt => Held::Key(VK_LMENU.0, false),
                    Modifier::Shift => Held::Key(VK_LSHIFT.0, false),
                    Modifier::Meta => Held::Key(VK_LWIN.0, true),
                })
                .collect::<Vec<_>>();
            let key = if let Some((key, extended)) = named_key(key) {
                Held::Key(key, extended)
            } else {
                let code = unsafe { VkKeyScanW(key.as_bytes()[0] as u16) };
                if code == -1 || (code as u16 >> 8) & !7 != 0 {
                    return Err(Failure::Rejected(RejectReason::Unsupported));
                }
                for (flag, key) in [(1, VK_LSHIFT), (2, VK_LCONTROL), (4, VK_LMENU)] {
                    let key = Held::Key(key.0, false);
                    if code & (flag << 8) != 0 && !held.contains(&key) {
                        held.push(key);
                    }
                }
                Held::Key((code as u16) & 255, false)
            };
            for key in &held {
                steps.push(key_step(*key, false));
            }
            steps.push(key_step(key, false));
            steps.push(key_step(key, true));
            for key in held.into_iter().rev() {
                steps.push(key_step(key, true));
            }
        }
        _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
    }
    if steps.is_empty() || steps.len() > 65_536 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    Ok(steps)
}
