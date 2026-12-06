//! One prepared request's original handles and merged, immutable target roles.
use crate::{
    checker_code_node::{CodeStamp, stamp},
    protocol::Launch,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    os::windows::io::OwnedHandle,
    path::{Path, PathBuf},
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_READ_ATTRIBUTES, FILE_TRAVERSE, READ_CONTROL, WRITE_DAC,
};

pub(crate) const READ: u8 = 1;
pub(crate) const WRITE: u8 = 2;
pub(crate) const PROTECTED: u8 = 4;
pub(crate) const DATA: u8 = 8;
struct Missing {
    path: PathBuf,
    parent: usize,
    created: bool,
}
pub(crate) struct PolicyTargets {
    pub pins: Vec<(PathBuf, OwnedHandle)>,
    versions: Vec<Option<CodeStamp>>,
    roles: Vec<u8>,
    paths: BTreeMap<Vec<u16>, usize>,
    physical: BTreeMap<(u64, [u8; 16]), usize>,
    missing: Vec<Missing>,
    binding: [u8; 32],
}
impl PolicyTargets {
    pub fn new(request: &Launch, account: &str, group: &str) -> Result<Self> {
        request.validate()?;
        LocalSid::from_string(account)?;
        LocalSid::from_string(group)?;
        Ok(Self {
            pins: Vec::new(),
            versions: Vec::new(),
            roles: Vec::new(),
            paths: BTreeMap::new(),
            physical: BTreeMap::new(),
            missing: Vec::new(),
            binding: binding(request, account, group)?,
        })
    }
    pub fn assert_binding(&self, request: &Launch, account: &str, group: &str) -> Result<()> {
        ensure!(
            self.binding == binding(request, account, group)?,
            "prepared policy request or role changed"
        );
        Ok(())
    }
    pub fn binding(&self) -> [u8; 32] {
        self.binding
    }
    pub fn pin(&mut self, path: &Path, roles: u8) -> Result<usize> {
        ensure!(
            crate::checker_code_registry::is_supported_path(path),
            "prepared target has unsupported path spelling"
        );
        if let Some(&index) = self
            .paths
            .get(&crate::checker_code_registry::path_spelling(path))
        {
            self.roles[index] |= roles;
            return Ok(index);
        }
        let handle = crate::no_reparse_dir::open_node_no_reparse(
            path,
            READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
        )?;
        let slot = self.pins.len();
        let index = self.register(path.to_path_buf(), handle, roles)?;
        let resolved = crate::checker_code_registry::final_path_by_handle(&self.pins[slot].1)?;
        ensure!(
            crate::checker_code_registry::canonical_spellings_equal(&resolved, path),
            "prepared target is not the original canonical name"
        );
        Ok(index)
    }
    fn register(&mut self, path: PathBuf, handle: OwnedHandle, roles: u8) -> Result<usize> {
        // Registration precedes every fallible query of a successfully opened handle.
        let slot = self.pins.len();
        self.pins.push((path.clone(), handle));
        self.versions.push(None);
        self.roles.push(0);
        let version = stamp(&self.pins[slot].1)?;
        let key = (version.volume, version.id);
        let index = *self.physical.entry(key).or_insert(slot);
        self.versions[slot] = Some(version);
        self.roles[index] |= roles;
        self.paths
            .insert(crate::checker_code_registry::path_spelling(&path), index);
        // Every original spelling stays pinned; ACL operations use one physical target.
        Ok(index)
    }
    pub fn get(&self, index: usize) -> &(PathBuf, OwnedHandle) {
        &self.pins[index]
    }
    pub fn index(&self, path: &Path) -> Result<usize> {
        self.paths
            .get(&crate::checker_code_registry::path_spelling(path))
            .copied()
            .context("target was not frozen in original policy")
    }
    pub fn indices(&self, role: u8) -> Vec<usize> {
        self.roles
            .iter()
            .enumerate()
            .filter_map(|(index, _)| self.has_role(index, role).then_some(index))
            .collect()
    }
    pub fn has_role(&self, index: usize, role: u8) -> bool {
        self.roles[index] & role != 0
    }
    pub fn paths(&self, role: u8) -> Vec<PathBuf> {
        self.indices(role)
            .into_iter()
            .map(|index| self.pins[index].0.clone())
            .collect()
    }
    fn assert_identity(&self, index: usize) -> Result<()> {
        let old = self.versions[index]
            .as_ref()
            .context("target identity was not captured")?;
        let now = stamp(&self.pins[index].1)?;
        ensure!(
            (now.volume, now.id, now.directory, now.attributes)
                == (old.volume, old.id, old.directory, old.attributes),
            "prepared target identity or type changed"
        );
        Ok(())
    }
    pub fn assert_current(&self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        for index in 0..self.pins.len() {
            guard()?;
            self.assert_identity(index)?;
        }
        for slot in &self.missing {
            if !slot.created {
                guard()?;
                absent(&slot.path)?;
            }
        }
        Ok(())
    }
    pub fn freeze_missing(&mut self, request: &Launch) -> Result<()> {
        for path in &request.missing_read_only_roots {
            let parent = path.parent().context("missing metadata parent")?;
            ensure!(
                crate::checker_code_registry::is_supported_path(path)
                    && crate::checker_code_registry::exact_path_spelling(
                        parent,
                        &request.workspace_root,
                    )
                    && path.file_name().is_some_and(|name| matches!(
                        name.to_str(),
                        Some(".git" | ".codant" | ".agents")
                    )),
                "invalid absent metadata name"
            );
            if request.mode != "workspace-write" {
                continue;
            }
            ensure!(
                !self.missing.iter().any(|slot| slot.path == *path),
                "duplicate missing metadata slot"
            );
            absent(path)?;
            self.missing.push(Missing {
                path: path.clone(),
                parent: self.index(&request.workspace_root)?,
                created: false,
            });
        }
        Ok(())
    }
    pub fn missing_count(&self) -> usize {
        self.missing.len()
    }
    pub fn create_missing(
        &mut self,
        slot: usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<usize> {
        let missing = &self.missing[slot];
        ensure!(
            !missing.created,
            "missing metadata slot already materialized"
        );
        guard()?;
        self.assert_identity(missing.parent)?;
        let path = missing.path.clone();
        let handle = crate::no_reparse_dir::create_metadata_directory(
            &self.pins[missing.parent].1,
            path.file_name().context("missing metadata name")?,
        )?;
        let index = self.register(path, handle, PROTECTED)?;
        self.missing[slot].created = true;
        guard()?;
        self.assert_identity(index)?;
        Ok(index)
    }
    pub fn close(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        while !self.pins.is_empty() {
            guard()?;
            crate::broker_retirement::close_handle(
                self.pins.pop().expect("registered policy pin").1,
            )?;
        }
        Ok(())
    }
}
fn binding(request: &Launch, account: &str, group: &str) -> Result<[u8; 32]> {
    Ok(Sha256::digest(serde_json::to_vec(&(request, account, group))?).into())
}
fn absent(path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).context("capture missing metadata name"),
        Ok(_) => anyhow::bail!("prepared missing metadata name already exists"),
    }
}
