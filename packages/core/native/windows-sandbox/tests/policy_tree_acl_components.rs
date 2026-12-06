//! One real role-ACL tree component; no account, token, Policy, Job, child or model.
use crate::{
    acl,
    acl_sd::{AclSd, sid_bytes},
    acl_write::WriteState,
    broker_retirement::{close_handle, combined},
    checker_code_node::NodeFacts,
    no_reparse_dir,
    original_tree::RouteAncestor,
    policy_read_tree::{PolicyReadTree, ReadRoot},
    policy_scope::ScopePins,
    policy_targets::{DATA, PROTECTED, READ},
    read_only_file::FileCapture,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use std::{
    mem::ManuallyDrop,
    os::windows::io::{AsHandle, AsRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_READ_ATTRIBUTES, FILE_TRAVERSE, READ_CONTROL, WRITE_DAC,
};

struct Owners {
    tree: PolicyReadTree,
    scope: ScopePins,
    targets: Vec<(PathBuf, OwnedHandle, u8)>,
    changed: Vec<usize>,
    account: LocalSid,
    cap: LocalSid,
    before: Vec<NodeFacts>,
    before_files: Vec<Option<FileCapture>>,
    acl_started: bool,
}
impl Owners {
    fn pin(&mut self, path: &Path, roles: u8, current: &impl Fn() -> Result<()>) -> Result<()> {
        current()?;
        let handle = no_reparse_dir::open_node_no_reparse(
            path,
            READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
        )?;
        self.targets.push((path.to_path_buf(), handle, roles));
        self.scope.capture(
            path,
            &self.targets.last().context("original target missing")?.1,
            current,
        )?;
        Ok(())
    }
    fn prepare(&mut self, end: Instant, current: &impl Fn() -> Result<()>) -> Result<()> {
        let roots = self
            .targets
            .iter()
            .filter(|(_, _, roles)| roles & READ != 0)
            .map(|(path, original, roles)| -> Result<_> {
                Ok(ReadRoot {
                    path,
                    original,
                    roles: *roles,
                    ancestors: self.scope.route_ancestors(path, current)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        self.tree.prepare(&roots, end, current)
    }
    fn allow(&mut self, index: usize, current: &impl Fn() -> Result<()>) -> Result<()> {
        let (_, handle, _) = &self.targets[index];
        self.tree.record_write(handle, current, |receipt| unsafe {
            acl::policy_allow(
                handle.as_raw_handle() as _,
                &[self.account.as_ptr()],
                false,
                receipt,
                current,
            )
        })
    }
    fn protect(&mut self, index: usize, current: &impl Fn() -> Result<()>) -> Result<WriteState> {
        current()?;
        // Register before a setter or proof can fail; cleanup uses these exact original targets.
        self.changed.push(index);
        let (_, handle, _) = &self.targets[index];
        let mut state = None;
        self.tree.record_write(handle, current, |receipt| unsafe {
            let receipt = receipt.context("original proof receipt absent")?;
            acl::policy_deny(
                handle.as_raw_handle() as _,
                self.cap.as_ptr(),
                false,
                Some(&mut *receipt),
                current,
            )?;
            state = Some(receipt.state);
            Ok(())
        })?;
        state.context("original cap helper state absent")
    }
    fn data_deny(&mut self, index: usize, current: &impl Fn() -> Result<()>) -> Result<()> {
        let (_, handle, roles) = &self.targets[index];
        ensure!(
            *roles == DATA,
            "deny target is not the exact fixture DATA parent"
        );
        for read in [true, false] {
            current()?;
            self.tree.record_write(handle, current, |receipt| unsafe {
                acl::policy_deny(
                    handle.as_raw_handle() as _,
                    self.account.as_ptr(),
                    read,
                    receipt,
                    current,
                )
            })?;
        }
        Ok(())
    }
    fn ancestors(&self, current: &impl Fn() -> Result<()>) -> Result<Vec<RouteAncestor>> {
        let mut all: Vec<RouteAncestor> = Vec::new();
        for (path, _, roles) in &self.targets {
            if roles & READ == 0 {
                continue;
            }
            for fact in self.scope.route_ancestors(path, current)? {
                current()?;
                if let Some(old) = all.iter().find(|old| old.path == fact.path) {
                    ensure!(old == &fact, "actual ancestor aliases disagree");
                } else {
                    all.push(fact);
                }
            }
        }
        Ok(all)
    }
    fn original_facts(&self, current: &impl Fn() -> Result<()>) -> Result<Vec<NodeFacts>> {
        self.tree
            .nodes
            .iter()
            .map(|node| node.prepared_facts(current))
            .collect()
    }
    fn unchanged_before(&self, current: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(
            self.original_facts(current)? == self.before && self.tree.files == self.before_files,
            "ACL proof replaced original prepared facts"
        );
        Ok(())
    }
    fn retire(&mut self, current: &impl Fn() -> Result<()>) -> Result<()> {
        let mut results = Vec::new();
        if self.acl_started {
            // A failed quiescent proof never suppresses any original cap cleanup below.
            results.push(
                self.ancestors(current)
                    .and_then(|facts| self.tree.begin_revoke(&facts, current)),
            );
        }
        for slot in (0..self.changed.len()).rev() {
            let (path, handle, _) = &self.targets[self.changed[slot]];
            results.push(self.tree.record_revoke(handle, current, |receipt| unsafe {
                acl::policy_revoke(
                    handle.as_raw_handle() as _,
                    path,
                    self.cap.as_ptr(),
                    receipt,
                    current,
                )
            }));
        }
        if self.acl_started && results.iter().all(Result::is_ok) {
            results.push((|| -> Result<()> {
                let facts = self.ancestors(current)?;
                self.tree.finish_revoke(&facts, current)?;
                self.unchanged_before(current)?;
                let cap = unsafe { sid_bytes(self.cap.as_ptr()) }?;
                let account = unsafe { sid_bytes(self.account.as_ptr()) }?;
                for node in &mut self.tree.nodes {
                    let actual = node.current_facts(current)?;
                    crate::acl_transition::no_cap(&actual.sd.aces, &cap)?;
                    ensure!(
                        has_actor(&actual.sd, &account),
                        "closed discarded proved account ACLs"
                    );
                }
                Ok(())
            })());
        }
        // Metadata errors do not prevent actual reader/pin first-close. Unknown handles stay owned.
        results.push((|| -> Result<()> {
            self.tree.close(current)?;
            self.scope.close(current)?;
            while !self.targets.is_empty() {
                current()?;
                let (_, handle, _) = self.targets.pop().context("original target missing")?;
                close_handle(handle)?;
            }
            Ok(())
        })());
        if results.iter().all(Result::is_ok) {
            ensure!(
                self.tree.is_closed(),
                "original tree metadata or resources not closed"
            );
        }
        combined(results)
    }
}
struct Retained {
    _original: Mutex<ManuallyDrop<Owners>>,
}
impl std::fmt::Display for Retained {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(
            "role-ACL component retained its original resources after unconfirmed retirement",
        )
    }
}
fn fixture() -> Result<PathBuf> {
    let root = std::env::var_os("CODANT_TREE_ACL_FIXTURE")
        .map(PathBuf::from)
        .context("outer-prepared role-ACL fixture required")?;
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.starts_with(Path::new("D:/")) && root.file_name().is_some(),
        "fixture must be on D:"
    );
    ensure!(
        dunce::canonicalize(&root)? == root,
        "fixture must be canonical"
    );
    Ok(root)
}
fn excludes_actor(sd: &AclSd, actor: &[u8]) -> Result<()> {
    // A conservative raw match also rejects opaque ACEs rather than misclassifying an existing actor.
    let raw = sd
        .raw
        .iter()
        .flat_map(|word| word.to_le_bytes())
        .collect::<Vec<_>>();
    ensure!(
        !raw.windows(actor.len()).any(|bytes| bytes == actor),
        "random fixture actor already present"
    );
    Ok(())
}
fn has_actor(sd: &AclSd, actor: &[u8]) -> bool {
    sd.aces.iter().any(|ace| ace.get(8..) == Some(actor))
}
fn inherited_actor(sd: &AclSd, actor: &[u8]) -> bool {
    sd.aces
        .iter()
        .any(|ace| ace.get(8..) == Some(actor) && ace[1] & 0x10 != 0)
}

#[test]
fn original_role_acl_tree_proves_inheritance_noop_and_cap_retirement() -> Result<()> {
    let root = fixture()?;
    let input = root.join("input");
    let workspace = input.join("workspace");
    let resources = input.join("resources");
    let invocation = input.join("invocation.json");
    let domain = format!(
        "S-1-5-21-{}-{}-{}",
        rand::random::<u32>(),
        rand::random::<u32>(),
        rand::random::<u32>()
    );
    let end = Instant::now() + Duration::from_secs(20);
    let current = || -> Result<()> {
        ensure!(
            Instant::now() < end,
            "original role-ACL preparation deadline expired"
        );
        Ok(())
    };
    let mut own = Owners {
        tree: PolicyReadTree::new(),
        scope: ScopePins::new(),
        targets: Vec::new(),
        changed: Vec::new(),
        account: LocalSid::from_string(&format!("{domain}-4101"))?,
        cap: LocalSid::from_string(&format!("{domain}-4201"))?,
        before: Vec::new(),
        before_files: Vec::new(),
        acl_started: false,
    };
    let body = (|| -> Result<()> {
        // Only input itself is a DATA mutator; no ancestor outside this fresh fixture receives ACL writes.
        for (path, roles) in [
            (&input, DATA),
            (&workspace, READ),
            (&resources, READ | PROTECTED),
            (&resources.join("nested"), READ | PROTECTED),
            (&invocation, READ | PROTECTED),
        ] {
            own.pin(path, roles, &current)?;
        }
        let account = unsafe { sid_bytes(own.account.as_ptr()) }?;
        let cap = unsafe { sid_bytes(own.cap.as_ptr()) }?;
        ensure!(account != cap, "fixture actors must differ");
        for (_, handle, _) in &own.targets {
            let sd = AclSd::read(handle.as_handle(), &current)?;
            excludes_actor(&sd, &account)?;
            excludes_actor(&sd, &cap)?;
        }
        own.prepare(end, &current)?;
        own.before = own.original_facts(&current)?;
        own.before_files = own.tree.files.clone();
        for fact in own.ancestors(&current)? {
            let sd = crate::acl_inherit::saved(&fact.sd, &current)?;
            excludes_actor(&sd, &account)?;
            excludes_actor(&sd, &cap)?;
        }
        own.tree.begin_acl(&own.cap, &current)?;
        own.acl_started = true;
        for index in 1..own.targets.len() {
            own.allow(index, &current)?;
        }
        ensure!(
            own.protect(2, &current)? == WriteState::Committed,
            "parent cap was not an actual direct write"
        );
        ensure!(
            own.protect(3, &current)? == WriteState::Noop,
            "inherited cap helper was not a no-op"
        );
        ensure!(
            own.protect(4, &current)? == WriteState::Committed,
            "file cap was not an actual direct write"
        );
        own.data_deny(0, &current)?;
        let ancestors = own.ancestors(&current)?;
        own.tree.finish_apply(&ancestors, &current)?;
        own.unchanged_before(&current)?;

        let mut applied = Vec::new();
        for node in &mut own.tree.nodes {
            applied.push(node.current_facts(&current)?);
        }
        let index = |path: &Path| {
            own.tree
                .nodes
                .iter()
                .position(|node| node.path == path)
                .context("required actual role-ACL node missing")
        };
        let wi = index(&workspace)?;
        let ri = index(&resources)?;
        let ni = index(&resources.join("nested"))?;
        let fi = index(&resources.join("nested/d.txt"))?;
        let ji = index(&workspace.join("cross-junction"))?;
        excludes_actor(&applied[wi].sd, &cap)?;
        ensure!(
            has_actor(&applied[ri].sd, &cap)
                && !inherited_actor(&applied[ri].sd, &cap)
                && inherited_actor(&applied[ni].sd, &cap)
                && inherited_actor(&applied[fi].sd, &cap),
            "direct and physically inherited cap facts differ"
        );
        ensure!(
            applied[ji].link.is_some() && inherited_actor(&applied[ji].sd, &account),
            "DATA propagation omitted the original junction object"
        );

        // These are pure RAM corruptions passed to the actual validator; no changed buffer reaches Win32.
        let expected = &applied[fi];
        super::validate_node(&own.before[fi], expected, &expected.sd, true)?;
        let mut wrong = expected.clone();
        wrong.version.size += 1;
        ensure!(
            super::validate_node(&own.before[fi], &wrong, &expected.sd, true).is_err(),
            "non-ctime metadata was accepted"
        );
        let mut wrong = expected.clone();
        let byte = wrong
            .sd
            .aces
            .first_mut()
            .and_then(|ace| ace.get_mut(4))
            .context("fixture ACE absent")?;
        *byte ^= 1;
        ensure!(
            super::validate_node(&own.before[fi], &wrong, &expected.sd, true).is_err(),
            "unauthenticated logical ACE was accepted"
        );
        let mut wrong = expected.clone();
        wrong
            .file
            .as_mut()
            .context("actual regular fact missing")?
            .change_time += 1;
        ensure!(
            super::validate_node(expected, &wrong, &expected.sd, false).is_err(),
            "no-op accepted a regular ctime change"
        );
        current()?;
        Ok(())
    })();
    let close_end = Instant::now() + Duration::from_secs(10);
    let closing = || -> Result<()> {
        ensure!(
            Instant::now() < close_end,
            "original role-ACL retirement deadline expired"
        );
        Ok(())
    };
    let closed = own.retire(&closing);
    match closed {
        Ok(()) => body,
        Err(close) => combined([body, Err(close)]).map_err(|cause| {
            cause.context(Retained {
                _original: Mutex::new(ManuallyDrop::new(own)),
            })
        }),
    }
}
