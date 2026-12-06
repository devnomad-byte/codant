use super::input_events::{self, Held};
use crate::{backend::CallContext, protocol::*};
use objc2::MainThreadMarker;
use objc2_core_foundation::CFRetained;
use objc2_core_graphics::{
    CGEvent, CGEventFlags, CGEventSource, CGEventSourceStateID, CGEventTapLocation, CGMouseButton,
    CGPreflightPostEventAccess,
};
use std::time::Instant;

pub struct InputOwner {
    source: CFRetained<CGEventSource>,
    held: Vec<(Held, CFRetained<CGEvent>)>,
}
fn permission() -> Result<()> {
    if CGPreflightPostEventAccess() {
        Ok(())
    } else {
        Err(Failure::Rejected(RejectReason::Denied))
    }
}
fn user_holds(held: Held) -> bool {
    match held {
        Held::Key(code) => {
            CGEventSource::key_state(CGEventSourceStateID::CombinedSessionState, code)
        }
        Held::Mouse(button) => CGEventSource::button_state(
            CGEventSourceStateID::CombinedSessionState,
            CGMouseButton(button),
        ),
    }
}
impl InputOwner {
    pub fn new() -> Result<Self> {
        permission()?;
        Ok(Self {
            source: CGEventSource::new(CGEventSourceStateID::Private)
                .ok_or(Failure::Rejected(RejectReason::Unavailable))?,
            held: Vec::new(),
        })
    }
    pub fn pending(&self) -> bool {
        !self.held.is_empty()
    }
    pub fn release(&mut self, ctx: &CallContext) -> bool {
        // Stop/cancel is expected here; only the original deadline gates release attempts.
        while let Some((_, event)) = self.held.last() {
            if ctx.remaining().is_zero() || permission().is_err() {
                return false;
            }
            CGEvent::post(CGEventTapLocation::HIDEventTap, Some(event));
            self.held.pop();
        }
        true
    }
    pub fn action(
        &mut self,
        action: &Action,
        ctx: &CallContext,
        mtm: MainThreadMarker,
    ) -> ActionReport {
        let mut dispatched = false;
        let result = (|| {
            ctx.check()?;
            permission()?;
            if self.pending() {
                return Err(Failure::Rejected(RejectReason::Busy));
            }
            let flags = CGEventSource::flags_state(CGEventSourceStateID::CombinedSessionState);
            let modifying = CGEventFlags::MaskShift
                | CGEventFlags::MaskControl
                | CGEventFlags::MaskAlternate
                | CGEventFlags::MaskCommand;
            if !(flags & modifying).is_empty()
                || [0, 1, 2]
                    .into_iter()
                    .any(|button| user_holds(Held::Mouse(button)))
            {
                return Err(Failure::Rejected(RejectReason::Busy));
            }
            let plan = input_events::plan(&self.source, action)?;
            let mut keys = Vec::new();
            for step in &plan {
                if let Some((held, _)) = &step.press {
                    if !keys.contains(held) {
                        if user_holds(*held) {
                            return Err(Failure::Rejected(RejectReason::Busy));
                        }
                        keys.push(*held);
                    }
                }
            }
            for (index, step) in plan.into_iter().enumerate() {
                ctx.check()?;
                permission()?;
                if let Some((held, release)) = step.press {
                    // Do not reinterpret our asynchronously posted preceding key-up as user input.
                    // The initial native snapshot above rejects keys held before this action.
                    if self.held.iter().any(|(item, _)| *item == held) {
                        return Err(Failure::Rejected(RejectReason::Busy));
                    }
                    self.held.push((held, release));
                }
                CGEvent::post(CGEventTapLocation::HIDEventTap, Some(&step.event));
                dispatched = true;
                if let Some(held) = step.release {
                    if let Some(index) = self.held.iter().rposition(|(item, _)| *item == held) {
                        self.held.remove(index);
                    }
                }
                for (held, release) in &self.held {
                    if matches!(held, Held::Mouse(_)) {
                        CGEvent::set_location(Some(release), CGEvent::location(Some(&step.event)));
                    }
                }
                let until = Instant::now() + step.delay;
                while Instant::now() < until {
                    ctx.check()?;
                    super::pump::once(mtm);
                }
                if index % 64 == 63 {
                    super::pump::once(mtm);
                }
            }
            Ok(Payload::Effect {
                acceptance: "apiReturned",
            })
        })();
        let result = if result.is_err() && dispatched {
            Err(Failure::Unknown(UnknownReason::Communication))
        } else {
            result
        };
        let released = self.release(ctx);
        ActionReport {
            result: if released {
                result
            } else {
                Err(Failure::Unknown(UnknownReason::ReleaseUnconfirmed))
            },
            action_closed: released,
            // CGEventPost has no acknowledgement: this proves our matching release calls returned,
            // not that another application's event loop has processed the actions.
            inputs_released: released,
        }
    }
}
