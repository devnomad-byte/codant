use crate::{
    backend::{Backend, CallContext, new_id},
    protocol::*,
    validation,
};
use serde_json::{Value, json};
use std::sync::{Arc, atomic::AtomicBool};
use std::time::{Duration, Instant, SystemTime};

struct Selection {
    target: Target,
    purpose: Purpose,
    id: String,
    used: bool,
}
struct Grant {
    id: String,
    request: GrantRequest,
    deadline: Instant,
    expires: SystemTime,
}

/// Original helper permission owner. TS authorization is checked independently before dispatch.
pub struct Session<B: Backend> {
    backend: B,
    selections: Vec<Selection>,
    grant: Option<Grant>,
    peer_gone: Arc<AtomicBool>,
    sequence: u64,
    stopping: bool,
    unsettled: bool,
}
impl<B: Backend> Session<B> {
    pub fn new(backend: B) -> Self {
        Self::with_peer(backend, Arc::default())
    }

    pub(crate) fn with_peer(backend: B, peer_gone: Arc<AtomicBool>) -> Self {
        Self {
            backend,
            selections: Vec::new(),
            grant: None,
            peer_gone,
            sequence: 0,
            stopping: false,
            unsettled: false,
        }
    }
    pub fn stopped(&self) -> bool {
        self.stopping
    }
    pub fn handle(&mut self, request: Request, cancelled: Arc<AtomicBool>) -> Vec<Value> {
        let (_, id) = request.identity();
        if !validation::request(&request) || id <= self.sequence || self.stopping {
            // No attacker-supplied identifier is reflected as an accepted request.
            self.stopping = true;
            return vec![];
        }
        if let Request::Control(Control::Stop { through_id, .. }) = &request {
            // Host may have allocated an ID whose guarded write was never dispatched.
            if *through_id < self.sequence {
                self.stopping = true;
                return vec![];
            }
        }
        self.sequence = id;
        let timeout = if matches!(
            request,
            Request::Control(Control::Select { .. } | Control::Confirm { .. })
        ) {
            120
        } else {
            30
        };
        let mut ctx = CallContext::new(cancelled, Duration::from_secs(timeout));
        match request {
            Request::Control(Control::Stop { through_id, .. }) => {
                let mut proof = self.close();
                if !proof.resources_closed && self.selections.is_empty() && self.grant.is_none() {
                    // Admission remains sealed. The original peer can still dismiss an OS prompt
                    // before the one terminal Stop receipt is sent.
                    let cleanup =
                        CallContext::new(self.peer_gone.clone(), Duration::from_secs(15));
                    if let Some(late) = self.backend.finish_pending_selection(&cleanup) {
                        proof = late;
                    }
                }
                vec![
                    json!({"version":1,"id":id,"kind":"stopped","throughId":through_id,
                    "resourcesClosed":proof.resources_closed,"inputsReleased":proof.inputs_released}),
                ]
            }
            Request::Action(request) => {
                if let Some(grant) = &self.grant
                    && request.grant_id == grant.id
                {
                    ctx.deadline = ctx.deadline.min(grant.deadline);
                }
                self.action(request, &ctx)
            }
            Request::Control(control) => {
                let result = if self.unsettled {
                    Err(Failure::Rejected(RejectReason::Busy))
                } else {
                    ctx.check().and_then(|()| self.control(control, &ctx))
                };
                if matches!(
                    result,
                    Err(Failure::Unknown(_) | Failure::PartialInput { .. })
                ) {
                    self.unsettled = true;
                }
                vec![match result {
                    Ok(mut reply) => {
                        reply["id"] = json!(id);
                        reply["version"] = json!(1);
                        reply
                    }
                    Err(failure) => {
                        json!({"version":1,"id":id,"kind":"rejected","reason":control_reason(&failure)})
                    }
                }]
            }
        }
    }
    fn control(&mut self, control: Control, ctx: &CallContext) -> Result<Value> {
        match control {
            Control::Targets { target_kind, .. } => {
                let list = self.backend.targets(target_kind, ctx)?;
                if list.targets.len() > 64
                    || list.targets.iter().enumerate().any(|(i, t)| {
                        !validation::target(t)
                            || t.kind != target_kind
                            || list.targets[..i].iter().any(|v| v.id == t.id)
                    })
                {
                    return Err(Failure::Unknown(UnknownReason::Communication));
                }
                Ok(json!({"kind":"targets","targets":list.targets,"truncated":list.truncated}))
            }
            Control::Select {
                target_kind,
                purpose,
                target_id,
                ..
            } => {
                if self.selections.len() >= 5 {
                    return Err(Failure::Rejected(RejectReason::Busy));
                }
                let target =
                    self.backend
                        .select(target_kind, purpose, target_id.as_deref(), ctx)?;
                if !validation::target(&target)
                    || target.kind != target_kind
                    || target_id.is_some_and(|id| id != target.id)
                    || self.selections.iter().any(|s| s.target.id == target.id)
                {
                    return Err(Failure::Rejected(RejectReason::InvalidTarget));
                }
                // Preserve the actual selection owner even if cancellation raced its OS return.
                let selection = Selection {
                    target,
                    purpose,
                    id: new_id(),
                    used: false,
                };
                let reply = json!({"kind":"selected","target":selection.target,"selectionId":selection.id,"purpose":purpose});
                self.selections.push(selection);
                ctx.check()?;
                Ok(reply)
            }
            Control::Confirm {
                grant_id,
                request,
                targets,
                ..
            } => {
                if self.grant.is_some() || self.selections.iter().any(|s| s.id == grant_id) {
                    return Err(Failure::Rejected(RejectReason::Busy));
                }
                for target in &targets {
                    if !self
                        .selections
                        .iter()
                        .any(|s| s.purpose == Purpose::ModelAccess && &s.target == target)
                    {
                        return Err(Failure::Rejected(RejectReason::InvalidTarget));
                    }
                    self.backend.validate(target)?;
                }
                let approved = self.backend.confirm(&request, &targets, ctx)?;
                ctx.check()?;
                if approved {
                    // User confirmation can outlive a target. Recheck before retaining authority.
                    for target in &targets {
                        self.backend.validate(target)?;
                    }
                    let duration = Duration::from_secs(u64::from(request.duration_seconds()));
                    self.grant = Some(Grant {
                        id: grant_id.clone(),
                        request,
                        deadline: Instant::now() + duration,
                        expires: SystemTime::now() + duration,
                    });
                }
                Ok(json!({"kind":"confirmed","grantId":grant_id,"approved":approved}))
            }
            Control::Stop { .. } => Err(Failure::Rejected(RejectReason::Cancelled)),
        }
    }
    fn authorize(&mut self, request: &ActionRequest, ctx: &CallContext) -> Result<()> {
        if self.unsettled {
            return Err(Failure::Rejected(RejectReason::Busy));
        }
        ctx.check()?;
        let Some(selected) = self.selections.iter_mut().find(|s| {
            s.target.id == request.action.target_id()
                && s.target.revision == request.target_revision
        }) else {
            return Err(Failure::Rejected(RejectReason::InvalidTarget));
        };
        if !request.action.supports(selected.target.kind) {
            return Err(Failure::Rejected(RejectReason::Denied));
        }
        if selected.purpose == Purpose::Attachment {
            if selected.used
                || request.grant_id != selected.id
                || !matches!(request.action, Action::Capture { .. })
            {
                return Err(Failure::Rejected(RejectReason::Denied));
            }
            selected.used = true;
        } else {
            let grant = self
                .grant
                .as_ref()
                .ok_or(Failure::Rejected(RejectReason::Denied))?;
            if grant.id != request.grant_id
                || !grant.request.permissions().iter().any(|p| {
                    p.target_id == selected.target.id && p.capability == request.action.capability()
                })
            {
                return Err(Failure::Rejected(RejectReason::Denied));
            }
            if Instant::now() >= grant.deadline || SystemTime::now() >= grant.expires {
                return Err(Failure::Rejected(RejectReason::Expired));
            }
        }
        self.backend.validate(&selected.target)?;
        ctx.check()
    }
    fn action(&mut self, request: ActionRequest, ctx: &CallContext) -> Vec<Value> {
        let mut report = match self.authorize(&request, ctx) {
            Ok(()) => self.backend.action(&request.action, ctx),
            Err(failure) => ActionReport::settled(Err(failure)),
        };
        if report
            .result
            .as_ref()
            .is_ok_and(|payload| !validation::payload(payload, &request.action))
        {
            report.result = Err(Failure::Unknown(UnknownReason::Communication));
        }
        self.unsettled |= !report.action_closed || !report.inputs_released;
        let mut reply = json!({"version":1,"id":request.id,"actionId":request.action_id,"targetId":request.action.target_id()});
        match report.result {
            Ok(payload) => {
                reply["outcome"] = json!("accepted");
                reply["payload"] = json!(payload);
            }
            Err(Failure::Rejected(reason)) => {
                reply["outcome"] = json!("rejected");
                reply["reason"] = json!(reason);
            }
            Err(Failure::Unknown(reason)) => {
                reply["outcome"] = json!("unknown");
                reply["reason"] = json!(reason);
            }
            Err(Failure::PartialInput {
                accepted,
                requested,
            }) => {
                reply["outcome"] = json!("unknown");
                if accepted < requested && requested <= 65_536 {
                    reply["reason"] = json!("partialInput");
                    reply["accepted"] = json!(accepted);
                    reply["requested"] = json!(requested);
                } else {
                    reply["reason"] = json!("communication");
                }
            }
        }
        vec![
            reply,
            json!({"version":1,"id":request.id,"kind":"actionSettled","actionId":request.action_id,
            "actionClosed":report.action_closed,"inputsReleased":report.inputs_released}),
        ]
    }
    pub fn close(&mut self) -> ClosureProof {
        self.stopping = true;
        // Cleanup has its own finite deadline; the revoked operation's cancelled flag stays set.
        let ctx = CallContext::new(Arc::new(AtomicBool::new(false)), Duration::from_secs(4));
        let proof = self.backend.close(&ctx);
        if proof.resources_closed && proof.inputs_released {
            self.selections.clear();
            self.grant = None;
            self.unsettled = false;
        }
        proof
    }
}
fn control_reason(failure: &Failure) -> &'static str {
    match failure {
        Failure::Rejected(RejectReason::Denied) => "denied",
        Failure::Rejected(RejectReason::Cancelled) => "cancelled",
        Failure::Rejected(RejectReason::InvalidTarget) => "invalidTarget",
        Failure::Rejected(RejectReason::Unsupported) => "unsupported",
        Failure::Rejected(RejectReason::Busy) => "busy",
        _ => "unavailable",
    }
}
