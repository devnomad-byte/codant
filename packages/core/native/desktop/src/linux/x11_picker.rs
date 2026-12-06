//! The original X11 pointer grab is explicitly released on selection, cancellation and error.
use super::{Rect, Source, X11, communication, inside, invalid};
use crate::{
    backend::{CallContext, pixel_bytes},
    protocol::*,
};
use std::time::Duration;
use x11rb::{
    CURRENT_TIME, NONE,
    connection::Connection,
    protocol::{Event, xproto::*},
};

impl X11 {
    pub fn select(
        &mut self,
        kind: TargetKind,
        id: Option<&str>,
        ctx: &CallContext,
    ) -> Result<Target> {
        self.poll()?;
        if let Some(id) = id {
            let target = self.targets.get(id).ok_or_else(invalid)?.public.clone();
            if target.kind != kind {
                return Err(invalid());
            }
            self.validate(&target)?;
            ctx.check()?;
            return Ok(target);
        }
        let candidates = self.targets(kind, ctx)?.targets;
        if kind == TargetKind::Desktop {
            return candidates.into_iter().next().ok_or_else(invalid);
        }
        // The request can reach the server even if its reply is lost. Own that uncertainty first.
        self.pointer_grabbed = true;
        let reply = self
            .connection
            .grab_pointer(
                false,
                self.root(),
                EventMask::BUTTON_PRESS | EventMask::BUTTON_RELEASE,
                GrabMode::ASYNC,
                GrabMode::ASYNC,
                NONE,
                NONE,
                CURRENT_TIME,
            )
            .map_err(communication)?
            .reply()
            .map_err(communication)?;
        if reply.status != GrabStatus::SUCCESS {
            self.pointer_grabbed = false;
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let selected = self.pick(kind, &candidates, ctx);
        // An ungrab request queued locally is insufficient; require the server's round trip.
        self.release_pointer()?;
        selected
    }

    fn pick(
        &mut self,
        kind: TargetKind,
        candidates: &[Target],
        ctx: &CallContext,
    ) -> Result<Target> {
        let mut start = None;
        loop {
            ctx.check()?;
            match self.connection.poll_for_event().map_err(communication)? {
                Some(Event::ButtonPress(event)) => {
                    if event.detail != 1 {
                        return Err(Failure::Rejected(RejectReason::Cancelled));
                    }
                    start = Some((event.root_x, event.root_y));
                }
                Some(Event::ButtonRelease(event)) if event.detail == 1 => {
                    let Some((x, y)) = start else {
                        continue;
                    };
                    if kind == TargetKind::Region {
                        let bounds = Rect {
                            x: x.min(event.root_x),
                            y: y.min(event.root_y),
                            width: x.abs_diff(event.root_x),
                            height: y.abs_diff(event.root_y),
                        };
                        pixel_bytes(bounds.width.into(), bounds.height.into())?;
                        self.check_area(bounds)?;
                        return self.register(
                            Source::Area(bounds),
                            kind,
                            format!("X11 selected region ({}×{})", bounds.width, bounds.height),
                        );
                    }
                    for candidate in candidates.iter().rev() {
                        let original = self.targets.get(&candidate.id).ok_or_else(invalid)?;
                        if original.destroyed {
                            continue;
                        }
                        let bounds = match original.source {
                            Source::Window(window) => self.window_bounds(window)?,
                            Source::Display { bounds, .. } => bounds,
                            Source::Area(_) | Source::Desktop(_) => continue,
                        };
                        if inside(bounds, event.root_x, event.root_y) {
                            return Ok(candidate.clone());
                        }
                    }
                    return Err(invalid());
                }
                Some(Event::DestroyNotify(event)) => {
                    for original in self.targets.values_mut() {
                        if original.source == Source::Window(event.window) {
                            original.destroyed = true;
                        }
                    }
                }
                Some(_) => {}
                None => std::thread::sleep(Duration::from_millis(10)),
            }
        }
    }
}
