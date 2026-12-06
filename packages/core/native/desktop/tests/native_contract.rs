//! RAM-only protocol/owner checks. No platform constructor, filesystem, subprocess, or OS input.
use codant_desktop::{
    backend::{Backend, CallContext, new_id},
    protocol::*,
    session::Session,
    transport::read_request,
};
use serde_json::{Value, json};
use std::io::Cursor;
use std::sync::{Arc, atomic::AtomicBool};

struct MemoryBackend {
    target: Target,
    confirmations: u32,
    effects: u32,
    closed: bool,
}
impl Backend for MemoryBackend {
    fn targets(&mut self, _: TargetKind, _: &CallContext) -> Result<TargetList> {
        Ok(TargetList {
            targets: vec![self.target.clone()],
            truncated: false,
        })
    }
    fn select(
        &mut self,
        _: TargetKind,
        _: Purpose,
        _: Option<&str>,
        _: &CallContext,
    ) -> Result<Target> {
        Ok(self.target.clone())
    }
    fn confirm(&mut self, _: &GrantRequest, _: &[Target], _: &CallContext) -> Result<bool> {
        self.confirmations += 1;
        Ok(true)
    }
    fn validate(&mut self, target: &Target) -> Result<()> {
        if target == &self.target && !self.closed {
            Ok(())
        } else {
            Err(Failure::Rejected(RejectReason::InvalidTarget))
        }
    }
    fn action(&mut self, action: &Action, _: &CallContext) -> ActionReport {
        self.effects += 1;
        match action {
            // A bounded real PNG byte fixture; native OS capture is deliberately replaced here.
            Action::Capture{..} => ActionReport::settled(Ok(Payload::Image{mime:"image/png",width:1,height:1,
                data_b64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jz1sAAAAASUVORK5CYII=".into()})),
            Action::Invoke{..} => ActionReport { result:Err(Failure::Unknown(UnknownReason::Communication)),action_closed:false,inputs_released:true },
            _ => ActionReport::settled(Err(Failure::Rejected(RejectReason::Unsupported))),
        }
    }
    fn close(&mut self, _: &CallContext) -> ClosureProof {
        self.closed = true;
        ClosureProof {
            resources_closed: true,
            inputs_released: true,
        }
    }
}
fn owner() -> (Session<MemoryBackend>, Target) {
    let target = Target {
        id: new_id(),
        revision: 0,
        kind: TargetKind::Window,
        label: "RAM fixture".into(),
    };
    (
        Session::new(MemoryBackend {
            target: target.clone(),
            confirmations: 0,
            effects: 0,
            closed: false,
        }),
        target,
    )
}
fn request(owner: &mut Session<MemoryBackend>, value: Value) -> Vec<Value> {
    let bytes = serde_json::to_string(&value).unwrap() + "\n";
    let parsed = read_request(&mut Cursor::new(bytes)).unwrap().unwrap();
    owner.handle(parsed, Arc::new(AtomicBool::new(false)))
}
#[test]
fn bounded_strict_wire_rejects_identity_forgery_and_invalid_action_before_dispatch() {
    let valid = json!({"version":1,"id":1,"kind":"targets","targetKind":"window"});
    assert!(
        read_request(&mut Cursor::new(format!("{valid}\n")))
            .unwrap()
            .is_some()
    );
    let mut forged = valid.clone();
    forged["confirmed"] = json!(true);
    assert!(read_request(&mut Cursor::new(format!("{forged}\n"))).is_err());
    assert!(read_request(&mut Cursor::new(format!("{valid}"))).is_err());
    assert!(read_request(&mut Cursor::new(vec![b' '; MAX_REQUEST + 1])).is_err());
    let invalid = json!({"version":1,"id":2,"actionId":new_id(),"grantId":new_id(),"targetRevision":0,
        "action":{"kind":"type","targetId":new_id(),"text":"x".repeat(8193)}});
    assert!(read_request(&mut Cursor::new(format!("{invalid}\n"))).is_err());
    let invalid = json!({"version":1,"id":2,"actionId":new_id(),"grantId":new_id(),"targetRevision":0,
        "action":{"kind":"key","targetId":new_id(),"key":"Enter","modifiers":["Control","Control"]}});
    assert!(read_request(&mut Cursor::new(format!("{invalid}\n"))).is_err());
}
#[test]
fn selection_is_one_shot_and_model_confirmation_and_original_settlement_remain_distinct() {
    let (mut attachment, target) = owner();
    let selected = request(
        &mut attachment,
        json!({"version":1,"id":1,"kind":"select","purpose":"attachment","targetKind":"window"}),
    );
    let permit = selected[0]["selectionId"].clone();
    let grant = new_id();
    let denied = request(
        &mut attachment,
        json!({"version":1,"id":2,"kind":"confirm","grantId":grant,
        "request":{"scope":"session","durationSeconds":900,"permissions":[{"capability":"observe","targetId":target.id}]},"targets":[target]}),
    );
    assert_eq!(denied[0]["kind"], "rejected");
    let action = |id| json!({"version":1,"id":id,"actionId":new_id(),"grantId":permit,"targetRevision":0,"action":{"kind":"capture","targetId":target.id}});
    let first = request(&mut attachment, action(3));
    assert_eq!(first[0]["outcome"], "accepted");
    assert_eq!(first[1]["actionClosed"], true);
    assert_eq!(request(&mut attachment, action(4))[0]["reason"], "denied");
    // An allocated but unsent host request can appear in throughId; only original resources close.
    let stopped = request(
        &mut attachment,
        json!({"version":1,"id":6,"kind":"stop","throughId":5}),
    );
    assert_eq!(stopped[0]["resourcesClosed"], true);

    let (mut model, target) = owner();
    request(
        &mut model,
        json!({"version":1,"id":1,"kind":"select","purpose":"modelAccess","targetKind":"window"}),
    );
    let grant = new_id();
    let invoke = |id| {
        json!({"version":1,"id":id,"actionId":new_id(),"grantId":grant,"targetRevision":0,
        "action":{"kind":"invoke","targetId":target.id,"elementId":new_id()}})
    };
    assert_eq!(request(&mut model, invoke(2))[0]["reason"], "denied");
    let confirmed = request(
        &mut model,
        json!({"version":1,"id":3,"kind":"confirm","grantId":grant,
        "request":{"scope":"session","durationSeconds":900,"permissions":[{"capability":"windowAction","targetId":target.id}]},"targets":[target]}),
    );
    assert_eq!(confirmed[0]["approved"], true);
    let unknown = request(&mut model, invoke(4));
    assert_eq!(unknown[0]["outcome"], "unknown");
    assert_eq!(unknown[1]["actionClosed"], false);
    assert_eq!(request(&mut model, invoke(5))[0]["reason"], "busy");
    assert_eq!(
        request(
            &mut model,
            json!({"version":1,"id":6,"kind":"stop","throughId":5})
        )[0]["inputsReleased"],
        true
    );
}
