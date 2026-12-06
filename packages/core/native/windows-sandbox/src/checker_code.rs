//! The actual fixed-code owner: install binding, physical lease, complete tree and explicit close.
use crate::{
    checker_code_lock::CodeLock,
    checker_code_node::stamp,
    checker_code_protocol::CodeDomain,
    checker_code_registry::{CodeRecord, CodeRegistry},
    checker_code_tree::CodeTree,
    checker_install_metadata as install_metadata,
    identity::Installation,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{path::Path, time::Instant};

pub(crate) fn installation_sha(installation: &Installation) -> String {
    format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(
                &installation.data_directory,
                &installation.user_sid,
                &installation.group,
                [
                    &installation.offline.sid,
                    &installation.proxy.sid,
                    &installation.online.sid
                ]
            ))
            .expect("serializable installation identities")
        )
    )
}
pub(crate) enum CodePreparation<'a> {
    AlreadyRegistered,
    Prepare { config_source: Option<&'a Path> },
}

pub(crate) struct CodeOwner {
    pub tree: Option<CodeTree>,
    lock: Option<CodeLock>,
    registry: CodeRegistry,
    config: Option<crate::checker_config_protection::ConfigProtection>,
    pub domain: Option<CodeDomain>,
    failed: bool,
}
impl CodeOwner {
    pub fn new() -> Self {
        Self {
            tree: None,
            lock: None,
            registry: CodeRegistry::new(),
            config: None,
            domain: None,
            failed: false,
        }
    }
    pub fn acquire(
        &mut self,
        host_executable: &Path,
        expected: &str,
        installation: &Installation,
        preparation: CodePreparation<'_>,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let may_prepare = matches!(preparation, CodePreparation::Prepare { .. });
        ensure!(
            self.tree.is_none() && !self.failed && crate::checker_code_protocol::hex(expected, 64),
            "code owner already accepted or invalid build digest"
        );
        let host_handle = crate::no_reparse_dir::open_node_no_reparse(
            host_executable,
            windows_sys::Win32::Storage::FileSystem::READ_CONTROL
                | windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES
                | windows_sys::Win32::Storage::FileSystem::FILE_TRAVERSE,
        )?;
        let resolved_host = (|| -> Result<std::path::PathBuf> {
            ensure!(
                !stamp(&host_handle)?.directory,
                "fixed host executable is a directory"
            );
            crate::checker_code_registry::final_path_by_handle(&host_handle)
        })();
        let close_host = crate::broker_retirement::close_handle(host_handle);
        crate::broker_retirement::combined([
            resolved_host
                .as_ref()
                .map(|_| ())
                .map_err(|error| anyhow::anyhow!("resolve fixed host executable: {error:#}")),
            close_host,
        ])?;
        let resolved_host = resolved_host?;
        ensure!(
            crate::checker_code_registry::canonical_spellings_equal(
                &resolved_host,
                host_executable
            ),
            "fixed host executable is not the original canonical name"
        );
        let host_executable = host_executable.to_path_buf();
        let root = host_executable
            .parent()
            .context("fixed host has no parent")?
            .join("checker-runtime");
        ensure!(
            !crate::checker_code_registry::intersects_path(
                &root,
                &installation.data_directory
            ),
            "fixed code intersects original data buckets"
        );
        self.tree = Some(CodeTree::new(root.clone()));
        let tree = self.tree.as_mut().expect("registered code tree");
        tree.pin_root()?;
        let physical = stamp(tree.nodes[0].handle()?)?;
        let record = CodeRecord {
            host_executable: host_executable.clone(),
            root: root.clone(),
            manifest_sha256: expected.into(),
            root_volume: physical.volume.to_string(),
            root_file_id: physical.id.iter().map(|v| format!("{v:02x}")).collect(),
        };
        let replacement = may_prepare.then_some(&record);
        self.registry
            .open(&installation.user_sid, replacement, end, guard)?;
        CodeLock::register(
            &mut self.lock,
            &root,
            physical.volume,
            &physical.id,
            &installation.user_sid,
        )?;
        let lock = self.lock.as_mut().expect("registered code lock");
        lock.shared(end, guard)?;
        let needs_registration = !self.registry.contains(&record);
        if needs_registration {
            ensure!(
                may_prepare,
                "code generation is not prepared for original installation"
            );
            // Registration is discovery, not permission. Obtain its exclusive admission
            // before the first full capture, retaining the original root and ancestors.
            // Release the code lease first so an ordinary admission cannot deadlock us.
            lock.release_shared()?;
            self.registry.exclusive(replacement, end, guard)?;
            lock.shared(end, guard)?;
            let current = stamp(tree.nodes[0].handle()?)?;
            ensure!(
                current.volume == physical.volume && current.id == physical.id,
                "original code root changed while acquiring registration"
            );
        }
        tree.refresh_ancestors(guard)?;
        tree.load(expected, end, guard)
            .context("code initial tree capture")?;
        let metadata_ancestors = install_metadata::ancestor_count(
            &host_executable, &installation.user_sid, &tree.ancestors,
        )?;
        tree.metadata_ancestors = metadata_ancestors;
        let accounts = [
            &installation.offline.sid,
            &installation.proxy.sid,
            &installation.online.sid,
        ]
        .into_iter()
        .map(|sid| LocalSid::from_string(sid))
        .collect::<Result<Vec<_>>>()?;
        let mut needs_rx = !tree
            .ready(&installation.user_sid, &accounts, guard)
            .context("code initial RX inspection")?;
        let mut needs_metadata = !install_metadata::ready(&tree.ancestors[..metadata_ancestors], &accounts, guard)?;
        if (needs_rx || needs_metadata) && !needs_registration {
            ensure!(
                may_prepare,
                "code generation is not prepared for original installation"
            );
            lock.release_shared()?;
            self.registry.exclusive(replacement, end, guard)?;
            // No domain has been issued. Another first-use owner may have prepared these
            // same accounts while we waited; recapture only this provisional generation.
            tree.close()?;
            *tree = CodeTree::new(root.clone());
            lock.shared(end, guard)?;
            tree.pin_root()?;
            tree.refresh_ancestors(guard)?;
            tree.load(expected, end, guard)
                .context("code reloaded tree capture")?;
            tree.metadata_ancestors = install_metadata::ancestor_count(
                &host_executable, &installation.user_sid, &tree.ancestors,
            )?;
            ensure!(tree.metadata_ancestors == metadata_ancestors, "checker installation binding changed");
            let current = stamp(tree.nodes[0].handle()?)?;
            ensure!(
                current.volume == physical.volume && current.id == physical.id,
                "provisional code generation replaced while acquiring registration"
            );
            needs_rx = !tree
                .ready(&installation.user_sid, &accounts, guard)
                .context("code reloaded RX inspection")?;
            needs_metadata = !install_metadata::ready(&tree.ancestors[..metadata_ancestors], &accounts, guard)?;
        }
        if needs_rx || needs_metadata {
            lock.release_shared()?;
            lock.exclusive(end, guard)?;
            tree.seal(guard)?;
            if needs_rx {
                tree.prepare(&installation.user_sid, &accounts, guard)
                    .context("code RX preparation")?;
            }
            if needs_metadata {
                install_metadata::prepare(&mut tree.ancestors[..metadata_ancestors], &installation.user_sid, &accounts, guard)
                    .context("code installation metadata preparation")?;
            }
        }
        let physical = stamp(tree.nodes[0].handle()?)?;
        self.domain = Some(CodeDomain {
            version: 1,
            host_executable: host_executable.clone(),
            root,
            manifest_sha256: expected.into(),
            root_volume: physical.volume.to_string(),
            root_file_id: physical.id.iter().map(|v| format!("{v:02x}")).collect(),
            seal_sha256: tree.seal(guard).context("code domain seal")?,
            installation_sha256: installation_sha(installation),
        });
        if needs_rx || needs_metadata || needs_registration {
            self.registry
                .register(self.domain.as_ref().expect("captured code domain"))?;
            if lock.is_exclusive() {
                lock.downgrade()?;
            }
        }
        if let CodePreparation::Prepare { config_source: Some(source) } = preparation {
            let config = self
                .config
                .insert(crate::checker_config_protection::ConfigProtection::default());
            config.prepare(&mut self.registry, installation, source, end, guard)?;
            config.close(end)?;
            self.config = None;
        }
        self.registry.close(&|| {
            guard()?;
            ensure!(Instant::now() < end, "code registry acquisition expired");
            Ok(())
        })?;
        Ok(())
    }
    pub fn verify_domain(&self, expected: &CodeDomain) -> Result<()> {
        expected.validate()?;
        ensure!(
            self.domain.as_ref() == Some(expected),
            "fixed code is not the same issued physical generation"
        );
        Ok(())
    }
    pub fn check(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(!self.failed, "original code owner close was unconfirmed");
        let expected = &self
            .domain
            .as_ref()
            .context("code owner not ready")?
            .seal_sha256;
        ensure!(
            self.tree
                .as_mut()
                .context("code tree not registered")?
                .seal(guard)?
                == *expected,
            "original code generation changed"
        );
        Ok(())
    }
    pub fn close_until(&mut self, end: Instant) -> Result<()> {
        ensure!(!self.failed, "original code first close already failed");
        let result = (|| -> Result<()> {
            let current = || {
                ensure!(Instant::now() < end, "code owner retirement expired");
                Ok(())
            };
            if let Some(config) = &mut self.config {
                config.close(end)?;
            }
            self.config = None;
            if self.domain.is_some() {
                self.check(&current)?;
            }
            if let Some(tree) = &mut self.tree {
                current()?;
                tree.close()?;
            }
            self.tree = None;
            if let Some(lock) = &mut self.lock {
                current()?;
                lock.close()?;
            }
            self.lock = None;
            self.registry.close(&current)?;
            current()?;
            Ok(())
        })();
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    pub fn intersects(&self, path: &Path) -> bool {
        self.tree
            .as_ref()
            .is_some_and(|tree| {
                crate::checker_code_registry::intersects_path(path, &tree.root)
            })
    }
    pub fn root(&self) -> Result<&Path> {
        Ok(&self.domain.as_ref().context("code domain not issued")?.root)
    }
}
