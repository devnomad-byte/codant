//! Private typed-input permission channel; no model-supplied SID can reach its creator.
use crate::{
    checker_input::InputOwner,
    checker_input_domain::InputDomain,
    framed_io::{read_frame, wait_for_complete_frame, write_frame},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    path::PathBuf,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Frame {
    version: u8,
    owner_id: String,
    message: Request,
}
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
enum Request {
    #[serde(rename_all = "camelCase")]
    InputAcquire {
        data_directory: PathBuf,
        parent: PathBuf,
        name: String,
        network_mode: String,
        network_owner_id: String,
        network_policy_id: String,
    },
    InputClose,
}
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Message {
    InputReady {
        domain: InputDomain,
    },
    InputClosed {
        active: u8,
    },
    Failure {
        stage: &'static str,
        code: &'static str,
    },
    FailureSettled {
        active: u8,
    },
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Reply<'a> {
    version: u8,
    owner_id: &'a str,
    message: Message,
}
struct Operation {
    root: InputOwner,
    input: Option<File>,
    ready: bool,
    errors: Vec<anyhow::Error>,
}
impl Operation {
    fn close(&mut self, end: Instant) -> Result<()> {
        self.root.close_until(end)?;
        ensure!(
            self.root.is_closed(),
            "input permission owner is not closed"
        );
        ensure!(Instant::now() < end, "input control close expired");
        if let Some(input) = self.input.take() {
            crate::broker_retirement::close_file(input)?;
        }
        Ok(())
    }
    fn park(mut self, cause: anyhow::Error) -> ! {
        eprintln!(
            "input_permission_close_unconfirmed ready={}: {cause:#}",
            self.ready
        );
        self.errors.push(cause);
        loop {
            std::hint::black_box(&self);
            std::thread::park();
        }
    }
}
fn send(owner: &str, message: Message) -> Result<()> {
    write_frame(
        std::io::stdout(),
        &Reply {
            version: 1,
            owner_id: owner,
            message,
        },
    )
}
pub(crate) fn execute() -> Result<()> {
    let mut owner = Operation {
        root: InputOwner::new(),
        input: None,
        ready: false,
        errors: Vec::new(),
    };
    let end = Instant::now() + Duration::from_secs(20);
    let first = (|| -> Result<Frame> {
        let process = unsafe { windows_sys::Win32::System::Threading::GetCurrentProcess() };
        let mut raw = 0;
        ensure!(
            unsafe {
                windows_sys::Win32::Foundation::DuplicateHandle(
                    process,
                    windows_sys::Win32::System::Console::GetStdHandle(
                        windows_sys::Win32::System::Console::STD_INPUT_HANDLE,
                    ),
                    process,
                    &mut raw,
                    0,
                    0,
                    windows_sys::Win32::Foundation::DUPLICATE_SAME_ACCESS,
                )
            } != 0,
            "duplicate original input control failed"
        );
        owner.input = Some(File::from(crate::security::owned_handle(raw)?));
        let input = owner.input.as_mut().unwrap();
        wait_for_complete_frame(input, end)?;
        let frame: Frame = read_frame(input)?.context("missing input acquire")?;
        ensure!(
            frame.version == 1 && uuid(&frame.owner_id),
            "invalid input owner identity"
        );
        Ok(frame)
    })();
    let original = match first {
        Ok(frame) => frame,
        Err(cause) => {
            return match owner.close(Instant::now() + Duration::from_secs(10)) {
                Ok(()) => Err(cause),
                Err(cleanup) => owner.park(cause.context(cleanup)),
            };
        }
    };
    let acquired = (|| -> Result<InputDomain> {
        let Request::InputAcquire {
            data_directory,
            parent,
            name,
            network_mode,
            network_owner_id,
            network_policy_id,
        } = &original.message
        else {
            anyhow::bail!("expected original input acquire");
        };
        ensure!(
            data_directory.is_absolute()
                && uuid(network_owner_id)
                && crate::checker_code_protocol::hex(network_policy_id, 64),
            "invalid input network binding"
        );
        let installation = crate::identity::load(data_directory)?;
        ensure!(
            installation.data_directory == *data_directory,
            "input installation root differs"
        );
        let selected = installation.account(network_mode)?;
        let sid = crate::token::LocalSid::from_string(&selected.sid)?;
        let identity = owner
            .root
            .create(parent, name, &installation.user_sid, &sid, end)?;
        Ok(InputDomain {
            root: identity.root,
            data_directory: data_directory.clone(),
            network_mode: network_mode.clone(),
            network_owner_id: network_owner_id.clone(),
            network_policy_id: network_policy_id.clone(),
            selected_account_sid: selected.sid.clone(),
            installation_sha256: crate::checker_code::installation_sha(&installation),
            root_volume: identity.root_volume,
            root_file_id: identity.root_file_id,
            dev: identity.dev,
            ino: identity.ino,
        })
    })();
    let domain = match acquired {
        Ok(domain) => domain,
        Err(cause) => {
            if let Err(cleanup) = owner.close(Instant::now() + Duration::from_secs(10)) {
                owner.park(cause.context(cleanup));
            }
            send(
                &original.owner_id,
                Message::Failure {
                    stage: "input",
                    code: "input_permission_failed",
                },
            )?;
            send(&original.owner_id, Message::FailureSettled { active: 0 })?;
            return Err(cause);
        }
    };
    // A partial ready write may already have issued the lease to the original Host.
    owner.ready = true;
    if let Err(cause) = send(&original.owner_id, Message::InputReady { domain }) {
        owner.park(cause);
    }
    let closing = (|| -> Result<()> {
        let frame: Frame = read_frame(owner.input.as_mut().unwrap())?
            .context("issued input lease lost its close channel")?;
        ensure!(
            frame.version == 1
                && frame.owner_id == original.owner_id
                && matches!(frame.message, Request::InputClose),
            "invalid issued input close"
        );
        Ok(())
    })();
    if let Err(cause) = closing {
        owner.park(cause);
    }
    if let Err(cause) = owner.close(Instant::now() + Duration::from_secs(10)) {
        owner.park(cause);
    }
    send(&original.owner_id, Message::InputClosed { active: 0 })
}
fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
