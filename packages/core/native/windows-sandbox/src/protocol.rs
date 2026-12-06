use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub const VERSION: u8 = 1;
pub const MAX_FRAME: usize = 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkIdentity {
    pub owner_id: String,
    pub policy_id: String,
    pub mode: String,
    pub proxy_port: u16,
    pub route_sid: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskIdentity {
    pub task_id: String,
    pub agent_id: String,
    pub generation: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Launch {
    pub owner_id: String,
    pub execution_id: String,
    pub identity: Option<TaskIdentity>,
    pub data_directory: PathBuf,
    pub workspace_root: PathBuf,
    pub temp_dir: PathBuf,
    pub cwd: PathBuf,
    pub mode: String,
    pub command: Vec<String>,
    pub shell_command: Option<String>,
    pub environment: BTreeMap<String, String>,
    pub stdin: Option<String>,
    pub read_only_roots: Vec<PathBuf>,
    pub writable_roots: Vec<PathBuf>,
    pub missing_read_only_roots: Vec<PathBuf>,
    pub network: NetworkIdentity,
}

impl Launch {
    pub fn validate(&self) -> Result<()> {
        for id in [&self.owner_id, &self.execution_id, &self.network.owner_id] {
            ensure!(
                id.len() >= 8
                    && id.len() <= 128
                    && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
                "invalid execution identity"
            );
        }
        ensure!(
            matches!(self.mode.as_str(), "read-only" | "workspace-write"),
            "invalid filesystem mode"
        );
        ensure!(
            matches!(self.network.mode.as_str(), "off" | "proxy" | "full"),
            "invalid network mode"
        );
        ensure!(
            (self.network.mode == "proxy") == (self.network.proxy_port != 0),
            "network port does not match mode"
        );
        ensure!(
            self.shell_command
                .as_ref()
                .is_none_or(|v| !v.contains('\0') && v.len() <= 65536),
            "invalid shell source"
        );
        ensure!(
            !self.command.is_empty() && self.command.len() <= 256,
            "invalid argv count"
        );
        ensure!(
            self.command.iter().all(|v| !v.contains('\0'))
                && self.command.iter().map(String::len).sum::<usize>() <= 65536,
            "invalid argv size"
        );
        ensure!(
            self.environment.len() <= 256
                && self
                    .environment
                    .iter()
                    .all(|(k, v)| !k.is_empty() && !k.contains(['=', '\0']) && !v.contains('\0')),
            "invalid environment"
        );
        ensure!(
            self.environment
                .iter()
                .map(|(k, v)| k.len() + v.len())
                .sum::<usize>()
                <= 65536,
            "environment exceeds budget"
        );
        ensure!(
            self.read_only_roots.len() <= 64 && self.writable_roots.len() <= 64,
            "root count exceeds budget"
        );
        ensure!(
            self.stdin.as_ref().is_none_or(|v| v.len() <= 65536),
            "input exceeds budget"
        );
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Message {
    Prepare {
        request: Launch,
    },
    Prepared,
    Commit,
    Stop,
    Spawned {
        pid: u32,
    },
    InputComplete,
    Output {
        stream: String,
        data: String,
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
    FailureSettled {
        active: u32,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Frame {
    pub version: u8,
    pub execution_id: String,
    pub owner_id: String,
    pub message: Message,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunnerSetup {
    pub request: Launch,
    pub capability: String,
    pub desktop: String,
    pub account_sid: String,
    pub host_sid: String,
    pub prepare_deadline_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_domain: Option<crate::checker_code_protocol::CodeDomain>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub input_domains: Vec<crate::checker_input_domain::InputDomain>,
}

impl Frame {
    pub fn new(launch: &Launch, message: Message) -> Self {
        Self {
            version: VERSION,
            execution_id: launch.execution_id.clone(),
            owner_id: launch.owner_id.clone(),
            message,
        }
    }
    pub fn matches(&self, launch: &Launch) -> Result<()> {
        ensure!(
            self.version == VERSION
                && self.execution_id == launch.execution_id
                && self.owner_id == launch.owner_id,
            "control identity mismatch"
        );
        Ok(())
    }
}
