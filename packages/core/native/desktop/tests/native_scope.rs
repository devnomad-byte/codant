//! Regression for two independent permission scopes, with an in-memory platform only.
use codant_desktop::{
    backend::{Backend, CallContext, new_id},
    protocol::*,
    session::Session,
    transport::read_request,
};
use serde_json::{Value, json};
use std::{
    io::Cursor,
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};

#[test]
fn api_return_is_not_an_input_queue_receipt_or_captured_image() {
    let effect = Payload::Effect {
        acceptance: "apiReturned",
    };
    assert!(codant_desktop::validation::payload(
        &effect,
        &Action::Key {
            target_id: new_id(),
            key: "Tab".into(),
            modifiers: vec![],
        }
    ));
    assert!(!codant_desktop::validation::payload(
        &effect,
        &Action::Capture {
            target_id: new_id()
        }
    ));
}

struct MemoryScopes {
    window: Target,
    region: Target,
}
impl MemoryScopes {
    fn new() -> Self {
        Self {
            window: Target {
                id: new_id(),
                revision: 0,
                kind: TargetKind::Window,
                label: "model fixture".into(),
            },
            region: Target {
                id: new_id(),
                revision: 0,
                kind: TargetKind::Region,
                label: "attachment fixture".into(),
            },
        }
    }
}
impl Backend for MemoryScopes {
    fn targets(&mut self, _: TargetKind, _: &CallContext) -> Result<TargetList> {
        Err(Failure::Unknown(UnknownReason::ReleaseUnconfirmed))
    }
    fn select(
        &mut self,
        kind: TargetKind,
        _: Purpose,
        _: Option<&str>,
        _: &CallContext,
    ) -> Result<Target> {
        Ok(if kind == TargetKind::Window {
            self.window.clone()
        } else {
            self.region.clone()
        })
    }
    fn confirm(&mut self, _: &GrantRequest, _: &[Target], _: &CallContext) -> Result<bool> {
        Ok(true)
    }
    fn validate(&mut self, target: &Target) -> Result<()> {
        if target == &self.window || target == &self.region {
            Ok(())
        } else {
            Err(Failure::Rejected(RejectReason::InvalidTarget))
        }
    }
    fn action(&mut self, _: &Action, _: &CallContext) -> ActionReport {
        ActionReport::settled(Ok(Payload::Image{mime:"image/png",width:1,height:1,
            data_b64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jz1sAAAAASUVORK5CYII=".into()}))
    }
    fn close(&mut self, _: &CallContext) -> ClosureProof {
        ClosureProof {
            resources_closed: true,
            inputs_released: true,
        }
    }
}
fn send(owner: &mut Session<MemoryScopes>, value: Value) -> Vec<Value> {
    owner.handle(
        read_request(&mut Cursor::new(format!("{value}\n")))
            .unwrap()
            .unwrap(),
        Arc::new(AtomicBool::new(false)),
    )
}
#[test]
fn unknown_control_seals_admission_and_expired_model_grant_cannot_cancel_an_attachment() {
    let mut failed = Session::new(MemoryScopes::new());
    assert_eq!(
        send(
            &mut failed,
            json!({"version":1,"id":1,"kind":"targets","targetKind":"window"})
        )[0]["reason"],
        "unavailable"
    );
    assert_eq!(
        send(
            &mut failed,
            json!({"version":1,"id":2,"kind":"select","targetKind":"window","purpose":"attachment"})
        )[0]["reason"],
        "busy"
    );
    assert_eq!(
        send(
            &mut failed,
            json!({"version":1,"id":3,"kind":"stop","throughId":2})
        )[0]["resourcesClosed"],
        true
    );

    let memory = MemoryScopes::new();
    let window = memory.window.clone();
    let region = memory.region.clone();
    let mut owner = Session::new(memory);
    send(
        &mut owner,
        json!({"version":1,"id":1,"kind":"select","targetKind":"window","purpose":"modelAccess"}),
    );
    assert_eq!(
        send(
            &mut owner,
            json!({"version":1,"id":2,"kind":"confirm","grantId":new_id(),
        "request":{"scope":"session","durationSeconds":1,"permissions":[{"capability":"observe","targetId":window.id}]},"targets":[window]})
        )[0]["approved"],
        true
    );
    let selected = send(
        &mut owner,
        json!({"version":1,"id":3,"kind":"select","targetKind":"region","purpose":"attachment"}),
    );
    // The real monotonic/absolute 1-second model deadline passes; attachment authority is separate.
    std::thread::sleep(Duration::from_millis(1050));
    let result = send(
        &mut owner,
        json!({"version":1,"id":4,"actionId":new_id(),"grantId":selected[0]["selectionId"],"targetRevision":0,
        "action":{"kind":"capture","targetId":region.id}}),
    );
    assert_eq!(result[0]["outcome"], "accepted");
    assert_eq!(
        send(
            &mut owner,
            json!({"version":1,"id":5,"kind":"stop","throughId":4})
        )[0]["resourcesClosed"],
        true
    );
}
