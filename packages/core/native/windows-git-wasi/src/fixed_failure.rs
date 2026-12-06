//! Finite diagnostics attached to the original error; never a closure receipt.
use crate::budget::Failure;
use anyhow::Result;
use std::fmt;

const STAGES: [&str; 13] = [
    "request",
    "home-capture",
    "home-identity",
    "mount-capture",
    "namespace",
    "repository",
    "module-open",
    "module-validate",
    "runtime-load",
    "guest-start",
    "guest-stdout",
    "guest-stderr",
    "guest-completion",
];

#[derive(Clone, Debug)]
pub(crate) struct FixedFailure {
    pub stage: &'static str,
    pub code: String,
}
impl fmt::Display for FixedFailure {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(output, "{}/{}", self.stage, self.code)
    }
}
impl std::error::Error for FixedFailure {}

pub(crate) fn mark<T>(result: Result<T>, stage: &'static str, fallback: &'static str) -> Result<T> {
    result.map_err(|error| {
        let mut code = fallback.to_owned();
        for source in error.chain() {
            if let Some(failure) = source.downcast_ref::<Failure>() {
                code = match failure {
                    Failure::Cancelled => "budget_cancelled",
                    Failure::Deadline => "budget_deadline",
                    Failure::OutputLimit => "budget_output_limit",
                    Failure::MemoryLimit => "budget_memory_limit",
                    Failure::ReadBoundary => "budget_read_boundary",
                    Failure::Unconfirmed => "budget_unconfirmed",
                }
                .to_owned();
                break;
            }
            if let Some(io) = source.downcast_ref::<std::io::Error>() {
                code = io.raw_os_error().map_or_else(
                    || "native_io_failed".to_owned(),
                    |value| format!("os-error-{value}"),
                );
                break;
            }
        }
        error.context(FixedFailure { stage, code })
    })
}

impl FixedFailure {
    /// Classify before the original Wasmtime error is boxed; never format its message.
    pub(crate) fn owned_runtime_error(error: wasmtime::Error) -> anyhow::Error {
        let concrete = error
            .downcast_ref::<Failure>()
            .is_some_and(|failure| *failure != Failure::Unconfirmed);
        let wasm = (!concrete)
            .then(|| error.downcast_ref::<wasmtime::Trap>())
            .flatten()
            .map(|trap| {
                let class = match trap {
                    wasmtime::Trap::UnreachableCodeReached => "unreachable",
                    wasmtime::Trap::MemoryOutOfBounds => "memory-out-of-bounds",
                    wasmtime::Trap::StackOverflow => "stack-overflow",
                    wasmtime::Trap::Interrupt => "interrupt",
                    _ => "other",
                };
                let offset = error
                    .downcast_ref::<wasmtime::WasmBacktrace>()
                    .and_then(|trace| trace.frames().first())
                    .and_then(|frame| frame.module_offset())
                    .and_then(|offset| u32::try_from(offset).ok());
                offset.map_or_else(
                    || format!("wasm-{class}"),
                    |offset| format!("wasm-{class}-at-{offset}"),
                )
            });
        let original = anyhow::Error::from_boxed(error.into_boxed_dyn_error());
        if let Some(code) = wasm {
            original.context(Self {
                stage: "guest-completion",
                code,
            })
        } else {
            mark::<()>(Err(original), "guest-completion", "native_runtime_failed")
                .expect_err("original running error retained")
        }
    }

    pub(crate) fn from_guest(stage: &str, code: &str) -> Option<Self> {
        if code.len() > 40 {
            return None;
        }
        let stage = STAGES.iter().copied().find(|value| *value == stage)?;
        let fixed = matches!(
            code,
            "native_contract_failed"
                | "native_io_failed"
                | "native_runtime_failed"
                | "budget_cancelled"
                | "budget_deadline"
                | "budget_output_limit"
                | "budget_memory_limit"
                | "budget_read_boundary"
                | "budget_unconfirmed"
        );
        let os = code
            .strip_prefix("os-error-")
            .and_then(|value| value.parse::<i32>().ok())
            .is_some_and(|value| format!("os-error-{value}") == code);
        let wasm = code.strip_prefix("wasm-").is_some_and(|value| {
            let (class, offset) = value
                .split_once("-at-")
                .map_or((value, None), |(class, offset)| (class, Some(offset)));
            matches!(
                class,
                "unreachable" | "memory-out-of-bounds" | "stack-overflow" | "interrupt" | "other"
            ) && offset.is_none_or(|offset| {
                offset
                    .parse::<u32>()
                    .is_ok_and(|number| number.to_string() == offset)
            })
        });
        (fixed || os || (stage == "guest-completion" && wasm)).then(|| Self {
            stage,
            code: code.to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_os_code_preserves_the_original_cause() {
        let original = anyhow::Error::new(std::io::Error::from_raw_os_error(5))
            .context("private path must not be a diagnostic");
        let error = mark::<()>(Err(original), "home-capture", "native_io_failed").unwrap_err();
        let fixed = error.downcast_ref::<FixedFailure>().unwrap();
        assert_eq!(fixed.stage, "home-capture");
        assert_eq!(fixed.code, "os-error-5");
        assert_eq!(
            error
                .downcast_ref::<std::io::Error>()
                .unwrap()
                .raw_os_error(),
            Some(5)
        );
        assert!(!fixed.to_string().contains("private"));
    }

    #[test]
    fn typed_budget_and_contract_use_fixed_codes() {
        let error = mark::<()>(
            Err(Failure::Deadline.into()),
            "runtime-load",
            "native_runtime_failed",
        )
        .unwrap_err();
        assert_eq!(
            error.downcast_ref::<FixedFailure>().unwrap().code,
            "budget_deadline"
        );
        assert_eq!(error.downcast_ref::<Failure>(), Some(&Failure::Deadline));
        let error = mark::<()>(
            Err(anyhow::anyhow!("private contract")),
            "module-validate",
            "native_contract_failed",
        )
        .unwrap_err();
        assert_eq!(
            error.downcast_ref::<FixedFailure>().unwrap().code,
            "native_contract_failed"
        );
    }

    #[test]
    fn guest_fields_are_finite_and_numeric_codes_are_canonical() {
        assert!(FixedFailure::from_guest("module-open", "os-error--2147483648").is_some());
        assert!(FixedFailure::from_guest("repository", "budget_read_boundary").is_some());
        for (stage, code) in [
            ("private-stage", "os-error-5"),
            ("module-open", "os-error-2147483648"),
            ("request", "os-error-05"),
            ("request", "private message"),
            ("request", "worker-exit-1"),
        ] {
            assert!(FixedFailure::from_guest(stage, code).is_none());
        }
    }
}
