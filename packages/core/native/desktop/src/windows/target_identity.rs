use super::input_desktop::InputDesktop;
use super::{unavailable, unclosed};
use crate::protocol::*;
use ::windows::{
    Foundation::TypedEventHandler,
    Graphics::Capture::GraphicsCaptureItem,
    Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        System::{Threading::*, WinRT::Graphics::Capture::IGraphicsCaptureItemInterop},
        UI::WindowsAndMessaging::*,
    },
    core::factory,
};
use std::{
    mem::size_of,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
pub fn same_rect(a: RECT, b: RECT) -> bool {
    (a.left, a.top, a.right, a.bottom) == (b.left, b.top, b.right, b.bottom)
}
pub fn desktop_bounds() -> RECT {
    unsafe {
        let x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        RECT {
            left: x,
            top: y,
            right: x + GetSystemMetrics(SM_CXVIRTUALSCREEN),
            bottom: y + GetSystemMetrics(SM_CYVIRTUALSCREEN),
        }
    }
}
pub fn invalid() -> Failure {
    Failure::Rejected(RejectReason::InvalidTarget)
}
pub fn label(text: &str) -> String {
    let mut units = 0;
    text.chars()
        .filter(|c| {
            !c.is_control() && !matches!(*c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take_while(|c| {
            units += c.len_utf16();
            units <= 200
        })
        .collect()
}

pub struct CaptureItem {
    pub item: GraphicsCaptureItem,
    closed: Arc<AtomicBool>,
    registration: Option<::windows::Foundation::EventRegistrationToken>,
}
impl CaptureItem {
    fn new(item: GraphicsCaptureItem) -> Self {
        Self {
            item,
            closed: Arc::new(AtomicBool::new(false)),
            registration: None,
        }
    }
    fn subscribe(&mut self) -> Result<()> {
        let closed = self.closed.clone();
        self.registration = Some(
            self.item
                .Closed(&TypedEventHandler::new(move |_, _| {
                    closed.store(true, Ordering::Release);
                    Ok(())
                }))
                .map_err(|_| unavailable())?,
        );
        Ok(())
    }
    pub fn check(&self) -> Result<()> {
        if self.closed.load(Ordering::Acquire) {
            Err(invalid())
        } else {
            Ok(())
        }
    }
    fn close(&mut self) -> bool {
        if let Some(token) = self.registration {
            if self.item.RemoveClosed(token).is_err() {
                return false;
            }
            self.registration = None;
        }
        true
    }
}

pub enum Identity {
    Window {
        hwnd: HWND,
        pid: u32,
        thread: u32,
        class: Vec<u16>,
        process: HANDLE,
        created: FILETIME,
    },
    Display {
        monitor: HMONITOR,
        info: MONITORINFOEXW,
    },
    Region {
        rect: RECT,
        topology: Vec<(HMONITOR, MONITORINFOEXW)>,
    },
    Global {
        desktop: InputDesktop,
        bounds: RECT,
    },
}
pub struct Entry {
    pub target: Target,
    pub identity: Identity,
    pub item: Option<CaptureItem>,
    pub selected: bool,
}
impl Entry {
    pub fn validate(&self) -> Result<()> {
        unsafe {
            match &self.identity {
                Identity::Window {
                    hwnd,
                    pid,
                    thread,
                    class,
                    process,
                    created,
                } => {
                    let mut current_pid = 0;
                    let mut current_class = [0u16; 256];
                    let mut now = FILETIME::default();
                    let mut exit = now;
                    let mut kernel = now;
                    let mut user = now;
                    if !IsWindow(*hwnd).as_bool()
                        || GetWindowThreadProcessId(*hwnd, Some(&mut current_pid)) != *thread
                        || current_pid != *pid
                        || WaitForSingleObject(*process, 0) != WAIT_TIMEOUT
                    {
                        return Err(invalid());
                    }
                    let count = GetClassNameW(*hwnd, &mut current_class);
                    if count <= 0 || current_class[..count as usize] != class[..] {
                        return Err(invalid());
                    }
                    GetProcessTimes(*process, &mut now, &mut exit, &mut kernel, &mut user)
                        .map_err(|_| invalid())?;
                    if (created.dwLowDateTime, created.dwHighDateTime)
                        != (now.dwLowDateTime, now.dwHighDateTime)
                    {
                        return Err(invalid());
                    }
                }
                Identity::Display { monitor, info } => {
                    let now = monitor_info(*monitor)?;
                    if !same_rect(now.monitorInfo.rcMonitor, info.monitorInfo.rcMonitor)
                        || now.szDevice != info.szDevice
                    {
                        return Err(invalid());
                    }
                }
                Identity::Region { topology, .. } => {
                    let now = monitors()?;
                    if now.len() != topology.len()
                        || topology.iter().any(|(handle, info)| {
                            !now.iter().any(|(h, n)| {
                                h == handle
                                    && n.szDevice == info.szDevice
                                    && same_rect(
                                        n.monitorInfo.rcMonitor,
                                        info.monitorInfo.rcMonitor,
                                    )
                            })
                        })
                    {
                        return Err(invalid());
                    }
                }
                Identity::Global { desktop, bounds } => {
                    desktop.validate()?;
                    if !same_rect(*bounds, desktop_bounds()) {
                        return Err(invalid());
                    }
                }
            }
        }
        if let Some(item) = &self.item {
            item.check()?;
        }
        Ok(())
    }
    pub fn activate(&mut self) -> Result<()> {
        self.validate()?;
        self.prepare_capture()?;
        self.selected = true;
        Ok(())
    }
    /// Capture object identity before exposing a list entry; this never starts pixel capture.
    pub fn prepare_capture(&mut self) -> Result<()> {
        if matches!(
            self.identity,
            Identity::Region { .. } | Identity::Global { .. }
        ) {
            return Ok(());
        }
        if self.item.is_none() {
            let factory: IGraphicsCaptureItemInterop =
                factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                    .map_err(|_| unavailable())?;
            let item = unsafe {
                match &self.identity {
                    Identity::Window { hwnd, .. } => {
                        factory.CreateForWindow::<_, GraphicsCaptureItem>(*hwnd)
                    }
                    Identity::Display { monitor, .. } => {
                        factory.CreateForMonitor::<_, GraphicsCaptureItem>(*monitor)
                    }
                    Identity::Region { .. } | Identity::Global { .. } => return Ok(()),
                }
            }
            .map_err(|_| unavailable())?;
            self.item = Some(CaptureItem::new(item));
        }
        let item = self.item.as_mut().ok_or_else(unclosed)?;
        if item.registration.is_none() {
            item.subscribe()?;
        }
        Ok(())
    }
    pub fn close(&mut self) -> bool {
        if let Some(item) = &mut self.item {
            if !item.close() {
                return false;
            }
        }
        self.item = None;
        if let Identity::Global { desktop, .. } = &mut self.identity {
            if !desktop.close() {
                return false;
            }
        }
        if let Identity::Window { process, .. } = &mut self.identity {
            if !process.is_invalid() {
                if unsafe { CloseHandle(*process) }.is_err() {
                    return false;
                }
                *process = HANDLE::default();
            }
        }
        true
    }
}

fn monitor_info(monitor: HMONITOR) -> Result<MONITORINFOEXW> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    // The writable structure advertises its full size; monitor comes from the original OS list.
    if !unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }.as_bool() {
        return Err(invalid());
    }
    Ok(info)
}
unsafe extern "system" fn monitor_callback(
    handle: HMONITOR,
    _: HDC,
    _: *mut RECT,
    data: LPARAM,
) -> BOOL {
    // EnumDisplayMonitors invokes this synchronously while the stack vector is exclusively held.
    let list = unsafe { &mut *(data.0 as *mut Vec<HMONITOR>) };
    if list.len() >= 65 {
        return BOOL(0);
    }
    list.push(handle);
    BOOL(1)
}
pub fn monitors() -> Result<Vec<(HMONITOR, MONITORINFOEXW)>> {
    let mut handles = Vec::<HMONITOR>::new();
    unsafe {
        if !EnumDisplayMonitors(
            None,
            None,
            Some(monitor_callback),
            LPARAM(&mut handles as *mut _ as isize),
        )
        .as_bool()
            || handles.len() > 64
        {
            return Err(unavailable());
        }
        handles
            .into_iter()
            .map(|handle| monitor_info(handle).map(|info| (handle, info)))
            .collect()
    }
}
