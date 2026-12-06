//! Complete fixed-build inventory. No external namespace is inferred from a plain root list.
use crate::{
    checker_code_node::{CodeNode, stamp},
    checker_code_protocol::hex,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::Read,
    os::windows::io::{AsHandle, AsRawHandle},
    path::{Component, Path, PathBuf},
    time::Instant,
};
use windows_sys::Win32::{
    Security::{
        Authorization::{SE_FILE_OBJECT, SetSecurityInfo},
        DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, PROTECTED_DACL_SECURITY_INFORMATION,
    },
    Storage::FileSystem::*,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    path: String,
    bytes: u64,
    sha256: String,
    mode: u32,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Link {
    path: String,
    target: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Library {
    entry: String,
    package: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u8,
    source: String,
    package_version: String,
    platform: String,
    arch: String,
    node_version: String,
    npm_version: String,
    package_manager: String,
    #[serde(rename = "lockfileSHA256")]
    lockfile_sha256: String,
    libraries: BTreeMap<String, Library>,
    files: Vec<Entry>,
    links: Vec<Link>,
}
fn relative(value: &str) -> Result<PathBuf> {
    ensure!(
        !value.is_empty()
            && value.len() <= 4096
            && !value.contains(['\\', '\0', ':'])
            && value
                .split('/')
                .all(|v| !v.is_empty() && v != "." && v != ".."),
        "invalid fixed code relative path"
    );
    let path = PathBuf::from(value);
    ensure!(
        !path.is_absolute() && path.components().all(|v| matches!(v, Component::Normal(_))),
        "invalid code inventory path"
    );
    Ok(path)
}
pub(crate) struct CodeTree {
    pub root: PathBuf,
    pub nodes: Vec<CodeNode>,
    pub ancestors: Vec<CodeNode>,
    pub metadata_ancestors: usize,
    reader: Option<File>,
    expected: BTreeMap<PathBuf, (String, u64)>,
    links: BTreeMap<PathBuf, String>,
    manifest: Option<Manifest>,
}
impl CodeTree {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            nodes: Vec::new(),
            ancestors: Vec::new(),
            metadata_ancestors: 0,
            reader: None,
            expected: BTreeMap::new(),
            links: BTreeMap::new(),
            manifest: None,
        }
    }
    pub fn pin_root(&mut self) -> Result<()> {
        ensure!(
            self.nodes.is_empty() && crate::checker_code_registry::is_supported_path(&self.root),
            "code root has unsupported local path spelling"
        );
        self.nodes.push(CodeNode::new(self.root.clone()));
        self.nodes[0].handle = Some(
            crate::no_reparse_dir::open_list_directory_no_reparse(&self.root, WRITE_DAC)?.into(),
        );
        let root = stamp(self.nodes[0].handle()?)?;
        ensure!(
            root.directory && root.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "code root not direct directory"
        );
        self.nodes[0].version = Some(root);
        let mut parent = self.root.parent();
        while let Some(path) = parent {
            self.ancestors.push(CodeNode::new(path.to_path_buf()));
            let node = self.ancestors.last_mut().expect("registered code ancestor");
            node.handle = Some(
                crate::no_reparse_dir::open_node_no_reparse(
                    path,
                    READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
                )?
                .into(),
            );
            node.snapshot(&|| Ok(()))?;
            parent = path.parent();
        }
        Ok(())
    }
    pub fn refresh_ancestors(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        for node in &mut self.ancestors {
            let before = node
                .version
                .as_ref()
                .context("missing ancestor identity")?
                .clone();
            let now = stamp(node.handle()?)?;
            ensure!(
                now.volume == before.volume && now.id == before.id,
                "code ancestor replaced before issuance"
            );
            node.snapshot(guard)?;
        }
        Ok(())
    }
    pub fn load(
        &mut self,
        manifest_sha: &str,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let root = self.nodes.first().context("original code root absent")?;
        let sensitive = crate::original_child::case_sensitive(root.handle()?)?;
        self.reader = Some(
            crate::no_reparse_dir::open_relative_child(
                root.handle()?,
                "manifest.json",
                sensitive,
                0,
                true,
            )?
            .into_original()
            .into(),
        );
        guard()?;
        ensure!(
            crate::original_child::case_sensitive(root.handle()?)? == sensitive,
            "original code root case flags changed opening manifest"
        );
        let file = self.reader.as_mut().expect("registered manifest reader");
        let before = crate::read_only_file::FileVersion::read(file.as_handle())?;
        ensure!(
            before.size > 0 && before.size <= 32 * 1024 * 1024,
            "code manifest exceeds original metadata budget"
        );
        let mut raw = vec![0u8; before.size as usize];
        for chunk in raw.chunks_mut(65536) {
            guard()?;
            ensure!(Instant::now() < end, "code manifest preparation expired");
            file.read_exact(chunk)?;
        }
        ensure!(
            crate::read_only_file::FileVersion::read(file.as_handle())? == before
                && format!("{:x}", Sha256::digest(&raw)) == manifest_sha,
            "code manifest source/identity mismatch"
        );
        let original = self.reader.take().expect("registered manifest reader");
        crate::broker_retirement::close_file(original)?;
        let manifest: Manifest = serde_json::from_slice(&raw)?;
        ensure!(
            manifest.schema_version == 1
                && manifest.source == "codant-checker-runtime"
                && manifest.platform == "win32"
                && manifest.arch
                    == if cfg!(target_arch = "x86_64") {
                        "x64"
                    } else {
                        "arm64"
                    }
                && manifest.package_manager == "pnpm@10.34.5"
                && hex(&manifest.lockfile_sha256, 64)
                && supported_node(&manifest.node_version)
                && version(&manifest.npm_version).is_some()
                && (1..=128).contains(&manifest.package_version.len())
                && (12..=100_000).contains(&manifest.files.len())
                && manifest.links.len() <= 20_000,
            "invalid fixed code manifest target"
        );
        let mut total = 0u64;
        for row in &manifest.files {
            total = total
                .checked_add(row.bytes)
                .context("code inventory size overflow")?;
            ensure!(
                total <= 2 * 1024 * 1024 * 1024
                    && row.bytes <= 2 * 1024 * 1024 * 1024
                    && hex(&row.sha256, 64)
                    && row.mode <= 0o177777
                    && self
                        .expected
                        .insert(relative(&row.path)?, (row.sha256.clone(), row.bytes))
                        .is_none(),
                "invalid duplicate/oversized code file"
            );
        }
        ensure!(
            self.expected
                .insert(
                    PathBuf::from("manifest.json"),
                    (manifest_sha.into(), raw.len() as u64)
                )
                .is_none(),
            "manifest cannot attest itself"
        );
        for row in &manifest.links {
            let path = relative(&row.path)?;
            ensure!(
                !self.expected.contains_key(&path)
                    && !row.target.is_empty()
                    && row.target.len() <= 4096
                    && !row.target.contains(['\\', '\0', ':'])
                    && !Path::new(&row.target).is_absolute()
                    && self.links.insert(path, row.target.clone()).is_none(),
                "invalid code link inventory"
            );
        }
        ensure!(
            manifest.libraries.len() == 3
                && ["typescript", "eslint", "vitest"]
                    .iter()
                    .all(|name| manifest
                        .libraries
                        .get(*name)
                        .is_some_and(|row| self.expected.contains_key(Path::new(&row.entry))
                            && self.expected.contains_key(Path::new(&row.package)))),
            "code library entries absent from source inventory"
        );
        self.manifest = Some(manifest);
        let mut next = 0;
        let mut metadata_bytes = raw.len();
        while next < self.nodes.len() {
            self.scan(next, end, guard)?;
            let node = &self.nodes[next];
            metadata_bytes = metadata_bytes
                .checked_add(
                    serde_json::to_vec(&(
                        &node.path,
                        &node.sd,
                        &node.names,
                        &node.link,
                        node.directory_version.as_ref().map(|v| &v.node_version),
                        node.link_version
                            .as_ref()
                            .map(|v| (&v.raw, &v.node_version)),
                    ))?
                    .len(),
                )
                .context("code metadata size overflow")?;
            ensure!(
                metadata_bytes <= 32 * 1024 * 1024,
                "code aggregate metadata budget exceeded"
            );
            next += 1;
        }
        let actual_files: BTreeSet<_> = self
            .nodes
            .iter()
            .filter(|node| node.sha256.is_some())
            .map(|node| node.path.strip_prefix(&self.root).map(Path::to_path_buf))
            .collect::<std::result::Result<_, _>>()?;
        let actual_links: BTreeSet<_> = self
            .nodes
            .iter()
            .filter(|node| node.link.is_some())
            .map(|node| node.path.strip_prefix(&self.root).map(Path::to_path_buf))
            .collect::<std::result::Result<_, _>>()?;
        ensure!(
            actual_files == self.expected.keys().cloned().collect()
                && actual_links == self.links.keys().cloned().collect(),
            "code manifest members missing from actual generation"
        );
        let current = || {
            guard()?;
            ensure!(Instant::now() < end, "code graph preparation expired");
            Ok(())
        };
        crate::original_tree::OriginalTree::new(&self.nodes, &self.root, &current)?
            .validate(&current)?;
        Ok(())
    }
    fn scan(&mut self, index: usize, end: Instant, guard: &impl Fn() -> Result<()>) -> Result<()> {
        guard()?;
        ensure!(Instant::now() < end, "code tree preparation expired");
        let path = self.nodes[index].path.clone();
        let before = stamp(self.nodes[index].handle()?)?;
        let rel = path.strip_prefix(&self.root)?.to_path_buf();
        if before.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            let expected = self.links.get(&rel).context("unlisted code reparse")?;
            self.nodes[index].snapshot(guard)?;
            let link = self.nodes[index]
                .link_version
                .as_ref()
                .context("original code link fact absent")?;
            ensure!(
                link.relative && link.target.replace('\\', "/") == *expected,
                "code link target differs from portable manifest"
            );
        } else if before.directory {
            self.nodes[index].read_names(guard)?;
            let names = self.nodes[index].names.clone();
            for name in names {
                ensure!(
                    self.nodes.len() < 100_000,
                    "code tree member budget exceeded"
                );
                let child = path.join(&name);
                self.nodes.push(CodeNode::new(child));
                let next = self.nodes.len() - 1;
                let (parents, children) = self.nodes.split_at_mut(next);
                children[0].open_child(&parents[index], &name, WRITE_DAC, guard)?;
            }
        } else {
            let (sha, bytes) = self
                .expected
                .get(&rel)
                .context("unlisted fixed code file")?;
            ensure!(
                before.links == 1 && before.size as u64 == *bytes,
                "code file extent/shared identity mismatch"
            );
            let fact = self.nodes[index]
                .lease
                .as_mut()
                .expect("registered code file lease")
                .capture(end, guard)?;
            ensure!(
                fact.sha256
                    .iter()
                    .map(|v| format!("{v:02x}"))
                    .collect::<String>()
                    == *sha
                    && fact.version.volume_serial_number == before.volume
                    && fact.version.file_id == before.id,
                "code original bytes/FullID mismatch"
            );
            self.nodes[index].sha256 = Some(fact.sha256);
        }
        ensure!(
            stamp(self.nodes[index].handle()?)? == before,
            "code node changed during capture"
        );
        self.nodes[index].snapshot(guard)
    }
    pub fn ready(
        &self,
        host: &str,
        accounts: &[LocalSid],
        guard: &impl Fn() -> Result<()>,
    ) -> Result<bool> {
        let mut ready = true;
        for node in &self.nodes {
            guard()?;
            ready &= crate::security::helper_access(
                node.handle()?.as_raw_handle() as _,
                host,
                accounts,
            )?
            .ready;
            let (mut control, mut revision) = (0, 0);
            ensure!(
                unsafe {
                    windows_sys::Win32::Security::GetSecurityDescriptorControl(
                        node.sd.as_ptr() as _,
                        &mut control,
                        &mut revision,
                    )
                } != 0,
                "code protection fact unavailable"
            );
            ready &= control & windows_sys::Win32::Security::SE_DACL_PROTECTED != 0;
        }
        Ok(ready)
    }
    pub fn prepare(
        &mut self,
        host: &str,
        accounts: &[LocalSid],
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        for node in &mut self.nodes {
            guard()?;
            let before = node
                .version
                .as_ref()
                .context("missing original code version")?
                .clone();
            let mut dacl = std::ptr::null_mut();
            let (mut present, mut defaulted) = (0, 0);
            ensure!(
                unsafe {
                    GetSecurityDescriptorDacl(
                        node.sd.as_ptr() as _,
                        &mut present,
                        &mut dacl,
                        &mut defaulted,
                    )
                } != 0
                    && present != 0
                    && !dacl.is_null(),
                "code object missing original DACL"
            );
            ensure!(
                unsafe {
                    SetSecurityInfo(
                        node.handle()?.as_raw_handle() as _,
                        SE_FILE_OBJECT,
                        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        dacl,
                        std::ptr::null_mut(),
                    )
                } == 0,
                "seal original code object inheritance failed"
            );
            crate::security::grant_helper_read(
                node.handle()?.as_raw_handle() as _,
                host,
                accounts,
                false,
            )?;
            node.snapshot(guard)?;
            ensure!(
                before.same_except_change(node.version.as_ref().expect("captured code version")),
                "code preparation changed non-ACL facts"
            );
        }
        ensure!(
            self.ready(host, accounts, guard)?,
            "fixed code RX preparation not confirmed"
        );
        Ok(())
    }
    pub fn seal(&mut self, guard: &impl Fn() -> Result<()>) -> Result<String> {
        let mut hash = Sha256::new();
        for node in &mut self.nodes {
            node.check(guard)?;
            node.digest(&mut hash, &self.root)?;
        }
        for node in &mut self.ancestors {
            node.check(guard)?;
        }
        Ok(format!("{:x}", hash.finalize()))
    }
    pub fn close(&mut self) -> Result<()> {
        if let Some(file) = self.reader.take() {
            crate::broker_retirement::close_file(file)?;
        }
        while let Some(node) = self.nodes.last_mut() {
            node.close()?;
            self.nodes.pop();
        }
        while let Some(node) = self.ancestors.last_mut() {
            node.close()?;
            self.ancestors.pop();
        }
        Ok(())
    }
}
fn version(value: &str) -> Option<[u32; 3]> {
    let parts: Vec<_> = value.split('.').collect();
    if parts.len() != 3
        || parts
            .iter()
            .any(|v| v.is_empty() || !v.bytes().all(|v| v.is_ascii_digit()))
    {
        return None;
    }
    Some([
        parts[0].parse().ok()?,
        parts[1].parse().ok()?,
        parts[2].parse().ok()?,
    ])
}
fn supported_node(value: &str) -> bool {
    value
        .strip_prefix('v')
        .and_then(version)
        .is_some_and(|[major, minor, patch]| {
            major == 24 || (major == 22 && (minor > 22 || (minor == 22 && patch >= 1)))
        })
}
