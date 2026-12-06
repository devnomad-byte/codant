use super::{ax_targets::AxTarget, ax_values as ax};
use crate::backend::{CallContext, new_id};
use crate::protocol::*;
use objc2_application_services::AXUIElement;
use objc2_core_foundation::{CFBoolean, CFNumber, CFRetained, CFString};
use std::collections::{BTreeMap, VecDeque};

fn supported(element: &AXUIElement, role: &str, ctx: &CallContext) -> Result<Vec<String>> {
    let native = ax::actions(element, ctx)?;
    let mut result = Vec::new();
    if native.iter().any(|v| v == "AXPress") {
        result.push("invoke".into());
    }
    if ax::settable(element, "AXValue", ctx)? {
        result.push("setValue".into());
    }
    if ax::settable(element, "AXSelected", ctx)? {
        result.push("select".into());
    }
    if role == "AXCheckBox" && native.iter().any(|v| v == "AXPress") {
        result.push("toggle".into());
    }
    if ax::settable(element, "AXExpanded", ctx)? {
        result.push("expand".into());
    }
    if role == "AXScrollArea" {
        result.push("scrollElement".into());
    }
    Ok(result)
}

pub fn inspect(target: &mut AxTarget, ctx: &CallContext) -> Result<Payload> {
    target.validate(ctx)?;
    let mut queue = VecDeque::from([(ax::retained(&target.root), None, 0u8)]);
    let mut elements = Vec::new();
    let mut retained = BTreeMap::new();
    let mut visited: Vec<CFRetained<AXUIElement>> = Vec::new();
    let mut omitted = 0usize;
    while let Some((element, parent_id, depth)) = queue.pop_front() {
        ctx.check()?;
        if elements.len() == 128 {
            omitted += queue.len() + 1;
            break;
        }
        if visited.iter().any(|old| ax::same(old, &element)) {
            omitted += 1;
            continue;
        }
        target.contains(&element, ctx)?;
        let role = ax::string(&element, "AXRole", 64, ctx)?.unwrap_or_else(|| "AXUnknown".into());
        let name = ax::string(&element, "AXTitle", 512, ctx)?.unwrap_or_default();
        let secure =
            ax::string(&element, "AXSubrole", 64, ctx)?.as_deref() == Some("AXSecureTextField");
        let value = if secure {
            None
        } else {
            ax::string(&element, "AXValue", 1024, ctx)?
        };
        let node = Element {
            id: new_id(),
            parent_id,
            role: role.clone(),
            name,
            value,
            actions: if secure {
                Vec::new()
            } else {
                supported(&element, &role, ctx)?
            },
        };
        elements.push(node);
        if serde_json::to_vec(&Payload::Tree {
            elements: elements.clone(),
            omitted: 65_536,
        })
        .map_or(true, |v| v.len() > 8192)
        {
            elements.pop();
            omitted += queue.len() + 1;
            break;
        }
        let id = elements.last().expect("just pushed node").id.clone();
        retained.insert(id.clone(), ax::retained(&element));
        visited.push(ax::retained(&element));
        if depth < 16 {
            let remaining = 128usize.saturating_sub(elements.len() + queue.len());
            let (children, extra) = ax::children(&element, "AXChildren", remaining, ctx)?;
            omitted = omitted.saturating_add(extra);
            queue.extend(
                children
                    .into_iter()
                    .map(|v| (v, Some(id.clone()), depth + 1)),
            );
        } else {
            let (_, extra) = ax::children(&element, "AXChildren", 0, ctx)?;
            omitted = omitted.saturating_add(extra);
        }
    }
    target.validate(ctx)?;
    ctx.check()?;
    target.elements = retained;
    Ok(Payload::Tree {
        elements,
        omitted: omitted.min(65_536) as u32,
    })
}

fn scrollbar(
    element: &AXUIElement,
    name: &str,
    amount: ScrollAmount,
    target: &AxTarget,
    ctx: &CallContext,
) -> Result<Option<(CFRetained<AXUIElement>, f64)>> {
    if matches!(amount, ScrollAmount::None) {
        return Ok(None);
    }
    let value =
        ax::attribute(element, name, ctx)?.ok_or(Failure::Rejected(RejectReason::Unsupported))?;
    let bar = value
        .downcast::<AXUIElement>()
        .map_err(|_| Failure::Rejected(RejectReason::Unsupported))?;
    target.contains(&bar, ctx)?;
    let number = |name| -> Result<f64> {
        ax::attribute(&bar, name, ctx)?
            .and_then(|v| v.downcast_ref::<CFNumber>().and_then(CFNumber::as_f64))
            .filter(|v| v.is_finite())
            .ok_or(Failure::Rejected(RejectReason::Unsupported))
    };
    let current = number("AXValue")?;
    let min = number("AXMinValue")?;
    let max = number("AXMaxValue")?;
    if min >= max || !ax::settable(&bar, "AXValue", ctx)? {
        return Err(Failure::Rejected(RejectReason::Unsupported));
    }
    let fraction = match amount {
        ScrollAmount::BackwardSmall => -0.1,
        ScrollAmount::BackwardLarge => -0.5,
        ScrollAmount::ForwardSmall => 0.1,
        ScrollAmount::ForwardLarge => 0.5,
        ScrollAmount::None => 0.0,
    };
    let next = (current + (max - min) * fraction).clamp(min, max);
    if !next.is_finite() {
        return Err(Failure::Rejected(RejectReason::Unsupported));
    }
    Ok(Some((bar, next)))
}

pub fn action(target: &mut AxTarget, action: &Action, ctx: &CallContext) -> ActionReport {
    if matches!(action, Action::Inspect { .. }) {
        return ActionReport::settled(inspect(target, ctx));
    }
    let result = (|| {
        let id = match action {
            Action::Invoke { element_id, .. }
            | Action::SetValue { element_id, .. }
            | Action::Select { element_id, .. }
            | Action::Toggle { element_id, .. }
            | Action::Expand { element_id, .. }
            | Action::ScrollElement { element_id, .. } => element_id,
            _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
        };
        let element = target
            .elements
            .get(id)
            .ok_or(Failure::Rejected(RejectReason::InvalidTarget))?;
        target.contains(element, ctx)?;
        if ax::string(element, "AXSubrole", 64, ctx)?.as_deref() == Some("AXSecureTextField") {
            return Err(Failure::Rejected(RejectReason::Denied));
        }
        match action {
            Action::Invoke { .. } => ax::perform(element, "AXPress", ctx)?,
            Action::SetValue { text, .. } => {
                ax::set(element, "AXValue", &CFString::from_str(text), ctx)?
            }
            Action::Select { .. } => ax::set(element, "AXSelected", CFBoolean::new(true), ctx)?,
            Action::Toggle { .. } => {
                if ax::string(element, "AXRole", 64, ctx)?.as_deref() != Some("AXCheckBox") {
                    return Err(Failure::Rejected(RejectReason::Unsupported));
                }
                ax::perform(element, "AXPress", ctx)?;
            }
            Action::Expand { expanded, .. } => {
                ax::set(element, "AXExpanded", CFBoolean::new(*expanded), ctx)?
            }
            Action::ScrollElement {
                horizontal,
                vertical,
                ..
            } => {
                // Resolve both before changing either; there is no global-input fallback.
                let first = scrollbar(element, "AXHorizontalScrollBar", *horizontal, target, ctx)?;
                let second = scrollbar(element, "AXVerticalScrollBar", *vertical, target, ctx)?;
                let mut changed = false;
                for (bar, value) in first.into_iter().chain(second) {
                    if let Err(error) = target
                        .contains(&bar, ctx)
                        .and_then(|()| ax::set(&bar, "AXValue", &CFNumber::new_f64(value), ctx))
                    {
                        return Err(if changed {
                            Failure::Unknown(UnknownReason::Communication)
                        } else {
                            error
                        });
                    }
                    changed = true;
                }
            }
            _ => return Err(Failure::Rejected(RejectReason::Unsupported)),
        }
        // A synchronous successful AX return is an API receipt, never proof the model adopted it.
        Ok(Payload::Effect {
            acceptance: "apiReturned",
        })
    })();
    ActionReport::settled(result)
}
