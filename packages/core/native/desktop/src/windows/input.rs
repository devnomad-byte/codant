use super::{
    input_desktop::InputDesktop,
    input_plan::{self, Held},
    target_identity::Entry,
};
use crate::{backend::CallContext, protocol::*};
use ::windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, INPUT, SendInput};
use std::{mem::size_of, thread, time::Duration};

#[derive(Default)]
pub struct Input {
    held: Vec<Held>,
    desktop: Option<InputDesktop>,
}
impl Input {
    pub fn released(&self) -> bool {
        self.held.is_empty()
    }
    pub fn release(&mut self) -> bool {
        if !self.held.is_empty() && self.desktop.as_ref().is_none_or(|d| d.validate().is_err()) {
            return false;
        }
        // Only keys/buttons whose down event this owner actually queued may be released here.
        for index in (0..self.held.len()).rev() {
            let input = self.held[index].event(true);
            if unsafe { SendInput(&[input], size_of::<INPUT>() as i32) } == 1 {
                self.held.remove(index);
            }
        }
        self.released()
    }
    pub fn close(&mut self) -> bool {
        if !self.release() {
            return false;
        }
        if self.desktop.as_mut().is_some_and(|d| !d.close()) {
            return false;
        }
        self.desktop = None;
        true
    }
    pub fn run(&mut self, action: &Action, target: &Entry, ctx: &CallContext) -> Result<Payload> {
        if !self.released() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let steps = input_plan::plan(action)?;
        ctx.check()?;
        target.validate()?;
        if self.desktop.is_none() {
            self.desktop = Some(InputDesktop::open()?);
        }
        self.desktop
            .as_ref()
            .ok_or_else(super::unclosed)?
            .validate()?;
        for held in steps.iter().filter_map(|s| s.press) {
            if held
                .state_key()
                .is_some_and(|key| unsafe { GetAsyncKeyState(key) } < 0)
            {
                return Err(Failure::Rejected(RejectReason::Busy));
            }
        }
        let requested = steps.len() as u32;
        let mut accepted = 0;
        let mut checked = Vec::new();
        for step in steps {
            let check = (|| {
                let mut remaining = step.wait;
                while !remaining.is_zero() {
                    ctx.check()?;
                    target.validate()?;
                    let delay = remaining.min(Duration::from_millis(10));
                    thread::sleep(delay);
                    remaining -= delay;
                }
                ctx.check()?;
                target.validate()?;
                if let Some(key) = step.press {
                    if self.held.contains(&key) {
                        return Err(Failure::Rejected(RejectReason::Busy));
                    }
                    if let Some(code) = key.state_key() {
                        // A previously queued up can still be draining; do not mistake our own
                        // earlier down for a new physical user press on a double click/repeated key.
                        if !checked.contains(&code) {
                            if unsafe { GetAsyncKeyState(code) } < 0 {
                                return Err(Failure::Rejected(RejectReason::Busy));
                            }
                            checked.push(code);
                        }
                    }
                }
                Ok(())
            })();
            if let Err(error) = check {
                return Err(if accepted == 0 {
                    error
                } else {
                    Failure::PartialInput {
                        accepted,
                        requested,
                    }
                });
            }
            // A single event makes the returned count an unambiguous ownership receipt.
            if unsafe { SendInput(&[step.input], size_of::<INPUT>() as i32) } != 1 {
                return Err(Failure::PartialInput {
                    accepted,
                    requested,
                });
            }
            accepted += 1;
            if let Some(key) = step.press {
                self.held.push(key);
            }
            if let Some(key) = step.release {
                if let Some(index) = self.held.iter().position(|held| *held == key) {
                    self.held.remove(index);
                }
            }
        }
        Ok(Payload::Queued {
            accepted,
            requested,
        })
    }
}
impl Drop for Input {
    fn drop(&mut self) {
        self.close();
    }
}
