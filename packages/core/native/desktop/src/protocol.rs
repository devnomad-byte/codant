//! Exact, bounded counterpart of core/desktop's native protocol. No OS identifiers on the wire.
use serde::{Deserialize, Serialize};

pub const MAX_REQUEST: usize = 65_536;
pub const MAX_IMAGE: usize = 5 * 1024 * 1024;
pub const MAX_PIXELS: u64 = 16_777_216;
pub const MAX_SEQUENCE: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TargetKind {
    Window,
    Application,
    Region,
    Display,
    Desktop,
    Clipboard,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Purpose {
    Attachment,
    ModelAccess,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    pub id: String,
    pub revision: u64,
    pub kind: TargetKind,
    pub label: String,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Capability {
    Observe,
    WindowAction,
    DesktopInput,
    ClipboardRead,
    ClipboardWrite,
}
impl Capability {
    pub fn supports(self, kind: TargetKind) -> bool {
        use TargetKind::*;
        match self {
            Self::Observe => matches!(kind, Window | Application | Region | Display),
            Self::WindowAction => matches!(kind, Window | Application),
            Self::DesktopInput => kind == Desktop,
            Self::ClipboardRead | Self::ClipboardWrite => kind == Clipboard,
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Permission {
    pub capability: Capability,
    pub target_id: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "scope",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum GrantRequest {
    Turn {
        submission_id: String,
        permissions: Vec<Permission>,
        duration_seconds: u32,
    },
    Session {
        permissions: Vec<Permission>,
        duration_seconds: u32,
    },
}
impl GrantRequest {
    pub fn permissions(&self) -> &[Permission] {
        match self {
            Self::Turn { permissions, .. } | Self::Session { permissions, .. } => permissions,
        }
    }
    pub fn duration_seconds(&self) -> u32 {
        match self {
            Self::Turn {
                duration_seconds, ..
            }
            | Self::Session {
                duration_seconds, ..
            } => *duration_seconds,
        }
    }
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Button {
    Left,
    Middle,
    Right,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum Modifier {
    Control,
    Alt,
    Shift,
    Meta,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ScrollAmount {
    None,
    BackwardSmall,
    BackwardLarge,
    ForwardSmall,
    ForwardLarge,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ClipboardFormat {
    Text,
    Image,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Action {
    Capture {
        target_id: String,
    },
    Inspect {
        target_id: String,
    },
    Invoke {
        target_id: String,
        element_id: String,
    },
    SetValue {
        target_id: String,
        element_id: String,
        text: String,
    },
    Select {
        target_id: String,
        element_id: String,
    },
    Toggle {
        target_id: String,
        element_id: String,
    },
    Expand {
        target_id: String,
        element_id: String,
        expanded: bool,
    },
    ScrollElement {
        target_id: String,
        element_id: String,
        horizontal: ScrollAmount,
        vertical: ScrollAmount,
    },
    Click {
        target_id: String,
        point: Point,
        button: Button,
        count: u8,
    },
    Drag {
        target_id: String,
        from: Point,
        to: Point,
        button: Button,
        duration_ms: u32,
    },
    Scroll {
        target_id: String,
        point: Point,
        horizontal: i32,
        vertical: i32,
    },
    Type {
        target_id: String,
        text: String,
    },
    Key {
        target_id: String,
        key: String,
        modifiers: Vec<Modifier>,
    },
    ClipboardRead {
        target_id: String,
        format: ClipboardFormat,
    },
    ClipboardWrite {
        target_id: String,
        text: String,
    },
}
impl Action {
    pub fn target_id(&self) -> &str {
        match self {
            Self::Capture { target_id }
            | Self::Inspect { target_id }
            | Self::Invoke { target_id, .. }
            | Self::SetValue { target_id, .. }
            | Self::Select { target_id, .. }
            | Self::Toggle { target_id, .. }
            | Self::Expand { target_id, .. }
            | Self::ScrollElement { target_id, .. }
            | Self::Click { target_id, .. }
            | Self::Drag { target_id, .. }
            | Self::Scroll { target_id, .. }
            | Self::Type { target_id, .. }
            | Self::Key { target_id, .. }
            | Self::ClipboardRead { target_id, .. }
            | Self::ClipboardWrite { target_id, .. } => target_id,
        }
    }
    pub fn capability(&self) -> Capability {
        match self {
            Self::Capture { .. } | Self::Inspect { .. } => Capability::Observe,
            Self::Invoke { .. }
            | Self::SetValue { .. }
            | Self::Select { .. }
            | Self::Toggle { .. }
            | Self::Expand { .. }
            | Self::ScrollElement { .. } => Capability::WindowAction,
            Self::Click { .. }
            | Self::Drag { .. }
            | Self::Scroll { .. }
            | Self::Type { .. }
            | Self::Key { .. } => Capability::DesktopInput,
            Self::ClipboardRead { .. } => Capability::ClipboardRead,
            Self::ClipboardWrite { .. } => Capability::ClipboardWrite,
        }
    }
    pub fn supports(&self, kind: TargetKind) -> bool {
        match self {
            Self::Capture { .. } => matches!(
                kind,
                TargetKind::Window | TargetKind::Region | TargetKind::Display
            ),
            Self::Inspect { .. } => matches!(kind, TargetKind::Window | TargetKind::Application),
            _ => self.capability().supports(kind),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Control {
    Targets {
        version: u8,
        id: u64,
        target_kind: TargetKind,
    },
    Select {
        version: u8,
        id: u64,
        target_kind: TargetKind,
        purpose: Purpose,
        target_id: Option<String>,
    },
    Confirm {
        version: u8,
        id: u64,
        grant_id: String,
        request: GrantRequest,
        targets: Vec<Target>,
    },
    Stop {
        version: u8,
        id: u64,
        through_id: u64,
    },
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionRequest {
    pub version: u8,
    pub id: u64,
    pub action_id: String,
    pub grant_id: String,
    pub target_revision: u64,
    pub action: Action,
}
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum Request {
    Control(Control),
    Action(ActionRequest),
}
impl Request {
    pub fn identity(&self) -> (u8, u64) {
        match self {
            Self::Control(
                Control::Targets { version, id, .. }
                | Control::Select { version, id, .. }
                | Control::Confirm { version, id, .. }
                | Control::Stop { version, id, .. },
            ) => (*version, *id),
            Self::Action(request) => (request.version, request.id),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RejectReason {
    Denied,
    Cancelled,
    Expired,
    Unavailable,
    InvalidTarget,
    Unsupported,
    TooLarge,
    Busy,
}
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UnknownReason {
    PartialInput,
    Timeout,
    Communication,
    ReleaseUnconfirmed,
}
#[derive(Clone, Debug)]
pub enum Failure {
    Rejected(RejectReason),
    Unknown(UnknownReason),
    PartialInput { accepted: u32, requested: u32 },
}
pub type Result<T> = std::result::Result<T, Failure>;
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Element {
    pub id: String,
    pub parent_id: Option<String>,
    pub role: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    pub actions: Vec<String>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Payload {
    Image {
        mime: &'static str,
        data_b64: String,
        width: u32,
        height: u32,
    },
    Text {
        text: String,
    },
    Tree {
        elements: Vec<Element>,
        omitted: u32,
    },
    Effect {
        acceptance: &'static str,
    },
    Queued {
        accepted: u32,
        requested: u32,
    },
}

#[derive(Debug)]
pub struct TargetList {
    pub targets: Vec<Target>,
    pub truncated: bool,
}
#[derive(Clone, Copy, Debug)]
pub struct ClosureProof {
    pub resources_closed: bool,
    pub inputs_released: bool,
}
#[derive(Debug)]
pub struct ActionReport {
    pub result: Result<Payload>,
    pub action_closed: bool,
    pub inputs_released: bool,
}
impl ActionReport {
    /// Use only when this call opened no resource or all of its resources were actually closed.
    pub fn settled(result: Result<Payload>) -> Self {
        Self {
            result,
            action_closed: true,
            inputs_released: true,
        }
    }
}
