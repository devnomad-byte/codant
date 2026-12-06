//! One exact fresh input root, held from permission-ready through proven RX retirement.
use crate::{
    acl_sd::AclSd,
    broker_retirement::{close_handle, combined},
    checker_code_node::{CodeStamp, stamp},
    policy_read_tree::{PolicyReadTree, ReadRoot},
    policy_scope::ScopePins,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use std::{
    ffi::OsStr,
    io,
    mem::MaybeUninit,
    os::windows::io::{AsHandle, AsRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    time::Instant,
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, GetFileInformationByHandle,
};

pub(crate) struct InputDomainIdentity {
    pub root: PathBuf,
    pub root_volume: String,
    pub root_file_id: String,
    pub dev: String,
    pub ino: String,
}
pub(crate) struct InputOwner {
    parent: Option<OwnedHandle>,
    child: Option<OwnedHandle>,
    selected: Option<LocalSid>,
    saved: Option<(CodeStamp, AclSd)>,
    root: PathBuf,
    tree: PolicyReadTree,
    scope: ScopePins,
    started: bool,
    close_started: bool,
    closed: bool,
}
impl InputOwner {
    pub fn new() -> Self {
        Self {
            parent: None,
            child: None,
            selected: None,
            saved: None,
            root: PathBuf::new(),
            tree: PolicyReadTree::new(),
            scope: ScopePins::new(),
            started: false,
            close_started: false,
            closed: false,
        }
    }
    pub fn create(
        &mut self,
        parent: &Path,
        name: &str,
        host: &str,
        selected: &LocalSid,
        end: Instant,
    ) -> Result<InputDomainIdentity> {
        ensure!(!self.started, "input permission owner already started");
        self.started = true;
        let current = || current(end);
        current()?;
        ensure!(parent.is_absolute(), "input parent is not absolute");
        let sid = unsafe { crate::acl_sd::sid_bytes(selected.as_ptr()) }?;
        let text = crate::winutil::string_from_sid_bytes(&sid).map_err(anyhow::Error::msg)?;
        ensure!(
            text != host && text != "S-1-5-18" && text != "S-1-5-32-544",
            "input account is privileged"
        );
        self.selected = Some(LocalSid::from_string(&text)?);
        self.root = parent.join(name);
        self.parent = Some(crate::security::pin(parent, false)?);
        let parent_sd = AclSd::read(self.parent.as_ref().unwrap().as_handle(), &current)?;
        let trusted = [host, "S-1-5-18", "S-1-5-32-544"]
            .into_iter()
            .map(crate::winutil::sid_bytes_from_string)
            .collect::<Result<Vec<_>>>()?;
        ensure!(
            parent_sd.owner.as_ref() == trusted.first()
                && parent_sd.dacl_present
                && !parent_sd.dacl_null,
            "input parent is not owned privately by the host"
        );
        for ace in &parent_sd.aces {
            ensure!(
                ace.len() >= 16
                    && matches!(ace[0], 0 | 1)
                    && trusted.iter().any(|sid| &ace[8..] == sid),
                "input parent grants an untrusted identity"
            );
        }
        current()?;
        self.child = Some(crate::no_reparse_dir::create_checker_input_child(
            self.parent.as_ref().unwrap(),
            OsStr::new(name),
            host,
            &text,
        )?);
        let child = self.child.as_ref().unwrap();
        current()?;
        let version = stamp(child)?;
        ensure!(
            version.directory && version.attributes & 0x400 == 0,
            "fresh input is not a direct directory"
        );
        let sd = AclSd::read(child.as_handle(), &current)?;
        let host_sid = crate::winutil::sid_bytes_from_string(host)?;
        ensure!(
            sd.owner.as_deref() == Some(host_sid.as_slice()) && sd.control & 0x1000 != 0,
            "fresh input owner or protected DACL differs"
        );
        ensure!(
            sd.aces.len() == 4 && sd.dacl_present && !sd.dacl_null,
            "fresh input ACL shape differs"
        );
        for (ace, expected) in sd
            .aces
            .iter()
            .zip(trusted.iter().chain(std::iter::once(&sid)))
        {
            ensure!(
                ace.len() == 8 + expected.len()
                    && ace[0] == 0
                    && ace[1] == 3
                    && &ace[8..] == expected,
                "fresh input grants an unexpected identity or inheritance"
            );
        }
        selected_rx(&sd, &sid, false)?;
        let mut legacy = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        if unsafe { GetFileInformationByHandle(child.as_raw_handle() as _, legacy.as_mut_ptr()) }
            == 0
        {
            return Err(io::Error::last_os_error()).context("read input legacy identity");
        }
        let legacy = unsafe { legacy.assume_init() };
        current()?;
        ensure!(
            stamp(child)? == version,
            "fresh input changed during validation"
        );
        let identity = InputDomainIdentity {
            root: self.root.clone(),
            root_volume: version.volume.to_string(),
            root_file_id: version.id.iter().map(|b| format!("{b:02x}")).collect(),
            dev: legacy.dwVolumeSerialNumber.to_string(),
            ino: (((u64::from(legacy.nFileIndexHigh) << 32) | u64::from(legacy.nFileIndexLow))
                as i64)
                .to_string(),
        };
        self.saved = Some((version, sd));
        Ok(identity)
    }
    pub fn close_until(&mut self, end: Instant) -> Result<()> {
        if self.closed {
            return Ok(());
        }
        ensure!(
            !self.close_started,
            "input permission retirement already attempted"
        );
        self.close_started = true;
        let current = || current(end);
        if let Some(child) = &self.child {
            crate::acl_lock::transaction_until(end, || {
                let selected = self.selected.as_ref().context("input account missing")?;
                let preparation = (|| -> Result<()> {
                    current()?;
                    let (original, saved) = self
                        .saved
                        .as_ref()
                        .context("input creation SD unconfirmed")?;
                    let now = stamp(child)?;
                    ensure!(
                        now.volume == original.volume && now.id == original.id,
                        "input original identity changed"
                    );
                    ensure!(
                        AclSd::read(child.as_handle(), &current)? == *saved,
                        "input original creation SD changed"
                    );
                    self.scope.capture(&self.root, child, &current)?;
                    let ancestors = self.scope.route_ancestors(&self.root, &current)?;
                    self.tree.prepare_input_retirement(
                        &ReadRoot {
                            path: &self.root,
                            original: child,
                            roles: crate::policy_targets::READ,
                            ancestors,
                        },
                        selected,
                        end,
                        &current,
                    )?;
                    let sid = unsafe { crate::acl_sd::sid_bytes(selected.as_ptr()) }?;
                    for node in self.tree.nodes.iter().skip(1) {
                        selected_rx(&crate::acl_inherit::saved(&node.sd, &current)?, &sid, true)?;
                    }
                    Ok(())
                })();
                // Preparation/proof errors cannot suppress the one original RX revocation.
                let revoke = self.tree.record_revoke(child, &current, |receipt| unsafe {
                    crate::acl::policy_revoke(
                        child.as_raw_handle() as _,
                        &self.root,
                        selected.as_ptr(),
                        receipt,
                        &current,
                    )
                });
                combined([preparation, revoke])?;
                let ancestors = self.scope.route_ancestors(&self.root, &current)?;
                self.tree.finish_revoke(&ancestors, &current)
            })?;
        }
        self.tree.close(&current)?;
        ensure!(self.tree.is_closed(), "input original tree is not retired");
        self.scope.close(&current)?;
        for slot in [&mut self.child, &mut self.parent] {
            current()?;
            if let Some(handle) = slot.take() {
                close_handle(handle)?;
            }
        }
        self.closed = true;
        Ok(())
    }
    pub fn is_closed(&self) -> bool {
        self.closed
    }
}
fn current(end: Instant) -> Result<()> {
    ensure!(Instant::now() < end, "input permission operation expired");
    Ok(())
}
fn selected_rx(sd: &AclSd, selected: &[u8], inherited: bool) -> Result<()> {
    let mut count = 0;
    for ace in &sd.aces {
        ensure!(
            ace.len() >= 16 && matches!(ace[0], 0 | 1),
            "unsupported input ACE"
        );
        if &ace[8..] == selected {
            let flags = if inherited {
                matches!(ace[1], 0x10 | 0x13)
            } else {
                ace[1] == 3
            };
            ensure!(
                ace[0] == 0
                    && flags
                    && u32::from_le_bytes(ace[4..8].try_into().unwrap())
                        == (FILE_GENERIC_READ | FILE_GENERIC_EXECUTE),
                "input selected account has non-profile access"
            );
            count += 1;
        }
    }
    ensure!(
        count == 1,
        "input selected RX source is absent or duplicated"
    );
    Ok(())
}

#[cfg(test)]
#[path = "../tests/checker_input_components.rs"]
mod tests;
