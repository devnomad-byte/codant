mod coordinates;
mod overlay;

use self::coordinates::confirm_coordinates;
use self::overlay::{region_topmost, reset_region};
use super::{
    region_selection::{KeyboardSelection, RegionRect, checked_region},
    unavailable, unclosed,
};
use crate::{
    backend::{CallContext, new_id, pixel_bytes},
    protocol::*,
};
use ::windows::{
    Win32::{
        Foundation::*,
        Graphics::{
            Dwm::{DWMWA_TRANSITIONS_FORCEDISABLED, DwmFlush, DwmSetWindowAttribute},
            Gdi::*,
        },
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::KeyboardAndMouse::{
                GetCapture, GetFocus, GetKeyState, ReleaseCapture, SetCapture, SetFocus, VK_DOWN,
                VK_LEFT, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_UP,
            },
            WindowsAndMessaging::*,
        },
    },
    core::{PCWSTR, w},
};
use std::cell::Cell;

pub fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

#[derive(Clone, Copy)]
enum Mode {
    List,
    Confirm,
    Region,
    Coordinates,
}
struct State {
    mode: Mode,
    list: Cell<HWND>,
    done: Cell<bool>,
    choice: Cell<Option<usize>>,
    start: Cell<POINT>,
    rect: Cell<RECT>,
    bounds: Cell<Option<RegionRect>>,
    keyboard: Cell<Option<KeyboardSelection>>,
    fields: [Cell<HWND>; 4],
    status: Cell<HWND>,
    focus: Cell<HWND>,
    dragging: Cell<bool>,
    region: Cell<bool>,
    failed: Cell<bool>,
    destroyed: Cell<bool>,
    presentation_failed: Cell<bool>,
}
impl State {
    fn new(mode: Mode) -> Self {
        Self {
            mode,
            list: Cell::new(HWND::default()),
            done: Cell::new(false),
            choice: Cell::new(None),
            start: Cell::new(POINT::default()),
            rect: Cell::new(RECT::default()),
            bounds: Cell::new(None),
            keyboard: Cell::new(None),
            fields: std::array::from_fn(|_| Cell::new(HWND::default())),
            status: Cell::new(HWND::default()),
            focus: Cell::new(HWND::default()),
            dragging: Cell::new(false),
            region: Cell::new(false),
            failed: Cell::new(false),
            destroyed: Cell::new(false),
            presentation_failed: Cell::new(false),
        }
    }
}

fn win_rect(rect: RegionRect) -> RECT {
    RECT {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    }
}

fn region_rect(rect: RECT) -> RegionRect {
    RegionRect {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
    }
}

unsafe extern "system" fn procedure(hwnd: HWND, message: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    // This class alone owns userdata; Ui keeps its Box alive through confirmed WM_NCDESTROY.
    unsafe {
        let pointer = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const State;
        if pointer.is_null() {
            return DefWindowProcW(hwnd, message, wp, lp);
        }
        let state = &*pointer;
        match message {
            WM_CLOSE => {
                state.region.set(false);
                state.done.set(true);
                return LRESULT(0);
            }
            WM_NCDESTROY => state.destroyed.set(true),
            WM_COMMAND => {
                match wp.0 & 0xffff {
                    1 => {
                        if matches!(state.mode, Mode::Coordinates) {
                            confirm_coordinates(hwnd, state);
                            return LRESULT(0);
                        }
                        let selected = match state.mode {
                            Mode::Confirm => Some(0),
                            Mode::List => {
                                let index = SendMessageW(
                                    state.list.get(),
                                    LB_GETCURSEL,
                                    WPARAM(0),
                                    LPARAM(0),
                                )
                                .0;
                                if index >= 0 {
                                    Some(index as usize)
                                } else {
                                    None
                                }
                            }
                            Mode::Region | Mode::Coordinates => None,
                        };
                        if selected.is_some() {
                            state.choice.set(selected);
                            state.done.set(true);
                        }
                    }
                    2 => {
                        state.region.set(false);
                        state.done.set(true);
                    }
                    _ => {}
                }
                return LRESULT(0);
            }
            WM_LBUTTONDOWN if matches!(state.mode, Mode::Region) => {
                reset_region(hwnd, state);
                let mut bounds = RECT::default();
                if GetClientRect(hwnd, &mut bounds).is_err() {
                    state.failed.set(true);
                    return LRESULT(0);
                }
                let point = POINT {
                    x: (lp.0 as u16 as i16 as i32).clamp(0, bounds.right),
                    y: ((lp.0 >> 16) as u16 as i16 as i32).clamp(0, bounds.bottom),
                };
                state.start.set(point);
                state.dragging.set(true);
                SetCapture(hwnd);
                if GetCapture() != hwnd {
                    reset_region(hwnd, state);
                }
                return LRESULT(0);
            }
            WM_MOUSEMOVE | WM_LBUTTONUP
                if matches!(state.mode, Mode::Region) && state.dragging.get() =>
            {
                if GetCapture() != hwnd {
                    reset_region(hwnd, state);
                    return LRESULT(0);
                }
                let mut bounds = RECT::default();
                if GetClientRect(hwnd, &mut bounds).is_err() {
                    state.failed.set(true);
                    return LRESULT(0);
                }
                let point = POINT {
                    x: (lp.0 as u16 as i16 as i32).clamp(0, bounds.right),
                    y: ((lp.0 >> 16) as u16 as i16 as i32).clamp(0, bounds.bottom),
                };
                let start = state.start.get();
                state.rect.set(RECT {
                    left: point.x.min(start.x),
                    top: point.y.min(start.y),
                    right: point.x.max(start.x),
                    bottom: point.y.max(start.y),
                });
                let _ = InvalidateRect(hwnd, None, true);
                if message == WM_LBUTTONUP {
                    state.dragging.set(false);
                    if GetCapture() == hwnd && ReleaseCapture().is_err() {
                        state.failed.set(true);
                        return LRESULT(0);
                    }
                    let rect = state.rect.get();
                    if rect.right > rect.left && rect.bottom > rect.top {
                        state.region.set(true);
                        state.done.set(true);
                    } else {
                        state.rect.set(RECT::default());
                        let _ = InvalidateRect(hwnd, None, true);
                    }
                }
                return LRESULT(0);
            }
            WM_CAPTURECHANGED if state.dragging.get() => {
                reset_region(hwnd, state);
                return LRESULT(0);
            }
            WM_KILLFOCUS if matches!(state.mode, Mode::Region) => {
                reset_region(hwnd, state);
                region_topmost(hwnd, state, false);
                return LRESULT(0);
            }
            WM_CANCELMODE if matches!(state.mode, Mode::Region) => {
                reset_region(hwnd, state);
                return LRESULT(0);
            }
            WM_ACTIVATE if matches!(state.mode, Mode::Region) => {
                if (wp.0 & 0xffff) == 0 {
                    reset_region(hwnd, state);
                    region_topmost(hwnd, state, false);
                } else if GetForegroundWindow() == hwnd {
                    region_topmost(hwnd, state, true);
                }
            }
            WM_SETFOCUS if matches!(state.mode, Mode::Region) => {
                if GetForegroundWindow() == hwnd {
                    region_topmost(hwnd, state, true);
                }
            }
            WM_KEYDOWN if matches!(state.mode, Mode::Region) => {
                if GetForegroundWindow() != hwnd || GetFocus() != hwnd || state.dragging.get() {
                    return LRESULT(0);
                }
                let Some(mut keyboard) = state.keyboard.get() else {
                    state.failed.set(true);
                    return LRESULT(0);
                };
                let accelerated = GetKeyState(i32::from(VK_SHIFT.0)) < 0;
                match wp.0 as u16 {
                    key if key == VK_LEFT.0 => keyboard.move_cursor(-1, 0, accelerated),
                    key if key == VK_RIGHT.0 => keyboard.move_cursor(1, 0, accelerated),
                    key if key == VK_UP.0 => keyboard.move_cursor(0, -1, accelerated),
                    key if key == VK_DOWN.0 => keyboard.move_cursor(0, 1, accelerated),
                    key if key == VK_RETURN.0 => {
                        let repeated = (lp.0 as usize & (1usize << 30)) != 0;
                        if let Some(rect) = keyboard.enter(repeated) {
                            state.rect.set(win_rect(rect));
                            state.region.set(true);
                            state.done.set(true);
                        }
                    }
                    _ => return DefWindowProcW(hwnd, message, wp, lp),
                }
                if !state.done.get() {
                    state
                        .rect
                        .set(keyboard.preview().map(win_rect).unwrap_or_default());
                }
                state.keyboard.set(Some(keyboard));
                let _ = InvalidateRect(hwnd, None, true);
                return LRESULT(0);
            }
            WM_PAINT if matches!(state.mode, Mode::Region) => {
                overlay::paint(hwnd, state);
                return LRESULT(0);
            }
            _ => {}
        }
        DefWindowProcW(hwnd, message, wp, lp)
    }
}

/// Only windows made by this helper are destroyed. A failed close retains their userdata.
pub struct Ui {
    class: Vec<u16>,
    instance: HINSTANCE,
    window: HWND,
    state: Option<Box<State>>,
    registered: bool,
}
impl Ui {
    pub fn is_pending(&self) -> bool {
        self.state.is_some()
    }
    pub fn new() -> Result<Self> {
        unsafe {
            let instance = HINSTANCE(GetModuleHandleW(None).map_err(|_| unavailable())?.0);
            let class = wide(&format!("CodantDesktop-{}", new_id()));
            let wc = WNDCLASSW {
                lpfnWndProc: Some(procedure),
                hInstance: instance,
                lpszClassName: PCWSTR(class.as_ptr()),
                hCursor: LoadCursorW(None, IDC_ARROW).map_err(|_| unavailable())?,
                hbrBackground: HBRUSH((COLOR_WINDOW.0 + 1) as usize as *mut _),
                ..Default::default()
            };
            if RegisterClassW(&wc) == 0 {
                return Err(unavailable());
            }
            Ok(Self {
                class,
                instance,
                window: HWND::default(),
                state: None,
                registered: true,
            })
        }
    }
    fn open(&mut self, mode: Mode, title: &str, rect: RECT) -> Result<()> {
        if self.state.is_some() || !self.registered {
            return Err(unclosed());
        }
        let state = Box::new(State::new(mode));
        let pointer = &*state as *const State;
        let title = wide(title);
        let region = matches!(mode, Mode::Region);
        unsafe {
            let hwnd = CreateWindowExW(
                if region {
                    // Keep this user-facing overlay reachable again after Alt+Tab.
                    WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_APPWINDOW
                } else if matches!(mode, Mode::Coordinates) {
                    WS_EX_TOPMOST | WS_EX_APPWINDOW | WS_EX_CONTROLPARENT
                } else {
                    WS_EX_TOPMOST
                },
                PCWSTR(self.class.as_ptr()),
                PCWSTR(title.as_ptr()),
                if region {
                    WS_POPUP
                } else {
                    WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU
                },
                rect.left,
                rect.top,
                rect.right - rect.left,
                rect.bottom - rect.top,
                None,
                None,
                self.instance,
                None,
            )
            .map_err(|_| unavailable())?;
            self.window = hwnd;
            self.state = Some(state);
            SetLastError(WIN32_ERROR(0));
            if SetWindowLongPtrW(hwnd, GWLP_USERDATA, pointer as isize) == 0
                && GetLastError().0 != 0
            {
                return Err(unclosed());
            }
            // The selector must leave no animated surface in the next captured frame.
            let disable_transitions = BOOL(1);
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                &disable_transitions as *const BOOL as *const _,
                std::mem::size_of::<BOOL>() as u32,
            )
            .map_err(|_| unavailable())?;
            if region {
                SetLayeredWindowAttributes(hwnd, COLORREF(0), 144, LWA_ALPHA)
                    .map_err(|_| unavailable())?;
            }
        }
        Ok(())
    }
    fn child(
        &self,
        class: PCWSTR,
        text: &str,
        style: WINDOW_STYLE,
        rect: RECT,
        id: usize,
    ) -> Result<HWND> {
        let text = wide(text);
        unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                class,
                PCWSTR(text.as_ptr()),
                WS_CHILD | WS_VISIBLE | style,
                rect.left,
                rect.top,
                rect.right - rect.left,
                rect.bottom - rect.top,
                self.window,
                HMENU(id as *mut _),
                self.instance,
                None,
            )
            .map_err(|_| unavailable())
        }
    }
    fn wait(&self, ctx: &CallContext) -> Result<()> {
        unsafe {
            // Keep the helper console hidden without inheriting STARTUPINFO's
            // SW_HIDE for this explicit user-facing selection/confirmation UI.
            SetWindowPos(
                self.window,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
            )
            .map_err(|_| unavailable())?;
            if !IsWindowVisible(self.window).as_bool() {
                return Err(unavailable());
            }
            let _ = SetForegroundWindow(self.window);
            if GetForegroundWindow() == self.window {
                let state = self.state.as_ref().ok_or_else(unclosed)?;
                let focus = state.focus.get();
                let _ = SetFocus(if focus.is_invalid() {
                    self.window
                } else {
                    focus
                });
            } else if let Some(state) = self.state.as_ref() {
                if matches!(state.mode, Mode::Region) {
                    reset_region(self.window, state);
                    region_topmost(self.window, state, false);
                }
            }
        }
        loop {
            ctx.check()?;
            let state = self.state.as_ref().ok_or_else(unclosed)?;
            if state.failed.get() {
                return Err(unclosed());
            }
            if state.done.get() {
                return Ok(());
            }
            unsafe {
                let mut message = MSG::default();
                for _ in 0..256 {
                    if !PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                        break;
                    }
                    if message.message == WM_QUIT
                        || (message.message == WM_KEYDOWN && message.wParam.0 == 27)
                    {
                        state.done.set(true);
                        break;
                    }
                    // Dialog navigation must not consume the two Enter presses or arrow keys.
                    if matches!(state.mode, Mode::Region)
                        && message.hwnd == self.window
                        && message.message == WM_KEYDOWN
                    {
                        let _ = TranslateMessage(&message);
                        DispatchMessageW(&message);
                        if state.done.get() {
                            break;
                        }
                        continue;
                    }
                    if !IsDialogMessageW(self.window, &message).as_bool() {
                        let _ = TranslateMessage(&message);
                        DispatchMessageW(&message);
                    }
                    if state.done.get() {
                        break;
                    }
                }
                MsgWaitForMultipleObjectsEx(None, 20, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
            }
        }
    }
    pub fn choose(
        &mut self,
        title: &str,
        labels: &[String],
        ctx: &CallContext,
    ) -> Result<Option<usize>> {
        ctx.check()?;
        if labels.is_empty() || labels.len() > 64 {
            return Err(unavailable());
        }
        let result = (|| {
            self.open(
                Mode::List,
                title,
                RECT {
                    left: 100,
                    top: 100,
                    right: 820,
                    bottom: 620,
                },
            )?;
            let list = self.child(
                w!("LISTBOX"),
                "",
                WS_BORDER | WS_VSCROLL | WS_TABSTOP | WINDOW_STYLE(LBS_NOTIFY as u32),
                RECT {
                    left: 16,
                    top: 16,
                    right: 684,
                    bottom: 408,
                },
                10,
            )?;
            let state = self.state.as_ref().ok_or_else(unclosed)?;
            state.list.set(list);
            state.focus.set(list);
            for label in labels {
                let label = wide(label);
                let result = unsafe {
                    SendMessageW(
                        list,
                        LB_ADDSTRING,
                        WPARAM(0),
                        LPARAM(label.as_ptr() as isize),
                    )
                    .0
                };
                if result < 0 {
                    return Err(unavailable());
                }
            }
            self.buttons("选择此目标")?;
            self.wait(ctx)?;
            Ok(self
                .state
                .as_ref()
                .and_then(|state| state.choice.get())
                .filter(|index| *index < labels.len()))
        })();
        if !self.close_window() {
            return Err(unclosed());
        }
        result
    }
    fn buttons(&self, accept: &str) -> Result<()> {
        self.child(
            w!("BUTTON"),
            accept,
            WS_TABSTOP | WINDOW_STYLE(BS_DEFPUSHBUTTON as u32),
            RECT {
                left: 380,
                top: 428,
                right: 530,
                bottom: 468,
            },
            1,
        )?;
        self.child(
            w!("BUTTON"),
            "取消",
            WS_TABSTOP,
            RECT {
                left: 550,
                top: 428,
                right: 684,
                bottom: 468,
            },
            2,
        )?;
        Ok(())
    }
    pub fn confirm(&mut self, text: &str, ctx: &CallContext) -> Result<bool> {
        ctx.check()?;
        let result = (|| {
            self.open(
                Mode::Confirm,
                "Codant 宿主权限确认",
                RECT {
                    left: 100,
                    top: 100,
                    right: 820,
                    bottom: 620,
                },
            )?;
            self.child(
                w!("EDIT"),
                text,
                WS_BORDER | WS_VSCROLL | WINDOW_STYLE(ES_MULTILINE as u32 | ES_READONLY as u32),
                RECT {
                    left: 16,
                    top: 16,
                    right: 684,
                    bottom: 408,
                },
                10,
            )?;
            self.buttons("明确允许")?;
            self.wait(ctx)?;
            Ok(self
                .state
                .as_ref()
                .is_some_and(|state| state.choice.get() == Some(0)))
        })();
        if !self.close_window() {
            return Err(unclosed());
        }
        result
    }
    pub fn region(&mut self, bounds: RECT, ctx: &CallContext) -> Result<RECT> {
        ctx.check()?;
        let width = bounds
            .right
            .checked_sub(bounds.left)
            .filter(|value| *value > 0);
        let height = bounds
            .bottom
            .checked_sub(bounds.top)
            .filter(|value| *value > 0);
        let (Some(width), Some(height)) = (width, height) else {
            return Err(unavailable());
        };
        if width > i16::MAX as i32 || height > i16::MAX as i32 {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        let labels = vec![
            "鼠标拖动或键盘框选（方向键，两次 Enter）".to_string(),
            "输入区域左上角坐标和宽高（物理像素）".to_string(),
        ];
        match self.choose("Codant — 选择区域截图方式", &labels, ctx)? {
            Some(0) => self.region_frame(bounds, width, height, ctx),
            Some(1) => self.region_coordinates(bounds, ctx),
            _ => Err(Failure::Rejected(RejectReason::Cancelled)),
        }
    }

    fn region_frame(
        &mut self,
        bounds: RECT,
        width: i32,
        height: i32,
        ctx: &CallContext,
    ) -> Result<RECT> {
        let result = (|| {
            self.open(Mode::Region, "Codant 选择区域", bounds)?;
            let state = self.state.as_ref().ok_or_else(unclosed)?;
            state.bounds.set(Some(region_rect(bounds)));
            state.keyboard.set(KeyboardSelection::new(width, height));
            self.wait(ctx)?;
            let state = self.state.as_ref().ok_or_else(unclosed)?;
            if !state.region.get() {
                return Err(Failure::Rejected(RejectReason::Cancelled));
            }
            let rect = state.rect.get();
            let left = bounds.left.checked_add(rect.left).ok_or_else(unavailable)?;
            let top = bounds.top.checked_add(rect.top).ok_or_else(unavailable)?;
            let width = rect.right.checked_sub(rect.left).ok_or_else(unavailable)?;
            let height = rect.bottom.checked_sub(rect.top).ok_or_else(unavailable)?;
            checked_region(region_rect(bounds), left, top, width, height)
                .map(win_rect)
                .ok_or_else(unavailable)
        })();
        if !self.close_window() {
            return Err(unclosed());
        }
        result
    }

    pub fn close_window(&mut self) -> bool {
        let Some(state) = self.state.as_ref() else {
            return true;
        };
        if state.presentation_failed.get() {
            return false;
        }
        unsafe {
            if !state.destroyed.get() {
                if GetCapture() == self.window && ReleaseCapture().is_err() {
                    return false;
                }
                if DestroyWindow(self.window).is_err() {
                    return false;
                }
                // The userdata installation itself can fail before WM_NCDESTROY is routed.
                state.destroyed.set(true);
            }
            // Wait only for this process's queued presentation; preserve the first failure.
            if DwmFlush().is_err() {
                state.presentation_failed.set(true);
                return false;
            }
        }
        self.window = HWND::default();
        self.state = None;
        true
    }
    pub fn close(&mut self) -> bool {
        if !self.close_window() {
            return false;
        }
        if self.registered {
            if unsafe { UnregisterClassW(PCWSTR(self.class.as_ptr()), self.instance) }.is_err() {
                return false;
            }
            self.registered = false;
        }
        true
    }
}
impl Drop for Ui {
    fn drop(&mut self) {
        if !self.close() {
            if let Some(state) = self.state.take() {
                Box::leak(state);
            }
        }
    }
}
