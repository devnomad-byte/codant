use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSEventMask};
use objc2_foundation::{NSDate, NSDefaultRunLoopMode};

/// Only the original AppKit thread dispatches GUI events. The stdin thread merely sets stop.
pub fn once(mtm: MainThreadMarker) {
    let app = NSApplication::sharedApplication(mtm);
    let until = NSDate::dateWithTimeIntervalSinceNow(0.01);
    let event = unsafe {
        app.nextEventMatchingMask_untilDate_inMode_dequeue(
            NSEventMask::Any,
            Some(&until),
            NSDefaultRunLoopMode,
            true,
        )
    };
    if let Some(event) = event {
        app.sendEvent(&event);
    }
}
