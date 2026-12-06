//! Main-thread macOS backend. System-selected filters never become ambient screen permission.
mod ax_actions;
mod ax_targets;
mod ax_values;
mod capture;
mod clipboard;
mod dialog;
mod input;
mod input_events;
mod keyboard;
mod picker;
mod pump;
mod region;

use crate::backend::{Backend, CallContext, new_id};
use crate::protocol::*;
use objc2::{MainThreadMarker, Message, rc::Retained};
use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
use objc2_core_foundation::CGRect;
use objc2_screen_capture_kit::SCContentFilter;
use std::collections::BTreeMap;

struct Selection {
    target: Target,
    filter: Retained<SCContentFilter>,
    rect: CGRect,
    scale: f32,
    crop: Option<CGRect>,
}

pub struct MacBackend {
    mtm: MainThreadMarker,
    selections: BTreeMap<String, Selection>,
    ax: ax_targets::AxTargets,
    globals: BTreeMap<String, Target>,
    input: Option<input::InputOwner>,
    pickers: Vec<picker::Picker>,
    capture: Option<capture::Capture>,
    closing: bool,
}

impl MacBackend {
    pub fn new() -> Result<Self> {
        if !objc2::available!(macos = 14.0) {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        let mtm = MainThreadMarker::new().ok_or(Failure::Rejected(RejectReason::Unavailable))?;
        let app = NSApplication::sharedApplication(mtm);
        app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
        app.finishLaunching();
        Ok(Self {
            mtm,
            selections: BTreeMap::new(),
            ax: ax_targets::AxTargets::default(),
            globals: BTreeMap::new(),
            input: None,
            pickers: Vec::new(),
            capture: None,
            closing: false,
        })
    }
    fn available(&self, ctx: &CallContext) -> Result<()> {
        ctx.check()?;
        if self.closing
            || self.capture.is_some()
            || self.input.as_ref().is_some_and(input::InputOwner::pending)
        {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        Ok(())
    }
    fn screenshot(
        &mut self,
        filter: &SCContentFilter,
        crop: Option<CGRect>,
        preview: bool,
        ctx: &CallContext,
    ) -> ActionReport {
        if let Err(error) = self.available(ctx) {
            return ActionReport::settled(Err(error));
        }
        let capture = if preview {
            capture::Capture::preview(filter, ctx)
        } else {
            capture::Capture::begin(filter, crop, ctx)
        };
        let capture = match capture {
            Ok(capture) => capture,
            Err(error) => return ActionReport::settled(Err(error)),
        };
        self.capture = Some(capture);
        let pending = self
            .capture
            .as_ref()
            .expect("original capture just installed");
        let result = pending.wait(ctx, self.mtm);
        let action_closed = pending.complete();
        if action_closed {
            self.capture.take();
        }
        ActionReport {
            result,
            action_closed,
            inputs_released: true,
        }
    }
}

impl Backend for MacBackend {
    fn targets(&mut self, kind: TargetKind, ctx: &CallContext) -> Result<TargetList> {
        self.available(ctx)?;
        if matches!(kind, TargetKind::Window | TargetKind::Application) {
            return self.ax.list(kind, ctx);
        }
        if matches!(kind, TargetKind::Desktop | TargetKind::Clipboard) {
            return Ok(TargetList {
                targets: self
                    .globals
                    .values()
                    .filter(|target| target.kind == kind)
                    .cloned()
                    .collect(),
                truncated: false,
            });
        }
        // Before selection, the system picker owns enumeration; no broad SCShareableContent query.
        Ok(TargetList {
            targets: self
                .selections
                .values()
                .filter(|item| item.target.kind == kind)
                .map(|item| item.target.clone())
                .collect(),
            truncated: false,
        })
    }
    fn select(
        &mut self,
        kind: TargetKind,
        purpose: Purpose,
        target_id: Option<&str>,
        ctx: &CallContext,
    ) -> Result<Target> {
        self.available(ctx)?;
        if matches!(kind, TargetKind::Desktop | TargetKind::Clipboard) {
            if purpose != Purpose::ModelAccess {
                return Err(Failure::Rejected(RejectReason::Unsupported));
            }
            if let Some(id) = target_id {
                if !self
                    .globals
                    .get(id)
                    .is_some_and(|target| target.kind == kind)
                {
                    return Err(Failure::Rejected(RejectReason::InvalidTarget));
                }
            }
            let (label, description) = if kind == TargetKind::Desktop {
                (
                    "整个当前桌面输入",
                    "选择整个桌面作为输入目标。之后仍须单独授权：鼠标和键盘会作用于当前桌面及焦点应用，不局限于任何截图或窗口。",
                )
            } else {
                (
                    "系统通用剪贴板",
                    "选择系统通用剪贴板。读取和覆盖写入分别授权；选择本身不会读取、覆盖或发送剪贴板内容。",
                )
            };
            if !dialog::ask("确认操作目标", description, ctx, self.mtm)? {
                return Err(Failure::Rejected(RejectReason::Cancelled));
            }
            ctx.check()?;
            if let Some(target) = self.globals.values().find(|target| target.kind == kind) {
                return Ok(target.clone());
            }
            let target = Target {
                id: new_id(),
                revision: 1,
                kind,
                label: label.into(),
            };
            self.globals.insert(target.id.clone(), target.clone());
            return Ok(target);
        }
        if purpose == Purpose::ModelAccess
            && (kind == TargetKind::Application
                || kind == TargetKind::Window && target_id.is_some())
        {
            return self.ax.select(kind, target_id, ctx, self.mtm);
        }
        if target_id.is_some() {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        if self.pickers.len() >= 5 {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        if purpose == Purpose::Attachment
            && !matches!(
                kind,
                TargetKind::Window | TargetKind::Display | TargetKind::Region
            )
        {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        let mut picker = picker::Picker::begin(kind, self.mtm)?;
        let result = picker.wait(ctx, self.mtm);
        // Retain the actual picker even on failure; close must detach its original observer.
        self.pickers.push(picker);
        let filter = result?;
        let rect = unsafe { filter.contentRect() };
        let scale = unsafe { filter.pointPixelScale() };
        if !rect.size.width.is_finite()
            || !rect.size.height.is_finite()
            || rect.size.width <= 0.0
            || rect.size.height <= 0.0
            || !scale.is_finite()
            || scale <= 0.0
        {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        let crop = if kind == TargetKind::Region {
            if !dialog::region_preview(ctx, self.mtm)? {
                return Err(Failure::Rejected(RejectReason::Cancelled));
            }
            let report = self.screenshot(&filter, None, true, ctx);
            let preview = report.result?;
            if !report.action_closed {
                return Err(Failure::Unknown(UnknownReason::ReleaseUnconfirmed));
            }
            Some(region::choose(preview, rect, ctx, self.mtm)?)
        } else {
            None
        };
        ctx.check()?;
        let label = match kind {
            TargetKind::Window => "系统选择的窗口",
            TargetKind::Region => "已选显示器中的明确区域",
            TargetKind::Display => "系统选择的整个显示器",
            _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
        };
        let target = Target {
            id: new_id(),
            revision: 1,
            kind,
            label: label.into(),
        };
        self.selections.insert(
            target.id.clone(),
            Selection {
                target: target.clone(),
                filter,
                rect,
                scale,
                crop,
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
        self.available(ctx)?;
        for permission in request.permissions() {
            let ax_target = self.ax.selected.contains_key(&permission.target_id);
            let capture_target = self.selections.contains_key(&permission.target_id);
            let global = self.globals.get(&permission.target_id);
            let allowed = match permission.capability {
                Capability::Observe => ax_target || capture_target,
                Capability::WindowAction => ax_target,
                Capability::DesktopInput => global.is_some_and(|t| t.kind == TargetKind::Desktop),
                Capability::ClipboardRead | Capability::ClipboardWrite => {
                    global.is_some_and(|t| t.kind == TargetKind::Clipboard)
                }
            };
            if !allowed {
                return Err(Failure::Rejected(RejectReason::Unsupported));
            }
        }
        for target in targets {
            self.validate(target)?;
        }
        if !dialog::confirm(request, targets, ctx, self.mtm)? {
            return Ok(false);
        }
        if request
            .permissions()
            .iter()
            .any(|p| p.capability == Capability::DesktopInput)
            && self.input.is_none()
        {
            // Only after actual user confirmation may the standard OS permission prompt appear.
            if !objc2_core_graphics::CGPreflightPostEventAccess()
                && !objc2_core_graphics::CGRequestPostEventAccess()
            {
                return Err(Failure::Rejected(RejectReason::Denied));
            }
            ctx.check()?;
            self.input = Some(input::InputOwner::new()?);
        }
        ctx.check()?;
        Ok(true)
    }
    fn validate(&mut self, target: &Target) -> Result<()> {
        if self.closing {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        if let Some(original) = self.globals.get(&target.id) {
            return if original == target {
                Ok(())
            } else {
                Err(Failure::Rejected(RejectReason::InvalidTarget))
            };
        }
        if let Some(ax) = self.ax.selected.get(&target.id) {
            if ax.target != *target {
                return Err(Failure::Rejected(RejectReason::InvalidTarget));
            }
            return ax.validate(&CallContext::new(
                std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
                std::time::Duration::from_secs(1),
            ));
        }
        let original = self
            .selections
            .get(&target.id)
            .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?;
        let rect = unsafe { original.filter.contentRect() };
        let scale = unsafe { original.filter.pointPixelScale() };
        if original.target != *target || rect != original.rect || scale != original.scale {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        Ok(())
    }
    fn action(&mut self, action: &Action, ctx: &CallContext) -> ActionReport {
        if let Err(error) = self.available(ctx) {
            return ActionReport::settled(Err(error));
        }
        if let Some(target) = self.globals.get(action.target_id()) {
            return match target.kind {
                TargetKind::Desktop => self.input.as_mut().map_or_else(
                    || ActionReport::settled(Err(Failure::Rejected(RejectReason::Denied))),
                    |owner| owner.action(action, ctx, self.mtm),
                ),
                TargetKind::Clipboard => clipboard::action(action, ctx),
                _ => ActionReport::settled(Err(Failure::Rejected(RejectReason::InvalidTarget))),
            };
        }
        if let Some(target) = self.ax.selected.get_mut(action.target_id()) {
            return ax_actions::action(target, action, ctx);
        }
        let Action::Capture { target_id } = action else {
            return ActionReport::settled(Err(Failure::Rejected(RejectReason::Unsupported)));
        };
        let Some(selection) = self.selections.get(target_id) else {
            return ActionReport::settled(Err(Failure::Rejected(RejectReason::InvalidTarget)));
        };
        let target = selection.target.clone();
        let filter = selection.filter.retain();
        let crop = selection.crop;
        if let Err(error) = self.validate(&target) {
            return ActionReport::settled(Err(error));
        }
        self.screenshot(&filter, crop, false, ctx)
    }
    fn close(&mut self, ctx: &CallContext) -> ClosureProof {
        self.closing = true;
        let mut resources_closed = true;
        let inputs_released = self.input.as_mut().is_none_or(|input| input.release(ctx));
        resources_closed &= inputs_released;
        if let Some(capture) = &self.capture {
            if capture.close(ctx, self.mtm) {
                self.capture.take();
            } else {
                resources_closed = false;
            }
        }
        for picker in &mut self.pickers {
            resources_closed &= picker.close(ctx, self.mtm);
        }
        if resources_closed {
            self.selections.clear();
            self.ax.clear();
            self.globals.clear();
            self.input.take();
            self.pickers.clear();
        }
        ClosureProof {
            resources_closed,
            inputs_released,
        }
    }
}
