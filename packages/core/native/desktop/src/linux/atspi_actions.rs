//! Fixed AT-SPI methods only. These never synthesize global input or use clipboard transport.
use super::*;
use atspi::proxy::{
    action::ActionProxy, editable_text::EditableTextProxy, selection::SelectionProxy,
    value::ValueProxy,
};
use zbus::Proxy;

enum Prepared {
    Action(i32),
    Text(String),
    Select(ObjectRefOwned, i32),
    Values(Vec<(ObjectRefOwned, f64)>),
    AlreadySatisfied,
}

async fn proxy(
    connection: &Connection,
    object: &ObjectRefOwned,
    interface: &'static str,
) -> Result<Proxy<'static>> {
    Proxy::new_owned(
        connection.clone(),
        object.name_as_str().ok_or_else(invalid)?.to_owned(),
        object.path().clone().into_owned(),
        interface,
    )
    .await
    .map_err(unavailable)
}

impl Atspi {
    pub(super) fn prepare_action(
        &self,
        runtime: &Runtime,
        action: &Action,
        ctx: &CallContext,
    ) -> Result<Pin<Box<dyn Future<Output = Result<bool>>>>> {
        let (target_id, element_id) = match action {
            Action::Invoke {
                target_id,
                element_id,
            }
            | Action::SetValue {
                target_id,
                element_id,
                ..
            }
            | Action::Select {
                target_id,
                element_id,
            }
            | Action::Toggle {
                target_id,
                element_id,
            }
            | Action::Expand {
                target_id,
                element_id,
                ..
            }
            | Action::ScrollElement {
                target_id,
                element_id,
                ..
            } => (target_id, element_id),
            _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
        };
        let original = self.targets.get(target_id).ok_or_else(invalid)?;
        let control = self.controls.get(element_id).ok_or_else(invalid)?;
        if control.target_id != *target_id {
            return Err(invalid());
        }
        self.validate(runtime, &original.target)?;
        let connection = self
            .connection
            .as_ref()
            .ok_or_else(invalid)?
            .connection()
            .clone();
        let object = control.object.clone();
        let prepared = runtime.block_on(async {
            tokio::time::timeout(ctx.remaining(), async {
                tree::within(&connection, &object, original, ctx).await?;
                let accessible = accessible(&connection, &object).await?;
                if tree::bounded(&accessible.name().await.map_err(unavailable)?, 160)
                    != control.name
                    || tree::bounded(&accessible.get_role_name().await.map_err(unavailable)?, 48)
                        != control.role
                {
                    return Err(invalid());
                }
                match action {
                    Action::SetValue { text, .. } => Ok(Prepared::Text(text.clone())),
                    Action::Select { .. } => {
                        let parent = accessible.parent().await.map_err(unavailable)?;
                        tree::within(&connection, &parent, original, ctx).await?;
                        let index = accessible
                            .get_index_in_parent()
                            .await
                            .map_err(unavailable)?;
                        if index < 0 {
                            return Err(invalid());
                        }
                        Ok(Prepared::Select(parent, index))
                    }
                    Action::ScrollElement {
                        horizontal,
                        vertical,
                        ..
                    } => Ok(Prepared::Values(
                        scroll_values(&connection, &object, original, *horizontal, *vertical, ctx)
                            .await?,
                    )),
                    _ => {
                        let names: &[&str] = match action {
                            Action::Toggle { .. } => {
                                let role = accessible.get_role().await.map_err(unavailable)?;
                                if !matches!(
                                    role,
                                    atspi::Role::CheckBox
                                        | atspi::Role::RadioButton
                                        | atspi::Role::ToggleButton
                                ) {
                                    return Err(Failure::Rejected(RejectReason::Unsupported));
                                }
                                &["toggle", "click", "press"]
                            }
                            Action::Expand { expanded, .. } => {
                                let state = accessible.get_state().await.map_err(unavailable)?;
                                if !state.contains(State::Expandable) {
                                    return Err(Failure::Rejected(RejectReason::Unsupported));
                                }
                                if state.contains(State::Expanded) == *expanded {
                                    return Ok(Prepared::AlreadySatisfied);
                                }
                                if *expanded {
                                    &["expand"]
                                } else {
                                    &["collapse"]
                                }
                            }
                            _ => &["click", "press", "activate", "open", "jump"],
                        };
                        let action = ActionProxy::from(
                            proxy(&connection, &object, "org.a11y.atspi.Action").await?,
                        );
                        let count = action.n_actions().await.map_err(unavailable)?.min(16);
                        for index in 0..count {
                            let name = action.get_name(index).await.map_err(unavailable)?;
                            if names.contains(&name.as_str()) {
                                return Ok(Prepared::Action(index));
                            }
                        }
                        Err(Failure::Rejected(RejectReason::Unsupported))
                    }
                }
            })
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
        })?;
        ctx.check()?;
        let ctx = CallContext {
            cancelled: ctx.cancelled.clone(),
            deadline: ctx.deadline,
        };
        Ok(Box::pin(async move {
            match prepared {
                Prepared::Action(index) => {
                    let action = ActionProxy::from(
                        proxy(&connection, &object, "org.a11y.atspi.Action").await?,
                    );
                    ctx.check()?;
                    action.do_action(index).await.map_err(unknown)
                }
                Prepared::Text(text) => {
                    let editable = EditableTextProxy::from(
                        proxy(&connection, &object, "org.a11y.atspi.EditableText").await?,
                    );
                    ctx.check()?;
                    editable.set_text_contents(&text).await.map_err(unknown)
                }
                Prepared::Select(parent, index) => {
                    let select = SelectionProxy::from(
                        proxy(&connection, &parent, "org.a11y.atspi.Selection").await?,
                    );
                    ctx.check()?;
                    select.select_child(index).await.map_err(unknown)
                }
                Prepared::Values(values) => {
                    let requested = values.len() as u32;
                    for (index, (object, value)) in values.into_iter().enumerate() {
                        let proxy = ValueProxy::from(
                            proxy(&connection, &object, "org.a11y.atspi.Value").await?,
                        );
                        if let Err(error) = ctx.check() {
                            return if index == 0 {
                                Err(error)
                            } else {
                                Err(Failure::PartialInput {
                                    accepted: index as u32,
                                    requested,
                                })
                            };
                        }
                        proxy.set_current_value(value).await.map_err(unknown)?;
                    }
                    Ok(true)
                }
                Prepared::AlreadySatisfied => {
                    ctx.check()?;
                    Ok(true)
                }
            }
        }))
    }
}

async fn scroll_values(
    connection: &Connection,
    object: &ObjectRefOwned,
    original: &Original,
    horizontal: ScrollAmount,
    vertical: ScrollAmount,
    ctx: &CallContext,
) -> Result<Vec<(ObjectRefOwned, f64)>> {
    let root = accessible(connection, object).await?;
    let mut candidates = vec![object.clone()];
    let count = root.child_count().await.map_err(unavailable)?.clamp(0, 32);
    for index in 0..count {
        candidates.push(root.get_child_at_index(index).await.map_err(unavailable)?);
    }
    let mut values = Vec::new();
    for (orientation, amount) in [(State::Horizontal, horizontal), (State::Vertical, vertical)] {
        let factor = match amount {
            ScrollAmount::None => continue,
            ScrollAmount::BackwardSmall => -1.0,
            ScrollAmount::BackwardLarge => -10.0,
            ScrollAmount::ForwardSmall => 1.0,
            ScrollAmount::ForwardLarge => 10.0,
        };
        let mut found = None;
        for object in &candidates {
            ctx.check()?;
            if object.is_null() {
                continue;
            }
            tree::within(connection, object, original, ctx).await?;
            let candidate = accessible(connection, object).await?;
            if candidate.get_role().await.map_err(unavailable)? != atspi::Role::ScrollBar
                || !candidate
                    .get_state()
                    .await
                    .map_err(unavailable)?
                    .contains(orientation)
            {
                continue;
            }
            let value = ValueProxy::from(proxy(connection, object, "org.a11y.atspi.Value").await?);
            let current = value.current_value().await.map_err(unavailable)?;
            let minimum = value.minimum_value().await.map_err(unavailable)?;
            let maximum = value.maximum_value().await.map_err(unavailable)?;
            let step = value.minimum_increment().await.map_err(unavailable)?;
            if ![current, minimum, maximum, step]
                .iter()
                .all(|value| value.is_finite())
                || minimum > maximum
                || step <= 0.0
            {
                return Err(Failure::Rejected(RejectReason::Unsupported));
            }
            found = Some((
                object.clone(),
                (current + factor * step).clamp(minimum, maximum),
            ));
            break;
        }
        values.push(found.ok_or(Failure::Rejected(RejectReason::Unsupported))?);
    }
    Ok(values)
}
