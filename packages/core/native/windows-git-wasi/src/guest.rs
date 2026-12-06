//! The fixed WASI worker runs only inside its original broker's Windows Job.
use crate::budget::{Budget, Failure};
use crate::fixed_failure::{FixedFailure, mark};
use crate::issuer::CapturedDirectory;
use crate::output::OutputReader;
use crate::prepared::Prepared;
use crate::protocol::{self, Frame, Message, SessionLimits};
use anyhow::{Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::fmt;
use std::sync::Arc;

fn send(original: &Frame, message: Message) -> Result<()> {
    protocol::write_frame(std::io::stdout().lock(), &original.reply(message))
}

fn forward_failure(original: &Frame, error: &anyhow::Error) {
    if let Some(failure) = error.downcast_ref::<FixedFailure>() {
        let _ = send(
            original,
            Message::Failure {
                stage: failure.stage.into(),
                code: failure.code.clone(),
            },
        );
    }
}

#[derive(Debug)]
struct JoinedFailure(Vec<anyhow::Error>);
impl fmt::Display for JoinedFailure {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("Original invocation completion and output failed")
    }
}
impl std::error::Error for JoinedFailure {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.0.first().map(|error| error.as_ref())
    }
}

fn joined_result(
    result: std::result::Result<i32, Failure>,
    stdout: Result<()>,
    stderr: Result<()>,
    original: Option<wasmtime::Error>,
) -> Result<i32> {
    let mut errors = Vec::new();
    if let Err(error) = mark(stdout, "guest-stdout", "native_io_failed") {
        errors.push(error);
    }
    if let Err(error) = mark(stderr, "guest-stderr", "native_io_failed") {
        errors.push(error);
    }
    if let Err(reason) = &result {
        errors.push(
            mark::<()>(
                Err((*reason).into()),
                "guest-completion",
                "native_runtime_failed",
            )
            .expect_err("original completion failure retained"),
        );
    }
    let owned = original.map(|error| {
        let index = errors.len();
        errors.push(FixedFailure::owned_runtime_error(error));
        index
    });
    if errors.is_empty() {
        return Ok(result?);
    }
    let primary = errors
        .iter()
        .position(|error| {
            error.chain().any(|cause| {
                cause
                    .downcast_ref::<Failure>()
                    .is_some_and(|failure| *failure != Failure::Unconfirmed)
            })
        })
        .or(owned)
        .unwrap_or(0);
    errors.swap(0, primary);
    let diagnostic = errors[0].downcast_ref::<FixedFailure>().cloned();
    // Keep every original joined error; only the controlled diagnosis is serialized.
    let error = anyhow::Error::new(JoinedFailure(errors));
    Err(match diagnostic {
        Some(diagnostic) => error.context(diagnostic),
        None => error,
    })
}

pub fn run() -> Result<()> {
    let mut original = protocol::read_frame(std::io::stdin().lock())?
        .ok_or_else(|| anyhow::anyhow!("Missing original Git preparation"))?;
    let request = original.first_request()?;
    let mut limits = original
        .seq
        .map(|_| SessionLimits::new(request))
        .transpose()?;
    // This original metadata pin is never a mount. It prevents HOME and its
    // containing directories from being replaced between fresh Prepared owners.
    let home_pin = limits
        .as_ref()
        .map(|limits| {
            mark(
                CapturedDirectory::capture(&limits.home).map_err(Into::into),
                "home-capture",
                "native_io_failed",
            )
        })
        .transpose();
    let _home_pin = match home_pin {
        Ok(pin) => pin,
        Err(error) => {
            if let Some(failure) = error.downcast_ref::<FixedFailure>() {
                let _ = send(
                    &original,
                    Message::Failure {
                        stage: failure.stage.into(),
                        code: failure.code.clone(),
                    },
                );
            }
            return Err(error);
        }
    };
    loop {
        let (code, used) = invocation(&original)?;
        let Some(limits) = limits.as_mut() else {
            send(&original, Message::TargetExit { code })?;
            return Ok(());
        };
        limits.charge_output(used)?;
        send(&original, Message::InvocationDone { code })?;
        let next = protocol::read_frame(std::io::stdin().lock())?
            .ok_or_else(|| anyhow::anyhow!("Serial Git control closed without Finish"))?;
        if matches!(next.message, Message::Finish) {
            next.matches(&original)?;
            return Ok(());
        }
        let request = next.next_request(&original)?;
        limits.check_request(request)?;
        original = next;
    }
}

/// No Runtime, namespace, Store, child or output owner survives this boundary.
fn invocation(original: &Frame) -> Result<(u32, u64)> {
    let Message::Prepare { request } = &original.message else {
        anyhow::bail!("Expected original Git preparation");
    };
    let preparation: Result<(bytes::Bytes, Prepared)> = (|| {
        mark(request.validate(), "request", "native_contract_failed")?;
        let input = mark(
            (|| {
                Ok(match &request.input {
                    None => bytes::Bytes::new(),
                    Some(encoded) => {
                        let decoded = STANDARD.decode(encoded)?;
                        ensure!(
                            decoded.len() <= 32 * 1024 * 1024
                                && STANDARD.encode(&decoded) == *encoded,
                            "Captured Git stdin encoding is invalid"
                        );
                        bytes::Bytes::from(decoded)
                    }
                })
            })(),
            "request",
            "native_contract_failed",
        )?;
        let prepared = Prepared::capture(request)?;
        Ok((input, prepared))
    })();
    let (input, prepared) = match preparation {
        Ok(value) => value,
        Err(error) => {
            if let Some(failure) = error.downcast_ref::<FixedFailure>() {
                // Sending a diagnostic is not Prepared and never grants Commit.
                let _ = send(
                    original,
                    Message::Failure {
                        stage: failure.stage.into(),
                        code: failure.code.clone(),
                    },
                );
            }
            return Err(error);
        }
    };
    send(original, Message::Prepared)?;
    let commit = protocol::read_frame(std::io::stdin().lock())?
        .ok_or_else(|| anyhow::anyhow!("Original Git control closed before commit"))?;
    commit.matches(original)?;
    ensure!(
        matches!(commit.message, Message::Commit),
        "Git execution was not committed"
    );
    if let Err(error) = mark(
        prepared.budget.check().map_err(Into::into),
        "guest-start",
        "native_runtime_failed",
    ) {
        forward_failure(original, &error);
        return Err(error);
    }
    // Tokio owns every child task and waits for the original completion; only
    // the outer broker may forcibly stop the entire OS process on cancellation.
    let executor = match mark(
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .map_err(Into::into),
        "guest-start",
        "native_runtime_failed",
    ) {
        Ok(executor) => executor,
        Err(error) => {
            forward_failure(original, &error);
            return Err(error);
        }
    };
    let result = executor.block_on(async {
        let root = mark(
            prepared
                .runtime
                .start_root_with_input(request.root_repository, request.command.clone(), input)
                .map_err(|error| anyhow::Error::from_boxed(error.into_boxed_dyn_error())),
            "guest-start",
            "native_runtime_failed",
        )?;
        send(
            original,
            Message::Spawned {
                pid: std::process::id(),
            },
        )?;
        send(original, Message::InputComplete)?;
        let stdout = pump(original, root.stdout, "stdout", prepared.budget.clone());
        let stderr = pump(original, root.stderr, "stderr", prepared.budget.clone());
        // join!, not try_join!: a broken output cannot drop the active Store.
        let (result, out, err) = tokio::join!(root.completion, stdout, stderr);
        let original_error = prepared.runtime.take_original_error();
        joined_result(result, out, err, original_error)
    });
    let used = prepared.budget.output_used() as u64;
    // Stores and descendants are gone. Release roots and the epoch thread
    // before announcing invocation completion; broker separately confirms OS exit.
    drop(prepared);
    drop(executor);
    let code = match result {
        Ok(code) => code,
        Err(error) => {
            forward_failure(original, &error);
            return Err(error);
        }
    };
    ensure!(
        (0..=255).contains(&code),
        "Git invocation exit code is invalid"
    );
    send(original, Message::Usage { bytes: used })?;
    Ok((code as u32, used))
}

async fn pump(
    original: &Frame,
    mut input: OutputReader,
    stream: &str,
    budget: Arc<Budget>,
) -> Result<()> {
    let result = async {
        let mut bytes = [0u8; 16384];
        loop {
            let count = input.read(&mut bytes).await?;
            if count == 0 {
                return Ok(());
            }
            send(
                original,
                Message::Output {
                    stream: stream.into(),
                    data: STANDARD.encode(&bytes[..count]),
                },
            )?;
        }
    }
    .await;
    if result.is_err() {
        budget.fail(Failure::Unconfirmed);
        input.close();
    }
    result
}
