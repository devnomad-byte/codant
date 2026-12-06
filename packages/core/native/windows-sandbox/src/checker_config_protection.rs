//! Prepare the existing DATA deny for the trusted configuration before it is frozen.
use crate::{
    checker_code_node::stamp,
    checker_code_registry::{
        CodeRegistry, canonical_spellings_equal, final_path_by_handle, is_supported_path,
        relative_route, same_route,
    },
    identity::Installation,
    policy_admission::{BusinessAdmission, Record, Scope, new_capability},
    policy_read_tree::{PolicyReadTree, ReadRoot},
    policy_scope::Key,
    policy_targets::{DATA, READ},
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    os::windows::io::{AsRawHandle, OwnedHandle},
    path::Path,
    time::Instant,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_TRAVERSE, READ_CONTROL, WRITE_DAC,
};

#[derive(Default)]
pub(crate) struct ConfigProtection {
    data: Option<OwnedHandle>,
    source: Option<OwnedHandle>,
    nested_bucket: Option<OwnedHandle>,
    tree: Option<PolicyReadTree>,
    business: Option<BusinessAdmission>,
    close_failed: bool,
}

impl ConfigProtection {
    pub fn prepare(
        &mut self,
        registry: &mut CodeRegistry,
        installation: &Installation,
        source: &Path,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let data = &installation.data_directory;
        let Some(relative) = relative_route(data, source) else {
            return Ok(());
        };
        let count = relative.components().count();
        if count == 0 || relative.starts_with("sandbox") {
            // The sandbox's internal directories are not trusted configuration buckets.
            return Ok(());
        }
        ensure!(is_supported_path(source), "unsupported trusted config path");
        let bucket = source
            .ancestors()
            .nth(count - 1)
            .context("config bucket absent")?;
        self.data = Some(
            crate::no_reparse_dir::open_list_directory_no_reparse(data, 0)?.into_original(),
        );
        let parent = self.data.as_ref().expect("original config parent");
        ensure!(
            canonical_spellings_equal(&final_path_by_handle(parent)?, data)
                && crate::security::owner_matches(parent, &installation.user_sid)?,
            "trusted config parent differs from original data root"
        );
        if count == 1 {
            let leaf = source
                .file_name()
                .and_then(|name| name.to_str())
                .context("config leaf absent")?;
            self.source = Some(
                crate::no_reparse_dir::open_relative_child(parent, leaf, false, WRITE_DAC, true)?
                    .into_original(),
            );
        } else {
            self.source = Some(crate::no_reparse_dir::open_read_only_file_no_reparse(source)?);
            self.nested_bucket = Some(crate::no_reparse_dir::open_node_no_reparse(
                bucket,
                READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
            )?);
        }
        let file = self.source.as_ref().expect("original trusted config");
        let target = self.nested_bucket.as_ref().unwrap_or(file);
        let original_file = stamp(file)?;
        ensure!(
            !original_file.directory && original_file.links == 1
                && original_file.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
                && canonical_spellings_equal(&final_path_by_handle(file)?, source)
                && crate::security::owner_matches(file, &installation.user_sid)?,
            "trusted config original file identity or ownership differs"
        );
        let original_target = stamp(target)?;
        ensure!(
            original_target.directory == (count > 1)
                && original_target.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
                && canonical_spellings_equal(&final_path_by_handle(target)?, bucket)
                && crate::security::owner_matches(target, &installation.user_sid)?,
            "trusted config original DATA object identity or ownership differs"
        );
        let accounts = [&installation.offline, &installation.proxy, &installation.online];
        let sids = accounts
            .iter()
            .map(|account| LocalSid::from_string(&account.sid))
            .collect::<Result<Vec<_>>>()?;
        let raw = target.as_raw_handle() as _;
        let changing = || -> Result<bool> {
            for sid in &sids {
                for read in [true, false] {
                    if unsafe { crate::acl::policy_deny_changes(raw, sid.as_ptr(), read)? } {
                        return Ok(true);
                    }
                }
            }
            Ok(false)
        };
        let current = || {
            guard()?;
            ensure!(Instant::now() < end, "trusted config protection expired");
            Ok(())
        };
        let host = &installation.user_sid;
        registry.reject_config_overlap(bucket, host)?;
        registry.admit(&[bucket.to_path_buf()], None, host, end, &current)?;
        ensure!(
            Key::read(registry.ancestor_handle(bucket, target, data)?)? == Key::read(parent)?,
            "trusted config DATA route differs from original data root"
        );
        let scope = registry.business_scope(bucket, target)?;
        let (control_path, control) = registry.business_control()?;
        let binding = Sha256::digest(serde_json::to_vec(&scope)?).into();
        let capability = new_capability();
        let admitted = crate::acl_lock::transaction_until(end, || {
            current()?;
            if !changing()? {
                return Ok(false);
            }
            self.business.insert(BusinessAdmission::new()).prepare(
                control_path,
                control,
                host,
                Record {
                    version: 1,
                    binding,
                    cap: capability.clone(),
                    account: installation.offline.sid.clone(),
                    group: installation.group.sid.clone(),
                    scopes: vec![Scope {
                        physical: scope,
                        roles: DATA,
                        mutating: true,
                    }],
                },
                end,
                &current,
            )?;
            Ok(true)
        })?;
        if !admitted {
            return Ok(());
        }
        let business = self.business.as_mut().expect("original config occupancy");
        if count > 1 {
            let tree = self.tree.insert(PolicyReadTree::new());
            tree.prepare(
                &[ReadRoot {
                    path: bucket,
                    original: target,
                    roles: READ,
                    ancestors: registry.route_ancestors(bucket, &current)?,
                }],
                end,
                &current,
            )?;
            let mut found = false;
            for node in &tree.nodes {
                current()?;
                let version = node
                    .version
                    .as_ref()
                    .context("config DATA member version absent")?;
                ensure!(
                    version.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
                        && (version.directory || version.links == 1),
                    "trusted config DATA inheritance crosses an unproven member"
                );
                found |= same_route(&node.path, source) && *version == original_file;
            }
            ensure!(found, "trusted config missing from original DATA forest");
        }
        crate::acl_lock::transaction_until(end, || {
            current()?;
            business.check(bucket, target, true, &current)?;
            ensure!(
                stamp(file)? == original_file && stamp(target)? == original_target,
                "trusted config changed before original ACL preparation"
            );
            if let Some(tree) = &mut self.tree {
                tree.begin_acl(&LocalSid::from_string(&capability)?, &current)?;
            }
            for sid in &sids {
                for read in [true, false] {
                    current()?;
                    registry.assert_admitted(bucket, target)?;
                    crate::acl_write::observe(
                        self.tree.as_mut(),
                        target,
                        &current,
                        |receipt| unsafe {
                            crate::acl::policy_deny(raw, sid.as_ptr(), read, receipt, &current)
                        },
                    )?;
                }
            }
            if let Some(tree) = &mut self.tree {
                let ancestors = registry.route_ancestors(bucket, &current)?;
                tree.finish_apply(&ancestors, &current)?;
                // This preparation has no temporary ACL entries to remove.
                tree.begin_revoke(&ancestors, &current)?;
                tree.finish_revoke(&ancestors, &current)?;
            }
            ensure!(
                !changing()? && original_file.same_except_change(&stamp(file)?)
                    && original_target.same_except_change(&stamp(target)?),
                "trusted config protection was not confirmed on the original object"
            );
            current()
        })
    }

    pub fn close(&mut self, end: Instant) -> Result<()> {
        ensure!(!self.close_failed, "original trusted config first close failed");
        let result = (|| {
            if let Some(tree) = &mut self.tree {
                tree.close(&|| {
                    ensure!(Instant::now() < end, "trusted config forest retirement expired");
                    Ok(())
                })?;
            }
            self.tree = None;
            for handle in [&mut self.source, &mut self.nested_bucket, &mut self.data] {
                ensure!(Instant::now() < end, "trusted config retirement expired");
                if let Some(handle) = handle.take() {
                    crate::broker_retirement::close_handle(handle)?;
                }
            }
            if let Some(business) = &mut self.business {
                business.finish_until(end)?;
            }
            self.business = None;
            Ok(())
        })();
        self.close_failed = result.is_err();
        result
    }
}
