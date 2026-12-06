//! X11 reads the chosen drawable/rectangle directly, never a hidden full-screen crop.
#[path = "x11_input.rs"]
mod input;
#[path = "x11_picker.rs"]
mod picker;
use std::collections::HashMap;

use x11rb::{
    CURRENT_TIME,
    connection::Connection,
    image::Image,
    protocol::{
        Event,
        randr::{ConnectionExt as _, MonitorInfo},
        xproto::*,
    },
    rust_connection::RustConnection,
};

use crate::{
    backend::{CallContext, new_id, pixel_bytes, png_payload},
    protocol::*,
};

#[derive(Clone, Copy, PartialEq, Eq)]
struct Rect {
    x: i16,
    y: i16,
    width: u16,
    height: u16,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    Window(Window),
    Area(Rect),
    Desktop(Rect),
    Display { name: Atom, bounds: Rect },
}

struct Original {
    public: Target,
    source: Source,
    destroyed: bool,
}

pub struct X11 {
    connection: RustConnection,
    screen: usize,
    targets: HashMap<String, Original>,
    pointer_grabbed: bool,
    input: input::InputOwner,
}

fn unavailable(_: impl std::fmt::Display) -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}
fn communication(_: impl std::fmt::Display) -> Failure {
    Failure::Unknown(UnknownReason::Communication)
}
fn invalid() -> Failure {
    Failure::Rejected(RejectReason::InvalidTarget)
}

const MAX_DISPLAY_TARGETS: usize = 16;

fn capturable_displays(monitors: &[MonitorInfo]) -> Result<(Vec<(usize, &MonitorInfo)>, bool)> {
    let mut targets = Vec::new();
    let mut truncated = monitors.len() > MAX_DISPLAY_TARGETS;
    for (index, monitor) in monitors.iter().take(MAX_DISPLAY_TARGETS).enumerate() {
        match pixel_bytes(monitor.width.into(), monitor.height.into()) {
            Ok(_) => targets.push((index + 1, monitor)),
            Err(Failure::Rejected(RejectReason::TooLarge)) => truncated = true,
            Err(other) => return Err(other),
        }
    }
    if targets.is_empty() && !monitors.is_empty() {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    Ok((targets, truncated))
}

impl X11 {
    pub fn connect(ctx: &CallContext) -> Result<Self> {
        ctx.check()?;
        let display = std::env::var("DISPLAY").map_err(unavailable)?;
        if !(display.starts_with(':') || display.starts_with("unix:")) {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        let (connection, screen) = x11rb::connect(None).map_err(unavailable)?;
        ctx.check()?;
        Ok(Self {
            connection,
            screen,
            targets: HashMap::new(),
            pointer_grabbed: false,
            input: input::InputOwner::default(),
        })
    }

    fn root(&self) -> Window {
        self.connection.setup().roots[self.screen].root
    }

    fn atom(&self, name: &[u8]) -> Result<Atom> {
        Ok(self
            .connection
            .intern_atom(false, name)
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?
            .atom)
    }

    fn poll(&mut self) -> Result<()> {
        // DestroyNotify is tied to the original connection, so a reused XID is not resurrected.
        for _ in 0..256 {
            let Some(event) = self.connection.poll_for_event().map_err(communication)? else {
                return Ok(());
            };
            if let Event::DestroyNotify(event) = event {
                for target in self.targets.values_mut() {
                    if target.source == Source::Window(event.window) {
                        target.destroyed = true;
                    }
                }
            }
        }
        Err(Failure::Rejected(RejectReason::Busy))
    }

    fn register(&mut self, source: Source, kind: TargetKind, label: String) -> Result<Target> {
        if let Some(target) = self
            .targets
            .values()
            .find(|entry| entry.source == source && !entry.destroyed)
        {
            return Ok(target.public.clone());
        }
        if self.targets.len() >= 64 {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        if let Source::Window(window) = source {
            self.connection
                .change_window_attributes(
                    window,
                    &ChangeWindowAttributesAux::new().event_mask(EventMask::STRUCTURE_NOTIFY),
                )
                .map_err(unavailable)?
                .check()
                .map_err(unavailable)?;
        }
        let target = Target {
            id: new_id(),
            revision: 1,
            kind,
            label,
        };
        self.targets.insert(
            target.id.clone(),
            Original {
                public: target.clone(),
                source,
                destroyed: false,
            },
        );
        Ok(target)
    }

    pub fn targets(&mut self, kind: TargetKind, ctx: &CallContext) -> Result<TargetList> {
        ctx.check()?;
        self.poll()?;
        match kind {
            TargetKind::Desktop => {
                let root = self
                    .connection
                    .get_geometry(self.root())
                    .map_err(unavailable)?
                    .reply()
                    .map_err(unavailable)?;
                let bounds = Rect {
                    x: 0,
                    y: 0,
                    width: root.width,
                    height: root.height,
                };
                let target = self.register(
                    Source::Desktop(bounds),
                    kind,
                    format!(
                        "Interactive X11 desktop ({}×{}); global keyboard and pointer",
                        root.width, root.height
                    ),
                )?;
                Ok(TargetList {
                    targets: vec![target],
                    truncated: false,
                })
            }
            TargetKind::Window => {
                let property = self
                    .connection
                    .get_property(
                        false,
                        self.root(),
                        self.atom(b"_NET_CLIENT_LIST_STACKING")?,
                        AtomEnum::WINDOW,
                        0,
                        64,
                    )
                    .map_err(unavailable)?
                    .reply()
                    .map_err(unavailable)?;
                let windows: Vec<_> = property
                    .value32()
                    .map(|list| list.collect())
                    .unwrap_or_default();
                let mut targets = Vec::new();
                for window in windows.iter().copied().take(32) {
                    ctx.check()?;
                    let attributes = self
                        .connection
                        .get_window_attributes(window)
                        .map_err(unavailable)?
                        .reply()
                        .map_err(unavailable)?;
                    if attributes.map_state != MapState::VIEWABLE {
                        continue;
                    }
                    let property = self
                        .connection
                        .get_property(
                            false,
                            window,
                            self.atom(b"_NET_WM_NAME")?,
                            AtomEnum::ANY,
                            0,
                            64,
                        )
                        .map_err(unavailable)?
                        .reply()
                        .map_err(unavailable)?;
                    let label: String = String::from_utf8_lossy(&property.value)
                        .chars()
                        .filter(|character| !character.is_control())
                        .take(48)
                        .collect();
                    targets.push(self.register(
                        Source::Window(window),
                        kind,
                        if label.is_empty() {
                            "X11 window".to_owned()
                        } else {
                            label
                        },
                    )?);
                }
                Ok(TargetList {
                    targets,
                    truncated: windows.len() > 32 || property.bytes_after != 0,
                })
            }
            TargetKind::Display => {
                let monitors = self
                    .connection
                    .randr_get_monitors(self.root(), true)
                    .map_err(unavailable)?
                    .reply()
                    .map_err(unavailable)?
                    .monitors;
                let (monitors, truncated) = capturable_displays(&monitors)?;
                let mut targets = Vec::new();
                for (number, monitor) in monitors {
                    let bounds = Rect {
                        x: monitor.x,
                        y: monitor.y,
                        width: monitor.width,
                        height: monitor.height,
                    };
                    targets.push(self.register(
                        Source::Display {
                            name: monitor.name,
                            bounds,
                        },
                        kind,
                        format!(
                            "X11 display {} ({}×{})",
                            number, bounds.width, bounds.height
                        ),
                    )?);
                }
                Ok(TargetList { targets, truncated })
            }
            TargetKind::Region => Ok(TargetList {
                targets: Vec::new(),
                truncated: false,
            }),
            _ => Err(Failure::Rejected(RejectReason::Unsupported)),
        }
    }

    fn window_bounds(&self, window: Window) -> Result<Rect> {
        let geometry = self
            .connection
            .get_geometry(window)
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?;
        let position = self
            .connection
            .translate_coordinates(window, self.root(), 0, 0)
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?;
        Ok(Rect {
            x: position.dst_x,
            y: position.dst_y,
            width: geometry.width,
            height: geometry.height,
        })
    }

    fn check_area(&self, bounds: Rect) -> Result<()> {
        let root = self
            .connection
            .get_geometry(self.root())
            .map_err(unavailable)?
            .reply()
            .map_err(unavailable)?;
        if bounds.x < 0
            || bounds.y < 0
            || u32::from(bounds.width) + bounds.x as u32 > u32::from(root.width)
            || u32::from(bounds.height) + bounds.y as u32 > u32::from(root.height)
        {
            return Err(invalid());
        }
        Ok(())
    }

    pub fn validate(&mut self, target: &Target) -> Result<()> {
        self.poll()?;
        let original = self.targets.get(&target.id).ok_or_else(invalid)?;
        if original.destroyed || original.public != *target {
            return Err(invalid());
        }
        match original.source {
            Source::Window(window) => {
                let attributes = self
                    .connection
                    .get_window_attributes(window)
                    .map_err(unavailable)?
                    .reply()
                    .map_err(unavailable)?;
                if attributes.map_state != MapState::VIEWABLE {
                    return Err(invalid());
                }
            }
            Source::Display { name, bounds } => {
                let monitors = self
                    .connection
                    .randr_get_monitors(self.root(), true)
                    .map_err(unavailable)?
                    .reply()
                    .map_err(unavailable)?
                    .monitors;
                if !monitors.iter().any(|monitor| {
                    monitor.name == name
                        && monitor.x == bounds.x
                        && monitor.y == bounds.y
                        && monitor.width == bounds.width
                        && monitor.height == bounds.height
                }) {
                    return Err(invalid());
                }
            }
            Source::Area(bounds) => self.check_area(bounds)?,
            Source::Desktop(bounds) => {
                let root = self
                    .connection
                    .get_geometry(self.root())
                    .map_err(unavailable)?
                    .reply()
                    .map_err(unavailable)?;
                if bounds.width != root.width || bounds.height != root.height {
                    return Err(invalid());
                }
            }
        }
        Ok(())
    }

    pub fn capture(&mut self, id: &str, ctx: &CallContext) -> Result<Payload> {
        let target = self.targets.get(id).ok_or_else(invalid)?.public.clone();
        self.validate(&target)?;
        let (drawable, bounds) = match self.targets.get(id).ok_or_else(invalid)?.source {
            Source::Window(window) => {
                let geometry = self
                    .connection
                    .get_geometry(window)
                    .map_err(unavailable)?
                    .reply()
                    .map_err(unavailable)?;
                (
                    window,
                    Rect {
                        x: 0,
                        y: 0,
                        width: geometry.width,
                        height: geometry.height,
                    },
                )
            }
            Source::Area(bounds) | Source::Display { bounds, .. } => (self.root(), bounds),
            Source::Desktop(_) => return Err(Failure::Rejected(RejectReason::Unsupported)),
        };
        pixel_bytes(bounds.width.into(), bounds.height.into())?;
        ctx.check()?;
        let (image, visual) = Image::get(
            &self.connection,
            drawable,
            bounds.x,
            bounds.y,
            bounds.width,
            bounds.height,
        )
        .map_err(unavailable)?;
        ctx.check()?;
        let visual = self.connection.setup().roots[self.screen]
            .allowed_depths
            .iter()
            .flat_map(|depth| depth.visuals.iter())
            .find(|candidate| candidate.visual_id == visual)
            .ok_or(Failure::Rejected(RejectReason::Unsupported))?;
        if visual.class != VisualClass::TRUE_COLOR {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        let bytes = super::x11_image::encode(&image, visual, ctx)?;
        self.validate(&target)?;
        ctx.check()?;
        png_payload(&bytes, bounds.width.into(), bounds.height.into())
    }

    fn release_pointer(&mut self) -> Result<()> {
        if self.pointer_grabbed {
            self.connection
                .ungrab_pointer(CURRENT_TIME)
                .map_err(communication)?
                .check()
                .map_err(communication)?;
            self.connection
                .get_input_focus()
                .map_err(communication)?
                .reply()
                .map_err(communication)?;
            self.pointer_grabbed = false;
        }
        Ok(())
    }

    pub fn close(&mut self) -> bool {
        let input = self.release_input();
        self.release_pointer().is_ok() && input
    }
    pub fn settled(&self) -> bool {
        !self.pointer_grabbed && self.input.settled()
    }
}

fn inside(bounds: Rect, x: i16, y: i16) -> bool {
    i32::from(x) >= i32::from(bounds.x)
        && i32::from(y) >= i32::from(bounds.y)
        && i32::from(x) < i32::from(bounds.x) + i32::from(bounds.width)
        && i32::from(y) < i32::from(bounds.y) + i32::from(bounds.height)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(name: Atom, x: i16, width: u16, height: u16) -> MonitorInfo {
        MonitorInfo {
            name,
            x,
            width,
            height,
            ..MonitorInfo::default()
        }
    }

    #[test]
    fn oversized_display_does_not_hide_a_selectable_neighbor() {
        let monitors = [monitor(8, 0, 7680, 4320), monitor(9, 7680, 1920, 1080)];
        let (targets, truncated) = capturable_displays(&monitors).unwrap();
        assert!(truncated);
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].0, 2);
        assert!(std::ptr::eq(targets[0].1, &monitors[1]));
    }

    #[test]
    fn display_scan_distinguishes_oversized_empty_and_truncated_lists() {
        let oversized = monitor(8, 0, 7680, 4320);
        assert!(matches!(
            capturable_displays(std::slice::from_ref(&oversized)),
            Err(Failure::Rejected(RejectReason::TooLarge))
        ));
        let (targets, truncated) = capturable_displays(&[]).unwrap();
        assert!(targets.is_empty());
        assert!(!truncated);

        let mut monitors = vec![monitor(9, 0, 1920, 1080); MAX_DISPLAY_TARGETS];
        monitors.push(monitor(10, 1920, 1920, 1080));
        let (targets, truncated) = capturable_displays(&monitors).unwrap();
        assert!(truncated);
        assert_eq!(targets.len(), MAX_DISPLAY_TARGETS);
        assert_eq!(targets[MAX_DISPLAY_TARGETS - 1].0, MAX_DISPLAY_TARGETS);
    }
}
