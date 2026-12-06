//! Private fresh-input receipt shared by its creator and actual execution admission.
use crate::{acl_sd::AclSd, identity::Installation, protocol::Launch};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ALL_ACCESS, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputDomain {
    pub root: PathBuf,
    pub data_directory: PathBuf,
    pub network_mode: String,
    pub network_owner_id: String,
    pub network_policy_id: String,
    pub selected_account_sid: String,
    #[serde(rename = "installationSHA256")]
    pub installation_sha256: String,
    pub root_volume: String,
    pub root_file_id: String,
    pub dev: String,
    pub ino: String,
}
impl InputDomain {
    pub(crate) fn validate(&self, request: &Launch, installation: &Installation) -> Result<()> {
        ensure!(
            request.mode == "read-only"
                && self.root.is_absolute()
                && self.data_directory == request.data_directory
                && self.data_directory == installation.data_directory
                && self.network_mode == request.network.mode
                && self.network_owner_id == request.network.owner_id
                && self.network_policy_id == request.network.policy_id
                && self.selected_account_sid == installation.account(&request.network.mode)?.sid
                && self.installation_sha256 == crate::checker_code::installation_sha(installation),
            "fresh input installation or execution binding differs"
        );
        ensure!(
            self.root_volume.parse::<u64>().is_ok()
                && crate::checker_code_protocol::hex(&self.root_file_id, 32)
                && self.dev.parse::<u32>().is_ok()
                && self.ino.parse::<i64>().is_ok(),
            "invalid fresh input physical identity"
        );
        Ok(())
    }
    pub(crate) fn assert_root(&self, version: &crate::checker_code_node::CodeStamp) -> Result<()> {
        let id: String = version.id.iter().map(|v| format!("{v:02x}")).collect();
        ensure!(
            version.directory
                && version.attributes & 0x400 == 0
                && self.root_volume == version.volume.to_string()
                && self.root_file_id == id,
            "fresh input root is not the issued original directory"
        );
        Ok(())
    }
    pub(crate) fn assert_profile(&self, sd: &AclSd, host: &str) -> Result<()> {
        let trusted = [host, "S-1-5-18", "S-1-5-32-544"]
            .into_iter()
            .map(crate::winutil::sid_bytes_from_string)
            .collect::<Result<Vec<_>>>()?;
        let selected = crate::winutil::sid_bytes_from_string(&self.selected_account_sid)?;
        ensure!(
            !trusted.contains(&selected)
                && sd.owner.as_ref() == trusted.first()
                && sd.control & 0x1000 != 0
                && sd.dacl_present
                && !sd.dacl_null
                && sd.aces.len() == 4,
            "fresh input protected account profile differs"
        );
        for (index, (ace, sid)) in sd
            .aces
            .iter()
            .zip(trusted.iter().chain(std::iter::once(&selected)))
            .enumerate()
        {
            ensure!(
                ace.len() == 8 + sid.len() && ace[0] == 0 && ace[1] == 3 && &ace[8..] == sid,
                "fresh input profile grants a foreign identity or inheritance"
            );
            let mask = u32::from_le_bytes(ace[4..8].try_into().unwrap());
            ensure!(
                mask == if index == 3 {
                    FILE_GENERIC_READ | FILE_GENERIC_EXECUTE
                } else {
                    FILE_ALL_ACCESS
                },
                "fresh input profile access mask differs"
            );
        }
        Ok(())
    }
}
pub(crate) fn seal(request: &Launch, domains: &[InputDomain]) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(request, domains))?)
    ))
}
