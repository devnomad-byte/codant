//! Linux resource ownership. Wayland never falls back to X11 after a portal denial.
mod atspi;
mod clipboard_io;
mod confirmation;
mod input_sequence;
mod pipewire_frame;
mod portal;
mod portal_request;
mod region_picker;
mod remote;
mod screencast;
mod x11;
mod x11_clipboard;
mod x11_image;

use std::collections::HashMap;

use crate::{
    backend::{Backend, CallContext, new_id},
    protocol::*,
};
use atspi::Atspi;
use confirmation::Confirmation;
use portal::Portal;
use remote::RemoteDesktop;
use screencast::ScreenCast;
use x11::X11;
use x11_clipboard::X11Clipboard;

struct Snapshot {
    target: Target,
    payload: Payload,
}

pub struct LinuxBackend {
    wayland: bool,
    // A retained notification can still require the portal runtime during final drop.
    confirmation: Confirmation,
    portal: Portal,
    screencast: ScreenCast,
    atspi: Atspi,
    remote: RemoteDesktop,
    clipboard: RemoteDesktop,
    x11: Option<X11>,
    x11_clipboard: Option<X11Clipboard>,
    snapshots: HashMap<String, Snapshot>,
    stopped: bool,
}

impl Drop for LinuxBackend {
    fn drop(&mut self) {
        // Unconfirmed portal sessions can retain signal streams at final teardown.
        let _runtime = self.portal.runtime.enter();
        self.portal.requests.clear();
        drop(std::mem::take(&mut self.screencast));
        drop(std::mem::take(&mut self.remote));
        drop(std::mem::take(&mut self.clipboard));
    }
}

impl LinuxBackend {
    pub fn new() -> Result<Self> {
        let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some()
            || std::env::var("XDG_SESSION_TYPE").is_ok_and(|value| value == "wayland");
        Ok(Self {
            wayland,
            confirmation: Confirmation::default(),
            portal: Portal::new()?,
            screencast: ScreenCast::default(),
            atspi: Atspi::default(),
            remote: RemoteDesktop::default(),
            clipboard: RemoteDesktop::default(),
            x11: None,
            x11_clipboard: None,
            snapshots: HashMap::new(),
            stopped: false,
        })
    }

    fn current(&self, ctx: &CallContext) -> Result<()> {
        if self.stopped {
            return Err(Failure::Rejected(RejectReason::Cancelled));
        }
        if !self.portal.settled()
            || !self.remote.settled()
            || !self.clipboard.settled()
            || !self.atspi.settled()
            || !self.confirmation.settled()
            || !self.screencast.settled()
            || self.x11.as_ref().is_some_and(|x11| !x11.settled())
            || self
                .x11_clipboard
                .as_ref()
                .is_some_and(|clipboard| !clipboard.settled())
        {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        ctx.check()
    }

    fn x11(&mut self, ctx: &CallContext) -> Result<&mut X11> {
        if self.wayland {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        if self.x11.is_none() {
            self.x11 = Some(X11::connect(ctx)?);
        }
        self.x11
            .as_mut()
            .ok_or(Failure::Rejected(RejectReason::Unavailable))
    }
}

impl Backend for LinuxBackend {
    fn targets(&mut self, kind: TargetKind, ctx: &CallContext) -> Result<TargetList> {
        self.current(ctx)?;
        if kind == TargetKind::Clipboard {
            return Ok(TargetList {
                targets: Vec::new(),
                truncated: false,
            });
        }
        if kind == TargetKind::Application || (self.wayland && kind == TargetKind::Window) {
            return self.atspi.targets(&self.portal.runtime, kind, ctx);
        }
        if self.wayland {
            // The portal deliberately discloses no window list before its native picker.
            if !matches!(
                kind,
                TargetKind::Window | TargetKind::Region | TargetKind::Display | TargetKind::Desktop
            ) {
                return Err(Failure::Rejected(RejectReason::Unsupported));
            }
            Ok(TargetList {
                targets: Vec::new(),
                truncated: false,
            })
        } else {
            self.x11(ctx)?.targets(kind, ctx)
        }
    }

    fn select(
        &mut self,
        kind: TargetKind,
        purpose: Purpose,
        id: Option<&str>,
        ctx: &CallContext,
    ) -> Result<Target> {
        self.current(ctx)?;
        if kind == TargetKind::Clipboard {
            if purpose != Purpose::ModelAccess || id.is_some() {
                return Err(Failure::Rejected(RejectReason::Unsupported));
            }
            if !self.wayland {
                if self.x11_clipboard.is_none() {
                    self.x11_clipboard = Some(X11Clipboard::new(ctx)?);
                }
                return self
                    .x11_clipboard
                    .as_ref()
                    .map(X11Clipboard::target)
                    .ok_or(Failure::Rejected(RejectReason::Unavailable));
            }
            return self.clipboard.select(&mut self.portal, true, ctx);
        }
        if kind == TargetKind::Desktop && purpose != Purpose::ModelAccess {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        if let Some(id) = id {
            if self.atspi.contains(id) {
                return self.atspi.select(&self.portal.runtime, kind, id);
            }
        }
        if kind == TargetKind::Application {
            if purpose != Purpose::ModelAccess {
                return Err(Failure::Rejected(RejectReason::Unsupported));
            }
            let targets = self.atspi.targets(&self.portal.runtime, kind, ctx)?.targets;
            let choices: Vec<_> = targets
                .iter()
                .map(|target| (target.id.clone(), target.label.clone()))
                .collect();
            let selected = self.confirmation.ask(&self.portal.runtime, "Codant: choose application controls",
                "Choose the application whose accessibility objects may be inspected or operated. This does not select a screenshot source or enable desktop input.",
                &choices, ctx)?.ok_or(Failure::Rejected(RejectReason::Cancelled))?;
            return self.atspi.select(&self.portal.runtime, kind, &selected);
        }
        if !self.wayland {
            return self.x11(ctx)?.select(kind, id, ctx);
        }
        if id.is_some() {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        if purpose == Purpose::ModelAccess {
            if kind == TargetKind::Desktop {
                let allowed = self.confirmation.ask(&self.portal.runtime, "Codant: select interactive desktop input",
                    "The system will ask you to choose a monitor to map pointer coordinates. Codant will not read pixels for this input selection. Keyboard input affects the interactive desktop, not one application. A separate model grant is still required.",
                    &[("select".to_owned(), "Choose input monitor".to_owned())], ctx)?;
                if allowed.as_deref() != Some("select") {
                    return Err(Failure::Rejected(RejectReason::Cancelled));
                }
                return self.remote.select(&mut self.portal, false, ctx);
            }
            if kind == TargetKind::Region {
                let allowed = self.confirmation.ask(&self.portal.runtime, "Codant: choose a region",
                    "Allow acquiring the monitor you select for a local preview? You will then draw a rectangle in a native window. Subsequent captures acquire that same monitor and crop it locally; only the selected region is delivered to the model. No full-screen preview is saved or sent to the model.",
                    &[("preview".to_owned(), "Choose monitor and preview locally".to_owned())], ctx)?;
                if allowed.as_deref() != Some("preview") {
                    return Err(Failure::Rejected(RejectReason::Cancelled));
                }
            }
            return self.screencast.select(&mut self.portal, kind, ctx);
        }
        if !self.snapshots.is_empty() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let payload = self.portal.screenshot(kind, ctx)?;
        ctx.check()?;
        let target = Target {
            id: new_id(),
            revision: 1,
            kind,
            label: match kind {
                TargetKind::Window => "Portal selected window",
                TargetKind::Region => "Portal selected region",
                TargetKind::Display => "Portal selected screen",
                _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
            }
            .to_owned(),
        };
        self.snapshots.insert(
            target.id.clone(),
            Snapshot {
                target: target.clone(),
                payload,
            },
        );
        Ok(target)
    }

    fn confirm(
        &mut self,
        request: &GrantRequest,
        targets: &[Target],
        ctx: &CallContext,
    ) -> Result<bool> {
        self.current(ctx)?;
        let mut body = format!(
            "Allow the model to use these host capabilities for {} seconds in {}?\n",
            request.duration_seconds(),
            match request {
                GrantRequest::Turn { .. } => "this turn only",
                GrantRequest::Session { .. } => "this session",
            }
        );
        for permission in request.permissions() {
            let target = targets
                .iter()
                .find(|target| target.id == permission.target_id)
                .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?;
            self.validate(target)?;
            let label = match permission.capability {
                Capability::Observe => "Observe / inspect",
                Capability::WindowAction if self.atspi.contains(&target.id) => {
                    "Operate application controls"
                }
                Capability::DesktopInput if target.kind == TargetKind::Desktop => {
                    "Global interactive desktop keyboard and pointer input"
                }
                Capability::ClipboardRead if target.kind == TargetKind::Clipboard => {
                    "Read system clipboard text or image"
                }
                Capability::ClipboardWrite if target.kind == TargetKind::Clipboard => {
                    "Replace system clipboard text"
                }
                _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
            };
            body.push_str(&format!("{label}: {}\n", target.label));
        }
        body.push_str(
            "Only this Codant connection and scope receive the grant. Deny or dismiss to cancel.",
        );
        let approved = self.confirmation.ask(
            &self.portal.runtime,
            "Codant: confirm model host access",
            &body,
            &[("allow".to_owned(), "Allow listed capabilities".to_owned())],
            ctx,
        )?;
        if approved.as_deref() != Some("allow") {
            return Ok(false);
        }
        for target in targets {
            self.validate(target)?;
        }
        ctx.check()?;
        Ok(true)
    }

    fn validate(&mut self, target: &Target) -> Result<()> {
        if self.stopped {
            return Err(Failure::Rejected(RejectReason::Cancelled));
        }
        if self.atspi.contains(&target.id) {
            return self.atspi.validate(&self.portal.runtime, target);
        }
        if self.remote.contains(&target.id) {
            return self.remote.validate(&self.portal, target);
        }
        if self.clipboard.contains(&target.id) {
            return self.clipboard.validate(&self.portal, target);
        }
        if let Some(clipboard) = self.x11_clipboard.as_mut() {
            if clipboard.target().id == target.id {
                return clipboard.validate(target);
            }
        }
        if self.wayland {
            if self.screencast.contains(&target.id) {
                return self.screencast.validate(&self.portal, target);
            }
            let snapshot = self
                .snapshots
                .get(&target.id)
                .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?;
            if snapshot.target == *target {
                Ok(())
            } else {
                Err(Failure::Rejected(RejectReason::InvalidTarget))
            }
        } else {
            self.x11
                .as_mut()
                .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?
                .validate(target)
        }
    }

    fn action(&mut self, action: &Action, ctx: &CallContext) -> ActionReport {
        if self
            .x11_clipboard
            .as_ref()
            .is_some_and(|clipboard| clipboard.target().id == action.target_id())
        {
            if let Err(error) = self.current(ctx) {
                return ActionReport::settled(Err(error));
            }
            return self
                .x11_clipboard
                .as_mut()
                .map(|clipboard| clipboard.action(action, ctx))
                .unwrap_or_else(|| {
                    ActionReport::settled(Err(Failure::Rejected(RejectReason::InvalidTarget)))
                });
        }
        if self.clipboard.contains(action.target_id()) {
            if let Err(error) = self.current(ctx) {
                return ActionReport::settled(Err(error));
            }
            return self.clipboard.clipboard_action(&self.portal, action, ctx);
        }
        if self.atspi.contains(action.target_id()) {
            if let Err(error) = self.current(ctx) {
                return ActionReport::settled(Err(error));
            }
            return self.atspi.action(&self.portal.runtime, action, ctx);
        }
        if self.remote.contains(action.target_id()) {
            if let Err(error) = self.current(ctx) {
                return ActionReport::settled(Err(error));
            }
            return self.remote.action(&self.portal, action, ctx);
        }
        if action.capability() == Capability::DesktopInput && !self.wayland {
            if let Err(error) = self.current(ctx) {
                return ActionReport::settled(Err(error));
            }
            return match self.x11(ctx) {
                Ok(x11) => x11.input_action(action, ctx),
                Err(error) => ActionReport::settled(Err(error)),
            };
        }
        if let Action::Capture { target_id } = action {
            if self.screencast.contains(target_id) {
                if let Err(error) = self.current(ctx) {
                    return ActionReport::settled(Err(error));
                }
                return self.screencast.capture(&self.portal, target_id, ctx);
            }
        }
        let result = self.current(ctx).and_then(|()| match action {
            Action::Capture { target_id } if self.wayland => self
                .snapshots
                .remove(target_id)
                .map(|snapshot| snapshot.payload)
                .ok_or(Failure::Rejected(RejectReason::InvalidTarget)),
            Action::Capture { target_id } => self.x11(ctx)?.capture(target_id, ctx),
            _ => Err(Failure::Rejected(RejectReason::Unsupported)),
        });
        ActionReport {
            result,
            action_closed: self.portal.settled(),
            inputs_released: self.x11.as_ref().is_none_or(X11::settled),
        }
    }

    fn close(&mut self, ctx: &CallContext) -> ClosureProof {
        self.stopped = true;
        let confirmation_closed = self.confirmation.close(&self.portal.runtime);
        let atspi_closed = self.atspi.close(&self.portal.runtime, ctx);
        // Leave most of the stop deadline to release any pre-existing sessions and inputs.
        let response_wait = ctx
            .remaining()
            .saturating_sub(std::time::Duration::from_secs(2))
            .min(std::time::Duration::from_millis(1_500));
        self.portal.close_requests(Some(response_wait));
        let remote_closed = self.remote.close(&self.portal, ctx);
        let clipboard_closed = self.clipboard.close(&self.portal, ctx);
        let streams_closed = self.screencast.close(&self.portal);
        let portal_closed =
            streams_closed && remote_closed && clipboard_closed && self.portal.close();
        let x11_closed = self.x11.as_mut().is_none_or(X11::close);
        let x11_clipboard_closed = self
            .x11_clipboard
            .as_mut()
            .is_none_or(|clipboard| clipboard.close(ctx));
        if x11_clipboard_closed {
            self.x11_clipboard = None;
        }
        if x11_closed {
            self.x11 = None;
        }
        if portal_closed && x11_closed {
            self.snapshots.clear();
        }
        ClosureProof {
            resources_closed: portal_closed
                && x11_closed
                && x11_clipboard_closed
                && confirmation_closed
                && atspi_closed,
            inputs_released: x11_closed && remote_closed,
        }
    }

    fn finish_pending_selection(&mut self, ctx: &CallContext) -> Option<ClosureProof> {
        if !self.wayland {
            return None;
        }
        let creation = self.clipboard.pending_creation()?;
        if !self.portal.await_pending_creation(creation, ctx) {
            return None;
        }
        Some(self.close(ctx))
    }
}
