//! One real fresh-directory component. No helper process, account, setup or model is started.
use super::{Owner, sandbox_runtime_object_kind};
use crate::{
    acl,
    acl_sd::AclSd,
    broker_retirement::{close_handle, combined},
    checker_code_node::CodeNode,
    no_reparse_dir,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use std::{
    fs, io,
    mem::ManuallyDrop,
    os::windows::io::{AsHandle, AsRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Security::{GENERIC_MAPPING, MapGenericMask, SE_DACL_PROTECTED},
    Storage::FileSystem::{
        FILE_ALL_ACCESS, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
        FILE_READ_ATTRIBUTES, FILE_TRAVERSE, READ_CONTROL, WRITE_DAC,
    },
};

#[test]
fn sandbox_runtime_storage_only_admits_fixed_direct_children() {
    let id = "4b3d7d1c-8e37-40dc-9da8-db9b41c5cc1a";
    let root = Path::new(r"D:\fixture\sandbox\runtime");
    let owner = root.join(id);
    let execution = owner.join(id);
    for (parent, name) in [(root, id), (&owner, id), (&execution, "work")] {
        assert_eq!(
            sandbox_runtime_object_kind(parent, name),
            Some("sandbox-runtime-directory-created")
        );
    }
    assert_eq!(
        sandbox_runtime_object_kind(&execution, "facts.jsonl"),
        Some("sandbox-runtime-facts-created")
    );
    for (parent, name) in [
        (root, "facts.jsonl"),
        (&owner, "work"),
        (&execution, id),
        (&execution.join("work"), "facts.jsonl"),
        (Path::new(r"D:\fixture\other\runtime"), id),
    ] {
        assert_eq!(sandbox_runtime_object_kind(parent, name), None);
    }
}
struct Resources {
    creators: Vec<Owner>,
    nodes: Vec<CodeNode>,
    pins: Vec<OwnedHandle>,
}
impl Resources {
    fn close(&mut self, end: Instant, current: &impl Fn() -> Result<()>) -> Result<()> {
        for creator in self.creators.iter_mut().rev() {
            ensure!(
                !creator.close_failed,
                "creator first-close already unconfirmed"
            );
            if !creator.closed {
                creator.close_until(end)?;
            }
        }
        while let Some(node) = self.nodes.last_mut() {
            current()?;
            node.close()?;
            self.nodes.pop();
        }
        while !self.pins.is_empty() {
            current()?;
            close_handle(self.pins.pop().context("original parent pin missing")?)?;
        }
        Ok(())
    }
}
struct Retained(Mutex<ManuallyDrop<Resources>>);
impl std::fmt::Display for Retained {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let _ = &self.0;
        f.write_str(
            "fresh-directory component retained original resources after unknown first-close",
        )
    }
}
fn fixture() -> Result<PathBuf> {
    let root = std::env::var_os("CODANT_FRESH_PRIVATE_DIRECTORY_FIXTURE")
        .map(PathBuf::from)
        .context("new D: private-directory fixture required")?;
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.starts_with(Path::new("D:/")) && root.file_name().is_some(),
        "fixture must be on D:"
    );
    let parent = root.parent().context("fixture parent missing")?;
    ensure!(
        dunce::canonicalize(parent)? == parent,
        "fixture parent must be canonical"
    );
    fs::create_dir(&root).context("fixture must be fresh; existing objects are never adopted")?;
    Ok(root)
}
fn private_acl(sd: &AclSd, host: &[u8]) -> Result<()> {
    ensure!(
        sd.control & SE_DACL_PROTECTED != 0
            && sd.dacl_present
            && !sd.dacl_null
            && sd.owner.as_deref() == Some(host),
        "fresh directory is not host-owned and protected"
    );
    let system = LocalSid::from_string("S-1-5-18")?;
    let admins = LocalSid::from_string("S-1-5-32-544")?;
    let mut expected = vec![
        host.to_vec(),
        unsafe { crate::acl_sd::sid_bytes(system.as_ptr()) }?,
        unsafe { crate::acl_sd::sid_bytes(admins.as_ptr()) }?,
    ];
    let mapping = GENERIC_MAPPING {
        GenericRead: FILE_GENERIC_READ,
        GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE,
        GenericAll: FILE_ALL_ACCESS,
    };
    let mut actual = Vec::new();
    for ace in &sd.aces {
        ensure!(
            ace.len() >= 16 && ace[0] == 0 && ace[1] == 3,
            "fresh ACE is not explicit OICI allow"
        );
        let mut mask = u32::from_le_bytes(ace[4..8].try_into()?);
        unsafe { MapGenericMask(&mut mask, &mapping) };
        ensure!(
            mask == FILE_ALL_ACCESS,
            "fresh trusted principal lost full access"
        );
        actual.push(ace[8..].to_vec());
    }
    actual.sort();
    expected.sort();
    ensure!(actual == expected, "fresh ACL added or omitted a principal");
    Ok(())
}

#[test]
fn fresh_private_child_is_atomic_collision_safe_and_blocks_parent_inheritance() -> Result<()> {
    let root = fixture()?;
    let child = root.join("private-child");
    let end = Instant::now() + Duration::from_secs(20);
    let current = || -> Result<()> {
        ensure!(
            Instant::now() < end,
            "original private-directory component deadline expired"
        );
        Ok(())
    };
    let mut own = Resources {
        creators: Vec::new(),
        nodes: Vec::new(),
        pins: Vec::new(),
    };
    let body = (|| -> Result<()> {
        current()?;
        // Only this new fixture parent receives the later, unused-SID propagation probe.
        own.pins.push(no_reparse_dir::open_node_no_reparse(
            &root,
            READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
        )?);
        let parent_before = AclSd::read(own.pins[0].as_handle(), &current)?;
        own.creators.push(Owner::new());
        let receipt = own.creators[0].create(&root, "private-child", "fresh-FIRST", end)?;
        let creator = &mut own.creators[0];
        ensure!(
            creator.child.is_some()
                && creator.parent.is_some()
                && creator.token.is_some()
                && !creator.closed,
            "successful creator resources were not originally registered"
        );
        let host = unsafe {
            crate::token_user::get_user_sid_bytes(
                creator
                    .token
                    .as_ref()
                    .context("original creator token absent")?
                    .as_raw_handle() as _,
            )?
        };
        creator.close_until(end)?;
        ensure!(
            creator.closed
                && !creator.close_failed
                && creator.child.is_none()
                && creator.parent.is_none()
                && creator.token.is_none(),
            "creator resources not first-closed"
        );
        own.nodes.push(CodeNode::new(child.clone()));
        own.nodes[0].handle =
            Some(no_reparse_dir::open_list_directory_no_reparse(&child, 0)?.into());
        own.nodes[0].read_names(&current)?;
        own.nodes[0].snapshot(&current)?;
        let before = own.nodes[0].prepared_facts(&current)?;
        private_acl(&before.sd, &host)?;
        let version = before
            .directory
            .as_ref()
            .context("actual directory Node9 absent")?;
        ensure!(
            receipt.version == 1
                && receipt.kind == "private-directory-created"
                && receipt.request_id == "fresh-FIRST"
                && receipt.parent == root.to_str().context("fixture UTF8")?
                && receipt.name == "private-child"
                && receipt.volume == before.version.volume.to_string()
                && receipt.file_id
                    == before
                        .version
                        .id
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect::<String>()
                && receipt.dev == version.legacy_volume.to_string()
                && receipt.ino == version.legacy_index.to_string(),
            "receipt does not identify the actual created directory"
        );
        ensure!(
            AclSd::read(own.pins[0].as_handle(), &current)? == parent_before,
            "fresh creation rewrote its parent's descriptor"
        );

        own.creators.push(Owner::new());
        let duplicate = own.creators[1].create(&root, "private-child", "collision-FIRST", end);
        let cause = match duplicate {
            Err(cause) => cause,
            Ok(_) => anyhow::bail!("FILE_CREATE adopted the existing private child"),
        };
        current()?;
        ensure!(
            cause.chain().any(|error| error
                .downcast_ref::<io::Error>()
                .is_some_and(|error| error.kind() == io::ErrorKind::AlreadyExists)),
            "collision had another cause: {cause:#}"
        );
        own.creators[1].close_until(end)?;
        own.nodes[0].check(&current)?;
        ensure!(
            own.nodes[0].prepared_facts(&current)? == before
                && AclSd::read(own.pins[0].as_handle(), &current)? == parent_before,
            "collision rewrote an existing child or parent"
        );

        let actor = LocalSid::from_string(&format!(
            "S-1-5-21-{}-{}-{}-4101",
            rand::random::<u32>(),
            rand::random::<u32>(),
            rand::random::<u32>()
        ))?;
        let sid = unsafe { crate::acl_sd::sid_bytes(actor.as_ptr()) }?;
        let raw = parent_before
            .raw
            .iter()
            .flat_map(|word| word.to_le_bytes())
            .collect::<Vec<_>>();
        ensure!(
            !raw.windows(sid.len()).any(|bytes| bytes == sid) && sid != host,
            "propagation actor is not unused"
        );
        current()?;
        let handle = own.pins[0].as_raw_handle() as _;
        ensure!(
            unsafe { acl::policy_deny_changes(handle, actor.as_ptr(), true)? },
            "unused parent deny was already present"
        );
        unsafe { acl::policy_deny(handle, actor.as_ptr(), true, None, &current)? };
        current()?;
        ensure!(
            !unsafe { acl::policy_deny_changes(handle, actor.as_ptr(), true)? }
                && AclSd::read(own.pins[0].as_handle(), &current)? != parent_before,
            "the fixture parent propagation probe made no actual ACL change"
        );
        own.nodes[0].check(&current)?;
        ensure!(
            own.nodes[0].current_facts(&current)? == before
                && own.nodes[0].prepared_facts(&current)? == before,
            "parent propagation changed child SD/FullID/Node9/names or refreshed its baseline"
        );
        Ok(())
    })();
    let closed = own.close(end, &current);
    match closed {
        Ok(()) => body,
        Err(close) => combined([body, Err(close)])
            .map_err(|cause| cause.context(Retained(Mutex::new(ManuallyDrop::new(own))))),
    }
}
