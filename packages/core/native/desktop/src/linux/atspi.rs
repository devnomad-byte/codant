//! AT-SPI identities are chosen independently of portal images; titles never join the two.
#[path = "atspi_actions.rs"]
mod actions;
#[path = "atspi_tree.rs"]
mod tree;

use crate::{
    backend::{CallContext, new_id},
    protocol::*,
};
use atspi::{AccessibilityConnection, ObjectRefOwned, State, proxy::accessible::AccessibleProxy};
use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};
use tokio::runtime::Runtime;
use zbus::{Connection, proxy::CacheProperties};

struct Original {
    target: Target,
    object: ObjectRefOwned,
    application: ObjectRefOwned,
}
struct Control {
    object: ObjectRefOwned,
    target_id: String,
    role: String,
    name: String,
}
struct Pending {
    future: Option<Pin<Box<dyn Future<Output = Result<bool>>>>>,
    uncertain: bool,
}

#[derive(Default)]
pub(super) struct Atspi {
    connection: Option<AccessibilityConnection>,
    targets: HashMap<String, Original>,
    controls: HashMap<String, Control>,
    pending: Option<Pending>,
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

async fn accessible<'a>(
    connection: &'a Connection,
    object: &'a ObjectRefOwned,
) -> Result<AccessibleProxy<'a>> {
    AccessibleProxy::builder(connection)
        .destination(object.name_as_str().ok_or_else(invalid)?)
        .map_err(unavailable)?
        .path(object.path_as_str())
        .map_err(unavailable)?
        .cache_properties(CacheProperties::No)
        .build()
        .await
        .map_err(unavailable)
}

impl Atspi {
    fn connect(&mut self, runtime: &Runtime, ctx: &CallContext) -> Result<()> {
        ctx.check()?;
        if self.connection.is_some() {
            return Ok(());
        }
        self.connection = Some(runtime.block_on(async {
            tokio::time::timeout(
                ctx.remaining().min(Duration::from_secs(3)),
                AccessibilityConnection::new(),
            )
            .await
            .map_err(unavailable)?
            .map_err(unavailable)
        })?);
        ctx.check()
    }

    pub fn targets(
        &mut self,
        runtime: &Runtime,
        kind: TargetKind,
        ctx: &CallContext,
    ) -> Result<TargetList> {
        if !matches!(kind, TargetKind::Window | TargetKind::Application) {
            return Err(Failure::Rejected(RejectReason::Unsupported));
        }
        self.connect(runtime, ctx)?;
        let atspi = self.connection.as_ref().ok_or_else(invalid)?;
        let entries = runtime.block_on(async {
            tokio::time::timeout(ctx.remaining(), async {
                let registry = atspi
                    .root_accessible_on_registry()
                    .await
                    .map_err(unavailable)?;
                let count = registry.child_count().await.map_err(unavailable)?.max(0);
                let mut entries = Vec::new();
                let mut truncated = count > 32;
                for index in 0..count.min(32) {
                    ctx.check()?;
                    let app = registry
                        .get_child_at_index(index)
                        .await
                        .map_err(unavailable)?;
                    if app.is_null() {
                        continue;
                    }
                    let proxy = accessible(atspi.connection(), &app).await?;
                    if kind == TargetKind::Application {
                        let name = proxy.name().await.map_err(unavailable)?;
                        entries.push((app.clone(), app, name));
                    } else {
                        let children = proxy.child_count().await.map_err(unavailable)?.max(0);
                        for index in 0..children.min(16) {
                            if entries.len() >= 32 {
                                truncated = true;
                                break;
                            }
                            ctx.check()?;
                            let object =
                                proxy.get_child_at_index(index).await.map_err(unavailable)?;
                            if object.is_null() {
                                continue;
                            }
                            let window = accessible(atspi.connection(), &object).await?;
                            let role = window.get_role().await.map_err(unavailable)?;
                            if !matches!(
                                role,
                                atspi::Role::Frame | atspi::Role::Window | atspi::Role::Dialog
                            ) {
                                continue;
                            }
                            let name = window.name().await.map_err(unavailable)?;
                            entries.push((object.clone(), app.clone(), name));
                        }
                    }
                    if entries.len() >= 32 {
                        truncated |= index + 1 < count;
                        break;
                    }
                }
                Ok::<_, Failure>((entries, truncated))
            })
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
        })?;
        let mut targets = Vec::new();
        for (object, application, name) in entries.0 {
            let existing = self
                .targets
                .values()
                .find(|original| original.object == object && original.target.kind == kind);
            if let Some(existing) = existing {
                targets.push(existing.target.clone());
                continue;
            }
            if self.targets.len() >= 64 {
                return Err(Failure::Rejected(RejectReason::TooLarge));
            }
            let label: String = name
                .chars()
                .filter(|value| !value.is_control())
                .take(40)
                .collect();
            let target = Target {
                id: new_id(),
                revision: 1,
                kind,
                label: format!("Application controls: {label}"),
            };
            self.targets.insert(
                target.id.clone(),
                Original {
                    target: target.clone(),
                    object,
                    application,
                },
            );
            targets.push(target);
        }
        Ok(TargetList {
            targets,
            truncated: entries.1,
        })
    }

    pub fn contains(&self, id: &str) -> bool {
        self.targets.contains_key(id)
    }
    pub fn settled(&self) -> bool {
        self.pending.is_none()
    }

    pub fn select(&mut self, runtime: &Runtime, kind: TargetKind, id: &str) -> Result<Target> {
        let target = self.targets.get(id).ok_or_else(invalid)?.target.clone();
        if target.kind != kind {
            return Err(invalid());
        }
        self.validate(runtime, &target)?;
        Ok(target)
    }

    pub fn validate(&self, runtime: &Runtime, target: &Target) -> Result<()> {
        let original = self.targets.get(&target.id).ok_or_else(invalid)?;
        if original.target != *target {
            return Err(invalid());
        }
        let connection = self.connection.as_ref().ok_or_else(invalid)?.connection();
        runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(1), async {
                let proxy = accessible(connection, &original.object).await?;
                if proxy
                    .get_state()
                    .await
                    .map_err(unavailable)?
                    .contains(State::Defunct)
                {
                    return Err(invalid());
                }
                let application = proxy.get_application().await.map_err(unavailable)?;
                if application != original.application {
                    return Err(invalid());
                }
                Ok(())
            })
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
        })
    }

    pub fn action(
        &mut self,
        runtime: &Runtime,
        action: &Action,
        ctx: &CallContext,
    ) -> ActionReport {
        if self.pending.is_some() {
            return ActionReport {
                result: Err(Failure::Rejected(RejectReason::Busy)),
                action_closed: false,
                inputs_released: true,
            };
        }
        if let Err(error) = ctx.check() {
            return ActionReport::settled(Err(error));
        }
        if let Action::Inspect { target_id } = action {
            return ActionReport::settled(self.inspect(runtime, target_id, ctx));
        }
        let prepared = self.prepare_action(runtime, action, ctx);
        let future = match prepared {
            Ok(future) => future,
            Err(error) => return ActionReport::settled(Err(error)),
        };
        self.pending = Some(Pending {
            future: Some(future),
            uncertain: false,
        });
        let result = self.wait_action(runtime, ctx);
        ActionReport {
            result: result.map(|_| Payload::Effect {
                acceptance: "apiReturned",
            }),
            action_closed: self.pending.is_none(),
            inputs_released: true,
        }
    }

    fn wait_action(&mut self, runtime: &Runtime, ctx: &CallContext) -> Result<()> {
        let pending = self.pending.as_mut().ok_or_else(invalid)?;
        if pending.uncertain {
            return Err(Failure::Unknown(UnknownReason::Communication));
        }
        let future = pending.future.as_mut().ok_or_else(invalid)?;
        let result = runtime.block_on(async {
            loop {
                tokio::select! {
                    result = &mut *future => { return Some(result); }
                    _ = tokio::time::sleep(Duration::from_millis(20)) => {
                        if ctx.check().is_err() { return None; }
                    }
                }
            }
        });
        match result {
            Some(Ok(accepted)) => {
                self.pending = None;
                if accepted {
                    Ok(())
                } else {
                    Err(Failure::Rejected(RejectReason::Unavailable))
                }
            }
            Some(Err(error @ (Failure::Rejected(_) | Failure::PartialInput { .. }))) => {
                self.pending = None;
                Err(error)
            }
            Some(Err(error)) => {
                pending.future = None;
                pending.uncertain = true;
                Err(error)
            }
            None => Err(Failure::Unknown(UnknownReason::Timeout)),
        }
    }

    pub fn close(&mut self, runtime: &Runtime, ctx: &CallContext) -> bool {
        if self.pending.is_some() {
            let settle = CallContext::new(
                Arc::new(AtomicBool::new(false)),
                ctx.remaining().min(Duration::from_secs(1)),
            );
            let _ = self.wait_action(runtime, &settle);
            if self.pending.is_some() {
                return false;
            }
        }
        let Some(connection) = self.connection.as_ref() else {
            return true;
        };
        let closed = runtime.block_on(async {
            tokio::time::timeout(
                Duration::from_secs(1),
                connection.connection().clone().close(),
            )
            .await
            .is_ok_and(|result| result.is_ok())
        });
        if closed {
            self.connection = None;
            self.controls.clear();
            self.targets.clear();
        }
        closed
    }
}
