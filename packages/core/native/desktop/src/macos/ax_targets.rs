//! AX identities are selected independently of opaque ScreenCaptureKit capture filters.
use super::ax_values as ax;
use crate::backend::{CallContext, new_id};
use crate::protocol::*;
use objc2::{MainThreadMarker, Message, rc::Retained};
use objc2_app_kit::{NSRunningApplication, NSWorkspace};
use objc2_application_services::AXUIElement;
use objc2_core_foundation::CFRetained;
use std::collections::BTreeMap;

pub struct AxTarget {
    pub target: Target,
    pub root: CFRetained<AXUIElement>,
    application: Retained<NSRunningApplication>,
    pid: i32,
    launched: f64,
    pub elements: BTreeMap<String, CFRetained<AXUIElement>>,
}
impl AxTarget {
    pub fn validate(&self, ctx: &CallContext) -> Result<()> {
        ctx.check()?;
        ax::trusted()?;
        if self.application.isTerminated() || self.application.processIdentifier() != self.pid {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        let current = NSRunningApplication::runningApplicationWithProcessIdentifier(self.pid)
            .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?;
        if current.isTerminated()
            || current.launchDate().map(|v| v.timeIntervalSince1970()) != Some(self.launched)
            || ax::pid(&self.root)? != self.pid
        {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        let role = ax::string(&self.root, "AXRole", 64, ctx)?;
        let expected = if self.target.kind == TargetKind::Application {
            "AXApplication"
        } else {
            "AXWindow"
        };
        if role.as_deref() != Some(expected) {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        Ok(())
    }
    /// Revalidate the original selected ancestor, not merely a matching PID/title.
    pub fn contains(&self, element: &AXUIElement, ctx: &CallContext) -> Result<()> {
        self.validate(ctx)?;
        let mut current = ax::retained(element);
        for _ in 0..32 {
            if ax::pid(&current)? != self.pid {
                break;
            }
            if ax::same(&current, &self.root) {
                return Ok(());
            }
            let Some(parent) = ax::attribute(&current, "AXParent", ctx)? else {
                break;
            };
            current = parent
                .downcast::<AXUIElement>()
                .map_err(|_| Failure::Rejected(RejectReason::InvalidTarget))?;
        }
        Err(Failure::Rejected(RejectReason::InvalidTarget))
    }
}

#[derive(Default)]
pub struct AxTargets {
    candidates: BTreeMap<String, AxTarget>,
    pub selected: BTreeMap<String, AxTarget>,
}
impl AxTargets {
    pub fn list(&mut self, kind: TargetKind, ctx: &CallContext) -> Result<TargetList> {
        ctx.check()?;
        ax::trusted()?;
        if !matches!(kind, TargetKind::Window | TargetKind::Application) {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        self.candidates.clear();
        let applications = NSWorkspace::sharedWorkspace().runningApplications();
        let mut truncated = applications.count() > 128;
        for application in applications.iter().take(128) {
            ctx.check()?;
            if application.isTerminated() {
                continue;
            }
            let pid = application.processIdentifier();
            let Some(date) = application.launchDate() else {
                continue;
            };
            let launched = date.timeIntervalSince1970();
            if pid <= 0 || !launched.is_finite() {
                continue;
            }
            let application_root = unsafe { AXUIElement::new_application(pid) };
            let roots = if kind == TargetKind::Application {
                vec![application_root]
            } else {
                match ax::children(
                    &application_root,
                    "AXWindows",
                    64 - self.candidates.len(),
                    ctx,
                ) {
                    Ok((windows, omitted)) => {
                        truncated |= omitted != 0;
                        windows
                    }
                    Err(Failure::Rejected(
                        RejectReason::Unsupported | RejectReason::InvalidTarget,
                    )) => continue,
                    Err(error) => return Err(error),
                }
            };
            let app_name = application
                .localizedName()
                .filter(|name| name.length() <= 128)
                .map(|name| name.to_string())
                .unwrap_or_else(|| format!("PID {pid}"));
            for root in roots {
                let title = if kind == TargetKind::Window {
                    ax::string(&root, "AXTitle", 256, ctx)?.unwrap_or_default()
                } else {
                    String::new()
                };
                let label = format!(
                    "{}：{app_name} {title} (PID {pid})",
                    if kind == TargetKind::Application {
                        "应用操作"
                    } else {
                        "窗口操作"
                    }
                );
                let target = Target {
                    id: new_id(),
                    revision: 1,
                    kind,
                    label: label.chars().take(120).collect(),
                };
                self.candidates.insert(
                    target.id.clone(),
                    AxTarget {
                        target,
                        root,
                        application: application.retain(),
                        pid,
                        launched,
                        elements: BTreeMap::new(),
                    },
                );
                if self.candidates.len() == 64 {
                    truncated = true;
                    break;
                }
            }
            if self.candidates.len() == 64 {
                break;
            }
        }
        Ok(TargetList {
            targets: self.candidates.values().map(|v| v.target.clone()).collect(),
            truncated,
        })
    }
    pub fn select(
        &mut self,
        kind: TargetKind,
        target_id: Option<&str>,
        ctx: &CallContext,
        mtm: MainThreadMarker,
    ) -> Result<Target> {
        let id = if let Some(id) = target_id {
            let candidate = self
                .candidates
                .get(id)
                .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?;
            if candidate.target.kind != kind {
                return Err(Failure::Rejected(RejectReason::InvalidTarget));
            }
            if !super::dialog::ask(
                "选择应用操作目标",
                &format!(
                    "{}\n\n这是独立的可访问性对象，不自动关联截图来源；选择本身尚未授予模型权限。",
                    candidate.target.label
                ),
                ctx,
                mtm,
            )? {
                return Err(Failure::Rejected(RejectReason::Cancelled));
            }
            id.to_owned()
        } else {
            let list = self.list(kind, ctx)?;
            let selected = super::dialog::choose(&list.targets, ctx, mtm)?;
            list.targets
                .get(selected)
                .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?
                .id
                .clone()
        };
        ctx.check()?;
        let candidate = self
            .candidates
            .remove(&id)
            .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?;
        candidate.validate(ctx)?;
        let target = candidate.target.clone();
        self.selected.insert(id, candidate);
        Ok(target)
    }
    pub fn clear(&mut self) {
        self.candidates.clear();
        self.selected.clear();
    }
}
