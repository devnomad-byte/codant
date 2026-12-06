mod accessibility;
mod accessibility_element;
mod capture;
mod clipboard;
mod clipboard_image;
mod input;
mod input_desktop;
mod input_plan;
mod png;
mod region_capture;
mod region_selection;
mod target_identity;
mod targets;
mod ui;

use crate::{
    backend::{Backend, CallContext},
    protocol::*,
};
use ::windows::Win32::{
    System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize},
    UI::HiDpi::{
        DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        SetThreadDpiAwarenessContext,
    },
};
use accessibility::Accessibility;
use capture::Capture;
use clipboard::Clipboard;
use input::Input;
use region_capture::RegionCapture;
use std::{marker::PhantomData, rc::Rc};
use target_identity::Identity;
use targets::Catalog;
use ui::Ui;

fn unavailable() -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}
fn unclosed() -> Failure {
    Failure::Unknown(UnknownReason::ReleaseUnconfirmed)
}
enum Work {
    Capture(Capture),
    Region(RegionCapture),
}
impl Work {
    fn close(&mut self) -> bool {
        match self {
            Self::Capture(work) => work.close(),
            Self::Region(work) => work.close(),
        }
    }
}

/// Construct on, and keep on, the helper's original OS thread. No sandbox/account mutation.
pub struct WindowsBackend {
    catalog: Catalog,
    ui: Option<Ui>,
    pending: Option<Work>,
    accessibility: Accessibility,
    clipboard: Clipboard,
    input: Input,
    original_dpi: DPI_AWARENESS_CONTEXT,
    initialized: bool,
    stopping: bool,
    thread: PhantomData<Rc<()>>,
}
impl WindowsBackend {
    pub fn new() -> Result<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| unavailable())?;
        let mut owner = Self {
            catalog: Catalog::new(),
            ui: None,
            pending: None,
            accessibility: Accessibility::default(),
            clipboard: Clipboard::default(),
            input: Input::default(),
            original_dpi: DPI_AWARENESS_CONTEXT::default(),
            initialized: true,
            stopping: false,
            thread: PhantomData,
        };
        owner.original_dpi =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        if owner.original_dpi.0.is_null() {
            return Err(unavailable());
        }
        owner.ui = Some(Ui::new()?);
        Ok(owner)
    }
    fn current(&self, ctx: &CallContext) -> Result<()> {
        ctx.check()?;
        if self.stopping
            || self.pending.is_some()
            || !self.input.released()
            || self.clipboard.pending()
            || self.ui.as_ref().is_some_and(Ui::is_pending)
        {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        Ok(())
    }
    fn release(&mut self) -> bool {
        self.stopping = true;
        let mut closed = true;
        if !self.input.close() {
            closed = false;
        }
        if !self.clipboard.close() {
            closed = false;
        }
        self.accessibility.close();
        if let Some(work) = &mut self.pending {
            if work.close() {
                self.pending = None;
            } else {
                closed = false;
            }
        }
        if let Some(ui) = &mut self.ui {
            if ui.close() {
                self.ui = None;
            } else {
                closed = false;
            }
        }
        if self.pending.is_none() && self.input.released() && !self.catalog.close() {
            closed = false;
        }
        if closed && self.initialized {
            unsafe {
                if !self.original_dpi.0.is_null() {
                    if SetThreadDpiAwarenessContext(self.original_dpi).0.is_null() {
                        return false;
                    }
                    self.original_dpi = DPI_AWARENESS_CONTEXT::default();
                }
                RoUninitialize();
            }
            self.initialized = false;
        }
        closed
    }
}
impl Backend for WindowsBackend {
    fn targets(&mut self, kind: TargetKind, ctx: &CallContext) -> Result<TargetList> {
        self.current(ctx)?;
        self.catalog.list(kind, ctx)
    }
    fn select(
        &mut self,
        kind: TargetKind,
        purpose: Purpose,
        target_id: Option<&str>,
        ctx: &CallContext,
    ) -> Result<Target> {
        self.current(ctx)?;
        if purpose == Purpose::Attachment
            && !matches!(
                kind,
                TargetKind::Window | TargetKind::Region | TargetKind::Display
            )
        {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        self.catalog.select(
            kind,
            purpose,
            target_id,
            self.ui.as_mut().ok_or_else(unclosed)?,
            ctx,
        )
    }
    fn confirm(
        &mut self,
        request: &GrantRequest,
        targets: &[Target],
        ctx: &CallContext,
    ) -> Result<bool> {
        self.current(ctx)?;
        let mut text = format!(
            "仅当前连接；最长 {} 秒；{}。\r\n取消不会授权。\r\n\r\n",
            request.duration_seconds(),
            match request {
                GrantRequest::Turn { .. } => "本次任务结束即撤销",
                GrantRequest::Session { .. } => "当前会话内有效",
            }
        );
        for permission in request.permissions() {
            let target = targets
                .iter()
                .find(|t| t.id == permission.target_id)
                .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?;
            self.validate(target)?;
            let capability = match permission.capability {
                Capability::Observe => "观察（截图/可访问性内容）",
                Capability::WindowAction => "目标应用定向操作",
                Capability::DesktopInput => "整个当前交互桌面的键盘/鼠标输入（不是窗口隔离）",
                Capability::ClipboardRead => "读取整个宿主剪贴板",
                Capability::ClipboardWrite => "覆盖整个宿主剪贴板",
            };
            text.push_str(&format!("{}\r\n目标：{}\r\n\r\n", capability, target.label));
        }
        let approved = self.ui.as_mut().ok_or_else(unclosed)?.confirm(&text, ctx)?;
        ctx.check()?;
        for target in targets {
            self.validate(target)?;
        }
        Ok(approved)
    }
    fn validate(&mut self, target: &Target) -> Result<()> {
        if self.stopping {
            return Err(Failure::Rejected(RejectReason::Expired));
        }
        let entry = self.catalog.get(&target.id)?;
        if entry.target != *target {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        }
        entry.validate()
    }
    fn action(&mut self, action: &Action, ctx: &CallContext) -> ActionReport {
        if let Err(error) = self.current(ctx) {
            return ActionReport {
                result: Err(error),
                action_closed: self.pending.is_none()
                    && !self.clipboard.pending()
                    && self.ui.as_ref().is_none_or(|ui| !ui.is_pending()),
                inputs_released: self.input.released(),
            };
        }
        let result = (|| {
            let entry = self.catalog.get(action.target_id())?;
            entry.validate()?;
            if !action.supports(entry.target.kind) {
                return Err(Failure::Rejected(RejectReason::InvalidTarget));
            }
            match action {
                Action::Capture { .. } => {
                    let result = match &entry.identity {
                        Identity::Region { rect, .. } => {
                            self.pending = Some(Work::Region(RegionCapture::default()));
                            match self.pending.as_mut() {
                                Some(Work::Region(work)) => work.run(*rect, ctx),
                                _ => Err(unclosed()),
                            }
                        }
                        _ => {
                            let item = entry.item.as_ref().ok_or_else(unavailable)?;
                            self.pending = Some(Work::Capture(Capture::default()));
                            match self.pending.as_mut() {
                                Some(Work::Capture(work)) => work.run(item, ctx),
                                _ => Err(unclosed()),
                            }
                        }
                    };
                    entry.validate()?;
                    ctx.check()?;
                    result
                }
                Action::Inspect { .. } => self.accessibility.inspect(entry, ctx),
                Action::Invoke { .. }
                | Action::SetValue { .. }
                | Action::Select { .. }
                | Action::Toggle { .. }
                | Action::Expand { .. }
                | Action::ScrollElement { .. } => self.accessibility.action(action, entry, ctx),
                Action::Click { .. }
                | Action::Drag { .. }
                | Action::Scroll { .. }
                | Action::Type { .. }
                | Action::Key { .. } => self.input.run(action, entry, ctx),
                Action::ClipboardRead { format, .. } => {
                    let result = self.clipboard.read(*format, entry, ctx);
                    entry.validate()?;
                    ctx.check()?;
                    result
                }
                Action::ClipboardWrite { text, .. } => self.clipboard.write(text, entry, ctx),
            }
        })();
        let inputs_released = self.input.release();
        let closed = self.pending.as_mut().is_none_or(Work::close) && self.clipboard.finish();
        if closed {
            self.pending = None;
        }
        ActionReport {
            // Keep actual API/queue acceptance even when separate cleanup proof is unknown.
            result,
            action_closed: closed,
            inputs_released,
        }
    }
    fn close(&mut self, _ctx: &CallContext) -> ClosureProof {
        // Cleanup still runs after cancellation; no new capture/input is admitted here.
        let resources_closed = self.release();
        ClosureProof {
            resources_closed,
            inputs_released: self.input.released(),
        }
    }
}
impl Drop for WindowsBackend {
    fn drop(&mut self) {
        self.release();
    }
}
