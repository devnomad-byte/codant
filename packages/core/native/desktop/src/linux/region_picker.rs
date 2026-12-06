//! A native local preview, created only after explicit monitor-acquisition consent.
//! The original monitor frame is RAM-only and never becomes a model response.
use crate::{
    backend::{CallContext, pixel_bytes},
    protocol::*,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use gtk4::{self as gtk, cairo, glib, prelude::*};
use std::{
    cell::Cell,
    io::Cursor,
    rc::Rc,
    time::{Duration, Instant},
};

#[derive(Clone, Copy)]
pub(super) struct Crop {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub source_width: u32,
    pub source_height: u32,
}

#[derive(Default)]
pub(super) struct RegionPicker {
    window: Option<gtk::Window>,
}
fn unavailable(_: impl std::fmt::Display) -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}

impl RegionPicker {
    pub fn settled(&self) -> bool {
        self.window.is_none()
    }
    pub fn pick(&mut self, payload: Payload, ctx: &CallContext) -> Result<Crop> {
        ctx.check()?;
        if !self.settled() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let Payload::Image {
            data_b64,
            width,
            height,
            ..
        } = payload
        else {
            return Err(Failure::Rejected(RejectReason::Unavailable));
        };
        let size = pixel_bytes(width, height)?;
        let bytes = STANDARD.decode(data_b64).map_err(unavailable)?;
        if bytes.len() > MAX_IMAGE {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        let mut decoder = png::Decoder::new(Cursor::new(bytes));
        decoder.set_limits(png::Limits {
            bytes: 64 * 1024 * 1024,
        });
        let mut reader = decoder.read_info().map_err(unavailable)?;
        if reader.info().width != width
            || reader.info().height != height
            || reader.info().color_type != png::ColorType::Rgba
            || reader.info().bit_depth != png::BitDepth::Eight
        {
            return Err(Failure::Rejected(RejectReason::Unavailable));
        }
        let mut pixels = vec![0u8; size];
        reader.next_frame(&mut pixels).map_err(unavailable)?;
        // Cairo uses native-endian premultiplied ARGB, not PNG's straight RGBA.
        for pixel in pixels.chunks_exact_mut(4) {
            let a = u32::from(pixel[3]);
            let rgba = ((a << 24)
                | ((u32::from(pixel[0]) * a / 255) << 16)
                | ((u32::from(pixel[1]) * a / 255) << 8)
                | (u32::from(pixel[2]) * a / 255))
                .to_ne_bytes();
            pixel.copy_from_slice(&rgba);
        }
        let surface = cairo::ImageSurface::create_for_data(
            pixels,
            cairo::Format::ARgb32,
            width as i32,
            height as i32,
            width as i32 * 4,
        )
        .map_err(unavailable)?;
        ctx.check()?;
        gtk::init().map_err(unavailable)?;
        let window = gtk::Window::builder()
            .title("Codant: select region from the permitted monitor")
            .default_width(960)
            .default_height(640)
            .modal(true)
            .build();
        let content = gtk::Box::new(gtk::Orientation::Vertical, 8);
        content.append(&gtk::Label::new(Some("This monitor preview stays on this device. Drag a rectangle; only that region will be delivered to the model. Closing cancels.")));
        let area = gtk::DrawingArea::builder()
            .hexpand(true)
            .vexpand(true)
            .build();
        let points = Rc::new(Cell::new(None::<(f64, f64, f64, f64)>));
        let transform = Rc::new(Cell::new((1.0f64, 0.0f64, 0.0f64)));
        let draw_points = points.clone();
        let draw_transform = transform.clone();
        area.set_draw_func(move |_, cr, w, h| {
            let scale = (f64::from(w) / f64::from(width)).min(f64::from(h) / f64::from(height));
            if scale <= 0.0 {
                return;
            }
            let ox = (f64::from(w) - f64::from(width) * scale) / 2.0;
            let oy = (f64::from(h) - f64::from(height) * scale) / 2.0;
            draw_transform.set((scale, ox, oy));
            cr.set_source_rgb(0.08, 0.08, 0.08);
            let _ = cr.paint();
            cr.translate(ox, oy);
            cr.scale(scale, scale);
            if cr.set_source_surface(&surface, 0.0, 0.0).is_ok() {
                let _ = cr.paint();
            }
            if let Some((x, y, ex, ey)) = draw_points.get() {
                cr.set_source_rgba(0.15, 0.65, 1.0, 0.9);
                cr.set_line_width(2.0 / scale);
                cr.rectangle(x.min(ex), y.min(ey), (ex - x).abs(), (ey - y).abs());
                let _ = cr.stroke();
            }
        });
        let gesture = gtk::GestureDrag::new();
        gesture.set_button(1);
        let begin_points = points.clone();
        let begin_transform = transform.clone();
        let begin_area = area.downgrade();
        gesture.connect_drag_begin(move |_, x, y| {
            let (s, ox, oy) = begin_transform.get();
            let x = ((x - ox) / s).clamp(0.0, f64::from(width));
            let y = ((y - oy) / s).clamp(0.0, f64::from(height));
            begin_points.set(Some((x, y, x, y)));
            if let Some(area) = begin_area.upgrade() {
                area.queue_draw();
            }
        });
        let update_points = points.clone();
        let update_transform = transform.clone();
        let update_area = area.downgrade();
        gesture.connect_drag_update(move |_, dx, dy| {
            if let Some((x, y, _, _)) = update_points.get() {
                let (s, _, _) = update_transform.get();
                update_points.set(Some((
                    x,
                    y,
                    (x + dx / s).clamp(0.0, f64::from(width)),
                    (y + dy / s).clamp(0.0, f64::from(height)),
                )));
                if let Some(area) = update_area.upgrade() {
                    area.queue_draw();
                }
            }
        });
        area.add_controller(gesture);
        content.append(&area);
        let chosen = Rc::new(Cell::new(None::<Crop>));
        let done = Rc::new(Cell::new(false));
        let allow = gtk::Button::with_label("Use selected region");
        let allow_done = done.clone();
        let allow_chosen = chosen.clone();
        allow.connect_clicked(move |_| {
            if let Some((x, y, ex, ey)) = points.get() {
                let left = x.min(ex).floor() as u32;
                let top = y.min(ey).floor() as u32;
                let w = (x.max(ex).ceil() as u32).saturating_sub(left);
                let h = (y.max(ey).ceil() as u32).saturating_sub(top);
                if w > 0 && h > 0 {
                    allow_chosen.set(Some(Crop {
                        x: left,
                        y: top,
                        width: w,
                        height: h,
                        source_width: width,
                        source_height: height,
                    }));
                    allow_done.set(true);
                }
            }
        });
        content.append(&allow);
        let cancel = gtk::Button::with_label("Cancel");
        let cancel_done = done.clone();
        cancel.connect_clicked(move |_| cancel_done.set(true));
        content.append(&cancel);
        let close_done = done.clone();
        window.connect_close_request(move |_| {
            close_done.set(true);
            glib::Propagation::Stop
        });
        window.set_child(Some(&content));
        self.window = Some(window.clone());
        window.present();
        let result = loop {
            if let Err(error) = ctx.check() {
                break Err(error);
            }
            let main = glib::MainContext::default();
            for _ in 0..32 {
                if main.pending() {
                    main.iteration(false);
                } else {
                    break;
                }
            }
            if done.get() {
                break chosen
                    .get()
                    .ok_or(Failure::Rejected(RejectReason::Cancelled));
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        if !self.close() {
            return Err(Failure::Unknown(UnknownReason::Communication));
        }
        ctx.check()?;
        result
    }
    pub fn close(&mut self) -> bool {
        let Some(window) = self.window.as_ref() else {
            return true;
        };
        window.destroy();
        let until = Instant::now() + Duration::from_millis(500);
        while window.is_realized() && Instant::now() < until {
            glib::MainContext::default().iteration(false);
            std::thread::sleep(Duration::from_millis(5));
        }
        if window.is_realized() {
            false
        } else {
            self.window = None;
            true
        }
    }
}
