//! Explicit host confirmation through original notification actions, never wire-supplied approval.
use crate::{
    backend::{CallContext, new_id},
    protocol::*,
};
use futures_util::{FutureExt, StreamExt};
use std::{collections::HashMap, time::Duration};
use tokio::runtime::{Handle, Runtime};
use zbus::{Connection, Proxy, proxy::SignalStream, zvariant::Value};

const SERVICE: &str = "org.freedesktop.Notifications";
const PATH: &str = "/org/freedesktop/Notifications";

struct Pending {
    id: Option<u32>,
    closed: Option<SignalStream<'static>>,
    runtime: Handle,
}

impl Drop for Pending {
    fn drop(&mut self) {
        // zbus schedules removal of the signal's match rule when the stream is dropped.
        let _entered = self.runtime.enter();
        drop(self.closed.take());
    }
}
#[derive(Default)]
pub(super) struct Confirmation {
    connection: Option<Connection>,
    owner: Option<String>,
    pending: Option<Pending>,
}

fn unavailable(_: impl std::fmt::Display) -> Failure {
    Failure::Rejected(RejectReason::Unavailable)
}
fn unknown(_: impl std::fmt::Display) -> Failure {
    Failure::Unknown(UnknownReason::Communication)
}

impl Confirmation {
    pub fn settled(&self) -> bool {
        self.pending.is_none()
    }

    pub fn ask(
        &mut self,
        runtime: &Runtime,
        title: &str,
        body: &str,
        choices: &[(String, String)],
        ctx: &CallContext,
    ) -> Result<Option<String>> {
        ctx.check()?;
        if self.pending.is_some() {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        if body.len() > 8192 || choices.is_empty() || choices.len() > 32 {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        self.connect(runtime, ctx)?;
        let connection = self
            .connection
            .as_ref()
            .ok_or_else(|| unavailable("connection"))?
            .clone();
        let owner = self
            .owner
            .as_ref()
            .ok_or_else(|| unavailable("owner"))?
            .clone();
        let result = runtime.block_on(async {
            tokio::time::timeout(ctx.remaining(), async {
                let proxy = Proxy::new_owned(connection, owner, PATH, SERVICE).await.map_err(unavailable)?;
                let capabilities: Vec<String> = proxy.call("GetCapabilities", &()).await.map_err(unavailable)?;
                if !capabilities.iter().any(|value| value == "actions") {
                    return Err(Failure::Rejected(RejectReason::Unsupported));
                }
                let mut actions = proxy.receive_signal("ActionInvoked").await.map_err(unavailable)?;
                let closed = proxy.receive_signal("NotificationClosed").await.map_err(unavailable)?;
                let mut keys = HashMap::new();
                let mut buttons = Vec::new();
                for (value, label) in choices {
                    let key = new_id();
                    keys.insert(key.clone(), value.clone());
                    buttons.push(key); buttons.push(label.clone());
                }
                buttons.push("cancel".to_owned()); buttons.push("Deny / Cancel".to_owned());
                let hints = HashMap::from([("urgency", Value::from(2u8)), ("resident", Value::from(true))]);
                self.pending = Some(Pending {
                    id: None,
                    closed: Some(closed),
                    runtime: runtime.handle().clone(),
                });
                let id: u32 = proxy.call("Notify", &("Codant", 0u32, "", title,
                    escape(body), buttons, hints, 120_000i32)).await.map_err(unknown)?;
                self.pending.as_mut().ok_or_else(|| unknown("pending notification"))?.id = Some(id);
                loop {
                    tokio::select! {
                        biased;
                        action = actions.next() => {
                            let action = action.ok_or_else(|| unknown("notification action"))?;
                            let (actual, key): (u32, String) = action.body().deserialize().map_err(unknown)?;
                            if actual != id { continue; }
                            ctx.check()?;
                            return Ok(keys.get(&key).cloned());
                        }
                        closed = self.pending.as_mut().and_then(|pending| pending.closed.as_mut())
                            .ok_or_else(|| unknown("notification owner"))?.next() => {
                            let closed = closed.ok_or_else(|| unknown("notification closed"))?;
                            let (actual, _reason): (u32, u32) = closed.body().deserialize().map_err(unknown)?;
                            if actual == id { self.pending = None; return Ok(None); }
                        }
                        _ = tokio::time::sleep(Duration::from_millis(20)) => { ctx.check()?; }
                    }
                }
            }).await.map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
        });
        if !self.close_prompt(runtime) {
            return Err(Failure::Unknown(UnknownReason::ReleaseUnconfirmed));
        }
        ctx.check()?;
        result
    }

    fn connect(&mut self, runtime: &Runtime, ctx: &CallContext) -> Result<()> {
        if self.connection.is_some() {
            return Ok(());
        }
        let (connection, owner) = runtime.block_on(async {
            tokio::time::timeout(ctx.remaining().min(Duration::from_secs(3)), async {
                let connection = zbus::connection::Builder::session()
                    .map_err(unavailable)?
                    .max_queued(32)
                    .build()
                    .await
                    .map_err(unavailable)?;
                let dbus = zbus::fdo::DBusProxy::new(&connection)
                    .await
                    .map_err(unavailable)?;
                // Only an existing user desktop notification service can act as confirmation UI.
                let owner = dbus
                    .get_name_owner(SERVICE.try_into().map_err(unavailable)?)
                    .await
                    .map_err(unavailable)?
                    .to_string();
                Ok::<_, Failure>((connection, owner))
            })
            .await
            .map_err(unavailable)?
        })?;
        self.connection = Some(connection);
        self.owner = Some(owner);
        Ok(())
    }

    fn close_prompt(&mut self, runtime: &Runtime) -> bool {
        let Some(pending) = self.pending.as_mut() else {
            return true;
        };
        let (Some(id), Some(connection), Some(owner)) = (pending.id, &self.connection, &self.owner)
        else {
            return false;
        };
        let Some(closed_stream) = pending.closed.as_mut() else {
            return false;
        };
        let closed = runtime.block_on(async {
            tokio::task::yield_now().await;
            for _ in 0..32 {
                let Some(Some(signal)) = closed_stream.next().now_or_never() else {
                    break;
                };
                if signal
                    .body()
                    .deserialize::<(u32, u32)>()
                    .is_ok_and(|(actual, _)| actual == id)
                {
                    return true;
                }
            }
            tokio::time::timeout(Duration::from_secs(1), async {
                let proxy = Proxy::new(connection, owner.as_str(), PATH, SERVICE).await?;
                proxy.call::<_, _, ()>("CloseNotification", &(id,)).await
            })
            .await
            .is_ok_and(|result| result.is_ok())
        });
        if closed {
            self.pending = None;
        }
        closed
    }

    pub fn close(&mut self, runtime: &Runtime) -> bool {
        if !self.close_prompt(runtime) {
            return false;
        }
        let Some(connection) = &self.connection else {
            return true;
        };
        let closed = runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(1), connection.clone().close())
                .await
                .is_ok_and(|result| result.is_ok())
        });
        if closed {
            self.connection = None;
            self.owner = None;
        }
        closed
    }
}

fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
