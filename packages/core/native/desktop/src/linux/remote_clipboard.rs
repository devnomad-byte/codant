//! Clipboard uses its own zero-device portal session, never a desktop-input grant.
use super::super::clipboard_io;
use super::*;
use std::sync::{
    Arc, RwLock,
    atomic::{AtomicBool, Ordering},
};
use tokio::{runtime::Runtime, task::JoinHandle};
use zbus::zvariant::OwnedFd;

const CLIPBOARD: &str = "org.freedesktop.portal.Clipboard";
const TEXT: &str = "text/plain;charset=utf-8";
const PLAIN_TEXT: &str = "text/plain";
const UTF8_STRING: &str = "UTF8_STRING";
const PNG: &str = "image/png";
const PORTAL_FAILED: &str = "org.freedesktop.portal.Error.Failed";
type PendingRead = Pin<Box<dyn Future<Output = Result<zbus::Result<OwnedFd>>>>>;

pub(super) async fn require_portals(connection: &Connection, owner: &str) -> Result<()> {
    use zbus::fdo::{Error, PropertiesProxy};

    let properties = PropertiesProxy::new(connection, owner, PATH)
        .await
        .map_err(unavailable)?;
    for (interface, minimum) in [(REMOTE, 2u32), (CLIPBOARD, 1u32)] {
        let name = interface.try_into().map_err(unavailable)?;
        let version = properties.get(name, "version").await.map_err(|error| {
            // GDBus also uses InvalidArgs for a missing interface or property.
            match error {
                Error::UnknownInterface(_) | Error::UnknownProperty(_) | Error::InvalidArgs(_) => {
                    Failure::Rejected(RejectReason::Unsupported)
                }
                other => unavailable(other),
            }
        })?;
        if u32::try_from(version).map_err(unavailable)? < minimum {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
    }
    Ok(())
}

pub(super) struct ClipboardState {
    pub started: bool,
    changes: SignalStream<'static>,
    transfers: Option<SignalStream<'static>>,
    types: Option<Vec<String>>,
    text: Arc<RwLock<Option<String>>>,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<Result<()>>>,
    worker_unknown: bool,
    read: Option<PendingRead>,
    read_unknown: bool,
}
impl ClipboardState {
    pub(super) fn ready(&self) -> bool {
        self.started
            && !self.worker_unknown
            && self.read.is_none()
            && !self.read_unknown
            && self
                .worker
                .as_ref()
                .is_some_and(|worker| !worker.is_finished())
    }
    fn read_closed(&self) -> bool {
        self.read.is_none() && !self.read_unknown
    }
}

impl RemoteDesktop {
    pub(super) async fn prepare_clipboard(
        &mut self,
        connection: &Connection,
        owner: &str,
        path: &OwnedObjectPath,
    ) -> Result<()> {
        let proxy = Proxy::new_owned(connection.clone(), owner.to_owned(), PATH, CLIPBOARD)
            .await
            .map_err(unavailable)?;
        let changes = proxy
            .receive_signal("SelectionOwnerChanged")
            .await
            .map_err(unavailable)?;
        let transfers = proxy
            .receive_signal("SelectionTransfer")
            .await
            .map_err(unavailable)?;
        self.original.as_mut().ok_or_else(invalid)?.clipboard = Some(ClipboardState {
            started: false,
            changes,
            transfers: Some(transfers),
            types: None,
            text: Arc::new(RwLock::new(None)),
            stop: Arc::new(AtomicBool::new(false)),
            worker: None,
            worker_unknown: false,
            read: None,
            read_unknown: false,
        });
        let options = HashMap::<&str, Value<'_>>::new();
        proxy
            .call::<_, _, ()>("RequestClipboard", &(path.clone(), options))
            .await
            .map_err(unknown)
    }

    pub(super) fn start_clipboard(
        &mut self,
        runtime: &Runtime,
        connection: Connection,
        owner: String,
    ) -> Result<()> {
        let original = self.original.as_mut().ok_or_else(invalid)?;
        let state = original.clipboard.as_mut().ok_or_else(invalid)?;
        let mut transfers = state.transfers.take().ok_or_else(invalid)?;
        let path = original.path.clone();
        let text = state.text.clone();
        let stop = state.stop.clone();
        state.worker = Some(runtime.spawn(async move {
            let proxy = Proxy::new_owned(connection, owner, PATH, CLIPBOARD)
                .await
                .map_err(unknown)?;
            loop {
                if stop.load(Ordering::Acquire) {
                    return Ok(());
                }
                let message = tokio::select! {
                    next=transfers.next()=>next.ok_or_else(|| unknown("transfer stream closed"))?,
                    _=tokio::time::sleep(Duration::from_millis(10))=>continue,
                };
                let (session, mime, serial): (OwnedObjectPath, String, u32) =
                    message.body().deserialize().map_err(unknown)?;
                if session != path {
                    continue;
                }
                let content = if matches!(mime.as_str(), TEXT | PLAIN_TEXT) {
                    text.read().map_err(unknown)?.clone()
                } else {
                    None
                };
                let transferred = if let Some(content) = content {
                    // The original worker owns this call until its descriptor actually arrives.
                    // close observes the same JoinHandle; a timeout cannot abandon a late FD.
                    match proxy
                        .call::<_, _, OwnedFd>("SelectionWrite", &(path.clone(), serial))
                        .await
                    {
                        Ok(fd) => clipboard_io::write(fd.into(), &content, &stop)
                            .await
                            .is_ok(),
                        _ => false,
                    }
                } else {
                    false
                };
                // A failed/cancelled transfer still closes its original FD and sends its original serial.
                tokio::time::timeout(
                    Duration::from_secs(1),
                    proxy.call::<_, _, ()>(
                        "SelectionWriteDone",
                        &(path.clone(), serial, transferred),
                    ),
                )
                .await
                .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
                .map_err(unknown)?;
            }
        }));
        state.started = true;
        Ok(())
    }

    pub fn clipboard_action(
        &mut self,
        portal: &Portal,
        action: &Action,
        ctx: &CallContext,
    ) -> ActionReport {
        let result = self.clipboard_inner(portal, action, ctx);
        let closed = self.original.as_ref().is_none_or(|original| {
            original.pending.is_none()
                && !original.uncertain
                && original
                    .clipboard
                    .as_ref()
                    .is_none_or(ClipboardState::read_closed)
        });
        ActionReport {
            result,
            action_closed: closed,
            inputs_released: true,
        }
    }

    fn clipboard_inner(
        &mut self,
        portal: &Portal,
        action: &Action,
        ctx: &CallContext,
    ) -> Result<Payload> {
        let original = self.original.as_ref().ok_or_else(invalid)?;
        let target = original.target.clone();
        if target.kind != TargetKind::Clipboard || target.id != action.target_id() {
            return Err(invalid());
        }
        self.validate(portal, &target)?;
        let connection = portal.connection.as_ref().ok_or_else(invalid)?.clone();
        let owner = portal.service_owner.as_ref().ok_or_else(invalid)?.clone();
        let original = self.original.as_mut().ok_or_else(invalid)?;
        let path = original.path.clone();
        let state = original.clipboard.as_mut().ok_or_else(invalid)?;
        if state.worker_unknown || state.worker.as_ref().is_none_or(JoinHandle::is_finished) {
            return Err(Failure::Unknown(UnknownReason::Communication));
        }
        match action {
            Action::ClipboardRead { format, .. } => {
                let image = matches!(format, ClipboardFormat::Image);
                let payload = portal.runtime.block_on(async {
                    tokio::time::timeout(ctx.remaining(), async {
                        tokio::task::yield_now().await;
                        for _ in 0..32 {
                            let Some(Some(message)) = state.changes.next().now_or_never() else {
                                break;
                            };
                            let (session, options): (OwnedObjectPath, HashMap<String, OwnedValue>) =
                                message.body().deserialize().map_err(unknown)?;
                            if session == path {
                                state.types = None;
                                state.types = options
                                    .get("mime_types")
                                    .map(|types| types.try_clone()?.try_into())
                                    .transpose()
                                    .map_err(unknown)?;
                            }
                        }
                        if state.types.as_ref().is_some_and(|types| types.len() > 64) {
                            return Err(Failure::Rejected(RejectReason::TooLarge));
                        }
                        let mimes = read_mimes(state.types.as_deref(), image);
                        if mimes.is_empty() {
                            return Err(Failure::Rejected(RejectReason::Unavailable));
                        }
                        ctx.check()?;
                        let proxy =
                            Proxy::new_owned(connection.clone(), owner.clone(), PATH, CLIPBOARD)
                                .await
                                .map_err(unknown)?;
                        for mime in mimes {
                            ctx.check()?;
                            let path = path.clone();
                            let proxy = proxy.clone();
                            let admission = CallContext {
                                cancelled: ctx.cancelled.clone(),
                                deadline: ctx.deadline,
                            };
                            state.read = Some(Box::pin(async move {
                                // Close may drain a pending call, but cannot admit a new one.
                                admission.check()?;
                                Ok(proxy.call("SelectionRead", &(path, mime)).await)
                            }));
                            if let Some(fd) = wait_read(state, ctx).await? {
                                return clipboard_io::read(fd.into(), image, ctx).await;
                            }
                        }
                        Err(Failure::Rejected(RejectReason::Unavailable))
                    })
                    .await
                    .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
                })?;
                self.validate(portal, &target)?;
                ctx.check()?;
                Ok(payload)
            }
            Action::ClipboardWrite { text, .. } => {
                if !crate::validation::text(text) {
                    return Err(Failure::Rejected(RejectReason::TooLarge));
                }
                let proxy = portal
                    .runtime
                    .block_on(Proxy::new_owned(connection, owner, PATH, CLIPBOARD))
                    .map_err(unknown)?;
                ctx.check()?;
                *state.text.write().map_err(unknown)? = Some(text.clone());
                original.pending = Some(Box::pin(async move {
                    let options =
                        HashMap::from([("mime_types", Value::from(vec![TEXT, PLAIN_TEXT]))]);
                    proxy.call("SetSelection", &(path, options)).await
                }));
                self.wait_pending(portal, ctx)?;
                self.validate(portal, &target)?;
                ctx.check()?;
                Ok(Payload::Effect {
                    acceptance: "apiReturned",
                })
            }
            _ => Err(Failure::Rejected(RejectReason::Unsupported)),
        }
    }

    pub(super) fn close_clipboard(&mut self, portal: &Portal) -> bool {
        let Some(state) = self
            .original
            .as_mut()
            .and_then(|original| original.clipboard.as_mut())
        else {
            return true;
        };
        state.stop.store(true, Ordering::Release);
        if state.read.is_some() {
            let release =
                CallContext::new(Arc::new(AtomicBool::new(false)), Duration::from_secs(2));
            // Late original descriptors are received and dropped here, never delivered or replayed.
            if portal
                .runtime
                .block_on(wait_read(state, &release))
                .map(drop)
                .is_err()
                && !state.read_closed()
            {
                return false;
            }
        }
        if !state.read_closed() {
            return false;
        }
        if let Some(worker) = state.worker.as_mut() {
            match portal
                .runtime
                .block_on(async { tokio::time::timeout(Duration::from_secs(2), worker).await })
            {
                Ok(Ok(Ok(()))) => state.worker = None,
                Ok(_) => {
                    state.worker = None;
                    state.worker_unknown = true;
                }
                Err(_) => return false,
            }
        }
        if state.worker_unknown {
            return false;
        }
        if let Ok(mut text) = state.text.write() {
            *text = None;
        } else {
            return false;
        }
        true
    }
}

fn read_mimes(types: Option<&[String]>, image: bool) -> Vec<String> {
    let Some(types) = types else {
        // A backend may only signal future selections. Try common formats on the same grant.
        let candidates: &[&str] = if image {
            &[PNG]
        } else {
            &[TEXT, PLAIN_TEXT, UTF8_STRING]
        };
        return candidates.iter().map(|mime| (*mime).to_owned()).collect();
    };
    let offered = if image {
        types.iter().find(|mime| mime.eq_ignore_ascii_case(PNG))
    } else {
        types
            .iter()
            .find(|mime| utf8_plain_type(mime))
            .or_else(|| {
                types
                    .iter()
                    .find(|mime| mime.eq_ignore_ascii_case(PLAIN_TEXT))
            })
            .or_else(|| types.iter().find(|mime| mime.as_str() == UTF8_STRING))
    };
    offered.into_iter().cloned().collect()
}

fn utf8_plain_type(mime: &str) -> bool {
    let Some((media_type, parameter)) = mime.split_once(';') else {
        return false;
    };
    let Some((name, value)) = parameter.split_once('=') else {
        return false;
    };
    let value = value.trim();
    let charset = value
        .strip_prefix('"')
        .and_then(|quoted| quoted.strip_suffix('"'))
        .unwrap_or(value);
    media_type.trim().eq_ignore_ascii_case(PLAIN_TEXT)
        && name.trim().eq_ignore_ascii_case("charset")
        && charset.eq_ignore_ascii_case("utf-8")
}

async fn wait_read(state: &mut ClipboardState, ctx: &CallContext) -> Result<Option<OwnedFd>> {
    if state.read_unknown {
        return Err(Failure::Unknown(UnknownReason::Communication));
    }
    let future = state.read.as_mut().ok_or_else(invalid)?;
    let result = loop {
        ctx.check()?;
        tokio::select! {
            result=&mut *future=>break result,
            _=tokio::time::sleep(Duration::from_millis(10))=>{},
        }
    };
    state.read = None;
    match result? {
        Ok(fd) => Ok(Some(fd)),
        // The frontend collapses a completed backend failure into this reply without an FD.
        Err(zbus::Error::MethodError(name, _, _)) if name.as_str() == PORTAL_FAILED => Ok(None),
        Err(zbus::Error::MethodError(_, _, _)) => Err(Failure::Rejected(RejectReason::Unavailable)),
        Err(error) => {
            state.read_unknown = true;
            Err(unknown(error))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wayland_clipboard_mime_candidates_preserve_the_portal_offer() {
        assert_eq!(read_mimes(None, false), [TEXT, PLAIN_TEXT, UTF8_STRING]);
        assert_eq!(read_mimes(None, true), [PNG]);
        assert!(read_mimes(Some(&[]), false).is_empty());

        let utf8 = "Text/Plain; Charset = \"UTF-8\"";
        let offered = ["text/html", UTF8_STRING, "IMAGE/PNG", PLAIN_TEXT, utf8].map(str::to_owned);
        assert_eq!(read_mimes(Some(&offered), false), [utf8]);
        assert_eq!(read_mimes(Some(&offered), true), ["IMAGE/PNG"]);
        assert_eq!(read_mimes(Some(&offered[..2]), false), [UTF8_STRING]);
        assert!(read_mimes(Some(&["text/plain;charset=latin1".to_owned()]), false).is_empty());
    }
}
