//! Complete readonly business forest, owned by the original prepared Policy.
use crate::{
    checker_code_node::{CodeNode, stamp},
    original_tree::{OriginalTree, RouteAncestor},
    read_only_file::FileCapture,
};
use anyhow::{Context, Result, ensure};
use std::{
    collections::BTreeMap,
    os::windows::io::OwnedHandle,
    path::{Path, PathBuf},
    time::Instant,
};
pub(crate) struct ReadRoot<'a> {
    pub path: &'a Path,
    pub original: &'a OwnedHandle,
    pub roles: u8,
    pub ancestors: Vec<RouteAncestor>,
}
pub(crate) struct PolicyReadTree {
    pub nodes: Vec<CodeNode>,
    pub files: Vec<Option<FileCapture>>,
    roots: Vec<(PathBuf, usize, u8)>,
    ancestors: Vec<RouteAncestor>,
    paths: BTreeMap<PathBuf, usize>,
    metadata_bytes: usize,
    reserved_nodes: usize,
    writes: Vec<crate::acl_write::AclWrite>,
    acl: Option<crate::policy_tree_acl::TreeAcl>,
    retirement_metadata: bool,
    started: bool,
    prepared: bool,
    failed: bool,
    close_failed: bool,
}
impl PolicyReadTree {
    pub fn new() -> Self {
        Self {
            nodes: Vec::new(),
            files: Vec::new(),
            roots: Vec::new(),
            ancestors: Vec::new(),
            paths: BTreeMap::new(),
            metadata_bytes: 0,
            reserved_nodes: 0,
            writes: Vec::new(),
            acl: None,
            retirement_metadata: false,
            started: false,
            prepared: false,
            failed: false,
            close_failed: false,
        }
    }
    fn charge(&mut self, bytes: usize) -> Result<()> {
        self.metadata_bytes = self
            .metadata_bytes
            .checked_add(bytes)
            .context("read forest metadata overflow")?;
        ensure!(
            self.metadata_bytes <= 32 * 1024 * 1024,
            "read forest metadata budget exceeded"
        );
        Ok(())
    }
    pub fn budget_usage(&self) -> (usize, usize) {
        (
            self.reserved_nodes + self.nodes.len() + self.ancestors.len(),
            self.metadata_bytes,
        )
    }
    pub fn carry_input_budget(&mut self, usage: (usize, usize)) -> Result<()> {
        ensure!(
            !self.started
                && self.reserved_nodes == 0
                && self.metadata_bytes == 0
                && usage.0 <= 100_000,
            "invalid original input budget handoff"
        );
        self.reserved_nodes = usage.0;
        self.charge(usage.1)
    }
    pub fn prepare(
        &mut self,
        roots: &[ReadRoot<'_>],
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(!self.started, "original read forest already started");
        self.started = true;
        let current = || {
            guard()?;
            ensure!(Instant::now() < end, "read forest preparation expired");
            Ok(())
        };
        let result = (|| -> Result<()> {
            let mut ordered: Vec<_> = roots.iter().collect();
            ordered.sort_by_key(|root| root.path.components().count());
            for root in ordered {
                current()?;
                ensure!(
                    root.roles & crate::policy_targets::READ != 0
                        && root.roles & crate::policy_targets::WRITE == 0,
                    "invalid readonly forest roles"
                );
                for ancestor in &root.ancestors {
                    current()?;
                    if let Some(old) = self.ancestors.iter().find(|old| old.path == ancestor.path) {
                        ensure!(old == ancestor, "read forest ancestor facts disagree");
                    } else {
                        ensure!(
                            self.reserved_nodes + self.nodes.len() + self.ancestors.len() < 100_000,
                            "read forest ancestor budget exceeded"
                        );
                        self.charge(
                            serde_json::to_vec(&(
                                &ancestor.path,
                                &ancestor.version,
                                ancestor.case_sensitive,
                                &ancestor.sd,
                            ))?
                            .len(),
                        )?;
                        self.ancestors.push(ancestor.clone());
                    }
                }
                let source = stamp(root.original)?;
                let index = if let Some(index) = self.paths.get(root.path).copied() {
                    index
                } else {
                    ensure!(
                        self.reserved_nodes + self.nodes.len() + self.ancestors.len() < 100_000,
                        "read forest node budget exceeded"
                    );
                    let index = self.nodes.len();
                    self.nodes.push(CodeNode::new(root.path.to_path_buf()));
                    self.files.push(None);
                    self.nodes[index].open_original(root.original, &current)?;
                    self.capture(index, end, &current)?;
                    self.paths.insert(root.path.to_path_buf(), index);
                    let mut next = index;
                    while next < self.nodes.len() {
                        self.descend(next, root.path, end, &current)?;
                        next += 1;
                    }
                    index
                };
                ensure!(
                    self.nodes[index].version.as_ref() == Some(&source)
                        && stamp(root.original)? == source,
                    "original read root FullID/version differs"
                );
                self.charge(serde_json::to_vec(&(root.path, root.roles, index))?.len())?;
                self.roots
                    .push((root.path.to_path_buf(), index, root.roles));
            }
            ensure!(!self.roots.is_empty(), "original read forest has no roots");
            self.graph(&current)?;
            crate::acl_inherit::assert_original(&self.nodes, &self.ancestors, &current)?;
            self.prepared = true;
            self.assert_prepared(&current)?;
            Ok(())
        })();
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    fn capture(
        &mut self,
        index: usize,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        guard()?;
        if !self.retirement_metadata {
            if let Some(lease) = &mut self.nodes[index].lease {
                let fact = lease.capture(end, guard)?;
                self.nodes[index].sha256 = Some(fact.sha256);
                self.files[index] = Some(fact);
            }
        }
        let version = stamp(self.nodes[index].handle()?)?;
        if version.directory && version.attributes & 0x400 == 0 {
            self.nodes[index].read_names(guard)?;
        }
        self.nodes[index].snapshot(guard)?;
        if let Some(file) = &self.files[index] {
            ensure!(
                crate::read_only_file::FileVersion::read(
                    self.nodes[index]
                        .lease
                        .as_ref()
                        .context("original forest file lease absent")?
                        .borrowed_handle()?
                )? == file.version,
                "original forest file changed while capturing SD"
            );
        }
        let node = &self.nodes[index];
        let bytes = serde_json::to_vec(&(
            &node.path,
            &node.version,
            &node.sd,
            &node.names,
            &node.link,
            node.directory_version.as_ref().map(|v| &v.node_version),
            node.link_version
                .as_ref()
                .map(|v| (&v.raw, &v.node_version)),
            self.files[index]
                .as_ref()
                .map(|v| (&v.node_version, &v.sha256)),
        ))?
        .len();
        self.charge(bytes)
    }
    fn descend(
        &mut self,
        index: usize,
        root: &Path,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let names = self.nodes[index].names.clone();
        for name in names {
            guard()?;
            let path = self.nodes[index].path.join(&name);
            ensure!(
                !self.paths.contains_key(&path),
                "read forest member captured twice"
            );
            ensure!(
                self.reserved_nodes + self.nodes.len() + self.ancestors.len() < 100_000
                    && path
                        .strip_prefix(root)
                        .is_ok_and(|rel| rel.components().count() <= 256),
                "read forest node/depth budget exceeded"
            );
            let next = self.nodes.len();
            self.nodes.push(CodeNode::new(path.clone()));
            self.files.push(None);
            let (parents, children) = self.nodes.split_at_mut(next);
            children[0].open_child(&parents[index], &name, 0, guard)?;
            self.capture(next, end, guard)?;
            self.paths.insert(path, next);
        }
        Ok(())
    }
    fn graph(&self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        let roots: Vec<_> = self.roots.iter().map(|(_, index, _)| *index).collect();
        OriginalTree::forest(&self.nodes, &roots, &self.ancestors, guard)?.validate(guard)
    }
    pub fn assert_prepared(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(
            self.prepared && !self.failed && !self.close_failed,
            "original read forest is not prepared"
        );
        let current = guard;
        let result = (|| -> Result<()> {
            for index in 0..self.nodes.len() {
                current()?;
                self.nodes[index].check(&current)?;
                if let Some(before) = &self.files[index] {
                    let now = crate::read_only_file::FileVersion::read(
                        self.nodes[index]
                            .lease
                            .as_ref()
                            .context("original read forest lease absent")?
                            .borrowed_handle()?,
                    )?;
                    ensure!(
                        now == before.version,
                        "original read forest file version changed"
                    );
                }
            }
            self.graph(&current)
        })();
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    pub fn record_write(
        &mut self,
        handle: &OwnedHandle,
        guard: &impl Fn() -> Result<()>,
        operation: impl FnOnce(Option<&mut crate::acl_write::AclWrite>) -> Result<()>,
    ) -> Result<()> {
        guard()?;
        ensure!(
            self.writes.len() < 100_000,
            "ACL receipt count budget exceeded"
        );
        self.writes.push(crate::acl_write::AclWrite::default());
        let write = self
            .writes
            .last_mut()
            .expect("registered original ACL receipt");
        let result = operation(Some(&mut *write)).and_then(|()| write.prove_direct(handle, guard));
        let result = result.and_then(|()| {
            self.acl
                .as_mut()
                .context("original tree ACL phase not bound")?
                .observe(write, &mut self.metadata_bytes, guard)
        });
        let bytes = write.metadata_bytes();
        let result = match (result, self.charge(bytes)) {
            (Err(first), Err(other)) => Err(first.context(other)),
            (Err(error), _) | (_, Err(error)) => Err(error),
            _ => Ok(()),
        };
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    pub fn record_revoke(
        &mut self,
        handle: &OwnedHandle,
        guard: &impl Fn() -> Result<()>,
        mut operation: impl FnMut(Option<&mut crate::acl_write::AclWrite>) -> Result<()>,
    ) -> Result<()> {
        let first = self.writes.len();
        let result = self.record_write(handle, guard, |receipt| operation(receipt));
        if let Err(error) = result {
            self.failed = true;
            let attempted = self.writes.get(first).is_some_and(|write| {
                matches!(
                    write.state,
                    crate::acl_write::WriteState::Attempted
                        | crate::acl_write::WriteState::Committed
                )
            });
            if attempted {
                return Err(error);
            }
            // Evidence admission may fail before the native setter. Keep that failure,
            // but allow exactly one original cap cleanup, under its original guard.
            return match guard().and_then(|()| operation(None)) {
                Ok(()) => Err(error),
                Err(cleanup) => Err(error.context(cleanup)),
            };
        }
        ensure!(
            !self.failed,
            "original ACL proof remains unconfirmed after cap cleanup"
        );
        Ok(())
    }
    pub fn begin_acl(
        &mut self,
        cap: &crate::token::LocalSid,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        self.assert_prepared(guard)?;
        ensure!(self.acl.is_none(), "original ACL phase already bound");
        self.acl = Some(crate::policy_tree_acl::TreeAcl::new(
            &self.nodes,
            &self.ancestors,
            cap,
            &mut self.metadata_bytes,
            guard,
        )?);
        Ok(())
    }
    /// A populated fresh input is captured only for final RX retirement, never rehashed.
    pub fn prepare_input_retirement(
        &mut self,
        root: &ReadRoot<'_>,
        selected: &crate::token::LocalSid,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(!self.started, "input retirement tree already started");
        self.retirement_metadata = true;
        self.prepare(std::slice::from_ref(root), end, guard)?;
        self.acl = Some(crate::policy_tree_acl::TreeAcl::input_retirement(
            &self.nodes,
            &self.ancestors,
            selected,
            &mut self.metadata_bytes,
            guard,
        )?);
        self.finish_apply(&root.ancestors, guard)?;
        self.begin_revoke(&root.ancestors, guard)
    }
    pub fn finish_apply(
        &mut self,
        ancestors: &[RouteAncestor],
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(!self.failed, "original ACL apply proof failed");
        let result = self
            .acl
            .as_mut()
            .context("original ACL phase not bound")?
            .finish_apply(&mut self.nodes, ancestors, &mut self.metadata_bytes, guard);
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    pub fn begin_revoke(
        &mut self,
        ancestors: &[RouteAncestor],
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let result = self
            .acl
            .as_mut()
            .context("original ACL phase not bound")?
            .begin_revoke(&mut self.nodes, ancestors, &mut self.metadata_bytes, guard);
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    pub fn finish_revoke(
        &mut self,
        ancestors: &[RouteAncestor],
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(!self.failed, "original ACL proof remains unconfirmed");
        let result = self
            .acl
            .as_mut()
            .context("original ACL phase not bound")?
            .finish_revoke(&mut self.nodes, ancestors, &mut self.metadata_bytes, guard);
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    pub fn has_acl_activity(&self) -> bool {
        self.acl.is_some() || !self.writes.is_empty()
    }
    pub fn root_paths(&self) -> Vec<PathBuf> {
        self.roots.iter().map(|(path, _, _)| path.clone()).collect()
    }
    pub fn assert_ancestors(&mut self, path: &Path, actual: &[RouteAncestor]) -> Result<()> {
        let result = (|| -> Result<()> {
            ensure!(
                self.roots.iter().any(|(root, _, _)| root == path),
                "read forest root not registered"
            );
            let expected: Vec<_> = self
                .ancestors
                .iter()
                .filter(|fact| path.ancestors().skip(1).any(|parent| parent == fact.path))
                .collect();
            ensure!(
                expected.len() == actual.len()
                    && actual.iter().all(|fact| expected.contains(&fact)),
                "original read forest route ancestor changed"
            );
            Ok(())
        })();
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    pub fn assert_input_ancestors(
        &mut self,
        root: &Path,
        actual: &[RouteAncestor],
        assert_route: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        use crate::checker_code_registry::exact_path_spelling;
        let result = (|| {
            ensure!(
                self.roots.iter().any(|(path, _, _)| path == root),
                "original input root was not captured"
            );
            let mut actual = actual.iter();
            let mut directory_metadata_changed = false;
            for parent in root.ancestors().skip(1) {
                let expected = self
                    .ancestors
                    .iter()
                    .find(|fact| exact_path_spelling(parent, &fact.path))
                    .context("original input ancestor was not captured")?;
                let current = actual.next().context("original input route is incomplete")?;
                ensure!(
                    exact_path_spelling(&expected.path, &current.path)
                        && !self.paths.contains_key(&expected.path)
                        && expected.case_sensitive == current.case_sensitive
                        && expected.sd == current.sd
                        && expected.version.same_input_route_directory(&current.version),
                    "original input ancestor identity or security changed"
                );
                directory_metadata_changed |= expected.version != current.version;
            }
            ensure!(actual.next().is_none(), "original input route has extra ancestors");
            if directory_metadata_changed {
                assert_route()?;
            }
            Ok(())
        })();
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    pub fn close(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(
            !self.close_failed,
            "original read forest first close already failed"
        );
        self.prepared = false;
        let result = (|| -> Result<()> {
            while let Some(node) = self.nodes.last_mut() {
                guard()?;
                node.close()?;
                self.nodes.pop();
                self.files.pop();
            }
            self.roots.clear();
            self.ancestors.clear();
            self.paths.clear();
            self.writes.clear();
            Ok(())
        })();
        if result.is_err() {
            self.close_failed = true;
        }
        result
    }
    pub fn is_closed(&self) -> bool {
        self.nodes.is_empty()
            && self.files.is_empty()
            && !self.close_failed
            && self
                .acl
                .as_ref()
                .is_none_or(|acl| acl.is_closed() && !self.failed)
    }
}
#[cfg(test)]
#[path = "../tests/policy_read_tree_components.rs"]
mod tests;
