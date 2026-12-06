use super::{
    accessibility_element,
    target_identity::{Entry, Identity, invalid},
    unavailable,
};
use crate::{
    backend::{CallContext, new_id},
    protocol::*,
};
use ::windows::{
    Win32::{
        Foundation::E_POINTER,
        System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
        UI::Accessibility::*,
    },
    core::BSTR,
};
use std::collections::VecDeque;

struct Reference {
    id: String,
    target_id: String,
    root: IUIAutomationElement,
    element: IUIAutomationElement,
}
/// Only real UIA object references discovered under the selected root are actionable.
#[derive(Default)]
pub struct Accessibility {
    automation: Option<IUIAutomation2>,
    elements: Vec<Reference>,
}
fn unsupported() -> Failure {
    Failure::Rejected(RejectReason::Unsupported)
}
fn optional(
    value: ::windows::core::Result<IUIAutomationElement>,
) -> Result<Option<IUIAutomationElement>> {
    match value {
        Ok(element) => Ok(Some(element)),
        Err(error) if error.code() == E_POINTER => Ok(None),
        Err(_) => Err(unavailable()),
    }
}
fn amount(
    value: crate::protocol::ScrollAmount,
) -> ::windows::Win32::UI::Accessibility::ScrollAmount {
    match value {
        crate::protocol::ScrollAmount::None => ScrollAmount_NoAmount,
        crate::protocol::ScrollAmount::BackwardSmall => ScrollAmount_SmallDecrement,
        crate::protocol::ScrollAmount::BackwardLarge => ScrollAmount_LargeDecrement,
        crate::protocol::ScrollAmount::ForwardSmall => ScrollAmount_SmallIncrement,
        crate::protocol::ScrollAmount::ForwardLarge => ScrollAmount_LargeIncrement,
    }
}
impl Accessibility {
    fn client(&mut self, ctx: &CallContext) -> Result<IUIAutomation2> {
        ctx.check()?;
        if self.automation.is_none() {
            self.automation = Some(
                unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }
                    .map_err(|_| unavailable())?,
            );
        }
        let client = self.automation.as_ref().ok_or_else(unavailable)?;
        unsafe {
            // Provider calls remain synchronous; the host watchdog is the final hang boundary.
            let millis = ctx.remaining().as_millis().clamp(1, 1000) as u32;
            client
                .SetConnectionTimeout(millis)
                .map_err(|_| unavailable())?;
            client
                .SetTransactionTimeout(millis)
                .map_err(|_| unavailable())?;
            client.SetAutoSetFocus(false).map_err(|_| unavailable())?;
        }
        Ok(client.clone())
    }
    fn inside(
        client: &IUIAutomation2,
        entry: &Entry,
        root: &IUIAutomationElement,
        element: &IUIAutomationElement,
        ctx: &CallContext,
    ) -> Result<()> {
        entry.validate()?;
        let Identity::Window { pid, .. } = &entry.identity else {
            return Err(invalid());
        };
        let walker = unsafe { client.RawViewWalker() }.map_err(|_| unavailable())?;
        let mut current = element.clone();
        for _ in 0..128 {
            ctx.check()?;
            if unsafe { current.CurrentProcessId() }.map_err(|_| invalid())? != *pid as i32 {
                return Err(invalid());
            }
            if unsafe { client.CompareElements(&current, root) }
                .map_err(|_| invalid())?
                .as_bool()
            {
                return Ok(());
            }
            current = unsafe { walker.GetParentElement(&current) }.map_err(|_| invalid())?;
        }
        Err(invalid())
    }
    pub fn inspect(&mut self, entry: &Entry, ctx: &CallContext) -> Result<Payload> {
        let client = self.client(ctx)?;
        entry.validate()?;
        let Identity::Window { hwnd, pid, .. } = &entry.identity else {
            return Err(invalid());
        };
        let root = unsafe { client.ElementFromHandle(*hwnd) }.map_err(|_| unavailable())?;
        if unsafe { root.CurrentProcessId() }.map_err(|_| invalid())? != *pid as i32 {
            return Err(invalid());
        }
        let walker = unsafe { client.RawViewWalker() }.map_err(|_| unavailable())?;
        self.elements
            .retain(|item| item.target_id != entry.target.id);
        let mut roots = vec![root];
        if entry.target.kind == TargetKind::Application {
            roots.clear();
            let desktop = unsafe { client.GetRootElement() }.map_err(|_| unavailable())?;
            let mut next = optional(unsafe { walker.GetFirstChildElement(&desktop) })?;
            let mut count = 0;
            while let Some(window) = next {
                ctx.check()?;
                entry.validate()?;
                count += 1;
                if count > 256 {
                    return Err(Failure::Rejected(RejectReason::TooLarge));
                }
                if unsafe { window.CurrentProcessId() }.map_err(|_| unavailable())? == *pid as i32 {
                    roots.push(window.clone());
                    if roots.len() > 128 {
                        return Err(Failure::Rejected(RejectReason::TooLarge));
                    }
                }
                next = optional(unsafe { walker.GetNextSiblingElement(&window) })?;
            }
        }
        let mut queue = roots
            .into_iter()
            .map(|root| (root.clone(), None, root))
            .collect::<VecDeque<_>>();
        let mut elements = Vec::<Element>::new();
        let mut references = Vec::new();
        let mut omitted = 0u32;
        while let Some((element, parent_id, root)) = queue.pop_front() {
            ctx.check()?;
            entry.validate()?;
            if elements.len() >= 128 {
                omitted += 1 + queue.len() as u32;
                break;
            }
            Self::inside(&client, entry, &root, &element, ctx)?;
            let id = new_id();
            let item = accessibility_element::describe(&element, id.clone(), parent_id)?;
            elements.push(item);
            if serde_json::to_vec(&Payload::Tree {
                elements: elements.clone(),
                omitted: 65_536,
            })
            .map_err(|_| unavailable())?
            .len()
                > 8192
            {
                elements.pop();
                omitted += 1 + queue.len() as u32;
                break;
            }
            references.push(Reference {
                id: id.clone(),
                target_id: entry.target.id.clone(),
                root: root.clone(),
                element: element.clone(),
            });
            // Incremental traversal never asks the provider to allocate an unbounded FindAll result.
            let mut child = optional(unsafe { walker.GetFirstChildElement(&element) })?;
            while let Some(next) = child {
                ctx.check()?;
                if queue.len() + elements.len() >= 129 {
                    omitted += 1;
                    break;
                }
                if unsafe { next.CurrentProcessId() }.map_err(|_| invalid())? != *pid as i32 {
                    omitted += 1;
                    break;
                }
                child = optional(unsafe { walker.GetNextSiblingElement(&next) })?;
                queue.push_back((next, Some(id.clone()), root.clone()));
            }
        }
        ctx.check()?;
        entry.validate()?;
        if elements.is_empty() {
            return Err(Failure::Rejected(RejectReason::TooLarge));
        }
        // At most five selected roots, each retaining at most 128 original COM references.
        if self.elements.len() + references.len() > 640 {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        self.elements.extend(references);
        Ok(Payload::Tree { elements, omitted })
    }
    pub fn action(&mut self, action: &Action, entry: &Entry, ctx: &CallContext) -> Result<Payload> {
        let id = match action {
            Action::Invoke { element_id, .. }
            | Action::SetValue { element_id, .. }
            | Action::Select { element_id, .. }
            | Action::Toggle { element_id, .. }
            | Action::Expand { element_id, .. }
            | Action::ScrollElement { element_id, .. } => element_id,
            _ => return Err(unsupported()),
        };
        let client = self.client(ctx)?;
        let reference = self
            .elements
            .iter()
            .find(|item| item.id == *id && item.target_id == entry.target.id)
            .ok_or_else(invalid)?;
        Self::inside(&client, entry, &reference.root, &reference.element, ctx)?;
        let element = &reference.element;
        if !unsafe { element.CurrentIsEnabled() }
            .map_err(|_| unavailable())?
            .as_bool()
        {
            return Err(unsupported());
        }
        ctx.check()?;
        entry.validate()?;
        // Get the supported pattern first; no keyboard/mouse fallback and no forced focus.
        macro_rules! pattern {
            ($ty:ty, $id:expr) => {{
                let pattern = element
                    .GetCurrentPatternAs::<$ty>($id)
                    .map_err(|_| unsupported())?;
                Self::inside(&client, entry, &reference.root, element, ctx)?;
                ctx.check()?;
                pattern
            }};
        }
        let result = unsafe {
            match action {
                Action::Invoke { .. } => {
                    pattern!(IUIAutomationInvokePattern, UIA_InvokePatternId).Invoke()
                }
                Action::SetValue { text, .. } => {
                    let pattern = pattern!(IUIAutomationValuePattern, UIA_ValuePatternId);
                    if pattern
                        .CurrentIsReadOnly()
                        .map_err(|_| unavailable())?
                        .as_bool()
                    {
                        return Err(unsupported());
                    }
                    Self::inside(&client, entry, &reference.root, element, ctx)?;
                    ctx.check()?;
                    pattern.SetValue(&BSTR::from(text.as_str()))
                }
                Action::Select { .. } => pattern!(
                    IUIAutomationSelectionItemPattern,
                    UIA_SelectionItemPatternId
                )
                .Select(),
                Action::Toggle { .. } => {
                    pattern!(IUIAutomationTogglePattern, UIA_TogglePatternId).Toggle()
                }
                Action::Expand { expanded, .. } => {
                    let pattern = pattern!(
                        IUIAutomationExpandCollapsePattern,
                        UIA_ExpandCollapsePatternId
                    );
                    if *expanded {
                        pattern.Expand()
                    } else {
                        pattern.Collapse()
                    }
                }
                Action::ScrollElement {
                    horizontal,
                    vertical,
                    ..
                } => pattern!(IUIAutomationScrollPattern, UIA_ScrollPatternId)
                    .Scroll(amount(*horizontal), amount(*vertical)),
                _ => return Err(unsupported()),
            }
        };
        // A returned API error cannot prove that the provider performed no side effect.
        result.map_err(|_| Failure::Unknown(UnknownReason::Communication))?;
        Ok(Payload::Effect {
            acceptance: "apiReturned",
        })
    }
    pub fn close(&mut self) {
        self.elements.clear();
        self.automation = None;
    }
}
