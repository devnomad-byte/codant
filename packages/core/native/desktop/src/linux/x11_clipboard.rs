//! ICCCM CLIPBOARD owner and bounded selection transfers on one independently driven connection.
//! No read at construction. Close requires original X objects, connection and joined driver.
#[path = "x11_clipboard_transfer.rs"]
mod transfer;
use crate::{
    backend::{CallContext, new_id},
    protocol::*,
};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use x11rb::{
    connection::Connection,
    protocol::{Event, xproto::*},
    rust_connection::RustConnection,
    wrapper::ConnectionExt as _,
};

fn unknown(_: impl std::fmt::Display) -> Failure {
    Failure::Unknown(UnknownReason::Communication)
}
fn invalid() -> Failure {
    Failure::Rejected(RejectReason::InvalidTarget)
}
fn unavailable() -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}
enum Command {
    Action(Action, CallContext, SyncSender<ActionReport>),
    Close(SyncSender<bool>),
}
pub struct X11Clipboard {
    target: Target,
    commands: SyncSender<Command>,
    thread: Option<JoinHandle<bool>>,
    busy: Arc<AtomicBool>,
    stopping: Arc<AtomicBool>,
    closed: bool,
}
impl X11Clipboard {
    pub fn new(ctx: &CallContext) -> Result<Self> {
        ctx.check()?;
        let display = std::env::var("DISPLAY").map_err(|_| unavailable())?;
        if !(display.starts_with(':') || display.starts_with("unix:")) {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        let (commands, receiver) = mpsc::sync_channel(1);
        let busy = Arc::new(AtomicBool::new(false));
        let stopping = Arc::new(AtomicBool::new(false));
        let (worker_busy, worker_stop) = (busy.clone(), stopping.clone());
        let thread = thread::Builder::new()
            .name("codant-x11-clipboard".into())
            .spawn(move || {
                match Driver::new(&display, worker_stop) {
                    Ok(driver) => driver.run(receiver, worker_busy),
                    Err(_) => true, // Failed initialization drops its original connection before join.
                }
            })
            .map_err(|_| unavailable())?;
        Ok(Self {
            target: Target {
                id: new_id(),
                revision: 1,
                kind: TargetKind::Clipboard,
                label: "X11 system clipboard (text / PNG image)".into(),
            },
            commands,
            thread: Some(thread),
            busy,
            stopping,
            closed: false,
        })
    }
    pub fn target(&self) -> Target {
        self.target.clone()
    }
    pub fn validate(&self, target: &Target) -> Result<()> {
        if self.stopping.load(Ordering::Acquire)
            || self.thread.as_ref().is_none_or(JoinHandle::is_finished)
        {
            return Err(unavailable());
        }
        if *target != self.target {
            return Err(invalid());
        }
        Ok(())
    }
    pub fn settled(&self) -> bool {
        !self.busy.load(Ordering::Acquire)
    }
    pub fn action(&mut self, action: &Action, ctx: &CallContext) -> ActionReport {
        if let Err(error) = ctx.check().and_then(|()| self.validate(&self.target)) {
            return ActionReport::settled(Err(error));
        }
        if action.target_id() != self.target.id
            || !matches!(
                action,
                Action::ClipboardRead { .. } | Action::ClipboardWrite { .. }
            )
        {
            return ActionReport::settled(Err(invalid()));
        }
        if self.busy.swap(true, Ordering::AcqRel) {
            return ActionReport {
                result: Err(Failure::Rejected(RejectReason::Busy)),
                action_closed: false,
                inputs_released: true,
            };
        }
        let (sender, receiver) = mpsc::sync_channel(1);
        let call = CallContext {
            cancelled: ctx.cancelled.clone(),
            deadline: ctx.deadline,
        };
        if self
            .commands
            .try_send(Command::Action(action.clone(), call, sender))
            .is_err()
        {
            self.busy.store(false, Ordering::Release);
            return ActionReport::settled(Err(unavailable()));
        }
        loop {
            match receiver.recv_timeout(Duration::from_millis(5)) {
                Ok(mut report) => {
                    // Already observed writes remain actual; cancelled reads never return late data.
                    if matches!(action, Action::ClipboardRead { .. }) {
                        if let Err(error) = ctx.check() {
                            report.result = Err(error);
                        }
                    }
                    return report;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return ActionReport {
                        result: Err(unknown("clipboard driver ended")),
                        action_closed: false,
                        inputs_released: true,
                    };
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if let Err(error) = ctx.check() {
                        return ActionReport {
                            // Without the original write result, cancellation is not rejection.
                            result: Err(if matches!(action, Action::ClipboardWrite { .. }) {
                                unknown("write outcome pending")
                            } else {
                                error
                            }),
                            action_closed: !self.busy.load(Ordering::Acquire),
                            inputs_released: true,
                        };
                    }
                }
            }
        }
    }
    pub fn close(&mut self, ctx: &CallContext) -> bool {
        self.stopping.store(true, Ordering::Release);
        if self.closed {
            return true;
        }
        let mut requested = false;
        while self
            .thread
            .as_ref()
            .is_some_and(|thread| !thread.is_finished())
        {
            if Instant::now() >= ctx.deadline {
                return false;
            }
            if !requested {
                let (sender, _receiver) = mpsc::sync_channel(1);
                // Retry admission only if the one original action still occupies the queue.
                requested = self.commands.try_send(Command::Close(sender)).is_ok();
            }
            thread::sleep(Duration::from_millis(5));
        }
        if let Some(thread) = self.thread.take() {
            self.closed = thread.join().unwrap_or(false);
        }
        self.closed
    }
}

struct Atoms {
    clipboard: Atom,
    utf8: Atom,
    plain: Atom,
    text: Atom,
    png: Atom,
    targets: Atom,
    timestamp: Atom,
    incr: Atom,
    property: Atom,
    clock: Atom,
}
struct Driver {
    connection: RustConnection,
    root: Window,
    window: Window,
    atoms: Atoms,
    text: Option<String>,
    acquired: u32,
    readers: Vec<Window>,
    stopping: Arc<AtomicBool>,
}
impl Driver {
    fn new(display: &str, stopping: Arc<AtomicBool>) -> Result<Self> {
        let (connection, screen) = x11rb::connect(Some(display)).map_err(unknown)?;
        let root = connection.setup().roots[screen].root;
        let atom = |name: &[u8]| -> Result<Atom> {
            Ok(connection
                .intern_atom(false, name)
                .map_err(unknown)?
                .reply()
                .map_err(unknown)?
                .atom)
        };
        let atoms = Atoms {
            clipboard: atom(b"CLIPBOARD")?,
            utf8: atom(b"UTF8_STRING")?,
            plain: atom(b"text/plain;charset=utf-8")?,
            text: atom(b"TEXT")?,
            png: atom(b"image/png")?,
            targets: atom(b"TARGETS")?,
            timestamp: atom(b"TIMESTAMP")?,
            incr: atom(b"INCR")?,
            property: atom(b"_CODANT_CLIPBOARD_VALUE")?,
            clock: atom(b"_CODANT_CLIPBOARD_CLOCK")?,
        };
        let window = Self::window(&connection, root)?;
        Ok(Self {
            connection,
            root,
            window,
            atoms,
            text: None,
            acquired: 0,
            readers: Vec::new(),
            stopping,
        })
    }
    fn window(connection: &RustConnection, root: Window) -> Result<Window> {
        let window = connection.generate_id().map_err(unknown)?;
        connection
            .create_window(
                0,
                window,
                root,
                0,
                0,
                1,
                1,
                0,
                WindowClass::INPUT_ONLY,
                0,
                &CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE),
            )
            .map_err(unknown)?
            .check()
            .map_err(unknown)?;
        Ok(window)
    }
    fn run(mut self, receiver: Receiver<Command>, busy: Arc<AtomicBool>) -> bool {
        loop {
            match receiver.recv_timeout(Duration::from_millis(5)) {
                Ok(Command::Action(action, ctx, response)) => {
                    let report = self.action(action, &ctx);
                    busy.store(!report.action_closed, Ordering::Release);
                    let _ = response.send(report);
                }
                Ok(Command::Close(response)) => {
                    let result = self.release();
                    let _ = response.send(result);
                    if result {
                        return true;
                    } // Failed release keeps this exact driver for retry.
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    // Parent drop is not closure proof. Native-process watchdog still owns us.
                    if self.release() {
                        return true;
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            for _ in 0..64 {
                match self.connection.poll_for_event() {
                    Ok(Some(event)) => {
                        if self.serve(event).is_err() {
                            busy.store(true, Ordering::Release);
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        busy.store(true, Ordering::Release);
                        break;
                    }
                }
            }
        }
    }
    fn check(&self, ctx: &CallContext) -> Result<()> {
        if self.stopping.load(Ordering::Acquire) {
            return Err(Failure::Rejected(RejectReason::Cancelled));
        }
        ctx.check()
    }
    fn next(&mut self, ctx: &CallContext) -> Result<Event> {
        loop {
            self.check(ctx)?;
            if let Some(event) = self.connection.poll_for_event().map_err(unknown)? {
                return Ok(event);
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
    fn action(&mut self, action: Action, ctx: &CallContext) -> ActionReport {
        let result = self.check(ctx).and_then(|()| match action {
            Action::ClipboardRead { format, .. } => {
                self.read(matches!(format, ClipboardFormat::Image), ctx)
            }
            Action::ClipboardWrite { text, .. } => self.write(text, ctx),
            _ => Err(invalid()),
        });
        let cleanup = self.close_readers();
        let confirmed =
            cleanup && !matches!(result, Err(Failure::Unknown(UnknownReason::Communication)));
        ActionReport {
            result: if cleanup {
                result
            } else {
                Err(Failure::Unknown(UnknownReason::ReleaseUnconfirmed))
            },
            action_closed: confirmed,
            inputs_released: true,
        }
    }
    fn serve(&mut self, event: Event) -> Result<()> {
        match event {
            Event::SelectionClear(value)
                if value.owner == self.window
                    && value.selection == self.atoms.clipboard
                    && value.time.wrapping_sub(self.acquired) < 0x8000_0000 =>
            {
                self.text = None
            }
            Event::SelectionRequest(request)
                if request.owner == self.window && request.selection == self.atoms.clipboard =>
            {
                let property = if request.property == 0 {
                    request.target
                } else {
                    request.property
                };
                let mut accepted = false;
                if let Some(text) = self.text.as_ref() {
                    if request.time == 0 || request.time.wrapping_sub(self.acquired) < 0x8000_0000 {
                        let write = if request.target == self.atoms.targets {
                            let mut targets = vec![
                                self.atoms.targets,
                                self.atoms.timestamp,
                                self.atoms.utf8,
                                self.atoms.plain,
                                self.atoms.text,
                            ];
                            if text.chars().all(|c| u32::from(c) <= 255) {
                                targets.push(AtomEnum::STRING.into());
                            }
                            self.connection
                                .change_property32(
                                    PropMode::REPLACE,
                                    request.requestor,
                                    property,
                                    AtomEnum::ATOM,
                                    &targets,
                                )
                                .map_err(unknown)?
                                .check()
                        } else if request.target == self.atoms.timestamp {
                            self.connection
                                .change_property32(
                                    PropMode::REPLACE,
                                    request.requestor,
                                    property,
                                    AtomEnum::INTEGER,
                                    &[self.acquired],
                                )
                                .map_err(unknown)?
                                .check()
                        } else if [self.atoms.utf8, self.atoms.plain, self.atoms.text]
                            .contains(&request.target)
                        {
                            let kind = if request.target == self.atoms.text {
                                self.atoms.utf8
                            } else {
                                request.target
                            };
                            self.connection
                                .change_property8(
                                    PropMode::REPLACE,
                                    request.requestor,
                                    property,
                                    kind,
                                    text.as_bytes(),
                                )
                                .map_err(unknown)?
                                .check()
                        } else if request.target == u32::from(AtomEnum::STRING)
                            && text.chars().all(|c| u32::from(c) <= 255)
                        {
                            let data: Vec<_> = text.chars().map(|c| c as u8).collect();
                            self.connection
                                .change_property8(
                                    PropMode::REPLACE,
                                    request.requestor,
                                    property,
                                    AtomEnum::STRING,
                                    &data,
                                )
                                .map_err(unknown)?
                                .check()
                        } else {
                            return self.notify(request, 0);
                        };
                        accepted = write.is_ok();
                    }
                }
                self.notify(request, if accepted { property } else { 0 })?;
            }
            _ => {}
        }
        Ok(())
    }
    fn notify(&self, request: SelectionRequestEvent, property: Atom) -> Result<()> {
        let event = SelectionNotifyEvent {
            response_type: SELECTION_NOTIFY_EVENT,
            sequence: 0,
            time: request.time,
            requestor: request.requestor,
            selection: request.selection,
            target: request.target,
            property,
        };
        let response = self
            .connection
            .send_event(false, request.requestor, EventMask::NO_EVENT, event)
            .map_err(unknown)?
            .check();
        match response {
            Ok(()) => Ok(()),
            // A requestor may legitimately close its window while we prepare the reply.
            Err(x11rb::errors::ReplyError::X11Error(error))
                if error.error_kind == x11rb::protocol::ErrorKind::Window =>
            {
                Ok(())
            }
            Err(error) => Err(unknown(error)),
        }
    }
    fn destroy(&self, window: Window) -> bool {
        use x11rb::{errors::ReplyError, protocol::ErrorKind};
        match self.connection.destroy_window(window) {
            Ok(cookie) => match cookie.check() {
                Ok(()) => true,
                Err(ReplyError::X11Error(error)) if error.error_kind == ErrorKind::Window => true,
                _ => false,
            },
            Err(_) => false,
        }
    }
    fn close_readers(&mut self) -> bool {
        let mut retained = Vec::new();
        for window in self.readers.drain(..).collect::<Vec<_>>() {
            if !self.destroy(window) {
                retained.push(window);
            }
        }
        self.readers = retained;
        self.readers.is_empty()
    }
    fn release(&mut self) -> bool {
        // Destroy only our own XIDs: no racy SetSelectionOwner(None) can clear another app's copy.
        if !self.close_readers() || !self.destroy(self.window) {
            return false;
        }
        self.text = None;
        self.connection.sync().is_ok()
    }
}
