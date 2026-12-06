//! Coordinate entry stays inside the same original Ui/window owner.
use super::{
    Mode, State, Ui, checked_region, pixel_bytes, region_rect, unavailable, unclosed, win_rect,
};
use crate::{backend::CallContext, protocol::*};
use ::windows::{
    Win32::{
        Foundation::{HWND, RECT},
        UI::{Input::KeyboardAndMouse::SetFocus, WindowsAndMessaging::*},
    },
    core::w,
};

unsafe fn coordinate_error(hwnd: HWND, state: &State) {
    let status = state.status.get();
    unsafe {
        if status.is_invalid()
            || SetWindowTextW(
                status,
                w!("输入无效：请填写整数坐标和正宽高，并确保区域在虚拟桌面与图片预算内。"),
            )
            .is_err()
        {
            state.failed.set(true);
            return;
        }
        // Do not steal focus from another application; the user can return with Alt+Tab.
        if GetForegroundWindow() == hwnd {
            let _ = SetFocus(status);
        }
    }
}

pub(super) unsafe fn confirm_coordinates(hwnd: HWND, state: &State) {
    let mut values = [0i32; 4];
    for (index, field) in state.fields.iter().enumerate() {
        let target = field.get();
        if target.is_invalid() {
            state.failed.set(true);
            return;
        }
        let len = unsafe { GetWindowTextLengthW(target) };
        if len <= 0 || len > 24 {
            unsafe { coordinate_error(hwnd, state) };
            return;
        }
        let mut text = [0u16; 25];
        let count = unsafe { GetWindowTextW(target, &mut text) };
        if count != len {
            unsafe { coordinate_error(hwnd, state) };
            return;
        }
        let parsed = String::from_utf16(&text[..count as usize])
            .ok()
            .and_then(|text| text.trim().parse::<i32>().ok());
        let Some(value) = parsed else {
            unsafe { coordinate_error(hwnd, state) };
            return;
        };
        values[index] = value;
    }
    let Some(bounds) = state.bounds.get() else {
        state.failed.set(true);
        return;
    };
    let Some(rect) = checked_region(bounds, values[0], values[1], values[2], values[3]) else {
        unsafe { coordinate_error(hwnd, state) };
        return;
    };
    if pixel_bytes(values[2] as u32, values[3] as u32).is_err() {
        unsafe { coordinate_error(hwnd, state) };
        return;
    }
    state.rect.set(win_rect(rect));
    state.region.set(true);
    state.done.set(true);
}

impl Ui {
    pub(super) fn region_coordinates(&mut self, bounds: RECT, ctx: &CallContext) -> Result<RECT> {
        let result = (|| {
            self.open(
                Mode::Coordinates,
                "Codant — 输入截图区域坐标",
                RECT {
                    left: 100,
                    top: 100,
                    right: 820,
                    bottom: 620,
                },
            )?;
            let state = self.state.as_ref().ok_or_else(unclosed)?;
            state.bounds.set(Some(region_rect(bounds)));
            self.child(
                w!("STATIC"),
                &format!("单位为虚拟桌面的物理像素。X: {} 至 {}（右边界不含），Y: {} 至 {}（下边界不含）。请填写四项。", bounds.left, bounds.right, bounds.top, bounds.bottom),
                WINDOW_STYLE(0),
                RECT { left: 16, top: 16, right: 684, bottom: 76 },
                20,
            )?;
            for (index, label) in [
                "左上角坐标 X (&X)：",
                "左上角坐标 Y (&Y)：",
                "区域宽度 (&W)：",
                "区域高度 (&H)：",
            ]
            .into_iter()
            .enumerate()
            {
                let top = 82 + index as i32 * 50;
                self.child(
                    w!("STATIC"),
                    label,
                    WINDOW_STYLE(0),
                    RECT {
                        left: 16,
                        top,
                        right: 320,
                        bottom: top + 30,
                    },
                    21 + index,
                )?;
                let field = self.child(
                    w!("EDIT"),
                    "",
                    WS_BORDER | WS_TABSTOP | WINDOW_STYLE(ES_AUTOHSCROLL as u32),
                    RECT {
                        left: 332,
                        top,
                        right: 684,
                        bottom: top + 30,
                    },
                    30 + index,
                )?;
                state.fields[index].set(field);
                if index == 0 {
                    state.focus.set(field);
                }
            }
            self.child(
                w!("STATIC"),
                "输入状态：",
                WINDOW_STYLE(0),
                RECT {
                    left: 16,
                    top: 294,
                    right: 684,
                    bottom: 318,
                },
                40,
            )?;
            let status = self.child(
                w!("EDIT"),
                "",
                WS_BORDER | WS_TABSTOP | WINDOW_STYLE(ES_MULTILINE as u32 | ES_READONLY as u32),
                RECT {
                    left: 16,
                    top: 320,
                    right: 684,
                    bottom: 400,
                },
                41,
            )?;
            state.status.set(status);
            self.buttons("确认此区域")?;
            self.wait(ctx)?;
            let state = self.state.as_ref().ok_or_else(unclosed)?;
            if !state.region.get() {
                return Err(Failure::Rejected(RejectReason::Cancelled));
            }
            Ok(state.rect.get())
        })();
        if !self.close_window() {
            return Err(unclosed());
        }
        result
    }
}
