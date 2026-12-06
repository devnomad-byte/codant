//! Bounded, typed accessibility messages. Never pass model supplied attribute/action names to AX.
use crate::backend::CallContext;
use crate::protocol::{Failure, RejectReason, Result, UnknownReason};
use objc2_application_services::{AXError, AXIsProcessTrusted, AXUIElement};
use objc2_core_foundation::{CFArray, CFRetained, CFString, CFType, Type};
use std::ptr::{self, NonNull};

pub fn trusted() -> Result<()> {
    if unsafe { AXIsProcessTrusted() } {
        Ok(())
    } else {
        Err(Failure::Rejected(RejectReason::Denied))
    }
}
pub fn checked(error: AXError) -> Result<()> {
    match error {
        AXError::Success => Ok(()),
        AXError::APIDisabled => Err(Failure::Rejected(RejectReason::Denied)),
        AXError::InvalidUIElement => Err(Failure::Rejected(RejectReason::InvalidTarget)),
        AXError::AttributeUnsupported
        | AXError::ActionUnsupported
        | AXError::NotImplemented
        | AXError::NoValue => Err(Failure::Rejected(RejectReason::Unsupported)),
        _ => Err(Failure::Unknown(UnknownReason::Communication)),
    }
}
pub fn before(element: &AXUIElement, ctx: &CallContext) -> Result<()> {
    ctx.check()?;
    trusted()?;
    // AX treats zero as restoring its default timeout, not an already-expired request.
    checked(unsafe {
        element.set_messaging_timeout(ctx.remaining().as_secs_f32().clamp(0.001, 0.5))
    })
}
pub fn pid(element: &AXUIElement) -> Result<i32> {
    let mut value = 0;
    checked(unsafe { element.pid(NonNull::from(&mut value)) })?;
    if value > 0 {
        Ok(value)
    } else {
        Err(Failure::Rejected(RejectReason::InvalidTarget))
    }
}
pub fn attribute(
    element: &AXUIElement,
    name: &str,
    ctx: &CallContext,
) -> Result<Option<CFRetained<CFType>>> {
    before(element, ctx)?;
    let mut raw = ptr::null();
    let error =
        unsafe { element.copy_attribute_value(&CFString::from_str(name), NonNull::from(&mut raw)) };
    // AX Copy APIs transfer any returned object, including when reporting an error.
    let owned = NonNull::new(raw.cast_mut()).map(|p| unsafe { CFRetained::from_raw(p) });
    if matches!(
        error,
        AXError::NoValue | AXError::AttributeUnsupported | AXError::NotImplemented
    ) {
        return Ok(None);
    }
    checked(error)?;
    ctx.check()?;
    Ok(owned)
}
pub fn string(
    element: &AXUIElement,
    name: &str,
    max: usize,
    ctx: &CallContext,
) -> Result<Option<String>> {
    let value = attribute(element, name, ctx)?;
    let Some(value) = value else { return Ok(None) };
    let Some(text) = value.downcast_ref::<CFString>() else {
        return Ok(None);
    };
    // Inspect the native length before allocating UTF-8. Titles/values beyond the view budget
    // are explicitly omitted; a giant application value cannot allocate an unbounded String.
    if text.length() < 0 || text.length() as usize > max {
        return Ok(None);
    }
    let result = text.to_string();
    if result.len() > max || result.contains('\0') {
        return Ok(None);
    }
    Ok(Some(result))
}
pub fn children(
    element: &AXUIElement,
    name: &str,
    max: usize,
    ctx: &CallContext,
) -> Result<(Vec<CFRetained<AXUIElement>>, usize)> {
    before(element, ctx)?;
    let key = CFString::from_str(name);
    let mut count = 0;
    let error = unsafe { element.attribute_value_count(&key, NonNull::from(&mut count)) };
    if matches!(
        error,
        AXError::NoValue | AXError::AttributeUnsupported | AXError::NotImplemented
    ) {
        return Ok((Vec::new(), 0));
    }
    checked(error)?;
    if count < 0 {
        return Err(Failure::Unknown(UnknownReason::Communication));
    }
    let length = (count as usize).min(max);
    if length == 0 {
        return Ok((Vec::new(), count as usize));
    }
    before(element, ctx)?;
    let mut raw = ptr::null();
    let error =
        unsafe { element.copy_attribute_values(&key, 0, length as isize, NonNull::from(&mut raw)) };
    let array: Option<CFRetained<CFArray>> =
        NonNull::new(raw.cast_mut()).map(|p| unsafe { CFRetained::from_raw(p) });
    checked(error)?;
    let array = array.ok_or(Failure::Unknown(UnknownReason::Communication))?;
    let array = unsafe { array.cast_unchecked::<CFType>() };
    if array.len() > length {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let mut result = Vec::new();
    for i in 0..array.len() {
        let value = array
            .get(i)
            .ok_or(Failure::Unknown(UnknownReason::Communication))?;
        let child = value
            .downcast::<AXUIElement>()
            .map_err(|_| Failure::Unknown(UnknownReason::Communication))?;
        result.push(child);
    }
    ctx.check()?;
    let omitted = (count as usize).saturating_sub(result.len());
    Ok((result, omitted))
}
pub fn settable(element: &AXUIElement, name: &str, ctx: &CallContext) -> Result<bool> {
    before(element, ctx)?;
    let mut yes = 0;
    let error = unsafe {
        element.is_attribute_settable(&CFString::from_str(name), NonNull::from(&mut yes))
    };
    if matches!(
        error,
        AXError::AttributeUnsupported | AXError::NoValue | AXError::NotImplemented
    ) {
        return Ok(false);
    }
    checked(error)?;
    Ok(yes != 0)
}
pub fn set(element: &AXUIElement, name: &str, value: &CFType, ctx: &CallContext) -> Result<()> {
    if !settable(element, name, ctx)? {
        return Err(Failure::Rejected(RejectReason::Unsupported));
    }
    before(element, ctx)?;
    checked(unsafe { element.set_attribute_value(&CFString::from_str(name), value) })
}
pub fn actions(element: &AXUIElement, ctx: &CallContext) -> Result<Vec<String>> {
    before(element, ctx)?;
    let mut raw = ptr::null();
    let error = unsafe { element.copy_action_names(NonNull::from(&mut raw)) };
    let array: Option<CFRetained<CFArray>> =
        NonNull::new(raw.cast_mut()).map(|p| unsafe { CFRetained::from_raw(p) });
    if matches!(error, AXError::NoValue | AXError::NotImplemented) {
        return Ok(Vec::new());
    }
    checked(error)?;
    let Some(array) = array else {
        return Ok(Vec::new());
    };
    let array = unsafe { array.cast_unchecked::<CFType>() };
    if array.len() > 64 {
        return Err(Failure::Rejected(RejectReason::TooLarge));
    }
    let mut names = Vec::new();
    for index in 0..array.len() {
        if let Some(value) = array.get(index) {
            if let Some(name) = value.downcast_ref::<CFString>() {
                if name.length() <= 64 {
                    names.push(name.to_string());
                }
            }
        }
    }
    Ok(names)
}
pub fn perform(element: &AXUIElement, action: &str, ctx: &CallContext) -> Result<()> {
    if !actions(element, ctx)?.iter().any(|name| name == action) {
        return Err(Failure::Rejected(RejectReason::Unsupported));
    }
    before(element, ctx)?;
    checked(unsafe { element.perform_action(&CFString::from_str(action)) })
}
pub fn same(a: &AXUIElement, b: &AXUIElement) -> bool {
    let a: &CFType = a;
    let b: &CFType = b;
    a == b
}
pub fn retained(value: &AXUIElement) -> CFRetained<AXUIElement> {
    value.retain()
}
