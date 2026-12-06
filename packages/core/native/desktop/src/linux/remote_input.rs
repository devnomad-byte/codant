//! Notify transport only: no EIS connection and no replay after an ambiguous input call.
use super::super::input_sequence;
use super::*;
use crate::backend::CallContext;
use std::sync::{Arc, atomic::AtomicBool};

impl RemoteDesktop {
    pub fn action(&mut self, portal: &Portal, action: &Action, ctx: &CallContext) -> ActionReport {
        let result = self.run_action(portal, action, ctx);
        let released = self.release(portal, ctx);
        let closed = self
            .original
            .as_ref()
            .is_none_or(|original| original.pending.is_none() && !original.uncertain);
        ActionReport {
            result,
            action_closed: closed,
            inputs_released: released,
        }
    }

    fn run_action(
        &mut self,
        portal: &Portal,
        action: &Action,
        ctx: &CallContext,
    ) -> Result<Payload> {
        let target = self.original.as_ref().ok_or_else(invalid)?.target.clone();
        if action.target_id() != target.id {
            return Err(invalid());
        }
        self.validate(portal, &target)?;
        if !self.settled() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let events = input_sequence::plan(action)?;
        let requested = input_sequence::requested(&events);
        let size = self
            .original
            .as_ref()
            .ok_or_else(invalid)?
            .size
            .ok_or_else(invalid)?;
        for event in &events {
            if let Event::Move(point) = event {
                if point.x < 0 || point.y < 0 || point.x >= size.0 || point.y >= size.1 {
                    return Err(invalid());
                }
            }
        }
        let mut accepted = 0;
        for event in events {
            let result = match event {
                Event::Pause(duration) => {
                    let deadline = std::time::Instant::now() + duration;
                    while ctx.check().is_ok() && std::time::Instant::now() < deadline {
                        std::thread::sleep(
                            Duration::from_millis(5)
                                .min(deadline.saturating_duration_since(std::time::Instant::now())),
                        );
                    }
                    ctx.check()
                }
                _ => self.send(portal, event, ctx),
            };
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
            if !matches!(event, Event::Pause(_)) {
                accepted += 1;
            }
        }
        Ok(Payload::Queued {
            accepted,
            requested,
        })
    }

    fn send(&mut self, portal: &Portal, event: Event, ctx: &CallContext) -> Result<()> {
        ctx.check()?;
        let connection = portal.connection.as_ref().ok_or_else(invalid)?.clone();
        let owner = portal.service_owner.as_ref().ok_or_else(invalid)?.clone();
        let proxy = portal.runtime.block_on(async {
            tokio::time::timeout(
                ctx.remaining().min(Duration::from_secs(1)),
                Proxy::new_owned(connection, owner, PATH, REMOTE),
            )
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
            .map_err(unknown)
        })?;
        ctx.check()?;
        let original = self.original.as_mut().ok_or_else(invalid)?;
        if original.pending.is_some() || original.uncertain {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let path = original.path.clone();
        let stream = original.stream.ok_or_else(invalid)?;
        match event {
            Event::Key(key, true) => {
                if original.keys.contains(&key) {
                    return Err(Failure::Rejected(RejectReason::Busy));
                }
                original.keys.push(key);
            }
            Event::Button(button, true) => {
                if original.buttons.contains(&button) {
                    return Err(Failure::Rejected(RejectReason::Busy));
                }
                original.buttons.push(button);
            }
            _ => {}
        }
        original.pending = Some(Box::pin(async move {
            let options = HashMap::<&str, Value<'_>>::new();
            match event {
                Event::Move(point) => {
                    proxy
                        .call(
                            "NotifyPointerMotionAbsolute",
                            &(
                                path,
                                options,
                                stream,
                                f64::from(point.x),
                                f64::from(point.y),
                            ),
                        )
                        .await
                }
                Event::Button(button, pressed) => {
                    proxy
                        .call(
                            "NotifyPointerButton",
                            &(path, options, button as i32, u32::from(pressed)),
                        )
                        .await
                }
                Event::Key(key, pressed) => {
                    proxy
                        .call(
                            "NotifyKeyboardKeysym",
                            &(path, options, key as i32, u32::from(pressed)),
                        )
                        .await
                }
                Event::Wheel(horizontal, vertical) => {
                    let (axis, steps) = if horizontal != 0 {
                        (1u32, horizontal)
                    } else {
                        (0u32, vertical)
                    };
                    proxy
                        .call("NotifyPointerAxisDiscrete", &(path, options, axis, steps))
                        .await
                }
                Event::Pause(_) => Ok(()),
            }
        }));
        self.wait_pending(portal, ctx)?;
        let original = self.original.as_mut().ok_or_else(invalid)?;
        match event {
            Event::Key(key, false) => original.keys.retain(|held| *held != key),
            Event::Button(button, false) => original.buttons.retain(|held| *held != button),
            _ => {}
        }
        Ok(())
    }

    pub(super) fn wait_pending(&mut self, portal: &Portal, ctx: &CallContext) -> Result<()> {
        let original = self.original.as_mut().ok_or_else(invalid)?;
        if original.uncertain {
            return Err(Failure::Unknown(UnknownReason::Communication));
        }
        let Some(future) = original.pending.as_mut() else {
            return Ok(());
        };
        let completed = portal.runtime.block_on(async {
            loop {
                tokio::select! {
                    result = &mut *future => { return Some(result); }
                    _ = tokio::time::sleep(Duration::from_millis(10)) => { if ctx.check().is_err() { return None; } }
                }
            }
        });
        match completed {
            Some(Ok(())) => {
                original.pending = None;
                Ok(())
            }
            Some(Err(error)) => {
                original.pending = None;
                original.uncertain = true;
                Err(unknown(error))
            }
            None => Err(Failure::Unknown(UnknownReason::Timeout)),
        }
    }

    pub(super) fn release(&mut self, portal: &Portal, _ctx: &CallContext) -> bool {
        if self.original.is_none() {
            return true;
        }
        let release = CallContext::new(Arc::new(AtomicBool::new(false)), Duration::from_secs(1));
        if self.wait_pending(portal, &release).is_err() {
            return false;
        }
        let (keys, buttons) = match &self.original {
            Some(original) => (original.keys.clone(), original.buttons.clone()),
            None => return true,
        };
        let mut released = true;
        for key in keys.into_iter().rev() {
            released &= self.send(portal, Event::Key(key, false), &release).is_ok();
        }
        for button in buttons.into_iter().rev() {
            released &= self
                .send(portal, Event::Button(button, false), &release)
                .is_ok();
        }
        released
            && self
                .original
                .as_ref()
                .is_none_or(|original| original.keys.is_empty() && original.buttons.is_empty())
    }
}
