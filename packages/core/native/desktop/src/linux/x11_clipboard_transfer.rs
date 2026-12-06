//! Selection conversions, actual ownership acknowledgement and bounded INCR on the original driver.
use super::*;
impl Driver {
    fn timestamp(&mut self, ctx: &CallContext) -> Result<u32> {
        self.connection
            .change_property8(
                PropMode::APPEND,
                self.window,
                self.atoms.clock,
                AtomEnum::STRING,
                &[],
            )
            .map_err(unknown)?
            .check()
            .map_err(unknown)?;
        for _ in 0..4096 {
            let event = self.next(ctx)?;
            if let Event::PropertyNotify(value) = &event {
                if value.window == self.window
                    && value.atom == self.atoms.clock
                    && value.state == Property::NEW_VALUE
                {
                    return Ok(value.time);
                }
            }
            self.serve(event)?;
        }
        Err(Failure::Rejected(RejectReason::TooLarge))
    }
    fn owner(&self) -> Result<Window> {
        Ok(self
            .connection
            .get_selection_owner(self.atoms.clipboard)
            .map_err(unknown)?
            .reply()
            .map_err(unknown)?
            .owner)
    }
    pub(super) fn write(&mut self, text: String, ctx: &CallContext) -> Result<Payload> {
        if text.len() > 8192 {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        if text.contains('\0') {
            return Err(unavailable());
        }
        let time = self.timestamp(ctx)?;
        self.check(ctx)?;
        // Store before the effect so an ambiguous reply never leaves an owner without its data.
        self.text = Some(text);
        self.acquired = time;
        self.connection
            .set_selection_owner(self.window, self.atoms.clipboard, time)
            .map_err(unknown)?
            .check()
            .map_err(unknown)?;
        if self.owner()? != self.window {
            self.text = None;
            return Err(unavailable());
        }
        Ok(Payload::Effect {
            acceptance: "apiReturned",
        })
    }
    pub(super) fn read(&mut self, image: bool, ctx: &CallContext) -> Result<Payload> {
        let original = self.owner()?;
        if original == 0 {
            return Err(unavailable());
        }
        if original == self.window {
            return if image {
                Err(Failure::Rejected(RejectReason::Unsupported))
            } else {
                super::super::clipboard_io::payload(
                    self.text
                        .as_ref()
                        .ok_or_else(unavailable)?
                        .as_bytes()
                        .to_vec(),
                    false,
                )
            };
        }
        let window = Self::window(&self.connection, self.root)?;
        self.readers.push(window);
        let targets = self.convert(window, original, self.atoms.targets, 1024, ctx)?;
        if targets.format != 32 || targets.type_ != u32::from(AtomEnum::ATOM) {
            return Err(unavailable());
        }
        let types: Vec<_> = targets.value32().ok_or_else(unavailable)?.collect();
        let wanted = if image {
            vec![self.atoms.png]
        } else {
            vec![self.atoms.utf8, self.atoms.plain, AtomEnum::STRING.into()]
        };
        let target = wanted
            .into_iter()
            .find(|atom| types.contains(atom))
            .ok_or(Failure::Rejected(RejectReason::Unsupported))?;
        let reply = self.convert(
            window,
            original,
            target,
            if image { MAX_IMAGE } else { 8192 },
            ctx,
        )?;
        if reply.format != 8 || reply.type_ != target {
            return Err(unavailable());
        }
        let bytes = if target == u32::from(AtomEnum::STRING) {
            reply
                .value
                .iter()
                .map(|byte| char::from(*byte))
                .collect::<String>()
                .into_bytes()
        } else {
            reply.value
        };
        self.check(ctx)?;
        super::super::clipboard_io::payload(bytes, image)
    }
    fn convert(
        &mut self,
        window: Window,
        owner: Window,
        target: Atom,
        limit: usize,
        ctx: &CallContext,
    ) -> Result<GetPropertyReply> {
        if self.owner()? != owner {
            return Err(invalid());
        }
        let time = self.timestamp(ctx)?;
        self.connection
            .delete_property(window, self.atoms.property)
            .map_err(unknown)?
            .check()
            .map_err(unknown)?;
        self.check(ctx)?;
        self.connection
            .convert_selection(
                window,
                self.atoms.clipboard,
                target,
                self.atoms.property,
                time,
            )
            .map_err(unknown)?
            .check()
            .map_err(unknown)?;
        let mut notified = false;
        for _ in 0..4096 {
            let event = self.next(ctx)?;
            if let Event::SelectionNotify(value) = &event {
                if value.requestor == window
                    && value.selection == self.atoms.clipboard
                    && value.target == target
                    && value.time == time
                {
                    if value.property != self.atoms.property {
                        return Err(unavailable());
                    }
                    notified = true;
                    break;
                }
            }
            self.serve(event)?;
        }
        if !notified {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        let mut reply = self.property(window, limit)?;
        if reply.type_ == self.atoms.incr {
            let hint: Vec<_> = reply.value32().ok_or_else(unavailable)?.collect();
            if hint.len() != 1 || hint[0] as usize > limit {
                return Err(Failure::Rejected(RejectReason::TooLarge));
            }
            reply.value.clear();
            reply.format = 0;
            reply.type_ = 0;
            let mut finished = false;
            for _ in 0..16384 {
                let event = self.next(ctx)?;
                if let Event::PropertyNotify(value) = &event {
                    if value.window == window
                        && value.atom == self.atoms.property
                        && value.state == Property::NEW_VALUE
                    {
                        if self.owner()? != owner {
                            return Err(invalid());
                        }
                        let part =
                            self.property(window, limit.saturating_sub(reply.value.len()))?;
                        let expected = if target == self.atoms.targets {
                            AtomEnum::ATOM.into()
                        } else {
                            target
                        };
                        if part.type_ != expected
                            || !matches!(part.format, 8 | 32)
                            || (reply.format != 0 && part.format != reply.format)
                        {
                            return Err(unavailable());
                        }
                        reply.type_ = part.type_;
                        reply.format = part.format;
                        if part.value.is_empty() {
                            finished = true;
                            break;
                        }
                        reply.value.extend(part.value);
                        continue;
                    }
                }
                self.serve(event)?;
            }
            if !finished {
                return Err(Failure::Rejected(RejectReason::TooLarge));
            }
        }
        if self.owner()? != owner {
            return Err(invalid());
        }
        self.check(ctx)?;
        Ok(reply)
    }
    fn property(&self, window: Window, limit: usize) -> Result<GetPropertyReply> {
        let reply = self
            .connection
            .get_property(
                true,
                window,
                self.atoms.property,
                AtomEnum::ANY,
                0,
                (limit / 4 + 1) as u32,
            )
            .map_err(unknown)?
            .reply()
            .map_err(unknown)?;
        if reply.bytes_after != 0 || reply.value.len() > limit {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        Ok(reply)
    }
}
