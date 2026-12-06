//! One original portal Request, shared by Screenshot, ScreenCast and RemoteDesktop.
use crate::{backend::CallContext, protocol::*};
use futures_util::{FutureExt, StreamExt};
use std::{cell::Cell, collections::HashMap, rc::Rc, time::Duration};
use zbus::{
    Connection, Proxy,
    proxy::SignalStream,
    zvariant::{DynamicType, OwnedObjectPath, OwnedValue},
};

pub(super) const PATH: &str = "/org/freedesktop/portal/desktop";
const REQUEST: &str = "org.freedesktop.portal.Request";
type Response = (u32, HashMap<String, OwnedValue>);

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum CreationState {
    #[default]
    Absent,
    Possible,
    Conflicting,
}

/// Shared only by an original session and its CreateSession request on the same OS thread.
#[derive(Clone, Default)]
pub(super) struct SessionCreation(Rc<Cell<CreationState>>);

impl SessionCreation {
    pub(super) fn may_exist(&self) -> bool {
        self.0.get() != CreationState::Absent
    }

    pub(super) fn conflicting(&self) -> bool {
        self.0.get() == CreationState::Conflicting
    }
}

pub(super) struct Pending {
    path: OwnedObjectPath,
    handle_verified: bool,
    responses: Option<SignalStream<'static>>,
    creation: Option<(OwnedObjectPath, SessionCreation)>,
}

impl Pending {
    pub(super) fn awaits_creation(&self, original: &SessionCreation) -> bool {
        self.handle_verified
            && self.creation.as_ref().is_some_and(|(_, creation)| {
                creation.0.get() == CreationState::Possible && Rc::ptr_eq(&creation.0, &original.0)
            })
    }

    pub(super) async fn response(&mut self) -> Result<Response> {
        let stream = self.responses.as_mut().ok_or_else(communication)?;
        let signal = stream.next().await.ok_or_else(communication)?;
        let (code, result): Response = signal.body().deserialize().map_err(|_| communication())?;
        if code > 2 {
            return Err(communication());
        }
        if let Some((path, creation)) = &self.creation {
            if code == 0 {
                let handle: Option<&str> = result
                    .get("session_handle")
                    .and_then(|value| value.try_into().ok());
                if handle != Some(path.as_str()) {
                    creation.0.set(CreationState::Conflicting);
                    return Err(communication());
                }
            } else if !creation.conflicting() {
                // A negative CreateSession response cannot publish the original session.
                creation.0.set(CreationState::Absent);
            }
        }
        Ok((code, result))
    }

    pub(super) async fn close(
        &mut self,
        connection: &Connection,
        owner: &str,
        wait_until: Option<tokio::time::Instant>,
    ) -> bool {
        if self.responses.is_some()
            && let Some(Ok(_)) = self.response().now_or_never()
        {
            return true;
        }
        let now = tokio::time::Instant::now();
        let call_limit = now + Duration::from_secs(1);
        let deadline = wait_until.map_or(call_limit, |until| until.min(call_limit));
        if deadline <= now {
            return false;
        }
        let acknowledged = tokio::time::timeout_at(deadline, async {
            let proxy = Proxy::new(connection, owner, self.path.as_str(), REQUEST).await?;
            proxy.call::<_, _, ()>("Close", &()).await
        })
        .await
        .is_ok_and(|result| result.is_ok());
        // A Response that preceded this reply can establish the original session even after stop.
        if self.responses.is_some()
            && let Some(Ok(_)) = self.response().now_or_never()
        {
            return true;
        }
        if acknowledged {
            return true;
        }
        if self.responses.is_some()
            && let Some(deadline) = wait_until
        {
            return tokio::time::timeout_at(deadline, self.response())
                .await
                .is_ok_and(|result| result.is_ok());
        }
        false
    }
}

fn communication() -> Failure {
    Failure::Unknown(UnknownReason::Communication)
}

pub(super) fn object_path(
    connection: &Connection,
    family: &str,
    token: &str,
) -> Result<OwnedObjectPath> {
    let sender = connection
        .unique_name()
        .ok_or(Failure::Rejected(RejectReason::Unavailable))?
        .as_str()
        .trim_start_matches(':')
        .replace('.', "_");
    format!("{PATH}/{family}/{sender}/{token}")
        .try_into()
        .map_err(|_| Failure::Rejected(RejectReason::Unavailable))
}

pub(super) async fn request<B: serde::Serialize + DynamicType>(
    connection: &Connection,
    owner: &str,
    pending: &mut Vec<Pending>,
    interface: &str,
    method: &str,
    token: &str,
    body: &B,
    ctx: &CallContext,
    creation: Option<(&OwnedObjectPath, &SessionCreation)>,
) -> Result<HashMap<String, OwnedValue>> {
    if !pending.is_empty() {
        return Err(Failure::Rejected(RejectReason::Busy));
    }
    let unknown = |_| communication();
    let proxy = Proxy::new(connection, owner, PATH, interface)
        .await
        .map_err(unknown)?;
    let path = object_path(connection, "request", token)?;
    let request =
        Proxy::new_owned(connection.clone(), owner.to_owned(), path.clone(), REQUEST)
            .await
            .map_err(unknown)?;
    let responses = request.receive_signal("Response").await.map_err(unknown)?;
    ctx.check()?;
    if let Some((_, creation)) = creation {
        creation.0.set(CreationState::Possible);
    }
    pending.push(Pending {
        path: path.clone(),
        handle_verified: false,
        responses: Some(responses),
        creation: creation.map(|(path, creation)| (path.clone(), creation.clone())),
    });
    let returned: OwnedObjectPath = tokio::time::timeout(
        ctx.remaining().min(Duration::from_secs(3)),
        proxy.call(method, body),
    )
    .await
    .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
    .map_err(unknown)?;
    if returned != path {
        if let Some((_, creation)) = creation {
            creation.0.set(CreationState::Conflicting);
        }
        pending.insert(
            0,
            Pending {
                path: returned,
                handle_verified: false,
                responses: None,
                creation: None,
            },
        );
        return Err(communication());
    }
    pending[0].handle_verified = true;
    loop {
        tokio::select! {
            response = pending[0].response() => {
                let (code, result) = response?;
                pending.clear();
                ctx.check()?;
                return match code {
                    0 => Ok(result),
                    1 => Err(Failure::Rejected(RejectReason::Cancelled)),
                    _ => Err(Failure::Rejected(RejectReason::Denied)),
                };
            }
            _ = tokio::time::sleep(Duration::from_millis(20)) => { ctx.check()?; }
        }
    }
}
