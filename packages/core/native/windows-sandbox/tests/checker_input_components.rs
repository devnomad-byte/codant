//! One real fresh-input primitive; no account, helper process, setup, Job or model is started.
use super::InputOwner;
use crate::{
    acl_sd::AclSd,
    broker_retirement::{close_file, close_handle, combined},
    checker_code_node::{CodeNode, stamp},
    fresh_private_directory::Owner as PrivateDirectoryOwner,
    no_reparse_dir, security,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    mem::ManuallyDrop,
    os::windows::io::{AsHandle, AsRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Security::SE_DACL_PROTECTED,
    Storage::FileSystem::{
        FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_TRAVERSE, READ_CONTROL,
    },
};

struct Resources {
    creation: Option<PrivateDirectoryOwner>,
    creation_close_started: bool,
    inputs: Vec<InputOwner>,
    nodes: Vec<CodeNode>,
    pins: Vec<OwnedHandle>,
    writers: Vec<File>,
    writer_failed: bool,
}
impl Resources {
    fn close_creation(&mut self, end: Instant) -> Result<()> {
        if self.creation.is_none() {
            return Ok(());
        }
        ensure!(
            !self.creation_close_started,
            "fixture creator first close already unconfirmed"
        );
        self.creation_close_started = true;
        self.creation
            .as_mut()
            .context("original fixture creator absent")?
            .close_until(end)?;
        self.creation = None;
        Ok(())
    }
    fn close_writer(&mut self, current: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(
            !self.writer_failed,
            "original writer first close unconfirmed"
        );
        current()?;
        let closed = close_file(self.writers.pop().context("original writer absent")?);
        self.writer_failed = closed.is_err();
        closed
    }
    fn close(&mut self, end: Instant, current: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(
            !self.writer_failed,
            "original writer first close unconfirmed"
        );
        while !self.writers.is_empty() {
            self.close_writer(current)?;
        }
        self.close_creation(end)?;
        for input in self.inputs.iter_mut().rev() {
            if !input.is_closed() {
                ensure!(!input.close_started, "input retirement already unconfirmed");
                input.close_until(end)?;
            }
        }
        while let Some(node) = self.nodes.last_mut() {
            current()?;
            node.close()?;
            self.nodes.pop();
        }
        while !self.pins.is_empty() {
            current()?;
            close_handle(self.pins.pop().context("original fixture pin absent")?)?;
        }
        Ok(())
    }
}
struct Retained {
    _original: Mutex<ManuallyDrop<Resources>>,
}
impl std::fmt::Display for Retained {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(
            "fresh input original owner retained after unconfirmed retirement or first close",
        )
    }
}
fn fixture() -> Result<PathBuf> {
    let root = std::env::var_os("CODANT_CHECKER_INPUT_FIXTURE")
        .map(PathBuf::from)
        .context("new D: checker-input fixture required")?;
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(root.starts_with(Path::new("D:/")), "fixture must be on D:");
    let parent = root.parent().context("fixture parent absent")?;
    ensure!(
        dunce::canonicalize(parent)? == parent,
        "fixture parent is not canonical"
    );
    match fs::symlink_metadata(&root) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("inspect fresh fixture target"),
        Ok(_) => anyhow::bail!("fixture must be fresh; no existing directory is adopted"),
    }
    Ok(root)
}
fn rx(sd: &AclSd, selected: &[u8], inherited: bool) -> Result<()> {
    let mut count = 0;
    for ace in &sd.aces {
        if ace.get(8..) != Some(selected) {
            continue;
        }
        ensure!(
            ace.len() >= 16 && ace[0] == 0 && (ace[1] & 0x10 != 0) == inherited,
            "selected RX has another type or inheritance source"
        );
        ensure!(
            u32::from_le_bytes(ace[4..8].try_into()?) == (FILE_GENERIC_READ | FILE_GENERIC_EXECUTE),
            "selected identity has non-RX access"
        );
        count += 1;
    }
    ensure!(count == 1, "selected RX is absent or duplicated");
    Ok(())
}

#[test]
fn fresh_input_rx_inherits_and_retires_all_original_descendants() -> Result<()> {
    let root = fixture()?;
    let parent = root.join("parent");
    let mirror = parent.join("mirror");
    let nested = mirror.join("nested");
    let file_path = nested.join("file.txt");
    let end = Instant::now() + Duration::from_secs(20);
    let current = || -> Result<()> {
        ensure!(
            Instant::now() < end,
            "original checker-input component deadline expired"
        );
        Ok(())
    };
    let mut own = Resources {
        creation: None,
        creation_close_started: false,
        inputs: Vec::new(),
        nodes: Vec::new(),
        pins: Vec::new(),
        writers: Vec::new(),
        writer_failed: false,
    };
    let body = (|| -> Result<()> {
        current()?;
        own.pins.push(security::owned_handle(unsafe {
            crate::token::get_current_token_for_restriction(false)?
        })?);
        let host_bytes =
            unsafe { crate::token_user::get_user_sid_bytes(own.pins[0].as_raw_handle() as _)? };
        let host =
            crate::winutil::string_from_sid_bytes(&host_bytes).map_err(anyhow::Error::msg)?;
        // The actual atomic creator only creates this new root; its parent ACL is never edited.
        own.creation = Some(PrivateDirectoryOwner::new());
        own.creation
            .as_mut()
            .context("registered fixture creator absent")?
            .create(
                root.parent().context("fixture parent absent")?,
                root.file_name()
                    .and_then(|name| name.to_str())
                    .context("fixture basename is not UTF-8")?,
                "checker-input-component-R1",
                end,
            )?;
        own.close_creation(end)?;
        own.pins.push(security::pin(&root, false)?);
        current()?;
        fs::create_dir(&parent)?;
        own.pins.push(no_reparse_dir::open_node_no_reparse(
            &parent,
            READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
        )?);
        let parent_before = AclSd::read(own.pins[2].as_handle(), &current)?;
        let parent_id = stamp(&own.pins[2])?;
        ensure!(
            parent_before.control & SE_DACL_PROTECTED == 0,
            "parent must use inherited privacy"
        );
        let selected = LocalSid::from_string(&format!(
            "S-1-5-21-{}-{}-{}-4101",
            rand::random::<u32>(),
            rand::random::<u32>(),
            rand::random::<u32>(),
        ))?;
        let sid = unsafe { crate::acl_sd::sid_bytes(selected.as_ptr()) }?;
        ensure!(
            sid != host_bytes
                && parent_before
                    .aces
                    .iter()
                    .all(|ace| ace.get(8..) != Some(sid.as_slice())),
            "selected fixture SID is not unused"
        );
        own.inputs.push(InputOwner::new());
        let identity = own.inputs[0].create(&parent, "mirror", &host, &selected, end)?;
        ensure!(
            !own.inputs[0].is_closed()
                && own.inputs[0].child.is_some()
                && own.inputs[0].parent.is_some(),
            "fresh root original owner not retained"
        );
        current()?;
        fs::create_dir(&nested)?;
        own.writers.push(
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&file_path)?,
        );
        own.writers
            .last_mut()
            .context("fixture writer absent")?
            .write_all(b"checker input\n")?;
        current()?;
        own.writers
            .last_mut()
            .context("fixture writer absent")?
            .sync_all()?;
        own.close_writer(&current)?;
        for (path, directory) in [(&mirror, true), (&nested, true), (&file_path, false)] {
            current()?;
            own.nodes.push(CodeNode::new(path.clone()));
            let node = own.nodes.last_mut().context("original observer absent")?;
            node.handle = Some(if directory {
                no_reparse_dir::open_list_directory_no_reparse(path, 0)?.into()
            } else {
                no_reparse_dir::open_node_no_reparse(path, READ_CONTROL | FILE_READ_ATTRIBUTES)?
                    .into()
            });
            if directory {
                node.read_names(&current)?;
            }
            node.snapshot(&current)?;
        }
        let before = own
            .nodes
            .iter()
            .map(|node| node.prepared_facts(&current))
            .collect::<Result<Vec<_>>>()?;
        for (index, fact) in before.iter().enumerate() {
            rx(&fact.sd, &sid, index != 0)?;
        }
        let directory = before[0]
            .directory
            .as_ref()
            .context("original root Node9 absent")?;
        ensure!(
            identity.root == mirror
                && identity.root_volume == before[0].version.volume.to_string()
                && identity.root_file_id
                    == before[0]
                        .version
                        .id
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect::<String>()
                && identity.dev == directory.legacy_volume.to_string()
                && identity.ino == directory.legacy_index.to_string(),
            "fresh RX receipt identifies another original root"
        );
        own.inputs.push(InputOwner::new());
        let collision = own.inputs[1].create(&parent, "mirror", &host, &selected, end);
        let cause = match collision {
            Err(cause) => cause,
            Ok(_) => anyhow::bail!("input FILE_CREATE adopted an existing root"),
        };
        current()?;
        ensure!(
            cause.chain().any(|error| error
                .downcast_ref::<io::Error>()
                .is_some_and(|error| error.kind() == io::ErrorKind::AlreadyExists)),
            "collision had another cause: {cause:#}"
        );
        own.inputs[1].close_until(end)?;
        for node in &mut own.nodes {
            node.check(&current)?;
        }
        ensure!(
            AclSd::read(own.pins[2].as_handle(), &current)? == parent_before,
            "creation or collision rewrote its parent ACL"
        );

        own.inputs[0].close_until(end)?;
        ensure!(
            own.inputs[0].is_closed()
                && own.inputs[0].child.is_none()
                && own.inputs[0].parent.is_none()
                && own.inputs[0].tree.is_closed(),
            "RX retirement or original native resources remain unconfirmed"
        );
        // These observers are the same original FDs, retained across retirement, not path reopen checks.
        for (node, first) in own.nodes.iter_mut().zip(&before) {
            let after = node.current_facts(&current)?;
            ensure!(
                after
                    .sd
                    .aces
                    .iter()
                    .all(|ace| ace.get(8..) != Some(sid.as_slice())),
                "RX remains on an original descendant"
            );
            ensure!(
                first.version.same_except_change(&after.version) && first.names == after.names,
                "retirement changed original identity/content metadata/names"
            );
            ensure!(
                node.prepared_facts(&current)? == *first,
                "observer before facts were refreshed"
            );
        }
        let parent_after = stamp(&own.pins[2])?;
        ensure!(
            parent_after.volume == parent_id.volume
                && parent_after.id == parent_id.id
                && AclSd::read(own.pins[2].as_handle(), &current)? == parent_before,
            "RX lifetime rewrote or replaced the original parent"
        );
        Ok(())
    })();
    let closed = own.close(end, &current);
    match closed {
        Ok(()) => body,
        Err(close) => combined([body, Err(close)]).map_err(|cause| {
            cause.context(Retained {
                _original: Mutex::new(ManuallyDrop::new(own)),
            })
        }),
    }
}
