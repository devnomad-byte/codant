//! Private host-to-helper protocol. Never accepted from a guest or public RPC.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_FRAME: usize = 48 * 1024 * 1024;
fn frozen_default() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Alias {
    pub logical: String,
    pub physical: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Repository {
    #[serde(default = "frozen_default")]
    pub frozen: bool,
    pub cwd: String,
    pub environment: BTreeMap<String, String>,
    pub read_roots: Vec<String>,
    pub aliases: Vec<Alias>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    #[serde(default)]
    pub input: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_output_limit: Option<usize>,
    pub deadline_unix_ms: u64,
    pub output_limit: usize,
    pub memory_limit: usize,
    // Metadata-only identity input; HOME is never implicitly mounted.
    pub home: String,
    pub repositories: Vec<Repository>,
    pub root_repository: usize,
    pub command: Vec<String>,
}

pub fn now_ms() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

impl Request {
    pub fn validate(&self) -> Result<()> {
        self.validate_structure()?;
        let now = now_ms()?;
        ensure!(
            self.deadline_unix_ms > now && self.deadline_unix_ms - now <= 10_000,
            "Original Git deadline is expired or exceeds its allowance"
        );
        Ok(())
    }

    fn validate_structure(&self) -> Result<()> {
        ensure!(
            self.input
                .as_ref()
                .is_none_or(|data| data.len() <= 44_739_244),
            "Git captured stdin exceeds 32MiB"
        );
        ensure!(
            (1..=4 * 1024 * 1024).contains(&self.output_limit),
            "Invalid Git output allowance"
        );
        ensure!(
            self.session_output_limit.is_none_or(|limit| {
                (1..=4 * 1024 * 1024).contains(&limit) && self.output_limit <= limit
            }),
            "Invalid Git session output allowance"
        );
        ensure!(
            (64 * 1024 * 1024..=1024 * 1024 * 1024).contains(&self.memory_limit),
            "Invalid Git memory allowance"
        );
        ensure!(
            !self.repositories.is_empty()
                && self.repositories.len() <= 128
                && self.root_repository < self.repositories.len(),
            "Invalid Git repository catalog"
        );
        ensure!(
            self.repositories.iter().all(|repository| repository.frozen)
                || (self.repositories.len() == 1 && !self.repositories[0].frozen),
            "Unfrozen Git preparation cannot admit child repositories"
        );
        crate::windows_path::LogicalPath::absolute(&self.home)?;
        ensure!(
            !self.command.is_empty() && self.command.len() <= 4096,
            "Invalid Git argv count"
        );
        let bytes = self.command.iter().try_fold(0usize, |sum, arg| {
            ensure!(!arg.contains('\0'), "Git argv contains NUL");
            sum.checked_add(arg.len() + 1)
                .ok_or_else(|| anyhow::anyhow!("Git argv size overflow"))
        })?;
        ensure!(
            bytes <= 65536 && self.command[0] == "git",
            "Invalid fixed Git argv"
        );
        for repository in &self.repositories {
            crate::windows_path::LogicalPath::absolute(&repository.cwd)?;
            ensure!(
                !repository.read_roots.is_empty()
                    && repository.read_roots.len() <= 128
                    && repository.aliases.len() <= 128
                    && repository.environment.len() <= 4096,
                "Git projection exceeds bounds"
            );
            for path in &repository.read_roots {
                crate::windows_path::LogicalPath::absolute(path)?;
            }
            for alias in &repository.aliases {
                crate::windows_path::LogicalPath::absolute(&alias.logical)?;
                crate::windows_path::LogicalPath::absolute(&alias.physical)?;
            }
        }
        Ok(())
    }
}

/// The original session ceiling is independent of each invocation's local allowance.
pub struct SessionLimits {
    pub deadline_unix_ms: u64,
    pub home: String,
    memory_limit: usize,
    output_limit: usize,
    output_used: usize,
}

impl SessionLimits {
    pub fn new(request: &Request) -> Result<Self> {
        request.validate()?;
        let output_limit = request.session_output_limit.ok_or_else(|| {
            anyhow::anyhow!("Serial Git preparation lacks its original output ceiling")
        })?;
        Ok(Self {
            deadline_unix_ms: request.deadline_unix_ms,
            home: request.home.clone(),
            memory_limit: request.memory_limit,
            output_limit,
            output_used: 0,
        })
    }

    pub fn check_request(&self, request: &Request) -> Result<()> {
        request.validate()?;
        ensure!(
            request.session_output_limit.is_none()
                && request.deadline_unix_ms <= self.deadline_unix_ms
                && request.memory_limit == self.memory_limit
                && request.home == self.home
                && request.output_limit <= self.remaining_output(),
            "Serial Git preparation changed its original resource ceiling"
        );
        Ok(())
    }

    pub fn remaining_output(&self) -> usize {
        self.output_limit - self.output_used
    }

    pub fn charge_output(&mut self, bytes: u64) -> Result<()> {
        let bytes: usize = bytes.try_into()?;
        ensure!(
            bytes <= self.remaining_output(),
            "Serial Git output exceeded its original cumulative allowance"
        );
        self.output_used += bytes;
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Message {
    Prepare {
        request: Request,
    },
    Prepared,
    Commit,
    Stop,
    Finish,
    Spawned {
        pid: u32,
    },
    InputComplete,
    Output {
        stream: String,
        data: String,
    },
    Usage {
        bytes: u64,
    },
    InvocationDone {
        code: u32,
    },
    TargetExit {
        code: u32,
    },
    TreeSettled {
        code: u32,
        active: u32,
        stopped: bool,
    },
    Failure {
        stage: String,
        code: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Frame {
    pub version: u8,
    pub owner_id: String,
    pub execution_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u32>,
    pub message: Message,
}

impl Frame {
    pub fn validate(&self) -> Result<()> {
        ensure!(self.version == 1, "Unsupported Git control version");
        ensure!(
            self.seq.is_none_or(|seq| seq > 0),
            "Invalid Git invocation sequence"
        );
        for id in [&self.owner_id, &self.execution_id] {
            ensure!(
                (8..=128).contains(&id.len())
                    && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
                "Invalid original Git execution identity"
            );
        }
        Ok(())
    }
    pub fn same_session(&self, original: &Self) -> Result<()> {
        self.validate()?;
        ensure!(
            self.owner_id == original.owner_id && self.execution_id == original.execution_id,
            "Git control owner changed"
        );
        Ok(())
    }
    pub fn matches(&self, original: &Self) -> Result<()> {
        self.same_session(original)?;
        ensure!(self.seq == original.seq, "Git control invocation changed");
        Ok(())
    }
    pub fn first_request(&self) -> Result<&Request> {
        let request = self.initial_request()?;
        request.validate()?;
        Ok(request)
    }
    /// Broker-only parsing for an expired request's original Stop/EOF handshake.
    /// This grants no execution: the broker must check its unchanged time allowance.
    pub fn first_request_for_broker(&self) -> Result<&Request> {
        let request = self.initial_request()?;
        request.validate_structure()?;
        Ok(request)
    }
    fn initial_request(&self) -> Result<&Request> {
        self.validate()?;
        let Message::Prepare { request } = &self.message else {
            anyhow::bail!("First Git frame is not preparation");
        };
        ensure!(
            (self.seq.is_none() && request.session_output_limit.is_none())
                || (self.seq == Some(1) && request.session_output_limit.is_some()),
            "Invalid initial Git session mode"
        );
        Ok(request)
    }
    pub fn next_request(&self, previous: &Self) -> Result<&Request> {
        self.same_session(previous)?;
        let next = previous
            .seq
            .and_then(|seq| seq.checked_add(1))
            .ok_or_else(|| anyhow::anyhow!("Git session cannot advance its invocation"))?;
        ensure!(
            self.seq == Some(next),
            "Git invocation sequence is not continuous"
        );
        let Message::Prepare { request } = &self.message else {
            anyhow::bail!("Next Git invocation is not preparation");
        };
        Ok(request)
    }
    pub fn reply(&self, message: Message) -> Self {
        Self {
            version: 1,
            owner_id: self.owner_id.clone(),
            execution_id: self.execution_id.clone(),
            seq: self.seq,
            message,
        }
    }
}

pub fn read_frame(mut reader: impl Read) -> Result<Option<Frame>> {
    let mut header = [0u8; 4];
    if reader.read(&mut header[..1])? == 0 {
        return Ok(None);
    }
    reader.read_exact(&mut header[1..])?;
    let length = u32::from_le_bytes(header) as usize;
    ensure!(
        (1..=MAX_FRAME).contains(&length),
        "Git control frame exceeds bounds"
    );
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes)?;
    let frame: Frame = serde_json::from_slice(&bytes)?;
    frame.validate()?;
    Ok(Some(frame))
}

pub fn write_frame(mut writer: impl Write, frame: &Frame) -> Result<()> {
    frame.validate()?;
    let body = serde_json::to_vec(frame)?;
    ensure!(
        (1..=MAX_FRAME).contains(&body.len()),
        "Git control frame exceeds bounds"
    );
    writer.write_all(&(body.len() as u32).to_le_bytes())?;
    writer.write_all(&body)?;
    writer.flush()?;
    Ok(())
}
