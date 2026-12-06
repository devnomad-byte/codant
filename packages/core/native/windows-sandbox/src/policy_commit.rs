//! Revalidate and apply only the policy frozen for the original Commit.
use super::{Policy, final_target_path};
use crate::{
    acl_transition::AclSnapshot,
    policy_targets::{DATA, PROTECTED, READ, WRITE},
    protocol::Launch,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use std::{cell::Cell, os::windows::io::AsRawHandle};

#[derive(Debug, Clone, Copy)]
pub(crate) enum CommitPolicyStage {
    Lock,
    Targets,
    DataCapture,
    DataJournal,
    DataMembers,
    DataSecurity,
    DataMetadata,
    DataIdentity,
    Inputs,
    InputRoute,
    FixedCode,
    ReadOnly,
    Temp,
    Business,
    WriteAcl,
    ReadAcl,
    ProtectedAcl,
    DataAcl,
    Verify,
}
impl CommitPolicyStage {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Lock => "native_commit_policy_lock_failed",
            Self::Targets => "native_commit_targets_failed",
            Self::DataCapture => "native_commit_data_capture_failed",
            Self::DataJournal => "native_commit_data_journal_changed",
            Self::DataMembers => "native_commit_data_members_changed",
            Self::DataSecurity => "native_commit_data_security_changed",
            Self::DataMetadata => "native_commit_data_metadata_changed",
            Self::DataIdentity => "native_commit_data_identity_changed",
            Self::Inputs => "native_commit_input_tree_failed",
            Self::InputRoute => "native_commit_input_route_failed",
            Self::FixedCode => "native_commit_fixed_code_failed",
            Self::ReadOnly => "native_commit_readonly_failed",
            Self::Temp => "native_commit_temp_scope_failed",
            Self::Business => "native_commit_business_scope_failed",
            Self::WriteAcl => "native_commit_write_acl_failed",
            Self::ReadAcl => "native_commit_read_acl_failed",
            Self::ProtectedAcl => "native_commit_protected_acl_failed",
            Self::DataAcl => "native_commit_data_acl_failed",
            Self::Verify => "native_commit_policy_verify_failed",
        }
    }
}
impl std::fmt::Display for CommitPolicyStage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.code())
    }
}
impl std::error::Error for CommitPolicyStage {}

impl Policy {
    pub fn apply(
        &mut self,
        request: &Launch,
        account: &str,
        group: &str,
        assert_current: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let stage = Cell::new(CommitPolicyStage::Lock);
        let mut operation = || -> Result<()> {
            stage.set(CommitPolicyStage::Targets);
            assert_current()?;
            let targets = self
                .targets
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("missing original prepared targets"))?;
            targets.assert_binding(request, account, group)?;
            targets.assert_current(assert_current)?;
            self.code_admission
                .as_mut()
                .ok_or_else(|| anyhow::anyhow!("missing original code admission"))?
                .assert_current(assert_current)?;
            stage.set(CommitPolicyStage::ReadOnly);
            if let Some(tree) = &mut self.read_tree {
                let code = self
                    .code_admission
                    .as_ref()
                    .expect("original code admission");
                ensure!(
                    code.checker_confirmed() || code.has_inputs(),
                    "original checker confirmation revoked"
                );
                for path in tree.root_paths() {
                    tree.assert_ancestors(&path, &code.route_ancestors(&path, assert_current)?)?;
                }
                tree.assert_prepared(assert_current)?;
            }
            let account_sid = LocalSid::from_string(account)?;
            for entry in &self.read_only_files {
                let (_, before) = entry
                    .prepared
                    .as_ref()
                    .ok_or_else(|| anyhow::anyhow!("missing original prepared ACL"))?;
                let actual = AclSnapshot::read(entry.lease.borrowed_handle()?, assert_current)?;
                ensure!(
                    actual == *before,
                    "prepared file or ACL changed before authorization"
                );
                actual.ensure_cap_absent(&self.sid)?;
            }
            stage.set(CommitPolicyStage::Temp);
            self.apply_locked(request, account, group, assert_current, &stage)?;
            stage.set(CommitPolicyStage::Verify);
            let ancestors = self.read_tree_ancestors(assert_current)?;
            if let Some(tree) = &mut self.read_tree {
                tree.finish_apply(&ancestors, assert_current)?;
            }
            let mut applied = Vec::with_capacity(self.read_only_files.len());
            for entry in &self.read_only_files {
                let (_, before) = entry.prepared.as_ref().expect("prepared original ACL");
                let after = AclSnapshot::read(entry.lease.borrowed_handle()?, assert_current)?;
                before.validate_apply(&after, &account_sid, &self.sid, entry.delta)?;
                applied.push(after);
            }
            assert_current()?;
            for (entry, after) in self.read_only_files.iter_mut().zip(applied) {
                entry.applied = Some(after);
            }
            stage.set(CommitPolicyStage::Lock);
            Ok(())
        };
        crate::acl_lock::transaction(|| {
            operation().inspect_err(|cause| {
                if let Some(recorded) = cause.downcast_ref::<CommitPolicyStage>() {
                    stage.set(*recorded);
                }
            })
        })
        .map_err(|cause| {
            if cause.is::<CommitPolicyStage>() {
                cause
            } else {
                cause.context(stage.get())
            }
        })
    }
    fn apply_locked(
        &mut self,
        request: &Launch,
        account: &str,
        group: &str,
        assert_current: &impl Fn() -> Result<()>,
        stage: &Cell<CommitPolicyStage>,
    ) -> Result<()> {
        assert_current()?;
        request.validate()?;
        ensure!(
            self.read_only_prepared && self.changed.is_empty(),
            "execution policy not prepared or already applied"
        );
        let account = LocalSid::from_string(account)?;
        let group = LocalSid::from_string(group)?;
        let policy = self;
        let data = policy
            .code_admission
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("original code admission missing"))?
            .data_path()?;
        let targets = policy.targets.as_mut().expect("original prepared targets");
        let workspace = policy
            .code_admission
            .as_ref()
            .expect("original code admission")
            .resolved_path(&request.workspace_root)?;
        let temp = final_target_path(targets, &request.temp_dir)?;
        let temp_root = data
            .join("sandbox")
            .join("runtime")
            .join(&request.owner_id)
            .join(&request.execution_id);
        ensure!(
            crate::checker_code_registry::contains_path(&temp_root, &temp),
            "temporary root identity changed"
        );
        if request.mode == "read-only" {
            ensure!(
                !crate::checker_code_registry::intersects_path(&workspace, &temp),
                "read-only workspace overlaps writable temporary root"
            );
        }
        let business = policy
            .business
            .as_mut()
            .context("original business admission missing")
            .context(CommitPolicyStage::Business)?;
        let writes = targets.paths(WRITE);
        // The ordinary check uses group membership; the restricted check uses the current cap.
        // Never grant reusable account write ACEs: that SID is also present in the Codex token.
        stage.set(CommitPolicyStage::WriteAcl);
        for root in &writes {
            assert_current()?;
            let index = targets.index(root)?;
            let actual_root = crate::checker_code_registry::final_path_by_handle(
                &targets.get(index).1,
            )?;
            ensure!(
                !crate::checker_code_registry::contains_path(&actual_root, &data),
                "write root overlaps host data"
            );
            policy.changed.push(index);
            business
                .check(root, &targets.get(index).1, true, assert_current)
                .context(CommitPolicyStage::Business)?;
            let handle = &targets.get(index).1;
            crate::acl_write::observe(
                policy.read_tree.as_mut(),
                handle,
                assert_current,
                |receipt| unsafe {
                    crate::acl::policy_allow(
                        handle.as_raw_handle() as _,
                        &[group.as_ptr(), policy.sid.as_ptr()],
                        true,
                        receipt,
                        assert_current,
                    )
                },
            )?;
            assert_current()?;
        }
        stage.set(CommitPolicyStage::ReadAcl);
        for root in &targets.paths(READ) {
            assert_current()?;
            if policy
                .code_admission
                .as_ref()
                .is_some_and(|code| code.owns(root))
            {
                continue;
            }
            let index = targets.index(root)?;
            if policy
                .code_admission
                .as_ref()
                .is_some_and(|code| code.stable_input(index))
            {
                continue;
            }
            let handle = &targets.get(index).1;
            let raw = handle.as_raw_handle() as _;
            let changing =
                unsafe { crate::acl::policy_allow_changes(raw, &[account.as_ptr()], false)? };
            business
                .check(root, handle, changing, assert_current)
                .context(CommitPolicyStage::Business)?;
            crate::acl_write::observe(
                policy.read_tree.as_mut(),
                handle,
                assert_current,
                |receipt| unsafe {
                    crate::acl::policy_allow(
                        raw,
                        &[account.as_ptr()],
                        false,
                        receipt,
                        assert_current,
                    )
                },
            )?;
            assert_current()?;
        }
        // Only writable workspaces materialize absent protected names. Keep the harmless
        // empty host-owned directories after execution; never recursively clean user paths.
        stage.set(CommitPolicyStage::ProtectedAcl);
        for slot in 0..targets.missing_count() {
            let root = &request.missing_read_only_roots[slot];
            assert_current()?;
            ensure!(
                root.parent() == Some(request.workspace_root.as_path())
                    && root.file_name().is_some_and(|v| matches!(
                        v.to_str(),
                        Some(".git" | ".codant" | ".agents")
                    )),
                "invalid absent metadata name"
            );
            if request.mode != "workspace-write" {
                continue;
            }
            let parent = &targets.get(targets.index(&request.workspace_root)?).1;
            business
                .check(&request.workspace_root, parent, true, assert_current)
                .context(CommitPolicyStage::Business)?;
            targets.create_missing(slot, assert_current)?;
        }
        for root in &targets.paths(PROTECTED) {
            assert_current()?;
            if policy
                .code_admission
                .as_ref()
                .is_some_and(|code| code.owns(root))
            {
                continue;
            }
            let index = targets.index(root)?;
            if policy
                .code_admission
                .as_ref()
                .is_some_and(|code| code.stable_input(index))
            {
                continue;
            }
            policy.changed.push(index);
            business
                .check(root, &targets.get(index).1, true, assert_current)
                .context(CommitPolicyStage::Business)?;
            let handle = &targets.get(index).1;
            crate::acl_write::observe(
                policy.read_tree.as_mut(),
                handle,
                assert_current,
                |receipt| unsafe {
                    crate::acl::policy_deny(
                        handle.as_raw_handle() as _,
                        policy.sid.as_ptr(),
                        false,
                        receipt,
                        assert_current,
                    )
                },
            )?;
            assert_current()?;
        }
        // Machine-DPAPI credentials and every host-owned data bucket remain inaccessible.
        stage.set(CommitPolicyStage::DataAcl);
        for path in &targets.paths(DATA) {
            assert_current()?;
            let index = targets.index(path)?;
            let handle = &targets.get(index).1;
            let raw = handle.as_raw_handle() as _;
            for read in [true, false] {
                let changing =
                    unsafe { crate::acl::policy_deny_changes(raw, account.as_ptr(), read)? };
                business
                    .check(path, handle, changing, assert_current)
                    .context(CommitPolicyStage::Business)?;
                crate::acl_write::observe(
                    policy.read_tree.as_mut(),
                    handle,
                    assert_current,
                    |receipt| unsafe {
                        crate::acl::policy_deny(
                            raw,
                            account.as_ptr(),
                            read,
                            receipt,
                            assert_current,
                        )
                    },
                )?;
            }
        }
        assert_current()?;
        Ok(())
    }
}
