//! Presentation of the original region selection window; this module owns no HWND.
use super::{State, wide};
use ::windows::Win32::{
    Foundation::{COLORREF, HWND, RECT},
    Graphics::Gdi::*,
    UI::{
        Input::KeyboardAndMouse::{GetCapture, ReleaseCapture},
        WindowsAndMessaging::*,
    },
};

/// Loss of focus or capture invalidates the original in-progress selection.
pub(super) unsafe fn reset_region(hwnd: HWND, state: &State) {
    if state.done.get() {
        return;
    }
    state.dragging.set(false);
    state.region.set(false);
    state.rect.set(RECT::default());
    if let Some(mut keyboard) = state.keyboard.get() {
        keyboard.cancel_anchor();
        state.keyboard.set(Some(keyboard));
    }
    unsafe {
        if GetCapture() == hwnd && ReleaseCapture().is_err() {
            state.failed.set(true);
        }
        let _ = InvalidateRect(hwnd, None, true);
    }
}

/// Change only this overlay's Z order; never activate another application.
pub(super) unsafe fn region_topmost(hwnd: HWND, state: &State, topmost: bool) {
    if state.done.get() || state.failed.get() {
        return;
    }
    unsafe {
        if SetWindowPos(
            hwnd,
            if topmost { HWND_TOPMOST } else { HWND_BOTTOM },
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
        .is_err()
        {
            state.failed.set(true);
        }
    }
}

pub(super) unsafe fn paint(hwnd: HWND, state: &State) {
    unsafe {
        let mut paint = PAINTSTRUCT::default();
        let dc = BeginPaint(hwnd, &mut paint);
        let mut bounds = RECT::default();
        let _ = GetClientRect(hwnd, &mut bounds);
        FillRect(dc, &bounds, HBRUSH(GetStockObject(BLACK_BRUSH).0));
        SetTextColor(dc, COLORREF(0x00ffffff));
        SetBkMode(dc, TRANSPARENT);
        let anchor = state.keyboard.get().and_then(|keyboard| keyboard.anchor());
        let phase = if anchor.is_some() {
            "已选起点；方向键选择终点，再按 Enter 确认。"
        } else {
            "方向键选择起点，按 Enter 确定。"
        };
        let mut text = wide(&format!(
            "{phase}\n鼠标可拖动框选；Shift 加速，Esc 取消。\n切走后用 Alt+Tab 返回。仅采集选框内像素。"
        ));
        let length = text.len() - 1;
        let mut instructions = RECT {
            left: 8,
            top: 8,
            right: bounds.right.saturating_sub(8).max(8),
            bottom: bounds.bottom,
        };
        DrawTextW(
            dc,
            &mut text[..length],
            &mut instructions,
            DT_TOP | DT_LEFT | DT_WORDBREAK,
        );
        FrameRect(dc, &state.rect.get(), HBRUSH(GetStockObject(WHITE_BRUSH).0));
        if let Some(keyboard) = state.keyboard.get() {
            let cursor = keyboard.cursor();
            if let Some(anchor) = keyboard.anchor() {
                let marker = RECT {
                    left: anchor.x.saturating_sub(4),
                    top: anchor.y.saturating_sub(4),
                    right: anchor.x.saturating_add(5),
                    bottom: anchor.y.saturating_add(5),
                };
                FrameRect(dc, &marker, HBRUSH(GetStockObject(WHITE_BRUSH).0));
            }
            let previous = SelectObject(dc, GetStockObject(WHITE_PEN));
            let _ = MoveToEx(dc, cursor.x.saturating_sub(8), cursor.y, None);
            let _ = LineTo(dc, cursor.x.saturating_add(8), cursor.y);
            let _ = MoveToEx(dc, cursor.x, cursor.y.saturating_sub(8), None);
            let _ = LineTo(dc, cursor.x, cursor.y.saturating_add(8));
            if !previous.is_invalid() {
                SelectObject(dc, previous);
            }
        }
        let _ = EndPaint(hwnd, &paint);
    }
}
