//! Bounded accessibility projection and original-root membership checks.
use super::*;
use std::collections::{HashSet, VecDeque};

impl Atspi {
    pub(super) fn inspect(
        &mut self,
        runtime: &Runtime,
        id: &str,
        ctx: &CallContext,
    ) -> Result<Payload> {
        let original = self.targets.get(id).ok_or_else(invalid)?;
        self.validate(runtime, &original.target)?;
        let connection = self.connection.as_ref().ok_or_else(invalid)?.connection();
        let (elements, controls, omitted) = runtime.block_on(async {
            tokio::time::timeout(ctx.remaining(), async {
                let mut queue = VecDeque::from([(original.object.clone(), None, 0u8)]);
                let mut seen = HashSet::new();
                let mut elements = Vec::new();
                let mut controls = HashMap::new();
                let mut budget = 0usize;
                let mut omitted = 0u32;
                while let Some((object, parent_id, depth)) = queue.pop_front() {
                    ctx.check()?;
                    if !seen.insert(object.clone()) || object.is_null() {
                        continue;
                    }
                    if depth > 12 || elements.len() >= 32 {
                        omitted = omitted.saturating_add(1);
                        continue;
                    }
                    let proxy = accessible(connection, &object).await?;
                    let state = proxy.get_state().await.map_err(unavailable)?;
                    if state.contains(State::Defunct) {
                        omitted = omitted.saturating_add(1);
                        continue;
                    }
                    if proxy.get_application().await.map_err(unavailable)? != original.application {
                        continue;
                    }
                    // Applications can reparent an object while this bounded walk is in flight.
                    // The application bus identity alone does not authorize its other windows.
                    within(connection, &object, original, ctx).await?;
                    let role = proxy.get_role_name().await.map_err(unavailable)?;
                    let name = proxy.name().await.map_err(unavailable)?;
                    let role = bounded(&role, 48);
                    let name = bounded(&name, 160);
                    let element_id = new_id();
                    let interfaces = proxy.get_interfaces().await.map_err(unavailable)?;
                    let mut actions = Vec::new();
                    if interfaces.contains(atspi::Interface::Action) {
                        actions.push("invoke".to_owned());
                    }
                    if interfaces.contains(atspi::Interface::EditableText) {
                        actions.push("setValue".to_owned());
                    }
                    let kind = proxy.get_role().await.map_err(unavailable)?;
                    if interfaces.contains(atspi::Interface::Action) {
                        if matches!(
                            kind,
                            atspi::Role::CheckBox
                                | atspi::Role::RadioButton
                                | atspi::Role::ToggleButton
                        ) {
                            actions.push("toggle".to_owned());
                        }
                        if state.contains(State::Expandable) {
                            actions.push("expand".to_owned());
                        }
                    }
                    let parent = proxy.parent().await.map_err(unavailable)?;
                    if !parent.is_null() && parent != original.object {
                        let parent_proxy = accessible(connection, &parent).await?;
                        if parent_proxy.get_application().await.map_err(unavailable)?
                            == original.application
                            && parent_proxy
                                .get_interfaces()
                                .await
                                .map_err(unavailable)?
                                .contains(atspi::Interface::Selection)
                        {
                            actions.push("select".to_owned());
                        }
                    }
                    if kind == atspi::Role::ScrollBar
                        && interfaces.contains(atspi::Interface::Value)
                    {
                        actions.push("scrollElement".to_owned());
                    }
                    let element = Element {
                        id: element_id.clone(),
                        parent_id,
                        role: role.clone(),
                        name: name.clone(),
                        value: None,
                        actions,
                    };
                    let size = serde_json::to_vec(&element).map_err(unavailable)?.len();
                    if budget.saturating_add(size) > 7168 {
                        omitted = omitted.saturating_add(1);
                        continue;
                    }
                    budget += size;
                    controls.insert(
                        element_id.clone(),
                        Control {
                            object: object.clone(),
                            target_id: id.to_owned(),
                            role,
                            name,
                        },
                    );
                    elements.push(element);
                    let children = proxy.child_count().await.map_err(unavailable)?.max(0);
                    let remaining = 64usize.saturating_sub(queue.len());
                    let count = (children as usize).min(remaining);
                    omitted = omitted
                        .saturating_add((children as usize - count).min(u32::MAX as usize) as u32);
                    for index in 0..count {
                        ctx.check()?;
                        let child = proxy
                            .get_child_at_index(index as i32)
                            .await
                            .map_err(unavailable)?;
                        queue.push_back((child, Some(element_id.clone()), depth + 1));
                    }
                }
                Ok::<_, Failure>((elements, controls, omitted))
            })
            .await
            .map_err(|_| Failure::Unknown(UnknownReason::Timeout))?
        })?;
        ctx.check()?;
        self.validate(runtime, &original.target)?;
        // Old view tokens cannot select a different control after a new inspect.
        self.controls.retain(|_, control| control.target_id != id);
        self.controls.extend(controls);
        Ok(Payload::Tree {
            elements,
            omitted: omitted.min(65_536),
        })
    }
}

pub(super) async fn within(
    connection: &Connection,
    object: &ObjectRefOwned,
    original: &Original,
    ctx: &CallContext,
) -> Result<()> {
    let mut current = object.clone();
    let mut seen = HashSet::new();
    for _ in 0..64 {
        ctx.check()?;
        if current == original.object {
            return Ok(());
        }
        if current.is_null() || !seen.insert(current.clone()) {
            return Err(invalid());
        }
        let proxy = accessible(connection, &current).await?;
        if proxy
            .get_state()
            .await
            .map_err(unavailable)?
            .contains(State::Defunct)
            || proxy.get_application().await.map_err(unavailable)? != original.application
        {
            return Err(invalid());
        }
        current = proxy.parent().await.map_err(unavailable)?;
    }
    Err(invalid())
}

pub(super) fn bounded(value: &str, limit: usize) -> String {
    let mut end = value.len().min(limit);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value[..end]
        .chars()
        .filter(|value| !value.is_control())
        .collect()
}
