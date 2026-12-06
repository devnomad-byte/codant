//! Original XTEST input ownership, including a reversible unused keycode for Unicode text.
use super::super::input_sequence::{self, Event as Input};
use super::*;
use std::collections::{HashMap, HashSet};
use x11rb::protocol::xtest::ConnectionExt as _;

#[derive(Default)]
pub(super) struct InputOwner {
    keys: HashSet<u8>,
    buttons: HashSet<u8>,
    symbols: HashMap<u32, u8>,
    mapping: Option<(u8, u8, Vec<u32>, Vec<u32>)>,
}
impl InputOwner {
    pub fn settled(&self) -> bool {
        self.keys.is_empty() && self.buttons.is_empty() && self.mapping.is_none()
    }
}

impl X11 {
    pub fn input_action(&mut self, action: &Action, ctx: &CallContext) -> ActionReport {
        let result = self.run_input(action, ctx);
        let released = self.release_input();
        ActionReport {
            result,
            action_closed: released,
            inputs_released: released,
        }
    }

    fn run_input(&mut self, action: &Action, ctx: &CallContext) -> Result<Payload> {
        if !self.input.settled() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let target = self
            .targets
            .get(action.target_id())
            .ok_or_else(invalid)?
            .public
            .clone();
        if target.kind != TargetKind::Desktop {
            return Err(invalid());
        }
        self.validate(&target)?;
        self.connection
            .xtest_get_version(2, 2)
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?;
        let events = input_sequence::plan(action)?;
        // Do not turn text into a user-held Ctrl/Alt/Super shortcut or release their modifier.
        let pressed = self
            .connection
            .query_keymap()
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?;
        let modifiers = self
            .connection
            .get_modifier_mapping()
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?;
        if modifiers
            .keycodes
            .iter()
            .any(|key| *key != 0 && pressed.keys[usize::from(*key) / 8] & (1 << (*key % 8)) != 0)
        {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let geometry = self
            .connection
            .get_geometry(self.root())
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?;
        let mut requested = 0u32;
        for event in &events {
            requested = requested.saturating_add(match event {
                Input::Pause(_) => 0,
                Input::Wheel(horizontal, vertical) => horizontal
                    .unsigned_abs()
                    .saturating_add(vertical.unsigned_abs())
                    .saturating_mul(2),
                Input::Move(point) => {
                    if point.x < 0
                        || point.y < 0
                        || point.x >= i32::from(geometry.width)
                        || point.y >= i32::from(geometry.height)
                        || point.x > i32::from(i16::MAX)
                        || point.y > i32::from(i16::MAX)
                    {
                        return Err(invalid());
                    }
                    1
                }
                _ => 1,
            });
        }
        if requested > 65_536 {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        let mut accepted = 0;
        for event in events {
            let result = self.input_event(event, ctx, &mut accepted);
            if let Err(error) = result {
                return if accepted > 0 {
                    Err(Failure::PartialInput {
                        accepted,
                        requested,
                    })
                } else {
                    Err(error)
                };
            }
        }
        Ok(Payload::Queued {
            accepted,
            requested,
        })
    }

    fn input_event(&mut self, event: Input, ctx: &CallContext, accepted: &mut u32) -> Result<()> {
        ctx.check()?;
        match event {
            Input::Pause(duration) => {
                let end = std::time::Instant::now() + duration;
                while std::time::Instant::now() < end {
                    ctx.check()?;
                    std::thread::sleep(
                        std::time::Duration::from_millis(5)
                            .min(end.saturating_duration_since(std::time::Instant::now())),
                    );
                }
            }
            Input::Move(point) => {
                self.fake(MOTION_NOTIFY_EVENT, 0, point.x as i16, point.y as i16)?;
                *accepted += 1;
            }
            Input::Button(code, pressed) => {
                let button = match code {
                    0x110 => 1,
                    0x111 => 3,
                    0x112 => 2,
                    _ => return Err(invalid()),
                };
                self.button(button, pressed, ctx)?;
                *accepted += 1;
            }
            Input::Wheel(horizontal, vertical) => {
                for (amount, backward, forward) in [(horizontal, 6, 7), (vertical, 4, 5)] {
                    let button = if amount < 0 { backward } else { forward };
                    for _ in 0..amount.unsigned_abs() {
                        self.button(button, true, ctx)?;
                        *accepted += 1;
                        self.button(button, false, ctx)?;
                        *accepted += 1;
                    }
                }
            }
            Input::Key(symbol, pressed) => {
                let key = if pressed {
                    self.keycode(symbol)?
                } else {
                    *self.input.symbols.get(&symbol).ok_or_else(invalid)?
                };
                if pressed {
                    if self.pressed(key)? || !self.input.keys.insert(key) {
                        return Err(Failure::Rejected(RejectReason::Busy));
                    }
                }
                ctx.check()?;
                self.fake(
                    if pressed {
                        KEY_PRESS_EVENT
                    } else {
                        KEY_RELEASE_EVENT
                    },
                    key,
                    0,
                    0,
                )?;
                *accepted += 1;
                if !pressed {
                    self.input.keys.remove(&key);
                    self.input.symbols.remove(&symbol);
                    if self
                        .input
                        .mapping
                        .as_ref()
                        .is_some_and(|mapping| mapping.0 == key)
                    {
                        self.restore_mapping()?;
                    }
                }
            }
        }
        Ok(())
    }

    fn fake(&self, kind: u8, detail: u8, x: i16, y: i16) -> Result<()> {
        self.connection
            .xtest_fake_input(kind, detail, CURRENT_TIME, self.root(), x, y, 0)
            .map_err(communication)?
            .check()
            .map_err(communication)
    }

    fn pressed(&self, key: u8) -> Result<bool> {
        let map = self
            .connection
            .query_keymap()
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?
            .keys;
        Ok(map[usize::from(key / 8)] & (1 << (key % 8)) != 0)
    }

    fn button(&mut self, button: u8, pressed: bool, ctx: &CallContext) -> Result<()> {
        ctx.check()?;
        if pressed {
            let mask = self
                .connection
                .query_pointer(self.root())
                .map_err(unavailable)?
                .reply()
                .map_err(unavailable)?
                .mask;
            if (button <= 5 && u16::from(mask) & (1 << (7 + button)) != 0)
                || !self.input.buttons.insert(button)
            {
                return Err(Failure::Rejected(RejectReason::Busy));
            }
        }
        ctx.check()?;
        self.fake(
            if pressed {
                BUTTON_PRESS_EVENT
            } else {
                BUTTON_RELEASE_EVENT
            },
            button,
            0,
            0,
        )?;
        if !pressed {
            self.input.buttons.remove(&button);
        }
        Ok(())
    }

    fn keycode(&mut self, symbol: u32) -> Result<u8> {
        let setup = self.connection.setup();
        let first = setup.min_keycode;
        let count = setup.max_keycode.saturating_sub(first).saturating_add(1);
        let mapping = self
            .connection
            .get_keyboard_mapping(first, count)
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?;
        let per = usize::from(mapping.keysyms_per_keycode);
        if per == 0 {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        let rows = mapping.keysyms.chunks_exact(per);
        if let Some((index, _)) = rows.clone().enumerate().find(|(_, keys)| keys[0] == symbol) {
            let key = first + index as u8;
            self.input.symbols.insert(symbol, key);
            return Ok(key);
        }
        if self.input.mapping.is_some() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let (index, old) = rows
            .enumerate()
            .find(|(_, keys)| keys.iter().all(|key| *key == 0))
            .ok_or(Failure::Rejected(RejectReason::Unsupported))?;
        let key = first + index as u8;
        if self.pressed(key)? {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let new = vec![symbol; per];
        self.input.mapping = Some((key, per as u8, old.to_vec(), new.clone()));
        self.connection
            .change_keyboard_mapping(1, key, per as u8, &new)
            .map_err(communication)?
            .check()
            .map_err(communication)?;
        self.input.symbols.insert(symbol, key);
        Ok(key)
    }

    fn restore_mapping(&mut self) -> Result<()> {
        let Some((key, per, old, ours)) = &self.input.mapping else {
            return Ok(());
        };
        let current = self
            .connection
            .get_keyboard_mapping(*key, 1)
            .map_err(communication)?
            .reply()
            .map_err(communication)?;
        if current.keysyms == *old {
            self.input.mapping = None;
            return Ok(());
        }
        // Do not overwrite a keyboard layout changed independently while this call was in flight.
        if current.keysyms_per_keycode != *per || current.keysyms != *ours {
            return Err(Failure::Unknown(UnknownReason::ReleaseUnconfirmed));
        }
        self.connection
            .change_keyboard_mapping(1, *key, *per, old)
            .map_err(communication)?
            .check()
            .map_err(communication)?;
        let restored = self
            .connection
            .get_keyboard_mapping(*key, 1)
            .map_err(communication)?
            .reply()
            .map_err(communication)?;
        if restored.keysyms != *old {
            return Err(Failure::Unknown(UnknownReason::ReleaseUnconfirmed));
        }
        self.input.mapping = None;
        Ok(())
    }

    pub(super) fn release_input(&mut self) -> bool {
        let keys: Vec<_> = self.input.keys.iter().copied().collect();
        let buttons: Vec<_> = self.input.buttons.iter().copied().collect();
        let mut released = true;
        for key in keys {
            if self.fake(KEY_RELEASE_EVENT, key, 0, 0).is_ok() {
                self.input.keys.remove(&key);
            } else {
                released = false;
            }
        }
        for button in buttons {
            if self.fake(BUTTON_RELEASE_EVENT, button, 0, 0).is_ok() {
                self.input.buttons.remove(&button);
            } else {
                released = false;
            }
        }
        if self.input.keys.is_empty() {
            released &= self.restore_mapping().is_ok();
        }
        if released {
            self.input.symbols.clear();
        }
        released && self.input.settled()
    }
}
