//! Safe OS component groups. No installation, account, helper or target is started.
use crate::{
    acl,
    acl_transition::{AccountDelta, AclSnapshot},
    broker_retirement::{close_file, close_handle, combined},
    checker_code::{CodeOwner, CodePreparation},
    checker_code_access,
    checker_code_lock::CodeLock,
    checker_code_tree::CodeTree,
    no_reparse_dir, security,
    token::{self, LocalSid},
};
use anyhow::{Context, Error, Result, ensure};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    fs::{self, OpenOptions},
    io::Write,
    mem::ManuallyDrop,
    os::windows::io::{AsHandle, AsRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Security::{
        Authorization::SE_FILE_OBJECT, GetSecurityDescriptorControl, GetSecurityDescriptorLength,
        SE_DACL_PROTECTED,
    },
    Storage::FileSystem::{
        DELETE, FILE_DELETE_CHILD, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES,
        FILE_READ_DATA, FILE_WRITE_ATTRIBUTES, READ_CONTROL, WRITE_DAC,
    },
};

struct Owners {
    root: PathBuf,
    code_owners: Vec<CodeOwner>,
    trees: Vec<CodeTree>,
    locks: Vec<Option<CodeLock>>,
    handles: Vec<OwnedHandle>,
}
impl Owners {
    fn close(&mut self) -> Result<()> {
        let end = Instant::now() + Duration::from_secs(10);
        while let Some(owner) = self.code_owners.last_mut() {
            owner.close_until(end)?;
            self.code_owners.pop();
        }
        while let Some(tree) = self.trees.last_mut() {
            tree.close()?;
            self.trees.pop();
        }
        while let Some(lock) = self.locks.last_mut() {
            if let Some(lock) = lock {
                lock.close()?;
            }
            self.locks.pop();
        }
        while let Some(handle) = self.handles.pop() {
            close_handle(handle)?;
        }
        Ok(())
    }
}
// A real cleanup failure remains a failed test with its whole original owner retained;
// no second CloseHandle is attempted and no resource-closed claim is made.
struct Unconfirmed {
    cause: Error,
    original: ManuallyDrop<Owners>,
}
impl std::fmt::Debug for Unconfirmed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Unconfirmed")
            .field("fixture", &self.original.root)
            .field("cause", &self.cause)
            .finish()
    }
}
impl std::fmt::Display for Unconfirmed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "fixture resources unconfirmed: {}", self.cause)
    }
}
impl std::error::Error for Unconfirmed {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.cause.as_ref())
    }
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let written = file
        .write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(Error::from);
    combined([written, close_file(file)])
}
fn fixture() -> Result<PathBuf> {
    let root = PathBuf::from(
        std::env::var_os("CODANT_CHECKER_CODE_FIXTURE")
            .context("CODANT_CHECKER_CODE_FIXTURE must name one fresh D: fixture")?,
    );
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.starts_with(Path::new("D:/")) && root.file_name().is_some(),
        "component fixture must be a dedicated D: directory"
    );
    let parent = root.parent().context("fixture parent missing")?;
    ensure!(
        dunce::canonicalize(parent)? == parent,
        "fixture parent is not canonical"
    );
    fs::create_dir(&root).context("fixture must be fresh; existing evidence is never removed")?;
    Ok(root)
}
fn manifest(root: &Path) -> Result<String> {
    // These are inert fixture bytes, not executable Node/npm/adapters or a real build.
    let paths = [
        "package.json",
        "dist/platform.js",
        "dist/ant/bootstrap.mjs",
        "runtime/node.exe",
        "runtime/node_modules/npm/bin/npm-cli.js",
        "runtime/node_modules/npm/package.json",
        "node_modules/typescript/lib/typescript.js",
        "node_modules/typescript/package.json",
        "node_modules/eslint/lib/api.js",
        "node_modules/eslint/package.json",
        "node_modules/vitest/dist/index.js",
        "node_modules/vitest/package.json",
    ];
    let mut files = Vec::new();
    for (index, relative) in paths.into_iter().enumerate() {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().context("fixture file parent missing")?)?;
        let bytes = format!("inert fixed-code fixture {index}: {relative}\n").into_bytes();
        write_new(&path, &bytes)?;
        files.push(json!({"path":relative,"bytes":bytes.len(),"sha256":format!("{:x}",Sha256::digest(&bytes)),"mode":0o100644}));
    }
    let value = json!({"schemaVersion":1,"source":"codant-checker-runtime","packageVersion":"1.0.0","platform":"win32",
        "arch":if cfg!(target_arch="x86_64"){"x64"}else{"arm64"},"nodeVersion":"v24.18.0","npmVersion":"11.16.0",
        "packageManager":"pnpm@10.34.5","lockfileSHA256":"1".repeat(64),"libraries":{
            "typescript":{"entry":"node_modules/typescript/lib/typescript.js","package":"node_modules/typescript/package.json"},
            "eslint":{"entry":"node_modules/eslint/lib/api.js","package":"node_modules/eslint/package.json"},
            "vitest":{"entry":"node_modules/vitest/dist/index.js","package":"node_modules/vitest/package.json"}},"files":files,"links":[]});
    let bytes = serde_json::to_vec(&value)?;
    write_new(&root.join("manifest.json"), &bytes)?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn sd(value: &str) -> Result<Vec<u32>> {
    let original = security::descriptor(value)?;
    let length = unsafe { GetSecurityDescriptorLength(original.0) } as usize;
    ensure!(
        (20..=65536).contains(&length),
        "invalid RAM proof descriptor extent"
    );
    let mut words = vec![0u32; length.div_ceil(4)];
    unsafe {
        std::ptr::copy_nonoverlapping(original.0.cast::<u8>(), words.as_mut_ptr().cast(), length);
    }
    Ok(words)
}
#[derive(Debug)]
struct BusyObserved;
impl std::fmt::Display for BusyObserved {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "original shared lease rejected competing exclusive")
    }
}
impl std::error::Error for BusyObserved {}
fn blocked(lock: &mut CodeLock, end: Instant) -> Result<()> {
    let calls = Cell::new(0);
    let result = lock.exclusive(end, &|| {
        let count = calls.get() + 1;
        calls.set(count);
        if count > 1 {
            return Err(Error::new(BusyObserved));
        }
        Ok(())
    });
    let cause = match result {
        Ok(()) => anyhow::bail!("competing exclusive passed original shared holders"),
        Err(cause) => cause,
    };
    ensure!(
        calls.get() == 2 && cause.downcast_ref::<BusyObserved>().is_some(),
        "exclusive failed for another reason: {cause}"
    );
    Ok(())
}
fn cap_aces(snapshot: &AclSnapshot, sid: &[u8]) -> Vec<Vec<u8>> {
    snapshot
        .aces
        .iter()
        .filter(|ace| ace.len() >= 8 && matches!(ace[0], 0 | 1) && ace[8..] == *sid)
        .cloned()
        .collect()
}

#[test]
fn fixed_code_tree_leases_token_and_handle_acl() -> Result<()> {
    let root = fixture()?;
    let mut owners = Owners {
        root: root.clone(),
        code_owners: Vec::new(),
        trees: Vec::new(),
        locks: Vec::new(),
        handles: Vec::new(),
    };
    let body = (|| -> Result<()> {
        let end = Instant::now() + Duration::from_secs(20);
        let current = || {
            ensure!(Instant::now() < end, "component preparation budget expired");
            Ok(())
        };
        let host = security::current_user()?;
        owners.handles.push(security::pin(&root, true)?);
        security::verify_owner(&root, &host)?;
        security::protect(
            owners.handles[0].as_raw_handle() as _,
            SE_FILE_OBJECT,
            &host,
            "",
            true,
        )?;
        let code = root.join("checker-runtime");
        fs::create_dir(&code)?;
        let manifest_sha = manifest(&code)?;
        let policy_path = root.join("policy.txt");
        write_new(&policy_path, b"original ACL fixture\n")?;
        let write_path = root.join("write-policy.txt");
        write_new(&write_path, b"original write-cap fixture\n")?;
        for path in [&policy_path, &write_path] {
            owners.handles.push(no_reparse_dir::open_node_no_reparse(
                path,
                READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | FILE_READ_DATA,
            )?);
        }
        let control = root.join("code.lease");
        for _ in 0..3 {
            owners.locks.push(None);
            CodeLock::register_path(
                owners
                    .locks
                    .last_mut()
                    .context("original lock slot missing")?,
                &control,
                &host,
            )?;
        }
        owners.locks[0]
            .as_mut()
            .context("first lease missing")?
            .shared(end, &current)?;
        owners.locks[1]
            .as_mut()
            .context("second lease missing")?
            .shared(end, &current)?;
        blocked(
            owners.locks[2].as_mut().context("third lease missing")?,
            end,
        )?;
        owners.locks[0]
            .as_mut()
            .context("first lease missing")?
            .release_shared()?;
        blocked(
            owners.locks[2].as_mut().context("third lease missing")?,
            end,
        )?;
        owners.locks[1]
            .as_mut()
            .context("second lease missing")?
            .release_shared()?;
        owners.locks[2]
            .as_mut()
            .context("third lease missing")?
            .exclusive(end, &current)?;
        ensure!(
            owners.locks[2]
                .as_ref()
                .context("exclusive lease missing")?
                .is_exclusive(),
            "exclusive not held after original shared releases"
        );
        owners.locks[2]
            .as_mut()
            .context("exclusive lease missing")?
            .downgrade()?;
        owners.locks[0]
            .as_mut()
            .context("first lease missing")?
            .shared(end, &current)?;
        let rename = fs::rename(&control, root.join("unexpected-control-replacement"));
        ensure!(
            rename.is_err(),
            "original code lease file was replaceable while pinned"
        );

        let account_text = crate::policy::Policy::capture()?.capability;
        let cap_text = crate::policy::Policy::capture()?.capability;
        ensure!(
            account_text != cap_text,
            "fixture capability identities collided"
        );
        let account = LocalSid::from_string(&account_text)?;
        let cap = LocalSid::from_string(&cap_text)?;
        let accounts = [account];
        owners.trees.push(CodeTree::new(code.clone()));
        let tree = &mut owners.trees[0];
        tree.pin_root()?;
        tree.load(&manifest_sha, end, &current)?;
        ensure!(
            tree.nodes
                .iter()
                .filter(|node| node.sha256.is_some())
                .count()
                == 13,
            "complete manifest fixture not captured"
        );
        ensure!(
            !tree.ready(&host, &accounts, &current)?,
            "fresh fixture unexpectedly has unused-account RX plus full protection"
        );
        let before: Vec<_> = tree
            .nodes
            .iter()
            .map(|node| (node.version.clone(), node.sha256))
            .collect();
        tree.prepare(&host, &accounts, &current)?;
        ensure!(
            tree.ready(&host, &accounts, &current)?,
            "prepared code tree not ready"
        );
        for (node, (original, sha)) in tree.nodes.iter().zip(before) {
            ensure!(
                original
                    .context("original version missing")?
                    .same_except_change(node.version.as_ref().context("prepared version missing")?)
                    && node.sha256 == sha,
                "code preparation changed original non-ACL facts"
            );
            let (mut flags, mut revision) = (0, 0);
            ensure!(
                unsafe {
                    GetSecurityDescriptorControl(node.sd.as_ptr() as _, &mut flags, &mut revision)
                } != 0
                    && flags & SE_DACL_PROTECTED != 0,
                "a code object remains inheritance-mutable"
            );
        }
        let seal = tree.seal(&current)?;
        owners.trees.push(CodeTree::new(code.clone()));
        owners.trees[1].pin_root()?;
        owners.trees[1].load(&manifest_sha, end, &current)?;
        ensure!(
            owners.trees[1].seal(&current)? == seal,
            "same complete physical generation produced another seal"
        );
        owners.trees.push(CodeTree::new(code));
        owners.trees[2].pin_root()?;
        let mismatch = match owners.trees[2].load(&"0".repeat(64), end, &current) {
            Ok(()) => anyhow::bail!("wrong build manifest digest was accepted"),
            Err(cause) => cause,
        };
        ensure!(
            mismatch
                .to_string()
                .contains("manifest source/identity mismatch"),
            "manifest rejection was not original source check: {mismatch}"
        );

        // Real original restricted token; only these SD variants are RAM substitutes.
        owners.handles.push(security::owned_handle(unsafe {
            token::get_current_token_for_restriction(false)?
        })?);
        let base = owners
            .handles
            .last()
            .context("original base token missing")?
            .as_raw_handle() as _;
        owners.handles.push(security::owned_handle(unsafe {
            token::create_execution_token(base, &[cap.as_ptr()], cap.as_ptr())?
        })?);
        let restricted = owners
            .handles
            .last()
            .context("original restricted token missing")?
            .as_raw_handle() as _;
        owners
            .handles
            .push(checker_code_access::impersonation(restricted)?);
        let proof = owners
            .handles
            .last()
            .context("original proof token missing")?;
        let rx = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
        checker_code_access::readonly(
            proof,
            &sd(&format!("O:SYG:SYD:P(A;;0x{rx:08x};;;{host})"))?,
            checker_code_access::ReadAccess::ReadExecute,
        )?;
        for forbidden in [FILE_WRITE_ATTRIBUTES, FILE_DELETE_CHILD, DELETE, WRITE_DAC] {
            let descriptor = sd(&format!(
                "O:SYG:SYD:P(A;;0x{:08x};;;{host})",
                rx | forbidden
            ))?;
            ensure!(
                checker_code_access::maximum(proof, &descriptor)? & forbidden != 0,
                "RAM forbidden right was not actually granted"
            );
            ensure!(
                checker_code_access::readonly(proof, &descriptor, checker_code_access::ReadAccess::ReadExecute).is_err(),
                "actual MAX_ALLOWED write right was accepted"
            );
        }
        ensure!(
            checker_code_access::readonly(
                proof,
                &sd(&format!("O:SYG:SYD:P(A;;GR;;;{host})"))?,
                checker_code_access::ReadAccess::ReadExecute
            )
            .is_err(),
            "read without execute accepted as RX"
        );

        let handle = &owners.handles[1];
        let before = AclSnapshot::read(handle.as_handle(), &current)?;
        unsafe {
            acl::policy_allow(
                handle.as_raw_handle() as _,
                &[accounts[0].as_ptr()],
                false,
                None,
                &|| Ok(()),
            )?;
            acl::policy_deny(
                handle.as_raw_handle() as _,
                cap.as_ptr(),
                false,
                None,
                &|| Ok(()),
            )?;
        }
        let applied = AclSnapshot::read(handle.as_handle(), &current)?;
        before.validate_apply(
            &applied,
            &accounts[0],
            &cap,
            AccountDelta {
                read_execute: true,
                ..AccountDelta::default()
            },
        )?;
        let rename = fs::rename(&policy_path, root.join("unexpected-policy-replacement"));
        ensure!(
            rename.is_err(),
            "original ACL target path could be redirected while pinned"
        );
        unsafe {
            acl::policy_revoke(
                handle.as_raw_handle() as _,
                &policy_path,
                cap.as_ptr(),
                None,
                &|| Ok(()),
            )?;
        }
        applied.validate_revoke(&AclSnapshot::read(handle.as_handle(), &current)?, &cap)?;
        let handle = &owners.handles[2];
        unsafe {
            acl::policy_allow(
                handle.as_raw_handle() as _,
                &[cap.as_ptr()],
                true,
                None,
                &|| Ok(()),
            )?;
            acl::policy_deny(
                handle.as_raw_handle() as _,
                cap.as_ptr(),
                false,
                None,
                &|| Ok(()),
            )?;
        }
        let applied = AclSnapshot::read(handle.as_handle(), &current)?;
        let cap_bytes = crate::winutil::sid_bytes_from_string(&cap_text)?;
        let original_cap = cap_aces(&applied, &cap_bytes);
        ensure!(
            original_cap.iter().any(|ace| ace[0] == 0)
                && original_cap.iter().any(|ace| ace[0] == 1),
            "fixture did not create both original cap allow and deny"
        );
        unsafe {
            acl::policy_revoke(
                handle.as_raw_handle() as _,
                &write_path,
                cap.as_ptr(),
                None,
                &|| Ok(()),
            )?;
        }
        let closed = AclSnapshot::read(handle.as_handle(), &current)?;
        closed.ensure_cap_absent(&cap)?;
        let mut expected = applied.clone();
        expected.aces.retain(|ace| !original_cap.contains(ace));
        let mut actual = closed.clone();
        actual.version.change_time = expected.version.change_time;
        ensure!(
            actual == expected,
            "write-cap revoke changed a non-cap ACE, original header or non-ctime fact"
        );
        ensure!(
            cap_aces(&closed, &cap_bytes).is_empty(),
            "explicit cap ACE remains after original revoke"
        );
        // No link creation is attempted: link privilege/real-link coverage remains unverified.
        Ok(())
    })();
    match owners.close() {
        Ok(()) => body,
        Err(cleanup) => Err(Error::new(Unconfirmed {
            cause: combined([body, Err(cleanup)]).expect_err("fixture cleanup failed"),
            original: ManuallyDrop::new(owners),
        })),
    }
}

#[test]
fn new_root_code_owner_retains_original_generation() -> Result<()> {
    // Real small CodeOwner acquisition only: no helper/target, token proof or setup.
    // The normal discovery record and its inert fixture are both retained, never deleted.
    let root = PathBuf::from(
        std::env::var_os("CODANT_CHECKER_CODE_FIXTURE")
            .context("CODANT_CHECKER_CODE_FIXTURE must name one fresh private fixture")?,
    );
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                name.starts_with("checker-first-use-FIRST-")
                    && name.len() > "checker-first-use-FIRST-".len()
                    && name.len() <= 96
            }),
        "first-use fixture must have its own explicit fresh name"
    );
    let installation_root = PathBuf::from(
        std::env::var_os("CODANT_CHECKER_CODE_INSTALLATION")
            .context("CODANT_CHECKER_CODE_INSTALLATION must name the authorized installation")?,
    );
    no_reparse_dir::validate_local_directory_path(&installation_root)?;
    ensure!(
        dunce::canonicalize(&installation_root)? == installation_root
            && !root.starts_with(&installation_root)
            && !installation_root.starts_with(&root),
        "first-use fixture must be separate from original installation data"
    );
    // Only the product loader reads the protected installation. No password is decrypted,
    // no credential is printed or copied, and no account/group/network setup is called.
    let installation = crate::identity::load(&installation_root)?;
    let host = &installation.user_sid;
    let mut owners = Owners {
        root: root.clone(),
        code_owners: Vec::new(),
        trees: Vec::new(),
        locks: Vec::new(),
        handles: Vec::new(),
    };
    let body = (|| -> Result<()> {
        let parent = root.parent().context("fixture parent missing")?;
        ensure!(
            dunce::canonicalize(parent)? == parent,
            "fixture parent is not canonical"
        );
        owners.handles.push(security::pin(parent, false)?);
        security::helper_access(owners.handles[0].as_raw_handle() as _, host, &[])?;
        match fs::symlink_metadata(&root) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
            Ok(_) => anyhow::bail!("first-use fixture already exists; original evidence retained"),
        }
        fs::create_dir(&root)?;
        owners.handles.push(security::pin(&root, true)?);
        ensure!(
            dunce::canonicalize(&root)? == root,
            "fixture is not its original direct directory"
        );
        security::verify_owner(&root, host)?;
        security::protect(
            owners.handles[1].as_raw_handle() as _,
            SE_FILE_OBJECT,
            host,
            "",
            true,
        )?;
        let executable = root.join("inert-host.exe");
        write_new(&executable, b"inert host fixture; never executed\n")?;
        let code = root.join("checker-runtime");
        fs::create_dir(&code)?;
        owners.handles.push(security::pin(&code, false)?);
        let physical = crate::checker_code_node::stamp(&owners.handles[2])?;
        let end = Instant::now() + Duration::from_secs(20);
        let current = || {
            ensure!(Instant::now() < end, "first-use acquisition budget expired");
            Ok(())
        };

        // With no manifest present, an unregistered read-only acquisition must reject
        // registration before attempting a complete tree capture or issuing a domain.
        owners.code_owners.push(CodeOwner::new());
        let denied = owners
            .code_owners
            .last_mut()
            .expect("registered rejected owner");
        let rejection = match denied.acquire(
            &executable,
            &"0".repeat(64),
            &installation,
            CodePreparation::AlreadyRegistered,
            end,
            &current,
        ) {
            Ok(()) => anyhow::bail!("an unregistered root must require preparation"),
            Err(cause) => cause,
        };
        ensure!(
            rejection.to_string() == "code generation is not prepared for original installation"
                && denied.domain.is_none()
                && denied.tree.as_ref().is_some_and(|tree| tree.nodes.len() == 1),
            "unregistered root reached capture or issued a domain"
        );
        denied.close_until(Instant::now() + Duration::from_secs(10))?;
        owners.code_owners.pop();

        let manifest_sha = manifest(&code)?;
        owners.code_owners.push(CodeOwner::new());
        let prepared = owners
            .code_owners
            .last_mut()
            .expect("registered preparing owner");
        prepared.acquire(
            &executable,
            &manifest_sha,
            &installation,
            CodePreparation::Prepare { config_source: None },
            end,
            &current,
        )?;
        let domain = prepared
            .domain
            .clone()
            .context("new root domain not captured")?;
        domain.validate()?;
        let original = prepared.tree.as_ref().context("new root tree not held")?;
        let original_handle = original.nodes[0].handle()?.as_raw_handle();
        let captured = crate::checker_code_node::stamp(original.nodes[0].handle()?)?;
        ensure!(
            captured.volume == physical.volume
                && captured.id == physical.id
                && domain.root_volume == physical.volume.to_string()
                && domain.root_file_id
                    == physical
                        .id
                        .iter()
                        .map(|v| format!("{v:02x}"))
                        .collect::<String>()
                && domain.manifest_sha256 == manifest_sha,
            "new registration changed the original full root identity or manifest"
        );
        let accounts = [
            &installation.offline.sid,
            &installation.proxy.sid,
            &installation.online.sid,
        ]
        .into_iter()
        .map(|sid| LocalSid::from_string(sid))
        .collect::<Result<Vec<_>>>()?;
        ensure!(
            original.ready(host, &accounts, &current)?,
            "new root actual RX/protection is not ready"
        );

        // The second real owner consumes the registered generation without preparation.
        owners.code_owners.push(CodeOwner::new());
        let second = owners
            .code_owners
            .last_mut()
            .expect("registered shared owner");
        second.acquire(
            &executable,
            &manifest_sha,
            &installation,
            CodePreparation::AlreadyRegistered,
            end,
            &current,
        )?;
        second.verify_domain(&domain)?;
        owners.locks.push(None);
        CodeLock::register(
            owners.locks.last_mut().expect("registered competing lock"),
            &code,
            physical.volume,
            &physical.id,
            host,
        )?;
        blocked(
            owners
                .locks
                .last_mut()
                .and_then(Option::as_mut)
                .context("competing code lock missing")?,
            end,
        )?;
        let original = &mut owners.code_owners[0];
        original.check(&current)?;
        ensure!(
            original.tree.as_ref().context("original tree released")?.nodes[0]
                .handle()?
                .as_raw_handle()
                == original_handle,
            "original root handle was reopened after acquisition"
        );
        Ok(())
    })();
    match owners.close() {
        Ok(()) => body,
        Err(cleanup) => Err(Error::new(Unconfirmed {
            cause: combined([body, Err(cleanup)]).expect_err("first-use cleanup failed"),
            original: ManuallyDrop::new(owners),
        })),
    }
}
