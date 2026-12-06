use super::unavailable;
use crate::protocol::*;
use ::windows::{Win32::UI::Accessibility::*, core::BSTR};

fn value(text: BSTR, limit: usize) -> Result<String> {
    if text.len() > limit {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let text = String::from_utf16(text.as_wide()).map_err(|_| unavailable())?;
    if text.len() > 8192 || text.contains('\0') {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    Ok(text)
}
pub fn describe(
    element: &IUIAutomationElement,
    id: String,
    parent_id: Option<String>,
) -> Result<Element> {
    unsafe {
        let password = element
            .CurrentIsPassword()
            .map_err(|_| unavailable())?
            .as_bool();
        let mut actions = Vec::new();
        if element
            .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
            .is_ok()
        {
            actions.push("invoke".into());
        }
        let value_pattern = element
            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .ok();
        if value_pattern
            .as_ref()
            .is_some_and(|v| v.CurrentIsReadOnly().is_ok_and(|b| !b.as_bool()))
        {
            actions.push("setValue".into());
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId)
            .is_ok()
        {
            actions.push("select".into());
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            .is_ok()
        {
            actions.push("toggle".into());
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId)
            .is_ok()
        {
            actions.push("expand".into());
        }
        if element
            .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
            .is_ok()
        {
            actions.push("scrollElement".into());
        }
        Ok(Element {
            id,
            parent_id,
            role: value(
                element
                    .CurrentLocalizedControlType()
                    .map_err(|_| unavailable())?,
                64,
            )?,
            name: value(element.CurrentName().map_err(|_| unavailable())?, 8192)?,
            value: if password {
                None
            } else {
                value_pattern
                    .and_then(|p| p.CurrentValue().ok())
                    .map(|v| value(v, 8192))
                    .transpose()?
            },
            actions,
        })
    }
}
