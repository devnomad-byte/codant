use super::{
    input_desktop::InputDesktop,
    target_identity::{Entry, Identity, desktop_bounds, invalid, label, monitors},
    ui::Ui,
    unavailable, unclosed,
};
use crate::{
    backend::{CallContext, new_id},
    protocol::*,
};
use ::windows::Win32::{
    Foundation::*, Graphics::Dwm::*, System::Threading::*, UI::WindowsAndMessaging::*,
};
use std::mem::size_of;
struct Windows {
    handles: Vec<HWND>,
    truncated: bool,
}
unsafe extern "system" fn window_callback(hwnd: HWND, data: LPARAM) -> BOOL {
    // EnumWindows is synchronous; its LPARAM points to the live, exclusively borrowed list.
    unsafe {
        let list = &mut *(data.0 as *mut Windows);
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if pid == GetCurrentProcessId() {
            return BOOL(1);
        }
        let mut cloaked: u32 = 0;
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut _ as _,
            size_of::<u32>() as u32,
        )
        .is_ok()
            && cloaked != 0
        {
            return BOOL(1);
        }
        if list.handles.len() == 64 {
            list.truncated = true;
            return BOOL(0);
        }
        list.handles.push(hwnd);
        BOOL(1)
    }
}

/// Captured OS identities and query handles remain in this original bounded owner.
pub struct Catalog {
    entries: Vec<Entry>,
}
impl Catalog {
    pub fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }
    pub fn get(&self, id: &str) -> Result<&Entry> {
        self.entries
            .iter()
            .find(|e| e.target.id == id)
            .ok_or_else(invalid)
    }
    fn prune(&mut self) -> Result<()> {
        self.entries
            .retain_mut(|entry| entry.selected || !entry.close());
        if self.entries.iter().any(|entry| !entry.selected) {
            return Err(unclosed());
        }
        Ok(())
    }
    pub fn list(&mut self, kind: TargetKind, ctx: &CallContext) -> Result<TargetList> {
        ctx.check()?;
        self.prune()?;
        let mut truncated = false;
        match kind {
            TargetKind::Window | TargetKind::Application => {
                let mut windows = Windows {
                    handles: Vec::new(),
                    truncated: false,
                };
                let result = unsafe {
                    EnumWindows(
                        Some(window_callback),
                        LPARAM(&mut windows as *mut _ as isize),
                    )
                };
                if result.is_err() && !windows.truncated {
                    return Err(unavailable());
                }
                truncated = windows.truncated;
                for hwnd in windows.handles {
                    ctx.check()?;
                    if self.entries.len() >= 64 {
                        truncated = true;
                        break;
                    }
                    if self.entries.iter().any(|entry| entry.target.kind == kind && matches!(&entry.identity, Identity::Window { hwnd: h, .. } if *h == hwnd)) { continue; }
                    match self.add_window(hwnd, kind) {
                        Ok(()) => {}
                        Err(Failure::Unknown(reason)) => return Err(Failure::Unknown(reason)),
                        Err(_) => truncated = true,
                    }
                }
            }
            TargetKind::Display => {
                for (monitor, info) in monitors()? {
                    ctx.check()?;
                    if self.entries.len() >= 64 {
                        truncated = true;
                        break;
                    }
                    if self.entries.iter().any(|entry| matches!(&entry.identity, Identity::Display { monitor: old, .. } if *old == monitor)) { continue; }
                    let device = String::from_utf16_lossy(&info.szDevice)
                        .trim_end_matches('\0')
                        .to_owned();
                    let rect = info.monitorInfo.rcMonitor;
                    self.entries.push(Entry {
                        target: Target {
                            id: new_id(),
                            revision: 0,
                            kind,
                            label: format!(
                                "{} ({}×{}, {},{})",
                                label(&device),
                                rect.right - rect.left,
                                rect.bottom - rect.top,
                                rect.left,
                                rect.top
                            ),
                        },
                        identity: Identity::Display { monitor, info },
                        item: None,
                        selected: false,
                    });
                    match self.capture_last() {
                        Ok(()) => {}
                        Err(Failure::Unknown(reason)) => return Err(Failure::Unknown(reason)),
                        Err(_) => truncated = true,
                    }
                }
            }
            TargetKind::Region => {}
            TargetKind::Desktop | TargetKind::Clipboard => {
                if !self.entries.iter().any(|entry| entry.target.kind == kind) {
                    let desktop = InputDesktop::open()?;
                    self.entries.push(Entry {
                        target: Target {
                            id: new_id(),
                            revision: 0,
                            kind,
                            label: if kind == TargetKind::Desktop {
                                "整个当前交互桌面：所有应用的键盘与鼠标输入".into()
                            } else {
                                "整个宿主剪贴板（不是单个应用）".into()
                            },
                        },
                        identity: Identity::Global {
                            desktop,
                            bounds: desktop_bounds(),
                        },
                        item: None,
                        selected: false,
                    });
                    self.entries.last().ok_or_else(unclosed)?.validate()?;
                }
            }
        }
        Ok(TargetList {
            targets: self
                .entries
                .iter()
                .filter(|entry| entry.target.kind == kind)
                .map(|entry| entry.target.clone())
                .collect(),
            truncated,
        })
    }
    fn add_window(&mut self, hwnd: HWND, kind: TargetKind) -> Result<()> {
        unsafe {
            let mut pid = 0;
            let thread = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            let mut class = [0u16; 256];
            let count = GetClassNameW(hwnd, &mut class);
            if pid == 0 || thread == 0 || count <= 0 {
                return Err(invalid());
            }
            let mut title = [0u16; 256];
            let len = GetWindowTextW(hwnd, &mut title).max(0) as usize;
            let title = label(&String::from_utf16_lossy(&title[..len]));
            let process = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                pid,
            )
            .map_err(|_| unavailable())?;
            self.entries.push(Entry {
                target: Target {
                    id: new_id(),
                    revision: 0,
                    kind,
                    label: format!("{} [PID {}]", title, pid),
                },
                identity: Identity::Window {
                    hwnd,
                    pid,
                    thread,
                    class: class[..count as usize].to_vec(),
                    process,
                    created: FILETIME::default(),
                },
                item: None,
                selected: false,
            });
            let entry = self.entries.last_mut().ok_or_else(unclosed)?;
            if let Identity::Window { created, .. } = &mut entry.identity {
                let mut exit = FILETIME::default();
                let mut kernel = exit;
                let mut user = exit;
                if GetProcessTimes(process, created, &mut exit, &mut kernel, &mut user).is_err() {
                    if !entry.close() {
                        return Err(unclosed());
                    }
                    self.entries.pop();
                    return Err(unavailable());
                }
            }
        }
        self.capture_last()
    }
    fn capture_last(&mut self) -> Result<()> {
        let entry = self.entries.last_mut().ok_or_else(unclosed)?;
        if let Err(error) = entry.prepare_capture() {
            if !entry.close() {
                return Err(unclosed());
            }
            self.entries.pop();
            return Err(error);
        }
        Ok(())
    }
    pub fn select(
        &mut self,
        kind: TargetKind,
        purpose: Purpose,
        requested: Option<&str>,
        ui: &mut Ui,
        ctx: &CallContext,
    ) -> Result<Target> {
        if self.entries.iter().filter(|entry| entry.selected).count() >= 5 {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        if kind == TargetKind::Region {
            if requested.is_some() {
                return Err(invalid());
            }
            self.prune()?;
            let topology = monitors()?;
            let rect = ui.region(desktop_bounds(), ctx)?;
            crate::backend::pixel_bytes(
                (rect.right - rect.left) as u32,
                (rect.bottom - rect.top) as u32,
            )?;
            let target = Target {
                id: new_id(),
                revision: 0,
                kind,
                label: format!(
                    "区域 ({},{}) {}×{}",
                    rect.left,
                    rect.top,
                    rect.right - rect.left,
                    rect.bottom - rect.top
                ),
            };
            self.entries.push(Entry {
                target: target.clone(),
                identity: Identity::Region { rect, topology },
                item: None,
                selected: true,
            });
            self.get(&target.id)?.validate()?;
            return Ok(target);
        }
        let choices = if let Some(id) = requested {
            let entry = self.get(id)?;
            if entry.target.kind != kind {
                return Err(invalid());
            }
            vec![entry.target.clone()]
        } else {
            self.list(kind, ctx)?.targets
        };
        let labels = choices
            .iter()
            .map(|item| item.label.clone())
            .collect::<Vec<_>>();
        let title = if purpose == Purpose::Attachment {
            "Codant — 选择一次截图附件目标"
        } else {
            "Codant — 选择模型访问目标（尚未授权）"
        };
        let index = ui
            .choose(title, &labels, ctx)?
            .ok_or(Failure::Rejected(RejectReason::Cancelled))?;
        ctx.check()?;
        let entry = self
            .entries
            .iter_mut()
            .find(|entry| entry.target.id == choices[index].id)
            .ok_or_else(invalid)?;
        if entry.selected {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        entry.activate()?;
        Ok(entry.target.clone())
    }
    pub fn close(&mut self) -> bool {
        self.entries.retain_mut(|entry| !entry.close());
        self.entries.is_empty()
    }
}
impl Drop for Catalog {
    fn drop(&mut self) {
        self.close();
    }
}
