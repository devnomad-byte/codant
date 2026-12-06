use crate::backend::CallContext;
use crate::protocol::{Failure, RejectReason, Result, TargetKind};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, MainThreadMarker, Message, define_class, msg_send, sel};
use objc2_foundation::{NSError, NSObjectNSThreadPerformAdditions};
use objc2_screen_capture_kit::{
    SCContentFilter, SCContentSharingPicker, SCContentSharingPickerConfiguration,
    SCContentSharingPickerMode, SCContentSharingPickerObserver, SCStream,
};
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

#[derive(Default)]
struct State {
    // Accessed only by main-thread delivery selectors and the main-thread owner.
    result: RefCell<Option<Result<Retained<SCContentFilter>>>>,
    closed: AtomicBool,
    callbacks: AtomicUsize,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = State]
    struct Observer;

    unsafe impl NSObjectProtocol for Observer {}
    unsafe impl SCContentSharingPickerObserver for Observer {
        #[unsafe(method(contentSharingPicker:didUpdateWithFilter:forStream:))]
        unsafe fn update(&self, _: &SCContentSharingPicker, filter: &SCContentFilter, _: Option<&SCStream>) {
            unsafe { self.deliver(sel!(picked:), Some(filter)); }
        }
        #[unsafe(method(contentSharingPicker:didCancelForStream:))]
        unsafe fn cancel(&self, _: &SCContentSharingPicker, _: Option<&SCStream>) {
            unsafe { self.deliver(sel!(cancelled:), None); }
        }
        #[unsafe(method(contentSharingPickerStartDidFailWithError:))]
        unsafe fn failed(&self, _: &NSError) {
            unsafe { self.deliver(sel!(failed:), None); }
        }
    }
    impl Observer {
        #[unsafe(method(picked:))]
        fn picked(&self, filter: &SCContentFilter) {
            self.complete(Ok(filter.retain()));
        }
        #[unsafe(method(cancelled:))]
        fn cancelled(&self, _: Option<&AnyObject>) {
            self.complete(Err(Failure::Rejected(RejectReason::Cancelled)));
        }
        #[unsafe(method(failed:))]
        fn failure(&self, _: Option<&AnyObject>) {
            self.complete(Err(Failure::Rejected(RejectReason::Unavailable)));
        }
    }
);

impl Observer {
    fn new() -> Retained<Self> {
        let this = Self::alloc().set_ivars(State::default());
        unsafe { msg_send![super(this), init] }
    }
    unsafe fn deliver(&self, selector: objc2::runtime::Sel, value: Option<&AnyObject>) {
        self.ivars().callbacks.fetch_add(1, Ordering::AcqRel);
        // Foundation retains receiver/argument until dispatch. No Rust Retained crosses threads.
        unsafe {
            self.performSelectorOnMainThread_withObject_waitUntilDone(selector, value, true);
        }
        self.ivars().callbacks.fetch_sub(1, Ordering::AcqRel);
    }
    fn complete(&self, result: Result<Retained<SCContentFilter>>) {
        assert!(MainThreadMarker::new().is_some());
        if !self.ivars().closed.load(Ordering::Acquire) {
            let mut slot = self.ivars().result.borrow_mut();
            if slot.is_none() {
                *slot = Some(result);
            }
        }
    }
}

pub struct Picker {
    picker: Retained<SCContentSharingPicker>,
    observer: Retained<Observer>,
    detached: bool,
}

impl Picker {
    pub fn begin(kind: TargetKind, mtm: MainThreadMarker) -> Result<Self> {
        let mode = match kind {
            TargetKind::Window => SCContentSharingPickerMode::SingleWindow,
            TargetKind::Display | TargetKind::Region => SCContentSharingPickerMode::SingleDisplay,
            _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
        };
        let _ = mtm;
        let observer = Observer::new();
        unsafe {
            let picker = SCContentSharingPicker::sharedPicker();
            let configuration = SCContentSharingPickerConfiguration::new();
            configuration.setAllowedPickerModes(mode);
            configuration.setAllowsChangingSelectedContent(false);
            picker.setDefaultConfiguration(&configuration);
            picker.addObserver(ProtocolObject::from_ref(&*observer));
            picker.setActive(true);
            picker.present();
            Ok(Self {
                picker,
                observer,
                detached: false,
            })
        }
    }
    pub fn wait(
        &mut self,
        ctx: &CallContext,
        mtm: MainThreadMarker,
    ) -> Result<Retained<SCContentFilter>> {
        loop {
            ctx.check()?;
            if let Some(result) = self.observer.ivars().result.borrow_mut().take() {
                ctx.check()?;
                self.observer.ivars().closed.store(true, Ordering::Release);
                return result;
            }
            super::pump::once(mtm);
        }
    }
    pub fn close(&mut self, ctx: &CallContext, mtm: MainThreadMarker) -> bool {
        if !self.detached {
            self.observer.ivars().closed.store(true, Ordering::Release);
            unsafe {
                self.picker.setActive(false);
                self.picker
                    .removeObserver(ProtocolObject::from_ref(&*self.observer));
            }
            self.detached = true;
        }
        while self.observer.ivars().callbacks.load(Ordering::Acquire) != 0 {
            if ctx.remaining().is_zero() {
                return false;
            }
            super::pump::once(mtm);
        }
        self.observer.ivars().result.borrow_mut().take();
        true
    }
}
