//! Host broker owns policy pins, runner Job, private desktop and original control channel.
use crate::{
    broker_retirement::{BrokerRetirement, Retirement, combined},
    desktop_bootstrap::{self, BOOTSTRAPPING, COMMITTED, READY, STOPPED},
    framed_io::{read_frame, wait_for_complete_frame, write_frame},
    policy::commit::CommitPolicyStage,
    protocol::{Frame, Message, RunnerSetup},
};
use anyhow::{Result, ensure};
use std::{
    fs::File,
    io::Write,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU8, Ordering},
    },
    time::Instant,
};

enum ExecutionStage {
    Installation,
    Network,
    Policy,
    PolicyCapture,
    PolicyCodeAttachment,
    PolicyReadOnlyPreparation,
    PolicyCodeProof,
    Desktop,
    Pipe,
    Job,
    RunnerLaunch,
    RunnerHandshake,
    AwaitingSpawn,
    Execution,
}

impl ExecutionStage {
    fn failure_code(&self) -> &'static str {
        match self {
            Self::Installation => "native_prepare_installation_failed",
            Self::Network => "native_prepare_network_failed",
            Self::Policy => "native_prepare_policy_failed",
            Self::PolicyCapture => "native_prepare_policy_capture_failed",
            Self::PolicyCodeAttachment => "native_prepare_policy_code_attach_failed",
            Self::PolicyReadOnlyPreparation => "native_prepare_policy_readonly_failed",
            Self::PolicyCodeProof => "native_prepare_policy_code_proof_failed",
            Self::Desktop => "native_prepare_desktop_failed",
            Self::Pipe => "native_prepare_pipe_failed",
            Self::Job => "native_prepare_job_failed",
            Self::RunnerLaunch => "native_prepare_runner_launch_failed",
            Self::RunnerHandshake => "native_prepare_runner_handshake_failed",
            Self::AwaitingSpawn | Self::Execution => "native_execution_failed",
        }
    }
}

pub fn main() -> Result<()> {
    let args = std::env::args().collect::<Vec<_>>();
    match args.get(1).map(String::as_str) {
        Some("network") if args.len() == 2 => crate::network::run(),
        Some("setup") if args.len() == 3 => crate::setup::elevate(std::path::Path::new(&args[2])),
        Some("prepare-data-root") if args.len() == 3 =>
            crate::setup::prepare_data_root(std::path::Path::new(&args[2])),
        Some("private-directory") if args.len() == 5 => crate::fresh_private_directory::execute(
            std::path::Path::new(&args[2]),
            &args[3],
            &args[4],
        ),
        Some(domain @ ("command-rule-object" | "input-queue-object" | "runtime-log-object" | "sandbox-runtime-object")) if args.len() == 7 =>
            crate::fresh_private_directory::execute_storage_object(
                domain, std::path::Path::new(&args[2]), &args[3], &args[4], &args[5], &args[6],
            ),
        Some("execute") if args.len() == 2 => execute(),
        Some("checker-code") if args.len() == 2 => crate::checker_code_operation::execute(),
        Some("checker-input") if args.len() == 2 => crate::checker_input_operation::execute(),
        _ => anyhow::bail!("invalid native broker operation"),
    }
}
fn execute() -> Result<()> {
    let mut owner = BrokerRetirement::new();
    let preparation = (|| -> Result<(crate::protocol::Launch,Option<crate::checker_code_protocol::CodeDomain>,Vec<crate::checker_input_domain::InputDomain>)> {
        let process = unsafe { windows_sys::Win32::System::Threading::GetCurrentProcess() };
        let mut duplicate = 0;
        ensure!(
            unsafe {
                windows_sys::Win32::Foundation::DuplicateHandle(
                    process,
                    windows_sys::Win32::System::Console::GetStdHandle(
                        windows_sys::Win32::System::Console::STD_INPUT_HANDLE,
                    ),
                    process,
                    &mut duplicate,
                    0,
                    0,
                    windows_sys::Win32::Foundation::DUPLICATE_SAME_ACCESS,
                )
            } != 0,
            "duplicate native input failed"
        );
        owner.host_input = Some(File::from(crate::security::owned_handle(duplicate)?));
        let mut value:serde_json::Value=read_frame(owner.host_input.as_mut().expect("registered host input"))?
            .ok_or_else(|| anyhow::anyhow!("missing preparation"))?;
        let code=value.get_mut("message").and_then(|v|v.get_mut("request")).and_then(|v|v.as_object_mut()).and_then(|v|v.remove("codeDomain"))
            .map(serde_json::from_value::<crate::checker_code_protocol::CodeDomain>).transpose()?;
        if let Some(code)=&code{code.validate()?;}
        let inputs=value.get_mut("message").and_then(|v|v.get_mut("request")).and_then(|v|v.as_object_mut()).and_then(|v|v.remove("inputDomains"))
            .map(serde_json::from_value::<Vec<crate::checker_input_domain::InputDomain>>).transpose()?.unwrap_or_default();
        let first:Frame=serde_json::from_value(value)?;
        let Message::Prepare { request } = first.message.clone() else {
            anyhow::bail!("expected preparation")
        };
        first.matches(&request)?;
        request.validate()?;
        Ok((request,code,inputs))
    })();
    let (request, code, inputs) = match preparation {
        Ok(request) => request,
        Err(cause) => {
            return match owner.retire(Err(cause)) {
                Retirement::Failed(cause) => Err(cause),
                Retirement::Retained => owner.park(),
                Retirement::Succeeded => unreachable!("preparation failure retained"),
            };
        }
    };
    let mut settled = None;
    let mut stage = ExecutionStage::Installation;
    let policy_rejected = Arc::new(OnceLock::new());
    let body = run(
        &request,
        code.as_ref(),
        &inputs,
        &mut owner,
        &mut stage,
        Arc::clone(&policy_rejected),
    );
    let proof_failure = if matches!(stage, ExecutionStage::PolicyCodeProof) {
        body.as_ref().err().and_then(|cause| {
            cause
                .downcast_ref::<crate::checker_code_proof::ProofFailure>()
                .map(|failure| failure.code())
        })
    } else {
        None
    };
    let target_initialization_failed = body
        .as_ref()
        .err()
        .is_some_and(|cause| cause.is::<crate::runner::TargetInitializationFailed>());
    let stale_registration = matches!(stage, ExecutionStage::PolicyReadOnlyPreparation)
        && code.is_none()
        && inputs.is_empty()
        && body
            .as_ref()
            .err()
            .is_some_and(|cause| cause.is::<crate::checker_code_registry::StaleCodeRegistry>());
    let body = body.map(|frame| settled = Some(frame));
    match owner.retire(body) {
        Retirement::Succeeded => {
            write_frame(std::io::stdout(), &settled.expect("original tree receipt"))?
        }
        Retirement::Failed(cause) => {
            let diagnostic = match stage {
                ExecutionStage::PolicyReadOnlyPreparation if stale_registration => {
                    crate::checker_code_registry::STALE_CODE_REGISTRY
                }
                ExecutionStage::AwaitingSpawn => {
                    if let Some(policy) = policy_rejected.get() {
                        policy.code()
                    } else if target_initialization_failed {
                        crate::runner::TARGET_INITIALIZATION_FAILURE
                    } else {
                        stage.failure_code()
                    }
                }
                _ => proof_failure.unwrap_or_else(|| stage.failure_code()),
            };
            let sent = (|| -> Result<()> {
                write_frame(
                    std::io::stdout(),
                    &Frame::new(
                        &request,
                        Message::Failure {
                            stage: "broker".into(),
                            code: diagnostic.into(),
                        },
                    ),
                )?;
                write_frame(
                    std::io::stdout(),
                    &Frame::new(&request, Message::FailureSettled { active: 0 }),
                )?;
                std::io::stdout().flush()?;
                Ok(())
            })();
            return combined([Err(cause), sent]);
        }
        Retirement::Retained => {
            let code = match stage {
                ExecutionStage::AwaitingSpawn | ExecutionStage::Execution => {
                    "isolation_or_close_unconfirmed"
                }
                stage => proof_failure.unwrap_or_else(|| stage.failure_code()),
            };
            if let Err(cause) = write_frame(
                std::io::stdout(),
                &Frame::new(
                    &request,
                    Message::Failure {
                        stage: "broker".into(),
                        code: code.into(),
                    },
                ),
            ) {
                owner.retain_error(cause);
            }
            owner.park();
        }
    }
    std::io::stdout().flush()?;
    Ok(())
}
fn run(
    request: &crate::protocol::Launch,
    code: Option<&crate::checker_code_protocol::CodeDomain>,
    inputs: &[crate::checker_input_domain::InputDomain],
    owner: &mut BrokerRetirement,
    stage: &mut ExecutionStage,
    policy_rejected: Arc<OnceLock<CommitPolicyStage>>,
) -> Result<Frame> {
    let (prepare_deadline_ms, prepare_deadline) = desktop_bootstrap::deadline_after_start();
    let installation = crate::identity::load(&request.data_directory)?;
    *stage = ExecutionStage::Network;
    crate::wfp::verify(&installation)?;
    ensure!(
        request.network.mode != "proxy" || request.network.proxy_port == installation.port,
        "proxy ingress identity changed"
    );
    *stage = ExecutionStage::Installation;
    let account = installation.account(&request.network.mode)?;
    let executable = crate::identity::SetupRunner::prepare(
        &mut owner.runner_installation, &installation, prepare_deadline, &|| Ok(()),
    )?;
    *stage = ExecutionStage::PolicyCapture;
    owner.policy = Some(Arc::new(Mutex::new(crate::policy::Policy::capture()?)));
    let policy = Arc::clone(owner.policy.as_ref().expect("registered policy"));
    let capability = policy
        .lock()
        .map_err(|_| anyhow::anyhow!("policy lock"))?
        .capability
        .clone();
    *stage = ExecutionStage::Desktop;
    crate::desktop::Desktop::create_registered(
        &mut owner.desktop,
        &account.sid,
        &capability,
        &installation.user_sid,
    )?;
    *stage = ExecutionStage::Pipe;
    crate::pipe::Server::create_registered(
        &mut owner.server,
        &installation.user_sid,
        &account.sid,
    )?;
    *stage = ExecutionStage::Job;
    let created = crate::job::Job::create_registered(&mut owner.job);
    if created.is_err() && owner.job.is_none() {
        owner.uncertain_builder = true;
    }
    created?;
    let job = Arc::clone(owner.job.as_ref().expect("registered Job"));
    *stage = ExecutionStage::RunnerLaunch;
    let server = owner.server.as_ref().expect("registered pipe server");
    let desktop = owner.desktop.as_ref().expect("registered desktop").text();
    let logged_on = crate::process::logon(
        &mut owner.runner,
        account,
        &executable,
        &[
            server.control_name.clone(),
            server.event_name.clone(),
            std::process::id().to_string(),
        ],
        &desktop,
        &installation.user_sid,
        &job,
    );
    if logged_on.is_err() && owner.runner.is_none() {
        owner.uncertain_builder = true;
    }
    logged_on?;
    let runner = owner.runner.as_ref().expect("registered original runner");
    *stage = ExecutionStage::Pipe;
    server.connect(runner.pid, prepare_deadline)?;
    let server = owner.server.as_mut().expect("registered pipe server");
    owner.incoming = server.event.take();
    owner.outgoing = Some(Arc::new(Mutex::new(
        server.control.take().expect("registered control pipe"),
    )));
    let outgoing = Arc::clone(owner.outgoing.as_ref().expect("registered control pipe"));
    let incoming = owner.incoming.as_mut().expect("registered event pipe");
    let setup = RunnerSetup {
        request: request.clone(),
        capability: capability.clone(),
        desktop,
        account_sid: account.sid.clone(),
        host_sid: installation.user_sid.clone(),
        prepare_deadline_ms,
        code_domain: code.cloned(),
        input_domains: inputs.to_vec(),
    };
    write_frame(
        &mut *outgoing
            .lock()
            .map_err(|_| anyhow::anyhow!("control lock"))?,
        &setup,
    )?;
    let control_job = Arc::clone(&job);
    let original = request.clone();
    let prepared_policy = Arc::clone(&policy);
    let account_sid = account.sid.clone();
    let group_sid = installation.group.sid.clone();
    let gate = Arc::new(AtomicU8::new(BOOTSTRAPPING));
    let apply_gate = Arc::clone(&gate);
    *stage = ExecutionStage::Policy;
    crate::native_control::NativeControl::start_registered(
        &mut owner.control,
        owner
            .host_input
            .take()
            .expect("registered original host input"),
        Arc::clone(&outgoing),
        request.clone(),
        Arc::clone(&gate),
        move || {
            prepared_policy
                .lock()
                .map_err(|_| anyhow::anyhow!("policy lock"))?
                .apply(&original, &account_sid, &group_sid, &|| {
                    ensure!(
                        apply_gate.load(Ordering::SeqCst) != STOPPED,
                        "original policy authorization stopped"
                    );
                    Ok(())
                })
                .inspect_err(|cause| {
                    if apply_gate.load(Ordering::SeqCst) == COMMITTED {
                        if let Some(stage) = cause.downcast_ref::<CommitPolicyStage>() {
                            let _ = policy_rejected.set(*stage);
                        }
                    }
                })
        },
        move || control_job.terminate(),
    )?;
    *stage = ExecutionStage::PolicyCodeAttachment;
    if code.is_some() || !inputs.is_empty() {
        policy
            .lock()
            .map_err(|_| anyhow::anyhow!("policy owner poisoned"))?
            .attach_code(
                &installation,
                code,
                inputs,
                request,
                prepare_deadline,
                &|| {
                    ensure!(
                        gate.load(Ordering::SeqCst) != STOPPED,
                        "original code acquisition stopped"
                    );
                    Ok(())
                },
            )?;
    }
    *stage = ExecutionStage::PolicyReadOnlyPreparation;
    policy
        .lock()
        .map_err(|_| anyhow::anyhow!("policy lock"))?
        .prepare_read_only(
            request,
            &account.sid,
            &installation.group.sid,
            prepare_deadline,
            &|| {
                ensure!(
                    gate.load(Ordering::SeqCst) != STOPPED,
                    "read-only preparation stopped"
                );
                Ok(())
            },
        )?;
    *stage = ExecutionStage::Desktop;
    owner.station = Some(crate::station_lease::StationLease::capture()?);
    *stage = ExecutionStage::RunnerHandshake;
    desktop_bootstrap::broker(
        &mut owner.isolated,
        &mut owner.uncertain_builder,
        owner.station.as_mut().expect("registered station lease"),
        incoming,
        &outgoing,
        &setup,
        runner,
        &gate,
        prepare_deadline,
    )?;
    *stage = ExecutionStage::PolicyCodeProof;
    policy
        .lock()
        .map_err(|_| anyhow::anyhow!("policy owner poisoned"))?
        .prove_code(request, incoming, &outgoing, prepare_deadline, &|| {
            ensure!(
                gate.load(Ordering::SeqCst) != STOPPED,
                "actual code token proof stopped"
            );
            Ok(())
        })?;
    *stage = ExecutionStage::RunnerHandshake;
    let mut prepared = false;
    let mut spawned = false;
    let mut target_exit = false;
    loop {
        if !prepared {
            wait_for_complete_frame(incoming, prepare_deadline)?;
        }
        let frame: Frame = read_frame(&mut *incoming)?
            .ok_or_else(|| anyhow::anyhow!("runner channel closed before tree proof"))?;
        frame.matches(request)?;
        match &frame.message {
            Message::Prepared => {
                ensure!(!prepared, "duplicate prepare");
                ensure!(
                    Instant::now() < prepare_deadline
                        && gate
                            .compare_exchange(
                                BOOTSTRAPPING,
                                READY,
                                Ordering::SeqCst,
                                Ordering::SeqCst
                            )
                            .is_ok(),
                    "desktop preparation was stopped or expired"
                );
                prepared = true;
                // A Prepared frame may be partially written before an IO failure.
                *stage = ExecutionStage::AwaitingSpawn;
            }
            Message::Spawned { .. } => {
                ensure!(prepared && !spawned, "invalid spawn phase");
                spawned = true;
                *stage = ExecutionStage::Execution;
            }
            Message::TargetExit { .. } => {
                ensure!(spawned && !target_exit, "invalid target exit");
                target_exit = true;
            }
            Message::Output { .. } => ensure!(spawned, "output outside target lifetime"),
            Message::InputComplete => {}
            Message::TreeSettled {
                active, stopped, ..
            } => {
                ensure!(
                    *active == 0 && prepared && (target_exit || *stopped),
                    "invalid runner tree proof"
                );
                return Ok(frame);
            }
            Message::Failure { stage, code }
                if prepared && !spawned
                    && gate.load(Ordering::SeqCst) == COMMITTED
                    && stage == "runner"
                    && code == crate::runner::TARGET_INITIALIZATION_FAILURE =>
            {
                anyhow::bail!(crate::runner::TargetInitializationFailed)
            }
            Message::Failure { .. } => anyhow::bail!("runner isolation or close failed"),
            _ => anyhow::bail!("invalid runner event"),
        }
        write_frame(std::io::stdout(), &frame)?;
    }
}

#[cfg(test)]
mod failure_stage_tests {
    use super::ExecutionStage;

    #[test]
    fn policy_preparation_stages_have_fixed_non_sensitive_codes() {
        assert_eq!(
            ExecutionStage::PolicyCapture.failure_code(),
            "native_prepare_policy_capture_failed"
        );
        assert_eq!(
            ExecutionStage::PolicyCodeAttachment.failure_code(),
            "native_prepare_policy_code_attach_failed"
        );
        assert_eq!(
            ExecutionStage::PolicyReadOnlyPreparation.failure_code(),
            "native_prepare_policy_readonly_failed"
        );
        assert_eq!(
            ExecutionStage::PolicyCodeProof.failure_code(),
            "native_prepare_policy_code_proof_failed"
        );
    }
}
