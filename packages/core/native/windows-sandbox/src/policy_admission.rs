//! Durable host-owned occupancy; abandoned records are never reclaimed.
use crate::{
    checker_code_node::CodeNode,
    policy_scope::{Key, PhysicalScope, ScopePins},
    read_only_file::FileVersion,
};
use anyhow::{Context, Result, ensure};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsHandle, AsRawHandle, OwnedHandle},
    },
    path::Path,
    time::Instant,
};
use windows_sys::Win32::Storage::FileSystem::*;
const LIMIT: usize = 32 * 1024 * 1024;
pub(crate) fn new_capability() -> String {
    let mut entropy = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut entropy);
    let [a, b, c, d] = std::array::from_fn(|i| {
        u32::from_le_bytes(entropy[i * 4..i * 4 + 4].try_into().expect("SID word"))
    });
    format!("S-1-5-21-{a}-{b}-{c}-{d}")
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Scope {
    pub physical: PhysicalScope,
    pub roles: u8,
    pub mutating: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Record {
    pub version: u8,
    pub binding: [u8; 32],
    pub cap: String,
    pub account: String,
    pub group: String,
    pub scopes: Vec<Scope>,
}
pub(crate) struct BusinessAdmission {
    control: Option<OwnedHandle>,
    directory: Option<CodeNode>,
    entry: Option<File>,
    scan: Option<File>,
    scopes: ScopePins,
    record: Option<Record>,
    bytes: Vec<u8>,
    version: Option<FileVersion>,
    failed: bool,
}
impl BusinessAdmission {
    pub fn new() -> Self {
        Self {
            control: None,
            directory: None,
            entry: None,
            scan: None,
            scopes: ScopePins::new(),
            record: None,
            bytes: Vec::new(),
            version: None,
            failed: false,
        }
    }
    pub fn prepare(
        &mut self,
        control_path: &Path,
        control: &OwnedHandle,
        host: &str,
        record: Record,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let current = || {
            guard()?;
            ensure!(Instant::now() < end, "business admission expired");
            Ok(())
        };
        crate::acl_lock::transaction_until(end, || {
            current()?;
            ensure!(
                self.control.is_none(),
                "business admission already registered"
            );
            self.control = Some(crate::security::verify_private(control_path, host)?);
            ensure!(
                Key::read(self.control.as_ref().unwrap())? == Key::read(control)?,
                "business control identity changed"
            );
            let path = control_path.join("business-active-v1");
            self.directory = Some(CodeNode::new(path.clone()));
            let node = self.directory.as_mut().unwrap();
            match std::fs::create_dir(&path) {
                Ok(()) => {
                    node.handle = Some(
                        crate::no_reparse_dir::open_list_directory_no_reparse(
                            &path,
                            WRITE_DAC | WRITE_OWNER,
                        )?
                        .into(),
                    );
                    crate::security::protect(
                        node.handle()?.as_raw_handle() as _,
                        windows_sys::Win32::Security::Authorization::SE_FILE_OBJECT,
                        host,
                        "",
                        true,
                    )?;
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    node.handle = Some(
                        crate::no_reparse_dir::open_list_directory_no_reparse(&path, 0)?.into(),
                    );
                    crate::security::verify_private_handle(node.handle()?, host)?;
                }
                Err(error) => return Err(error.into()),
            }
            validate(&record)?;
            self.bytes = serde_json::to_vec(&record)?;
            ensure!(
                self.bytes.len() <= LIMIT,
                "business record exceeds metadata budget"
            );
            self.record = Some(record);
            node.read_names(&current)?;
            let names = node.names.clone();
            let own = self.record.as_ref().unwrap();
            let mut total = self.bytes.len();
            let mut count = own.scopes.len();
            ensure!(
                names.len() <= 100_000,
                "business index entry budget exceeded"
            );
            for name in names {
                current()?;
                ensure!(
                    name.len() == 69
                        && name.ends_with(".json")
                        && name.as_bytes()[..64].iter().all(u8::is_ascii_hexdigit),
                    "unconfirmed business record name"
                );
                self.scan = Some(
                    OpenOptions::new()
                        .read(true)
                        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
                        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                        .open(path.join(name))?,
                );
                let scan = self.scan.as_mut().unwrap();
                ensure!(
                    crate::security::helper_access(scan.as_raw_handle() as _, host, &[])?
                        .host_owned,
                    "business record is not host-owned"
                );
                let bytes = read(scan, &current)?;
                total = total
                    .checked_add(bytes.len())
                    .context("business metadata overflow")?;
                ensure!(total <= LIMIT, "business index metadata budget exceeded");
                let old: Record =
                    serde_json::from_slice(&bytes).context("unconfirmed business record")?;
                validate(&old)?;
                count = count
                    .checked_add(old.scopes.len())
                    .context("business scope overflow")?;
                ensure!(count <= 100_000, "business index scope budget exceeded");
                let conflict = intersects(own, &old, &current)?;
                crate::broker_retirement::close_file(self.scan.take().unwrap())?;
                ensure!(!conflict, "business resource busy");
            }
            current()?;
            let name = format!("{:x}.json", Sha256::digest(own.cap.as_bytes()));
            self.entry = Some(
                crate::no_reparse_dir::create_business_record(node.handle()?, &name, host)?.into(),
            );
            let file = self.entry.as_mut().unwrap();
            crate::security::verify_private_handle(file, host)?;
            ensure!(
                crate::security::helper_access(file.as_raw_handle() as _, host, &[])?.host_owned,
                "new business record is not host-owned"
            );
            ensure!(
                FileVersion::read(file.as_handle())?.size == 0,
                "new business record is not empty"
            );
            for chunk in self.bytes.chunks(65536) {
                current()?;
                file.write_all(chunk)?;
            }
            file.sync_all()?;
            self.version = Some(FileVersion::read(file.as_handle())?);
            current()
        })
    }
    pub fn check(
        &mut self,
        path: &Path,
        handle: &OwnedHandle,
        changing: bool,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        self.check_record(guard)?;
        let scopes = &self
            .record
            .as_ref()
            .context("business record missing")?
            .scopes;
        let actual = match scopes.iter().find(|scope| scope.physical.path == path) {
            Some(scope) => {
                ensure!(
                    scope.physical.key == Key::read(handle)?,
                    "business target identity changed"
                );
                scope.physical.clone()
            }
            None => self.scopes.capture(path, handle, guard)?,
        };
        ensure!(
            scopes.iter().any(|scope| scope.physical.key == actual.key
                || (scope.mutating && actual.parents.contains(&scope.physical.key))),
            "ACL target outside original business admission"
        );
        ensure!(
            !changing
                || scopes.iter().any(|scope| scope.mutating
                    && (scope.physical.key == actual.key
                        || actual.parents.contains(&scope.physical.key))),
            "undeclared business ACL mutation"
        );
        Ok(())
    }
    fn check_record(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        let file = self
            .entry
            .as_mut()
            .context("original active business record missing")?;
        ensure!(
            Some(&FileVersion::read(file.as_handle())?) == self.version.as_ref()
                && read(file, guard)? == self.bytes,
            "original business record changed"
        );
        Ok(())
    }
    pub fn finish_until(&mut self, end: Instant) -> Result<()> {
        ensure!(!self.failed, "business admission first close failed");
        let result = crate::acl_lock::transaction_until(end, || {
            let current = || {
                ensure!(Instant::now() < end, "business retirement expired");
                Ok(())
            };
            if let Some(file) = self.scan.take() {
                crate::broker_retirement::close_file(file)?;
            }
            self.scopes.close(&current)?;
            if self.entry.is_some() {
                if self.version.is_some() {
                    self.check_record(&current)?;
                }
                current()?;
                let info = FILE_DISPOSITION_INFO { DeleteFile: 1 };
                if unsafe {
                    SetFileInformationByHandle(
                        self.entry.as_ref().unwrap().as_raw_handle() as _,
                        FileDispositionInfo,
                        (&info as *const FILE_DISPOSITION_INFO).cast(),
                        std::mem::size_of::<FILE_DISPOSITION_INFO>() as _,
                    )
                } == 0
                {
                    return Err(std::io::Error::last_os_error())
                        .context("retire original business record");
                }
                crate::broker_retirement::close_file(self.entry.take().unwrap())?;
            }
            if let Some(node) = &mut self.directory {
                current()?;
                node.close()?;
            }
            self.directory = None;
            current()?;
            if let Some(handle) = self.control.take() {
                crate::broker_retirement::close_handle(handle)?;
            }
            Ok(())
        });
        if result.is_err() {
            self.failed = true;
        }
        result
    }
}
fn read(file: &mut File, guard: &impl Fn() -> Result<()>) -> Result<Vec<u8>> {
    guard()?;
    let before = FileVersion::read(file.as_handle())?;
    ensure!(
        before.size > 0 && before.size <= LIMIT as u64,
        "unconfirmed business record size"
    );
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = vec![0; before.size as usize];
    for chunk in bytes.chunks_mut(65536) {
        guard()?;
        file.read_exact(chunk)?;
    }
    ensure!(
        FileVersion::read(file.as_handle())? == before,
        "business record changed during scan"
    );
    guard()?;
    Ok(bytes)
}
fn validate(record: &Record) -> Result<()> {
    ensure!(
        record.version == 1 && record.scopes.len() <= 100_000,
        "unconfirmed business record version or count"
    );
    for sid in [&record.cap, &record.account, &record.group] {
        crate::token::LocalSid::from_string(sid)?;
    }
    for scope in &record.scopes {
        ensure!(
            scope.physical.path.is_absolute()
                && scope.physical.parents.len() <= 256
                && scope.roles & !15 == 0,
            "unconfirmed business scope"
        );
    }
    Ok(())
}
fn intersects(a: &Record, b: &Record, guard: &impl Fn() -> Result<()>) -> Result<bool> {
    for a in &a.scopes {
        for b in &b.scopes {
            guard()?;
            if (a.mutating || b.mutating)
                && (a.physical.key == b.physical.key
                    || a.physical.parents.contains(&b.physical.key)
                    || b.physical.parents.contains(&a.physical.key))
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}
