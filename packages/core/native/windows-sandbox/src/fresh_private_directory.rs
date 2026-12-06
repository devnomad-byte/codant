//! Fresh artifact directories acquire their final private ACL before any input capture.
use crate::{broker_retirement::close_handle, checker_code_node::stamp, security};
use anyhow::{Context, Error, Result, ensure};
use serde::Serialize;
use std::{
    ffi::OsStr,
    io::{self, Write},
    mem::MaybeUninit,
    os::windows::io::{AsHandle, AsRawHandle, OwnedHandle},
    path::Path,
    time::{Duration, Instant},
};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, GetFileInformationByHandle,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    pub version: u8,
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub request_id: String,
    pub parent: String,
    pub name: String,
    pub volume: String,
    pub file_id: String,
    pub dev: String,
    pub ino: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NameCollision<'a> {
    version: u8,
    #[serde(rename = "type")]
    kind: &'static str,
    request_id: &'a str,
    parent: &'a str,
    name: &'a str,
}
#[derive(Default)]
pub(crate) struct Owner {
    parent: Option<OwnedHandle>,
    child: Option<OwnedHandle>,
    token: Option<OwnedHandle>,
    started: bool,
    closed: bool,
    close_failed: bool,
    child_collision: bool,
}
fn current(end: Instant) -> Result<()> {
    ensure!(Instant::now() < end, "private directory operation expired");
    Ok(())
}

// Match the volume and signed legacy file index surfaced by Windows fs.stat.
fn stat_identity(handle: &OwnedHandle) -> Result<(u32, i64)> {
    let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
    if unsafe { GetFileInformationByHandle(handle.as_raw_handle() as _, info.as_mut_ptr()) } == 0 {
        return Err(io::Error::last_os_error()).context("read private object identity");
    }
    let info = unsafe { info.assume_init() };
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((info.dwVolumeSerialNumber, index as i64))
}

impl Owner {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn create(
        &mut self,
        parent: &Path,
        name: &str,
        request_id: &str,
        end: Instant,
    ) -> Result<Receipt> {
        self.create_object(parent, name, request_id, end, None, "private-directory-created")
    }

    fn create_object(
        &mut self,
        parent: &Path,
        name: &str,
        request_id: &str,
        end: Instant,
        expected_parent: Option<(u32, i64)>,
        receipt_kind: &'static str,
    ) -> Result<Receipt> {
        ensure!(!self.started, "private directory owner already used");
        self.started = true;
        current(end)?;
        ensure!(
            !request_id.is_empty()
                && request_id.len() <= 128
                && request_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
            "invalid private directory request identity"
        );
        let parent_text = parent
            .to_str()
            .context("private parent path is not UTF-8")?;
        self.token = Some(security::owned_handle(unsafe {
            crate::token::get_current_token_for_restriction(false)?
        })?);
        let host_sid = unsafe {
            crate::token_user::get_user_sid_bytes(
                self.token
                    .as_ref()
                    .expect("registered host token")
                    .as_raw_handle() as _,
            )?
        };
        let host = crate::winutil::string_from_sid_bytes(&host_sid).map_err(Error::msg)?;
        current(end)?;
        self.parent = Some(security::pin(parent, false)?);
        let pinned = self.parent.as_ref().expect("registered private parent");
        if let Some(expected) = expected_parent {
            ensure!(stat_identity(pinned)? == expected, "private parent identity changed");
        }
        current(end)?;
        let sandbox_runtime = matches!(
            receipt_kind,
            "sandbox-runtime-directory-created" | "sandbox-runtime-facts-created"
        );
        if sandbox_runtime {
            ensure!(
                security::owner_matches(pinned, &host)?,
                "sandbox runtime parent owner changed"
            );
            security::verify_private_handle(pinned, &host)?;
        }
        let directory = matches!(
            receipt_kind,
            "private-directory-created" | "sandbox-runtime-directory-created"
        );
        let child = if directory {
            crate::no_reparse_dir::create_private_child(pinned, OsStr::new(name), &host)
        } else {
            ensure!(security::owner_matches(pinned, &host)?, "storage directory owner changed");
            crate::no_reparse_dir::create_private_storage_file(pinned, name, &host)
        };
        self.child_collision = child.as_ref().err().is_some_and(|error| {
            error.downcast_ref::<io::Error>().is_some_and(|error| error.kind() == io::ErrorKind::AlreadyExists)
        });
        self.child = Some(child?);
        let child = self.child.as_ref().expect("registered fresh private child");
        current(end)?;
        let before = stamp(child)?;
        ensure!(
            before.directory == directory
                && before.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
                && (directory || before.links == 1 && before.size == 0),
            "fresh private child is not an original direct object"
        );
        security::verify_private_handle(child, &host)?;
        let sd = crate::acl_sd::AclSd::read(child.as_handle(), &|| current(end))?;
        ensure!(
            sd.owner.as_deref() == Some(host_sid.as_slice()),
            "fresh private child owner changed"
        );
        let (dev, ino) = stat_identity(child)?;
        current(end)?;
        ensure!(
            stamp(child)? == before,
            "fresh private child changed during validation"
        );
        let receipt = Receipt {
            version: 1,
            kind: receipt_kind,
            request_id: request_id.into(),
            parent: parent_text.into(),
            name: name.into(),
            volume: before.volume.to_string(),
            file_id: before.id.iter().map(|byte| format!("{byte:02x}")).collect(),
            dev: dev.to_string(),
            ino: ino.to_string(),
        };
        ensure!(
            serde_json::to_vec(&receipt)?.len() < 16 * 1024,
            "private directory receipt exceeds budget"
        );
        Ok(receipt)
    }
    pub fn close_until(&mut self, end: Instant) -> Result<()> {
        if self.closed {
            return Ok(());
        }
        ensure!(
            !self.close_failed,
            "private directory first close remains unconfirmed"
        );
        let result = (|| -> Result<()> {
            let mut errors = Vec::new();
            for slot in [&mut self.child, &mut self.parent, &mut self.token] {
                if let Err(cause) = current(end) {
                    errors.push(cause);
                    break;
                }
                if let Some(handle) = slot.take() {
                    if let Err(cause) = close_handle(handle) {
                        errors.push(cause);
                    }
                }
            }
            crate::broker_retirement::combined(errors.into_iter().map(Err))
        })();
        self.close_failed = result.is_err();
        self.closed = result.is_ok();
        result
    }
    fn park(self, cause: Error) -> ! {
        eprintln!("private_directory_close_unconfirmed: {cause:#}");
        let original = (self, cause);
        loop {
            std::hint::black_box(&original);
            std::thread::park();
        }
    }
}
pub(crate) fn execute(parent: &Path, name: &str, request_id: &str) -> Result<()> {
    let end = Instant::now() + Duration::from_secs(20);
    let mut owner = Owner::new();
    let body = owner.create(parent, name, request_id, end);
    finish(owner, body, end, None)
}

fn lower_hex(value: u8) -> bool {
    value.is_ascii_digit() || (b'a'..=b'f').contains(&value)
}

fn uuid_component(value: &str) -> bool {
    value.len() == 36 && value.bytes().enumerate().all(|(index, byte)| {
        if [8, 13, 18, 23].contains(&index) { byte == b'-' } else { lower_hex(byte) }
    })
}

fn utc_day(value: &str) -> bool {
    value.len() == 10 && value.bytes().enumerate().all(|(index, byte)| {
        if index == 4 || index == 7 { byte == b'-' } else { byte.is_ascii_digit() }
    })
}

fn log_bucket(value: &str) -> bool {
    value.len() == 2 && value.bytes().all(lower_hex)
}

fn log_object_kind(parent: &Path, name: &str) -> Option<&'static str> {
    let directory = "private-directory-created";
    if name == "logs" { return Some(directory); }
    let parent_name = parent.file_name()?.to_str()?;
    if parent_name == "logs" && (name == "memory-details" || utc_day(name)) {
        return Some(directory);
    }
    let grandparent = parent.parent()?;
    let grandparent_name = grandparent.file_name()?.to_str()?;
    if parent_name == "memory-details" && grandparent_name == "logs" && log_bucket(name) {
        return Some(directory);
    }
    let stem = name.strip_suffix(".jsonl")?;
    if utc_day(parent_name) && grandparent_name == "logs" {
        let (log, sequence) = stem.rsplit_once('-')?;
        let (kind, id) = log.split_once('-')?;
        if matches!(kind, "model" | "daemon" | "network") && uuid_component(id)
            && sequence.len() == 10 && sequence.bytes().all(|byte| byte.is_ascii_digit()) {
            return Some("runtime-log-file-created");
        }
    }
    if log_bucket(parent_name) && grandparent_name == "memory-details"
        && grandparent.parent()?.file_name() == Some(OsStr::new("logs"))
        && uuid_component(stem) && stem.starts_with(parent_name) {
        return Some("runtime-log-file-created");
    }
    None
}

fn sandbox_runtime_object_kind(parent: &Path, name: &str) -> Option<&'static str> {
    const DIRECTORY: &str = "sandbox-runtime-directory-created";
    let is_runtime_root = |path: &Path| {
        path.file_name() == Some(OsStr::new("runtime"))
            && path.parent().and_then(Path::file_name) == Some(OsStr::new("sandbox"))
    };
    if is_runtime_root(parent) && uuid_component(name) {
        return Some(DIRECTORY);
    }
    if !uuid_component(parent.file_name()?.to_str()?) {
        return None;
    }
    let ancestor = parent.parent()?;
    if is_runtime_root(ancestor) && uuid_component(name) {
        return Some(DIRECTORY);
    }
    if !uuid_component(ancestor.file_name()?.to_str()?) || !is_runtime_root(ancestor.parent()?) {
        return None;
    }
    match name {
        "work" => Some(DIRECTORY),
        "facts.jsonl" => Some("sandbox-runtime-facts-created"),
        _ => None,
    }
}

pub(crate) fn execute_storage_object(
    domain: &str,
    parent: &Path,
    name: &str,
    request_id: &str,
    dev: &str,
    ino: &str,
) -> Result<()> {
    let expected_parent = (dev.parse::<u32>()?, ino.parse::<i64>()?);
    let end = Instant::now() + Duration::from_secs(20);
    let mut owner = Owner::new();
    if domain == "sandbox-runtime-object" {
        let kind = sandbox_runtime_object_kind(parent, name)
            .context("invalid sandbox runtime object name")?;
        let body = owner.create_object(parent, name, request_id, end, Some(expected_parent), kind);
        return finish(owner, body, end, None);
    }
    if domain == "runtime-log-object" {
        let kind = log_object_kind(parent, name).context("invalid runtime log object name")?;
        let collision = NameCollision { version: 1, kind: "runtime-log-object-exists", request_id,
            parent: parent.to_str().context("private parent path is not UTF-8")?, name };
        let body = owner.create_object(parent, name, request_id, end, Some(expected_parent), kind);
        return finish(owner, body, end, Some(collision));
    }
    let (directory, file, file_receipt) = match domain {
        "command-rule-object" => ("permissions", "command-rules.sqlite", "command-rule-file-created"),
        "input-queue-object" => ("inputs", "input-queue.sqlite", "input-queue-file-created"),
        _ => anyhow::bail!("invalid private storage domain"),
    };
    ensure!(
        name == directory || name == file && parent.file_name() == Some(OsStr::new(directory)),
        "invalid private storage object name"
    );
    let kind = if name == directory { "private-directory-created" } else { file_receipt };
    let body = owner.create_object(parent, name, request_id, end, Some(expected_parent), kind);
    finish(owner, body, end, None)
}

fn finish(mut owner: Owner, body: Result<Receipt>, end: Instant, collision: Option<NameCollision<'_>>) -> Result<()> {
    let receipt = match (body, owner.close_until(end)) {
        (Ok(receipt), Ok(())) => receipt,
        (Err(cause), Ok(())) => {
            if let Some(collision) = collision.filter(|_| owner.child_collision) {
                return write_receipt(&collision);
            }
            return Err(cause);
        }
        (Err(cause), Err(close)) => owner.park(cause.context(close)),
        (Ok(_), Err(close)) => owner.park(close),
    };
    write_receipt(&receipt)
}

fn write_receipt(receipt: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(receipt)?;
    let mut output = io::stdout().lock();
    output.write_all(&bytes)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

#[cfg(test)]
#[path = "../tests/fresh_private_directory_components.rs"]
mod tests;
