//! Fresh-input authority is bound to the already admitted original physical namespace.
use crate::{
    acl_sd::AclSd,
    checker_code_node::stamp,
    checker_code_proof::{self, ProofFailure},
    checker_code_registry::CodeRegistry,
    checker_input_domain::{self, InputDomain},
    identity::Installation,
    policy_targets::{DATA, PolicyTargets, READ, WRITE},
    protocol::Launch,
};
use anyhow::{Context, Result, ensure};
use std::{cell::Cell, collections::BTreeSet, os::windows::io::AsHandle};

#[derive(PartialEq, Eq)]
enum InputProof {
    Unchecked,
    RejectedStructure,
    Verified,
}

pub(crate) struct InputAdmission {
    domains: Vec<InputDomain>,
    host: String,
    indices: BTreeSet<usize>,
    bound: bool,
    anchors: Vec<Option<std::path::PathBuf>>,
    tree: crate::policy_read_tree::PolicyReadTree,
    prepared: bool,
    proof: InputProof,
    pub seal: String,
}
impl InputAdmission {
    pub fn new(
        installation: &Installation,
        request: &Launch,
        domains: &[InputDomain],
    ) -> Result<Self> {
        ensure!(
            domains.len() == 2,
            "typed input roots must be the original finite set"
        );
        ensure!(
            domains
                .iter()
                .filter(|domain| domain.root == request.workspace_root)
                .count()
                == 1
                && !domains[0].root.starts_with(&domains[1].root)
                && !domains[1].root.starts_with(&domains[0].root),
            "fresh mirror and invocation roots overlap or lack the original workspace"
        );
        let mut roots = BTreeSet::new();
        let mut ids = BTreeSet::new();
        for domain in domains {
            domain.validate(request, installation)?;
            ensure!(
                roots.insert(&domain.root)
                    && ids.insert((&domain.root_volume, &domain.root_file_id)),
                "duplicate typed input root authority"
            );
        }
        Ok(Self {
            domains: domains.to_vec(),
            host: installation.user_sid.clone(),
            indices: BTreeSet::new(),
            bound: false,
            anchors: vec![None; domains.len()],
            tree: crate::policy_read_tree::PolicyReadTree::new(),
            prepared: false,
            proof: InputProof::Unchecked,
            seal: checker_input_domain::seal(request, domains)?,
        })
    }
    pub fn bind(
        &mut self,
        request: &Launch,
        targets: &PolicyTargets,
        registry: &CodeRegistry,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(!self.bound, "fresh input admission already bound");
        let mut used = vec![false; self.domains.len()];
        for path in std::iter::once(&request.workspace_root).chain(request.read_only_roots.iter()) {
            guard()?;
            let mirror = self
                .domains
                .iter()
                .position(|domain| domain.root == request.workspace_root)
                .context("original mirror authority missing")?;
            let invocation = 1 - mirror;
            let slot = if path.starts_with(&self.domains[mirror].root) {
                mirror
            } else if path.parent() == Some(self.domains[invocation].root.as_path()) {
                invocation
            } else {
                continue;
            };
            let domain = &self.domains[slot];
            let index = targets.index(path)?;
            ensure!(
                targets.has_role(index, READ) && !targets.has_role(index, WRITE | DATA),
                "fresh input target has an incompatible mutation role"
            );
            let handle = &targets.get(index).1;
            registry.assert_admitted(path, handle)?;
            let before = stamp(handle)?;
            let ancestors = registry.route_ancestors(path, guard)?;
            // Lexical routing selects a candidate only; its original physical chain authorizes it.
            if path == &domain.root {
                domain.assert_root(&before)?;
                domain.assert_profile(&AclSd::read(handle.as_handle(), guard)?, &self.host)?;
            } else {
                if slot == invocation {
                    ensure!(
                        !before.directory && before.attributes & 0x400 == 0,
                        "fresh invocation target is not an original direct file"
                    );
                }
                let original = ancestors
                    .iter()
                    .find(|node| node.path == domain.root)
                    .context("fresh input root has no original ancestor FD")?;
                domain.assert_root(&original.version)?;
                domain
                    .assert_profile(&crate::acl_inherit::saved(&original.sd, guard)?, &self.host)?;
                let scope = registry.business_scope(path, handle)?;
                ensure!(
                    scope
                        .parents
                        .iter()
                        .any(|key| key.volume == original.version.volume
                            && key.id == original.version.id),
                    "fresh input is outside its original physical root"
                );
            }
            let other = &self.domains[1 - slot];
            ensure!(
                !ancestors.iter().any(|node| {
                    node.version.volume.to_string() == other.root_volume
                        && node
                            .version
                            .id
                            .iter()
                            .map(|v| format!("{v:02x}"))
                            .collect::<String>()
                            == other.root_file_id
                }),
                "fresh input roots overlap through their original physical ancestors"
            );
            guard()?;
            ensure!(
                stamp(handle)? == before,
                "fresh target changed while binding its profile"
            );
            registry.assert_admitted(path, handle)?;
            if slot == invocation {
                ensure!(
                    self.anchors[slot].as_ref().is_none_or(|old| old == path),
                    "invocation authority contains more than its original direct read file"
                );
            }
            if self.anchors[slot].is_none() {
                self.anchors[slot] = Some(path.clone());
            }
            self.indices.insert(index);
            used[slot] = true;
        }
        ensure!(
            used.iter().all(|v| *v) && !self.indices.is_empty(),
            "issued input root is outside the actual read set"
        );
        self.bound = true;
        Ok(())
    }
    pub fn prepare(
        &mut self,
        targets: &PolicyTargets,
        registry: &CodeRegistry,
        end: std::time::Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.bound && !self.prepared,
            "fresh input forest is not ready for capture"
        );
        let mut roots = Vec::new();
        let mut profiles = Vec::new();
        for (domain, anchor) in self.domains.iter().zip(&self.anchors) {
            guard()?;
            let anchor = anchor.as_ref().context("original input anchor absent")?;
            let target = &targets.get(targets.index(anchor)?).1;
            registry.assert_admitted(anchor, target)?;
            let mut ancestors = registry.route_ancestors(anchor, guard)?;
            let original = if anchor == &domain.root {
                target
            } else {
                let offset = ancestors
                    .iter()
                    .position(|node| node.path == domain.root)
                    .context("original invocation directory route absent")?;
                ancestors = ancestors.split_off(offset + 1);
                registry.ancestor_handle(anchor, target, &domain.root)?
            };
            domain.assert_root(&stamp(original)?)?;
            let sd = AclSd::read(original.as_handle(), guard)?;
            domain.assert_profile(&sd, &self.host)?;
            profiles.push(sd);
            roots.push(crate::policy_read_tree::ReadRoot {
                path: &domain.root,
                original,
                roles: READ,
                ancestors,
            });
        }
        self.tree.prepare(&roots, end, guard)?;
        for ((domain, root), saved) in self.domains.iter().zip(&roots).zip(profiles) {
            guard()?;
            domain.assert_root(&stamp(root.original)?)?;
            ensure!(
                AclSd::read(root.original.as_handle(), guard)? == saved,
                "fresh input profile changed during complete forest capture"
            );
        }
        self.prepared = true;
        self.assert_tree(registry, guard)
    }
    pub fn assert_tree(
        &mut self,
        registry: &CodeRegistry,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(self.prepared, "original fresh input forest not captured");
        self.tree
            .assert_prepared(guard)
            .context(ProofFailure::InputTree)?;
        for (domain, anchor) in self.domains.iter().zip(&self.anchors) {
            let anchor = anchor.as_ref().context(ProofFailure::InputRouteCapture)?;
            let mut actual = registry
                .route_ancestors(anchor, guard)
                .context(ProofFailure::InputRouteCapture)?;
            if anchor != &domain.root {
                let offset = actual
                    .iter()
                    .position(|node| node.path == domain.root)
                    .context(ProofFailure::InputRouteCapture)?;
                actual = actual.split_off(offset + 1);
            }
            self.tree
                .assert_input_ancestors(&domain.root, &actual, || {
                    registry.assert_input_route(anchor, guard)
                })
                .context(ProofFailure::InputRouteChanged)?;
        }
        Ok(())
    }
    pub fn prove(
        &mut self,
        registry: &CodeRegistry,
        request: &Launch,
        input: &mut std::fs::File,
        output: &std::sync::Arc<std::sync::Mutex<std::fs::File>>,
        end: std::time::Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.bound && self.prepared && self.proof == InputProof::Unchecked,
            "original fresh input forest is not awaiting its first proof"
        );
        ensure!(!self.tree.nodes.is_empty(), ProofFailure::InputTree);
        let stopped = Cell::new(false);
        let current = || guard().inspect_err(|_| stopped.set(true));
        let result = (|| {
            self.assert_tree(registry, &current)?;
            checker_code_proof::broker_inputs(
                &mut self.tree,
                &self.seal,
                &request.owner_id,
                &request.execution_id,
                input,
                output,
                end,
                &current,
            )?;
            self.assert_tree(registry, &current)
        })();
        if let Err(cause) = result {
            // Only the broker's pre-Prepared structural checks can set this state.
            if !stopped.get()
                && matches!(
                    cause.downcast_ref::<ProofFailure>(),
                    Some(ProofFailure::InputTree | ProofFailure::InputRouteChanged)
                )
                && !crate::broker_retirement::has_unconfirmed_close(&cause)
            {
                self.proof = InputProof::RejectedStructure;
            }
            return Err(cause);
        }
        self.proof = InputProof::Verified;
        Ok(())
    }
    pub fn budget_usage(&self) -> (usize, usize) {
        self.tree.budget_usage()
    }
    pub fn close(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        // Only exact input nodes are immutable here. DATA ancestor changes have their
        // original Policy receipts; the protected profile cuts off their propagation.
        if self.proof == InputProof::RejectedStructure {
            ensure!(
                !self.tree.has_acl_activity(),
                "rejected input forest owns ACL activity"
            );
        } else if self.prepared {
            self.tree.assert_prepared(guard)?;
        }
        self.tree.close(guard)?;
        ensure!(
            self.tree.is_closed(),
            "fresh input forest first close is unconfirmed"
        );
        Ok(())
    }
    pub fn contains(&self, index: usize) -> bool {
        self.bound && self.indices.contains(&index)
    }
    pub fn assert_verified(&self) -> Result<()> {
        ensure!(
            self.bound && self.prepared && self.proof == InputProof::Verified,
            "actual restricted token has not proved the fresh inputs"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        no_reparse_dir,
        policy_read_tree::{PolicyReadTree, ReadRoot},
        policy_scope::ScopePins,
    };
    use std::{
        fs::OpenOptions,
        path::{Path, PathBuf},
        time::{Duration, Instant},
    };
    use windows_sys::Win32::Storage::FileSystem::{FILE_READ_ATTRIBUTES, READ_CONTROL};

    #[test]
    fn input_route_tolerates_sibling_creation_and_closes_rejected_input() -> Result<()> {
        let root = PathBuf::from(
            std::env::var_os("CODANT_REJECTED_INPUT_FIXTURE")
                .context("fresh D: fixture required")?,
        );
        no_reparse_dir::validate_local_directory_path(&root)?;
        ensure!(
            root.starts_with(Path::new("D:/")) && dunce::canonicalize(&root)? == root,
            "expected a canonical D: fixture directory"
        );
        let path = root.join("original-input.txt");
        crate::broker_retirement::close_file(
            OpenOptions::new().create_new(true).write(true).open(&path)?,
        )?;
        let original =
            no_reparse_dir::open_node_no_reparse(&path, FILE_READ_ATTRIBUTES | READ_CONTROL)?;
        let mut scope = ScopePins::new();
        let end = Instant::now() + Duration::from_secs(10);
        let current = || {
            ensure!(Instant::now() < end, "fixture proof expired");
            Ok(())
        };
        scope.capture(&path, &original, &current)?;
        let before = scope.route_ancestors(&path, &current)?;
        let mut admission = InputAdmission {
            domains: Vec::new(),
            host: String::new(),
            indices: BTreeSet::new(),
            bound: true,
            anchors: Vec::new(),
            tree: PolicyReadTree::new(),
            prepared: true,
            proof: InputProof::Unchecked,
            seal: String::new(),
        };
        admission.tree.prepare(
            &[ReadRoot {
                path: &path,
                original: &original,
                roles: READ,
                ancestors: before.clone(),
            }],
            end,
            &current,
        )?;
        std::thread::sleep(Duration::from_millis(30));
        crate::broker_retirement::close_file(
            OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(root.join("unrelated-sibling.txt"))?,
        )?;
        let mut after = scope.route_ancestors(&path, &current)?;
        assert_ne!(
            before, after,
            "creating a sibling did not change the ancestor facts"
        );
        admission.tree.assert_input_ancestors(&path, &after, || {
            scope.assert_input_route(&path, &current)
        })?;
        admission.tree.assert_prepared(&current)?;
        // Emulate a moved security boundary using the real captured route.
        after[0].case_sensitive = !after[0].case_sensitive;
        assert!(
            admission
                .tree
                .assert_input_ancestors(&path, &after, || {
                    panic!("changed case mode must be rejected before route lookup")
                })
                .is_err()
        );
        assert!(admission.tree.assert_prepared(&current).is_err());
        admission.proof = InputProof::RejectedStructure;
        assert!(admission.assert_verified().is_err());
        let closed = admission.close(&current);
        let pins_closed = scope.close(&current);
        let original_closed = crate::broker_retirement::close_handle(original);
        crate::broker_retirement::combined([closed, pins_closed, original_closed])?;
        assert!(admission.tree.is_closed());
        crate::broker_retirement::close_file(OpenOptions::new().write(true).open(&path)?)
    }
}
