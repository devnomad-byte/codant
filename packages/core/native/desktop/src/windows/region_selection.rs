//! Pure physical-pixel geometry for the user-selected Windows region.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct RegionRect {
    pub(crate) left: i32,
    pub(crate) top: i32,
    pub(crate) right: i32,
    pub(crate) bottom: i32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct RegionPoint {
    pub(crate) x: i32,
    pub(crate) y: i32,
}

/// Absolute virtual-desktop coordinates; right and bottom are exclusive.
pub(crate) fn checked_region(
    bounds: RegionRect,
    left: i32,
    top: i32,
    width: i32,
    height: i32,
) -> Option<RegionRect> {
    if bounds.left >= bounds.right || bounds.top >= bounds.bottom || width <= 0 || height <= 0 {
        return None;
    }
    let right = left.checked_add(width)?;
    let bottom = top.checked_add(height)?;
    if left < bounds.left || top < bounds.top || right > bounds.right || bottom > bounds.bottom {
        return None;
    }
    Some(RegionRect {
        left,
        top,
        right,
        bottom,
    })
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct KeyboardSelection {
    width: i32,
    height: i32,
    cursor: RegionPoint,
    anchor: Option<RegionPoint>,
}

impl KeyboardSelection {
    pub(crate) fn new(width: i32, height: i32) -> Option<Self> {
        if width <= 0 || height <= 0 {
            return None;
        }
        Some(Self {
            width,
            height,
            cursor: RegionPoint {
                x: width / 2,
                y: height / 2,
            },
            anchor: None,
        })
    }

    pub(crate) fn cursor(&self) -> RegionPoint {
        self.cursor
    }

    pub(crate) fn anchor(&self) -> Option<RegionPoint> {
        self.anchor
    }

    pub(crate) fn move_cursor(&mut self, dx: i32, dy: i32, accelerated: bool) {
        let step = if accelerated { 10 } else { 1 };
        self.cursor.x = self
            .cursor
            .x
            .saturating_add(dx.saturating_mul(step))
            .clamp(0, self.width);
        self.cursor.y = self
            .cursor
            .y
            .saturating_add(dy.saturating_mul(step))
            .clamp(0, self.height);
    }

    pub(crate) fn preview(&self) -> Option<RegionRect> {
        let anchor = self.anchor?;
        let left = anchor.x.min(self.cursor.x);
        let top = anchor.y.min(self.cursor.y);
        let right = anchor.x.max(self.cursor.x);
        let bottom = anchor.y.max(self.cursor.y);
        checked_region(
            RegionRect {
                left: 0,
                top: 0,
                right: self.width,
                bottom: self.height,
            },
            left,
            top,
            right - left,
            bottom - top,
        )
    }

    /// Repeated Enter cannot commit, and a zero-area second point keeps the anchor.
    pub(crate) fn enter(&mut self, repeated: bool) -> Option<RegionRect> {
        if repeated {
            return None;
        }
        if self.anchor.is_none() {
            self.anchor = Some(self.cursor);
            return None;
        }
        self.preview()
    }

    pub(crate) fn cancel_anchor(&mut self) {
        self.anchor = None;
    }
}
