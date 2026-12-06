use crate::backend::CallContext;
use crate::protocol::{Failure, MAX_IMAGE, Payload, RejectReason, Result};
use base64::Engine;
use objc2::rc::Retained;
use objc2::runtime::NSObjectProtocol;
use objc2::{AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::{
    NSBackingStoreType, NSBezierPath, NSColor, NSCompositingOperation, NSEvent, NSImage, NSView,
    NSWindow, NSWindowStyleMask,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_foundation::{NSData, NSPoint, NSRect, NSSize, NSString};
use std::cell::Cell;

struct State {
    image: Retained<NSImage>,
    start: Cell<Option<NSPoint>>,
    end: Cell<Option<NSPoint>>,
    selected: Cell<bool>,
    cancelled: Cell<bool>,
}
define_class!(
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[ivars = State]
    struct RegionView;
    unsafe impl NSObjectProtocol for RegionView {}
    impl RegionView {
        #[unsafe(method(acceptsFirstResponder))]
        fn accepts_first_responder(&self) -> bool { true }
        #[unsafe(method(isFlipped))]
        fn flipped(&self) -> bool { true }
        #[unsafe(method(drawRect:))]
        fn draw(&self, _: NSRect) {
            // Mouse coordinates and the displayed PNG must both use the view's top-left origin.
            unsafe {
                self.ivars().image.drawInRect_fromRect_operation_fraction_respectFlipped_hints(
                    self.bounds(), NSRect::ZERO, NSCompositingOperation::SourceOver,
                    1.0, true, None,
                );
            }
            if let Some(rect) = self.rectangle() {
                NSColor::systemRedColor().setStroke();
                let outline = NSBezierPath::bezierPathWithRect(rect);
                outline.setLineWidth(2.0);
                outline.stroke();
            }
        }
        #[unsafe(method(mouseDown:))]
        fn down(&self, event: &NSEvent) {
            self.ivars().start.set(Some(self.point(event)));
            self.ivars().end.set(None);
        }
        #[unsafe(method(mouseDragged:))]
        fn dragged(&self, event: &NSEvent) {
            self.ivars().end.set(Some(self.point(event)));
            self.setNeedsDisplay(true);
        }
        #[unsafe(method(mouseUp:))]
        fn up(&self, event: &NSEvent) {
            self.ivars().end.set(Some(self.point(event)));
            if self.rectangle().is_some() { self.ivars().selected.set(true); }
        }
        #[unsafe(method(keyDown:))]
        fn key(&self, event: &NSEvent) {
            if event.keyCode() == 53 { self.ivars().cancelled.set(true); }
        }
    }
);
impl RegionView {
    fn point(&self, event: &NSEvent) -> NSPoint {
        let point = self.convertPoint_fromView(event.locationInWindow(), None);
        let bounds = self.bounds();
        NSPoint::new(
            point.x.clamp(0.0, bounds.size.width),
            point.y.clamp(0.0, bounds.size.height),
        )
    }
    fn rectangle(&self) -> Option<NSRect> {
        let start = self.ivars().start.get()?;
        let end = self.ivars().end.get()?;
        let size = NSSize::new((end.x - start.x).abs(), (end.y - start.y).abs());
        if size.width < 1.0 || size.height < 1.0 {
            return None;
        }
        Some(NSRect::new(
            NSPoint::new(start.x.min(end.x), start.y.min(end.y)),
            size,
        ))
    }
}

/// A preview of ONLY the system-selected display; never guesses an NSScreen from its size/title.
pub fn choose(
    preview: Payload,
    content: CGRect,
    ctx: &CallContext,
    mtm: MainThreadMarker,
) -> Result<CGRect> {
    let Payload::Image {
        data_b64,
        width,
        height,
        ..
    } = preview
    else {
        return Err(Failure::Rejected(RejectReason::Unavailable));
    };
    let data = base64::engine::general_purpose::STANDARD
        .decode(data_b64)
        .map_err(|_| Failure::Rejected(RejectReason::Unavailable))?;
    if data.len() > MAX_IMAGE {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let image = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(&data))
        .ok_or(Failure::Rejected(RejectReason::Unavailable))?;
    let ratio = (1000.0 / f64::from(width))
        .min(650.0 / f64::from(height))
        .min(1.0);
    let size = NSSize::new(f64::from(width) * ratio, f64::from(height) * ratio);
    let rect = NSRect::new(NSPoint::new(0.0, 0.0), size);
    let view = RegionView::alloc(mtm).set_ivars(State {
        image,
        start: Cell::new(None),
        end: Cell::new(None),
        selected: Cell::new(false),
        cancelled: Cell::new(false),
    });
    let view: Retained<RegionView> = unsafe { msg_send![super(view), initWithFrame: rect] };
    let window = unsafe {
        let window = NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            rect,
            NSWindowStyleMask::Titled | NSWindowStyleMask::Closable,
            NSBackingStoreType::Buffered,
            false,
        );
        window.setReleasedWhenClosed(false);
        window
    };
    window.setTitle(&NSString::from_str(
        "在已选显示器预览中拖选区域；Esc 取消（仅区域会加入截图）",
    ));
    window.setContentView(Some(&view));
    window.center();
    window.makeKeyAndOrderFront(None);
    window.makeFirstResponder(Some(&view));
    let result = loop {
        if let Err(error) = ctx.check() {
            break Err(error);
        }
        if view.ivars().cancelled.get() || !window.isVisible() {
            break Err(Failure::Rejected(RejectReason::Cancelled));
        }
        if view.ivars().selected.get() {
            let selected = view
                .rectangle()
                .ok_or(Failure::Rejected(RejectReason::InvalidTarget));
            break selected.map(|chosen| {
                CGRect::new(
                    CGPoint::new(
                        chosen.origin.x / size.width * content.size.width,
                        chosen.origin.y / size.height * content.size.height,
                    ),
                    CGSize::new(
                        chosen.size.width / size.width * content.size.width,
                        chosen.size.height / size.height * content.size.height,
                    ),
                )
            });
        }
        super::pump::once(mtm);
    };
    window.orderOut(None);
    window.close();
    result
}
