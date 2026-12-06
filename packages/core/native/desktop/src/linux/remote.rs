//! Independent original input/clipboard sessions. An input stream only maps coordinates.
#[path = "remote_clipboard.rs"]
mod clipboard;
#[path = "remote_input.rs"]
mod input;
#[path = "remote_session.rs"]
mod session;
use super::{
    input_sequence::Event,
    portal::Portal,
    portal_request::{self, PATH, SessionCreation},
};
use crate::{
    backend::{CallContext, new_id},
    protocol::*,
};
use futures_util::{FutureExt, StreamExt};
use std::{collections::HashMap, future::Future, pin::Pin, time::Duration};
use zbus::{
    Connection, Proxy,
    proxy::SignalStream,
    zvariant::{OwnedObjectPath, OwnedValue, Value},
};

const REMOTE: &str = "org.freedesktop.portal.RemoteDesktop";
const SCREENCAST: &str = "org.freedesktop.portal.ScreenCast";
const SESSION: &str = "org.freedesktop.portal.Session";
type PendingCall = Pin<Box<dyn Future<Output = zbus::Result<()>>>>;

struct Original {
    target: Target,
    path: OwnedObjectPath,
    creation: SessionCreation,
    closed: bool,
    closed_signal: SignalStream<'static>,
    stream: Option<u32>,
    size: Option<(i32, i32)>,
    keys: Vec<u32>,
    buttons: Vec<u32>,
    pending: Option<PendingCall>,
    uncertain: bool,
    clipboard: Option<clipboard::ClipboardState>,
}

#[derive(Default)]
pub(super) struct RemoteDesktop {
    original: Option<Original>,
}
fn unavailable(_: impl std::fmt::Display) -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}
fn unknown(_: impl std::fmt::Display) -> Failure {
    Failure::Unknown(UnknownReason::Communication)
}
fn invalid() -> Failure {
    Failure::Rejected(RejectReason::InvalidTarget)
}
fn token() -> String {
    format!("codant_{}", new_id().replace('-', ""))
}

impl RemoteDesktop {
    pub fn pending_creation(&self) -> Option<&SessionCreation> {
        self.original
            .as_ref()
            .filter(|original| {
                !original.closed && original.clipboard.is_none() && original.stream.is_none()
            })
            .map(|original| &original.creation)
    }

    pub fn contains(&self, id: &str) -> bool {
        self.original
            .as_ref()
            .is_some_and(|original| original.target.id == id)
    }
    pub fn settled(&self) -> bool {
        self.original.as_ref().is_none_or(|original| {
            (original.stream.is_some()
                || original
                    .clipboard
                    .as_ref()
                    .is_some_and(clipboard::ClipboardState::ready))
                && original.pending.is_none()
                && !original.uncertain
                && original.keys.is_empty()
                && original.buttons.is_empty()
        })
    }

    pub fn validate(&mut self, portal: &Portal, target: &Target) -> Result<()> {
        let original = self.original.as_mut().ok_or_else(invalid)?;
        if original.target != *target
            || (original.stream.is_none()
                && !original
                    .clipboard
                    .as_ref()
                    .is_some_and(clipboard::ClipboardState::ready))
        {
            return Err(invalid());
        }
        portal.runtime.block_on(async {
            tokio::task::yield_now().await;
            poll_closed(original);
            if original.closed {
                return Err(invalid());
            }
            let connection = portal.connection.as_ref().ok_or_else(invalid)?;
            let owner = portal.service_owner.as_deref().ok_or_else(invalid)?;
            tokio::time::timeout(Duration::from_secs(1), async {
                let proxy = Proxy::new(connection, owner, original.path.as_str(), SESSION)
                    .await
                    .map_err(unknown)?;
                proxy
                    .get_property::<u32>("version")
                    .await
                    .map_err(unknown)?;
                Ok::<_, Failure>(())
            })
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))??;
            poll_closed(original);
            if original.closed {
                Err(invalid())
            } else {
                Ok(())
            }
        })
    }

    pub fn close(&mut self, portal: &Portal, ctx: &CallContext) -> bool {
        let clipboard_closed = self.close_clipboard(portal);
        let inputs_released = self.release(portal, ctx);
        let Some(original) = self.original.as_mut() else {
            return true;
        };
        let (Some(connection), Some(owner)) = (&portal.connection, &portal.service_owner) else {
            return false;
        };
        portal.runtime.block_on(async {
            tokio::task::yield_now().await;
            poll_closed(original);
            if !original.closed && !original.creation.may_exist() {
                original.closed = true;
            }
            if !original.closed {
                let closed = tokio::time::timeout(Duration::from_secs(1), async {
                    let proxy =
                        Proxy::new(connection, owner.as_str(), original.path.as_str(), SESSION)
                            .await?;
                    proxy.call::<_, _, ()>("Close", &()).await
                })
                .await
                .is_ok_and(|result| result.is_ok());
                if closed {
                    original.closed = true;
                } else {
                    poll_closed(original);
                }
            }
        });
        if original.closed && !original.creation.conflicting() && inputs_released && clipboard_closed
        {
            // Dropping zbus signal streams schedules unsubscription on Tokio.
            let _runtime = portal.runtime.enter();
            self.original = None;
            true
        } else {
            false
        }
    }
}

fn poll_closed(original: &mut Original) {
    if let Some(Some(_)) = original.closed_signal.next().now_or_never() {
        original.closed = true;
    }
}
