use crate::protocol::*;

pub fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
pub fn text(value: &str) -> bool {
    value.len() <= 8192 && !value.contains('\0')
}
pub fn target(value: &Target) -> bool {
    uuid(&value.id)
        && value.revision <= MAX_SEQUENCE
        && !value.label.is_empty()
        && value.label.encode_utf16().count() <= 256
}
pub fn grant(request: &GrantRequest, targets: &[Target]) -> bool {
    if !(1..=3600).contains(&request.duration_seconds())
        || targets.is_empty()
        || targets.len() > 5
        || targets.iter().any(|t| !target(t))
    {
        return false;
    }
    if let GrantRequest::Turn { submission_id, .. } = request {
        if !uuid(submission_id) {
            return false;
        }
    }
    let permissions = request.permissions();
    if permissions.is_empty() || permissions.len() > 5 {
        return false;
    }
    for (index, permission) in permissions.iter().enumerate() {
        if permissions[..index]
            .iter()
            .any(|p| p.capability == permission.capability)
            || !targets
                .iter()
                .any(|t| t.id == permission.target_id && permission.capability.supports(t.kind))
        {
            return false;
        }
    }
    !targets
        .iter()
        .enumerate()
        .any(|(i, t)| targets[..i].iter().any(|other| other.id == t.id))
}
fn point(value: &Point) -> bool {
    (-1_000_000..=1_000_000).contains(&value.x) && (-1_000_000..=1_000_000).contains(&value.y)
}
fn key(value: &str) -> bool {
    (value.len() == 1 && (b' '..=b'~').contains(&value.as_bytes()[0]))
        || matches!(
            value,
            "Enter"
                | "Tab"
                | "Escape"
                | "Backspace"
                | "Delete"
                | "Insert"
                | "Home"
                | "End"
                | "PageUp"
                | "PageDown"
                | "ArrowUp"
                | "ArrowDown"
                | "ArrowLeft"
                | "ArrowRight"
                | "F1"
                | "F2"
                | "F3"
                | "F4"
                | "F5"
                | "F6"
                | "F7"
                | "F8"
                | "F9"
                | "F10"
                | "F11"
                | "F12"
        )
}
pub fn action(value: &Action) -> bool {
    if !uuid(value.target_id()) {
        return false;
    }
    match value {
        Action::Capture { .. } | Action::Inspect { .. } | Action::ClipboardRead { .. } => true,
        Action::Invoke { element_id, .. }
        | Action::Select { element_id, .. }
        | Action::Toggle { element_id, .. }
        | Action::Expand { element_id, .. }
        | Action::ScrollElement { element_id, .. } => uuid(element_id),
        Action::SetValue {
            element_id,
            text: value,
            ..
        } => uuid(element_id) && text(value),
        Action::Click {
            point: at, count, ..
        } => point(at) && matches!(count, 1 | 2),
        Action::Drag {
            from,
            to,
            duration_ms,
            ..
        } => point(from) && point(to) && (100..=5000).contains(duration_ms),
        Action::Scroll {
            point: at,
            horizontal,
            vertical,
            ..
        } => point(at) && (-1200..=1200).contains(horizontal) && (-1200..=1200).contains(vertical),
        Action::Type { text: value, .. } => !value.is_empty() && text(value),
        Action::ClipboardWrite { text: value, .. } => text(value),
        Action::Key {
            key: value,
            modifiers,
            ..
        } => {
            key(value)
                && modifiers.len() <= 4
                && !modifiers
                    .iter()
                    .enumerate()
                    .any(|(i, m)| modifiers[..i].contains(m))
        }
    }
}
pub fn request(value: &Request) -> bool {
    let (version, id) = value.identity();
    if version != 1 || id == 0 || id > MAX_SEQUENCE {
        return false;
    }
    match value {
        Request::Control(Control::Targets { .. }) => true,
        Request::Control(Control::Select {
            target_id,
            purpose,
            target_kind,
            ..
        }) => {
            target_id.as_deref().is_none_or(uuid)
                && (*purpose != Purpose::Attachment
                    || matches!(
                        target_kind,
                        TargetKind::Window | TargetKind::Region | TargetKind::Display
                    ))
        }
        Request::Control(Control::Confirm {
            grant_id,
            request,
            targets,
            ..
        }) => uuid(grant_id) && grant(request, targets),
        Request::Control(Control::Stop { through_id, id, .. }) => {
            through_id < id && *through_id <= MAX_SEQUENCE
        }
        Request::Action(r) => {
            uuid(&r.action_id)
                && uuid(&r.grant_id)
                && r.target_revision <= MAX_SEQUENCE
                && action(&r.action)
        }
    }
}

/// Backends cannot send an oversized view, malformed tree, or claim partial input as success.
pub fn payload(value: &Payload, action: &Action) -> bool {
    match (value, action) {
        (
            Payload::Image {
                mime,
                data_b64,
                width,
                height,
            },
            Action::Capture { .. }
            | Action::ClipboardRead {
                format: ClipboardFormat::Image,
                ..
            },
        ) => {
            use base64::Engine;
            if *mime != "image/png"
                || data_b64.len() > MAX_IMAGE.div_ceil(3) * 4
                || crate::backend::pixel_bytes(*width, *height).is_err()
            {
                return false;
            }
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(data_b64) else {
                return false;
            };
            bytes.len() >= 33
                && bytes.len() <= MAX_IMAGE
                && &bytes[..8] == b"\x89PNG\r\n\x1a\n"
                && &bytes[12..16] == b"IHDR"
                && bytes[16..20] == width.to_be_bytes()
                && bytes[20..24] == height.to_be_bytes()
        }
        (
            Payload::Text { text: value },
            Action::ClipboardRead {
                format: ClipboardFormat::Text,
                ..
            },
        ) => text(value),
        (
            Payload::Queued {
                accepted,
                requested,
            },
            Action::Click { .. }
            | Action::Drag { .. }
            | Action::Scroll { .. }
            | Action::Type { .. }
            | Action::Key { .. },
        ) => *accepted > 0 && accepted == requested && *requested <= 65_536,
        (
            Payload::Effect { acceptance },
            Action::Invoke { .. }
            | Action::SetValue { .. }
            | Action::Select { .. }
            | Action::Toggle { .. }
            | Action::Expand { .. }
            | Action::ScrollElement { .. }
            | Action::ClipboardWrite { .. }
            | Action::Click { .. }
            | Action::Drag { .. }
            | Action::Scroll { .. }
            | Action::Type { .. }
            | Action::Key { .. },
        ) => *acceptance == "apiReturned",
        (Payload::Tree { elements, omitted }, Action::Inspect { .. }) => {
            if elements.len() > 128
                || *omitted > 65_536
                || serde_json::to_vec(value).map_or(true, |b| b.len() > 8192)
            {
                return false;
            }
            for (index, element) in elements.iter().enumerate() {
                if !uuid(&element.id)
                    || elements[..index].iter().any(|e| e.id == element.id)
                    || element.role.encode_utf16().count() > 64
                    || !text(&element.name)
                    || element.value.as_deref().is_some_and(|v| !text(v))
                    || element.actions.len() > 6
                    || element.actions.iter().any(|a| {
                        !matches!(
                            a.as_str(),
                            "invoke"
                                | "setValue"
                                | "select"
                                | "toggle"
                                | "expand"
                                | "scrollElement"
                        )
                    })
                {
                    return false;
                }
                let mut parent = element.parent_id.as_deref();
                let mut seen = vec![element.id.as_str()];
                while let Some(id) = parent {
                    if seen.contains(&id) {
                        return false;
                    }
                    let Some(found) = elements.iter().find(|e| e.id == id) else {
                        return false;
                    };
                    seen.push(id);
                    parent = found.parent_id.as_deref();
                }
            }
            true
        }
        _ => false,
    }
}
