//! Retained portal source identity; no restoration token and no node-id reconnection.
use super::{
    pipewire_frame::FrameOwner,
    portal::Portal,
    portal_request::{self, PATH, SessionCreation},
    region_picker::{Crop, RegionPicker},
};
use crate::{
    backend::{CallContext, new_id},
    protocol::*,
};
use futures_util::{FutureExt, StreamExt};
use std::{collections::HashMap, time::Duration};
use zbus::{
    Proxy,
    proxy::SignalStream,
    zvariant::{OwnedFd, OwnedObjectPath, OwnedValue, Value},
};

const SCREENCAST: &str = "org.freedesktop.portal.ScreenCast";
const SESSION: &str = "org.freedesktop.portal.Session";

struct Original {
    target: Target,
    path: OwnedObjectPath,
    creation: SessionCreation,
    closed: bool,
    closed_signal: SignalStream<'static>,
    serial: Option<u64>,
    frame: Option<FrameOwner>,
    crop: Option<Crop>,
}

#[derive(Default)]
pub(super) struct ScreenCast {
    sessions: HashMap<String, Original>,
    picker: RegionPicker,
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

impl ScreenCast {
    pub fn select(
        &mut self,
        portal: &mut Portal,
        kind: TargetKind,
        ctx: &CallContext,
    ) -> Result<Target> {
        if self.sessions.len() >= 8 {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        let source: u32 = match kind {
            TargetKind::Window => 2,
            TargetKind::Display | TargetKind::Region => 1,
            _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
        };
        portal.connect(ctx)?;
        let connection = portal.connection.as_ref().ok_or_else(invalid)?.clone();
        let owner = portal.service_owner.as_ref().ok_or_else(invalid)?.clone();
        let target = Target {
            id: new_id(),
            revision: 1,
            kind,
            label: if kind == TargetKind::Window {
                "Portal selected window"
            } else {
                "Portal selected display"
            }
            .to_owned(),
        };
        let id = target.id.clone();
        let result = portal.runtime.block_on(async {
            tokio::time::timeout(ctx.remaining(), async {
                let proxy = Proxy::new(&connection, owner.as_str(), PATH, SCREENCAST)
                    .await
                    .map_err(unavailable)?;
                let version: u32 = proxy.get_property("version").await.map_err(unavailable)?;
                // Older node IDs can be reused; they do not establish a retained original source.
                if version < 6 {
                    return Err(Failure::Rejected(RejectReason::Unsupported));
                }
                let available: u32 = proxy
                    .get_property("AvailableSourceTypes")
                    .await
                    .map_err(unavailable)?;
                if available & source == 0 {
                    return Err(Failure::Rejected(RejectReason::Unsupported));
                }
                let session_token = token();
                let path = portal_request::object_path(&connection, "session", &session_token)?;
                let session =
                    Proxy::new_owned(connection.clone(), owner.clone(), path.clone(), SESSION)
                        .await
                        .map_err(unavailable)?;
                let closed_signal = session
                    .receive_signal("Closed")
                    .await
                    .map_err(unavailable)?;
                let creation = SessionCreation::default();
                self.sessions.insert(
                    id.clone(),
                    Original {
                        target: target.clone(),
                        path: path.clone(),
                        creation: creation.clone(),
                        closed: false,
                        closed_signal,
                        serial: None,
                        frame: None,
                        crop: None,
                    },
                );
                let request_token = token();
                let mut options = HashMap::new();
                options.insert("handle_token", Value::from(request_token.as_str()));
                options.insert("session_handle_token", Value::from(session_token.as_str()));
                portal_request::request(
                    &connection,
                    &owner,
                    &mut portal.requests,
                    SCREENCAST,
                    "CreateSession",
                    &request_token,
                    &(options,),
                    ctx,
                    Some((&path, &creation)),
                )
                .await?;
                let request_token = token();
                let mut options = HashMap::new();
                options.insert("handle_token", Value::from(request_token.as_str()));
                options.insert("types", Value::from(source));
                options.insert("multiple", Value::from(false));
                options.insert("persist_mode", Value::from(0u32));
                portal_request::request(
                    &connection,
                    &owner,
                    &mut portal.requests,
                    SCREENCAST,
                    "SelectSources",
                    &request_token,
                    &(path.clone(), options),
                    ctx,
                    None,
                )
                .await?;
                let request_token = token();
                let options =
                    HashMap::from([("handle_token", Value::from(request_token.as_str()))]);
                let started = portal_request::request(
                    &connection,
                    &owner,
                    &mut portal.requests,
                    SCREENCAST,
                    "Start",
                    &request_token,
                    &(path.clone(), "", options),
                    ctx,
                    None,
                )
                .await?;
                let streams: Vec<(u32, HashMap<String, OwnedValue>)> = started
                    .get("streams")
                    .ok_or_else(invalid)?
                    .try_clone()
                    .map_err(unknown)?
                    .try_into()
                    .map_err(unknown)?;
                if streams.len() != 1 {
                    return Err(invalid());
                }
                let properties = &streams[0].1;
                let actual_source: u32 = properties
                    .get("source_type")
                    .ok_or_else(invalid)?
                    .try_into()
                    .map_err(unknown)?;
                let serial: u64 = properties
                    .get("pipewire-serial")
                    .ok_or_else(invalid)?
                    .try_into()
                    .map_err(unknown)?;
                if actual_source != source || serial == 0 {
                    return Err(invalid());
                }
                self.sessions.get_mut(&id).ok_or_else(invalid)?.serial = Some(serial);
                ctx.check()?;
                Ok(target)
            })
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
        });
        let result = result.and_then(|mut target| {
            if kind == TargetKind::Region {
                let report = self.capture(portal, &id, ctx);
                if !report.action_closed { return Err(Failure::Unknown(UnknownReason::Communication)); }
                let crop = self.picker.pick(report.result?, ctx)?;
                self.validate(portal, &target)?;
                target.label = format!("Region {}×{} at {},{} on the locally previewed monitor {}×{}; monitor acquired, only region delivered",
                    crop.width,crop.height,crop.x,crop.y,crop.source_width,crop.source_height);
                let original = self.sessions.get_mut(&id).ok_or_else(invalid)?;
                original.crop = Some(crop);
                original.target = target.clone();
            }
            Ok(target)
        });
        if result.is_err() {
            portal.close_requests(None);
            self.close_one(portal, &id);
        }
        result
    }

    pub fn contains(&self, id: &str) -> bool {
        self.sessions.contains_key(id)
    }

    pub fn settled(&self) -> bool {
        self.picker.settled()
            && self
                .sessions
                .values()
                .all(|original| original.serial.is_some() && original.frame.is_none())
    }

    pub fn validate(&mut self, portal: &Portal, target: &Target) -> Result<()> {
        let original = self.sessions.get_mut(&target.id).ok_or_else(invalid)?;
        if original.target != *target || original.serial.is_none() {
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
            Ok::<_, Failure>(())
        })?;
        if original.closed {
            Err(invalid())
        } else {
            Ok(())
        }
    }

    pub fn capture(&mut self, portal: &Portal, id: &str, ctx: &CallContext) -> ActionReport {
        let result = self.capture_inner(portal, id, ctx);
        let closed = self.sessions.get_mut(id).is_none_or(|original| {
            let closed = original.frame.as_mut().is_none_or(FrameOwner::close);
            if closed {
                original.frame = None;
            }
            closed
        });
        ActionReport {
            result,
            action_closed: closed,
            inputs_released: true,
        }
    }

    fn capture_inner(&mut self, portal: &Portal, id: &str, ctx: &CallContext) -> Result<Payload> {
        let target = self.sessions.get(id).ok_or_else(invalid)?.target.clone();
        self.validate(portal, &target)?;
        let original = self.sessions.get_mut(id).ok_or_else(invalid)?;
        if original.frame.is_some() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        let connection = portal.connection.as_ref().ok_or_else(invalid)?;
        let owner = portal.service_owner.as_deref().ok_or_else(invalid)?;
        let fd: OwnedFd = portal.runtime.block_on(async {
            tokio::time::timeout(ctx.remaining().min(Duration::from_secs(3)), async {
                let proxy = Proxy::new(connection, owner, PATH, SCREENCAST)
                    .await
                    .map_err(unknown)?;
                let options = HashMap::<&str, Value<'_>>::new();
                proxy
                    .call("OpenPipeWireRemote", &(original.path.clone(), options))
                    .await
                    .map_err(unknown)
            })
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
        })?;
        ctx.check()?;
        original.frame = Some(FrameOwner::new(
            fd.into(),
            original.serial.ok_or_else(invalid)?,
            original.crop,
            ctx,
        )?);
        let payload = original.frame.as_mut().ok_or_else(invalid)?.capture(ctx)?;
        self.validate(portal, &target)?;
        ctx.check()?;
        Ok(payload)
    }

    fn close_one(&mut self, portal: &Portal, id: &str) -> bool {
        let Some(original) = self.sessions.get_mut(id) else {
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
        let stream_closed = original.frame.as_mut().is_none_or(FrameOwner::close);
        if original.closed && !original.creation.conflicting() && stream_closed {
            // The zbus Closed subscription schedules unsubscription on Tokio.
            let _runtime = portal.runtime.enter();
            self.sessions.remove(id);
            true
        } else {
            false
        }
    }

    pub fn close(&mut self, portal: &Portal) -> bool {
        let ids: Vec<_> = self.sessions.keys().cloned().collect();
        let mut closed = self.picker.close();
        for id in ids {
            closed &= self.close_one(portal, &id);
        }
        closed
    }
}

fn poll_closed(original: &mut Original) {
    if let Some(Some(_)) = original.closed_signal.next().now_or_never() {
        original.closed = true;
    }
}
