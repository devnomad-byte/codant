//! Private fixed-build code-domain messages; these are never model/RPC inputs.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Entire original code acquisition, including all three no-target account proofs.
pub(crate) const CODE_PREPARATION_MS: u64 = 120_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeDomain {
    pub version: u8,
    pub host_executable: PathBuf,
    pub root: PathBuf,
    #[serde(rename = "manifestSHA256")]
    pub manifest_sha256: String,
    pub root_volume: String,
    pub root_file_id: String,
    #[serde(rename = "sealSHA256")]
    pub seal_sha256: String,
    #[serde(rename = "installationSHA256")]
    pub installation_sha256: String,
}
impl CodeDomain {
    pub fn validate(&self) -> Result<()> {
        ensure!(self.version == 1, "invalid code domain version");
        for value in [
            &self.manifest_sha256,
            &self.seal_sha256,
            &self.installation_sha256,
        ] {
            ensure!(hex(value, 64), "invalid code domain digest");
        }
        ensure!(
            hex(&self.root_file_id, 32)
                && !self.root_volume.is_empty()
                && self.root_volume.bytes().all(|v| v.is_ascii_digit()),
            "invalid code root identity"
        );
        ensure!(
            self.host_executable.is_absolute()
                && self.root
                    == self
                        .host_executable
                        .parent()
                        .ok_or_else(|| anyhow::anyhow!("host has no parent"))?
                        .join("checker-runtime"),
            "code root is not the fixed host sibling"
        );
        Ok(())
    }
}
pub(crate) fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub enum CodeMessage {
    #[serde(rename_all = "camelCase")]
    CodeAcquire {
        data_directory: PathBuf,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        config_source: Option<PathBuf>,
        host_executable: PathBuf,
        #[serde(rename = "manifestSHA256")]
        manifest_sha256: String,
    },
    #[serde(rename_all = "camelCase")]
    CodeReady {
        code_domain: CodeDomain,
    },
    CodeClose,
    CodeClosed {
        active: u32,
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
pub struct CodeFrame {
    pub version: u8,
    pub owner_id: String,
    pub execution_id: String,
    pub message: CodeMessage,
}
impl CodeFrame {
    pub fn reply(&self, message: CodeMessage) -> Self {
        Self {
            version: 1,
            owner_id: self.owner_id.clone(),
            execution_id: self.execution_id.clone(),
            message,
        }
    }
    pub fn matches(&self, original: &Self) -> Result<()> {
        ensure!(
            self.version == 1
                && self.owner_id == original.owner_id
                && self.execution_id == original.execution_id,
            "code owner identity changed"
        );
        Ok(())
    }
    pub fn validate(&self) -> Result<()> {
        for value in [&self.owner_id, &self.execution_id] {
            ensure!(
                (8..=128).contains(&value.len())
                    && value
                        .bytes()
                        .all(|v| v.is_ascii_alphanumeric() || v == b'-'),
                "invalid code owner identity"
            );
        }
        self.matches(self)
    }
}
