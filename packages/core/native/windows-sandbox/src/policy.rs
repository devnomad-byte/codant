//! Exact original host roots. Grants are capabilities unique to this execution.
use crate::{
    acl_transition::{AccountDelta, AclSnapshot},
    policy_admission::{BusinessAdmission, Record, Scope},
    policy_targets::{DATA, PROTECTED, PolicyTargets, READ, WRITE},
    protocol::Launch,
    read_only_file::{FileCapture, FileVersion, ReadOnlyFileLease},
    token::LocalSid,
};
use anyhow::{Result, ensure};
use std::{
    os::windows::io::{AsHandle, AsRawHandle},
    time::Instant,
};

#[path = "policy_commit.rs"]
pub(crate) mod commit;

struct ReadOnlyFile {
    lease: ReadOnlyFileLease,
    prepared: Option<(FileCapture, AclSnapshot)>,
    applied: Option<AclSnapshot>,
    delta: AccountDelta,
}
pub struct Policy {
    pub capability: String,
    targets: Option<PolicyTargets>,
    read_only_files: Vec<ReadOnlyFile>,
    read_tree: Option<crate::policy_read_tree::PolicyReadTree>,
    read_only_prepared: bool,
    changed: Vec<usize>,
    sid: LocalSid,
    code_admission: Option<crate::policy_code::CodeAdmission>,
    business: Option<BusinessAdmission>,
    close_started: bool,
    close_finished: bool,
}
impl Policy {
    pub fn capture() -> Result<Self> {
        let capability = crate::policy_admission::new_capability();
        let sid = LocalSid::from_string(&capability)?;
        Ok(Self {
            capability,
            targets: None,
            read_only_files: Vec::new(),
            read_tree: None,
            read_only_prepared: false,
            changed: Vec::new(),
            sid,
            code_admission: None,
            business: None,
            close_started: false,
            close_finished: false,
        })
    }
    pub fn prepare_read_only(
        &mut self,
        request: &Launch,
        account: &str,
        group: &str,
        deadline: Instant,
        assert_current: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        request.validate()?;
        ensure!(
            self.targets.is_none() && !self.read_only_prepared,
            "policy preparation already accepted"
        );
        self.targets = Some(PolicyTargets::new(request, account, group)?);
        self.code_admission
            .get_or_insert_with(crate::policy_code::CodeAdmission::new)
            .prepare(request, deadline, assert_current)?;
        let current = || -> Result<()> {
            assert_current()?;
            ensure!(Instant::now() < deadline, "read-only preparation expired");
            Ok(())
        };
        let mut writes = vec![request.temp_dir.clone()];
        if request.mode == "workspace-write" {
            writes.extend(request.writable_roots.iter().cloned());
        }
        let code = self
            .code_admission
            .as_ref()
            .expect("registered code admission");
        let data = code.data_path()?;
        let targets = self.targets.as_mut().expect("registered policy targets");
        let data_roots = code.data_roots().to_vec();
        let roots = writes
            .iter()
            .map(|path| (path, WRITE))
            .chain(std::iter::once((&request.workspace_root, READ)))
            .chain(request.read_only_roots.iter().map(|path| {
                (
                    path,
                    READ
                        | if writes.iter().any(|write| {
                            crate::checker_code_registry::same_route(write, path)
                        }) {
                            0
                        } else {
                            PROTECTED
                        },
                )
            }))
            .chain(data_roots.iter().map(|path| (path, DATA)));
        for (path, roles) in roots.clone() {
            current()?;
            if code.owns(path) {
                ensure!(
                    roles & (WRITE | DATA) == 0,
                    "mutable role intersects fixed code"
                );
                continue;
            }
            let index = targets.pin(path, roles)?;
            code.assert_target(path, &targets.get(index).1)?;
            current()?;
        }
        targets.freeze_missing(request)?;
        targets.assert_current(&current)?;
        self.code_admission
            .as_mut()
            .expect("original code admission")
            .bind_inputs(request, targets, &current)?;
        let code = self
            .code_admission
            .as_ref()
            .expect("original code admission");
        self.business = Some(BusinessAdmission::new());
        let business = self
            .business
            .as_mut()
            .expect("registered business admission");
        crate::acl_lock::transaction_until(deadline, || {
            let account_sid = LocalSid::from_string(account)?;
            let mut scopes = Vec::new();
            for (path, roles) in roots {
                if code.owns(path) {
                    continue;
                }
                current()?;
                let handle = &targets.get(targets.index(path)?).1;
                let raw = handle.as_raw_handle() as _;
                let changing = !code.stable_input(targets.index(path)?)
                    && (roles & (WRITE | PROTECTED) != 0
                        || (roles & READ != 0
                            && unsafe {
                                crate::acl::policy_allow_changes(
                                    raw,
                                    &[account_sid.as_ptr()],
                                    false,
                                )?
                            })
                        || (roles & DATA != 0
                            && unsafe {
                                crate::acl::policy_deny_changes(raw, account_sid.as_ptr(), true)?
                                    || crate::acl::policy_deny_changes(
                                        raw,
                                        account_sid.as_ptr(),
                                        false,
                                    )?
                            }));
                scopes.push(Scope {
                    physical: code.business_scope(path, handle)?,
                    roles,
                    mutating: changing,
                });
            }
            if targets.missing_count() != 0 {
                scopes.push(Scope {
                    physical: code.business_scope(
                        &request.workspace_root,
                        &targets.get(targets.index(&request.workspace_root)?).1,
                    )?,
                    roles: WRITE,
                    mutating: true,
                });
            }
            let (path, handle) = code.business_control()?;
            business.prepare(
                path,
                handle,
                &crate::security::current_user()?,
                Record {
                    version: 1,
                    binding: targets.binding(),
                    cap: self.capability.clone(),
                    account: account.into(),
                    group: group.into(),
                    scopes,
                },
                deadline,
                &current,
            )
        })?;
        self.code_admission
            .as_mut()
            .expect("original code admission")
            .prepare_inputs(targets, deadline, &current)?;
        let code = self
            .code_admission
            .as_ref()
            .expect("original code admission");
        if code.checker_confirmed() {
            let writes = targets
                .paths(WRITE)
                .iter()
                .map(|path| code.business_scope(path, &targets.get(targets.index(path)?).1))
                .collect::<Result<Vec<_>>>()?;
            let mut roots = Vec::new();
            let mut selected = std::collections::BTreeSet::new();
            for path in
                std::iter::once(&request.workspace_root).chain(request.read_only_roots.iter())
            {
                current()?;
                if code.owns(path) || !selected.insert(path) {
                    continue;
                }
                let index = targets.index(path)?;
                if code.stable_input(index) {
                    continue;
                }
                let original = &targets.get(index).1;
                let scope = code.business_scope(path, original)?;
                if writes
                    .iter()
                    .any(|write| write.key == scope.key || scope.parents.contains(&write.key))
                {
                    continue;
                }
                ensure!(
                    !writes
                        .iter()
                        .any(|write| write.parents.contains(&scope.key)),
                    "readonly forest contains an admitted writable descendant"
                );
                roots.push(crate::policy_read_tree::ReadRoot {
                    path,
                    original,
                    roles: [READ, WRITE, PROTECTED, DATA]
                        .into_iter()
                        .filter(|role| targets.has_role(index, *role))
                        .fold(0, |roles, role| roles | role),
                    ancestors: code.route_ancestors(path, &current)?,
                });
            }
            if !roots.is_empty() {
                self.read_tree = Some(crate::policy_read_tree::PolicyReadTree::new());
                self.read_tree
                    .as_mut()
                    .expect("registered original read forest")
                    .carry_input_budget(code.input_budget())?;
                self.read_tree
                    .as_mut()
                    .expect("registered original read forest")
                    .prepare(&roots, deadline, &current)?;
                self.read_tree
                    .as_mut()
                    .expect("registered original read forest")
                    .begin_acl(&self.sid, &current)?;
            }
        }
        for root in std::iter::once(&request.workspace_root).chain(request.read_only_roots.iter()) {
            current()?;
            if code.checker_confirmed()
                || code.owns(root)
                || code.stable_input(targets.index(root)?)
            {
                continue;
            }
            let (_, pin) = targets.get(targets.index(root)?);
            let actual = crate::checker_code_node::stamp(pin)?;
            if actual.directory
                || writes.iter().any(|write| {
                    crate::checker_code_registry::contains_path(write, root)
                })
            {
                continue;
            }
            let original = FileVersion::read(pin.as_handle())?;
            let actual_path = crate::checker_code_registry::final_path_by_handle(pin)?;
            self.read_only_files.push(ReadOnlyFile {
                lease: ReadOnlyFileLease::reopen(pin)?,
                prepared: None,
                applied: None,
                delta: account_delta(&data, &actual_path),
            });
            let entry = self
                .read_only_files
                .last_mut()
                .expect("registered read-only file");
            let fact = entry.lease.capture(deadline, assert_current)?;
            let acl = AclSnapshot::read(entry.lease.borrowed_handle()?, &current)?;
            ensure!(
                fact.version == original
                    && acl.version == original
                    && FileVersion::read(pin.as_handle())? == original,
                "read-only file changed while acquiring lease"
            );
            entry.prepared = Some((fact, acl));
        }
        current()?;
        self.read_only_prepared = true;
        Ok(())
    }
    pub(crate) fn attach_code(
        &mut self,
        installation: &crate::identity::Installation,
        domain: Option<&crate::checker_code_protocol::CodeDomain>,
        inputs: &[crate::checker_input_domain::InputDomain],
        request: &Launch,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let admission = self
            .code_admission
            .get_or_insert_with(crate::policy_code::CodeAdmission::new);
        if let Some(domain) = domain {
            admission.attach(installation, domain, end, guard)?;
        }
        if !inputs.is_empty() {
            admission.attach_inputs(installation, request, inputs)?;
        }
        Ok(())
    }
    pub(crate) fn prove_code(
        &mut self,
        request: &Launch,
        input: &mut std::fs::File,
        output: &std::sync::Arc<std::sync::Mutex<std::fs::File>>,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let code = self
            .code_admission
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("original code admission missing"))?;
        code.prove(request, input, output, end, guard)?;
        code.prove_inputs(request, input, output, end, guard)
    }
    fn read_tree_ancestors(
        &self,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Vec<crate::original_tree::RouteAncestor>> {
        let Some(tree) = &self.read_tree else {
            return Ok(Vec::new());
        };
        let code = self
            .code_admission
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("original code admission missing"))?;
        let mut ancestors = Vec::new();
        for path in tree.root_paths() {
            ancestors.extend(code.route_ancestors(&path, guard)?);
        }
        Ok(ancestors)
    }
    pub fn close(&mut self) -> Result<()> {
        self.read_only_prepared = false;
        crate::acl_lock::transaction(|| self.close_locked(None))
    }
    pub fn finish_admission_until(&mut self, end: Instant) -> Result<()> {
        ensure!(
            self.close_finished
                && !self.read_only_prepared
                && self.targets.is_none()
                && self.read_only_files.is_empty()
                && self.read_tree.is_none()
                && self.changed.is_empty()
                && self.code_admission.is_none(),
            "original Policy business resources remain open"
        );
        if let Some(business) = &mut self.business {
            business.finish_until(end)?;
        }
        self.business = None;
        Ok(())
    }
    pub fn close_until(&mut self, end: Instant) -> Result<()> {
        self.read_only_prepared = false;
        crate::acl_lock::transaction_until(end, || self.close_locked(Some(end)))
    }
    fn close_locked(&mut self, end: Option<Instant>) -> Result<()> {
        if self.close_finished {
            return Ok(());
        }
        ensure!(
            !self.close_started,
            "original Policy first retirement remains unconfirmed"
        );
        // A failed proof or setter never authorizes another attempt on this Policy.
        self.close_started = true;
        let current = || -> Result<()> {
            ensure!(
                end.is_none_or(|limit| Instant::now() < limit),
                "policy retirement expired"
            );
            Ok(())
        };
        let legacy_before = self.read_only_files.iter().try_for_each(|entry| {
            current()?;
            if let Some(applied) = &entry.applied {
                let actual = AclSnapshot::read(entry.lease.borrowed_handle()?, &|| Ok(()))?;
                ensure!(
                    actual == *applied,
                    "authorized file or ACL changed before revocation"
                );
            }
            Ok(())
        });
        let tree_before = (|| -> Result<()> {
            if self
                .read_tree
                .as_ref()
                .is_some_and(|tree| tree.has_acl_activity())
            {
                let ancestors = self.read_tree_ancestors(&current)?;
                self.read_tree
                    .as_mut()
                    .expect("original read forest")
                    .begin_revoke(&ancestors, &current)?;
            } else if self.read_tree.is_some() {
                ensure!(
                    self.changed.is_empty(),
                    "ACL activity lacks its original proof"
                );
            }
            Ok(())
        })();
        let mut errors: Vec<_> = crate::broker_retirement::combined([legacy_before, tree_before])
            .err()
            .into_iter()
            .collect();
        // A proof failure cannot block later original cap targets. The original
        // deadline and BusinessAdmission authority still gate every setter.
        let mut attempted = std::collections::BTreeSet::new();
        for index in self.changed.iter().rev().copied() {
            if !attempted.insert(index) {
                continue;
            }
            let cleanup = (|| -> Result<()> {
                current()?;
                let (path, handle) = self
                    .targets
                    .as_ref()
                    .expect("original policy targets")
                    .get(index);
                if let Some(business) = &mut self.business {
                    business.check(path, handle, true, &current)?;
                }
                crate::acl_write::observe_revoke(
                    self.read_tree.as_mut(),
                    handle,
                    &current,
                    |receipt| unsafe {
                        crate::acl::policy_revoke(
                            handle.as_raw_handle() as _,
                            path,
                            self.sid.as_ptr(),
                            receipt,
                            &current,
                        )
                    },
                )
            })();
            if let Err(cause) = cleanup {
                errors.push(cause);
            }
        }
        crate::broker_retirement::combined(errors.into_iter().map(Err))?;
        for entry in &self.read_only_files {
            current()?;
            if let Some(applied) = &entry.applied {
                let closed = AclSnapshot::read(entry.lease.borrowed_handle()?, &|| Ok(()))?;
                applied.validate_revoke(&closed, &self.sid)?;
            }
        }
        if self
            .read_tree
            .as_ref()
            .is_some_and(|tree| tree.has_acl_activity())
        {
            let ancestors = self.read_tree_ancestors(&current)?;
            self.read_tree
                .as_mut()
                .expect("original read forest")
                .finish_revoke(&ancestors, &current)?;
        }
        while let Some(entry) = self.read_only_files.last_mut() {
            current()?;
            entry.lease.close()?;
            self.read_only_files.pop();
        }
        if let Some(tree) = &mut self.read_tree {
            tree.close(&current)?;
            ensure!(
                tree.is_closed(),
                "original read forest resources remain open"
            );
        }
        self.read_tree = None;
        if let Some(targets) = &mut self.targets {
            targets.close(&current)?;
        }
        self.targets = None;
        if let Some(admission) = &mut self.code_admission {
            current()?;
            admission.close(
                end.unwrap_or_else(|| Instant::now() + std::time::Duration::from_secs(30)),
            )?;
        }
        self.code_admission = None;
        self.changed.clear();
        self.close_finished = true;
        Ok(())
    }
}

fn final_target_path(targets: &PolicyTargets, path: &std::path::Path) -> Result<std::path::PathBuf> {
    let index = targets.index(path)?;
    crate::checker_code_registry::final_path_by_handle(&targets.get(index).1)
}

fn account_delta(data: &std::path::Path, path: &std::path::Path) -> AccountDelta {
    let deny_root = crate::checker_code_registry::relative_route(data, path).and_then(|relative| {
        let first = relative.components().next()?;
        let root = data.join(first.as_os_str());
        if first.as_os_str() != "sandbox" {
            return Some(root);
        }
        ["secrets", "state"]
            .into_iter()
            .map(|name| root.join(name))
            .find(|root| crate::checker_code_registry::contains_path(root, path))
    });
    let deny_flags = deny_root.as_ref().map_or(0, |root| {
        if crate::checker_code_registry::same_route(root, path) {
            3
        } else {
            0x10
        }
    });
    AccountDelta {
        read_execute: true,
        deny_read: deny_root.is_some(),
        deny_write: deny_root.is_some(),
        deny_flags,
    }
}
