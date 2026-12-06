//! The setup broker owns every original path handle until privileged work finishes.
use anyhow::{Context, Error, Result, bail, ensure};
use std::{
    ffi::OsString,
    os::windows::io::{AsHandle, OwnedHandle},
    path::{Component, Path, PathBuf},
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE,
    FILE_TRAVERSE, READ_CONTROL, SYNCHRONIZE,
};

use crate::{broker_retirement::close_handle, checker_code_node::stamp, no_reparse_dir, security};

pub(crate) struct PreparedRoot {
    pub root: PathBuf,
    pub created: bool,
    pub volume: u64,
    pub file_id: [u8; 16],
}

#[derive(Default)]
pub(crate) struct RootLease {
    directories: Vec<OwnedHandle>,
    guard: Option<OwnedHandle>,
    pub child: Option<OwnedHandle>,
    pub child_unconfirmed: bool,
}

fn missing(error: &Error) -> bool {
    matches!(
        error.downcast_ref::<std::io::Error>().and_then(|e| e.raw_os_error()),
        Some(2 | 3)
    )
}

impl RootLease {
    /// Existing objects are only opened; missing components are created exclusively.
    pub fn prepare(&mut self, path: &Path, user: &str, reason: &mut &'static str) -> Result<PreparedRoot> {
        *reason = "root_unavailable";
        no_reparse_dir::validate_local_directory_path(path)?;
        let mut parts = path.components();
        let prefix = match parts.next() {
            Some(Component::Prefix(prefix)) => prefix.as_os_str().to_owned(),
            _ => bail!("setup root lacks a local drive prefix"),
        };
        let root = match parts.next() {
            Some(Component::RootDir) => Path::new("\\"),
            _ => bail!("setup root lacks a volume root"),
        };
        let names: Vec<OsString> = parts.map(|part| match part {
            Component::Normal(name) => Ok(name.to_owned()),
            _ => bail!("invalid setup root component"),
        }).collect::<Result<_>>()?;
        let mut volume_root = PathBuf::from(prefix);
        volume_root.push(root);
        *reason = "root_pin_failed";
        self.directories.push(no_reparse_dir::open_directory_no_reparse(
            &volume_root,
            FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
                | if names.is_empty() { READ_CONTROL } else { 0 },
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            no_reparse_dir::DirectoryOpenDisposition::OpenExisting,
        )?);
        let mut created = false;
        for (index, name) in names.iter().enumerate() {
            let parent = self.directories.last().context("setup parent missing")?;
            let final_root = index + 1 == names.len();
            let child = match no_reparse_dir::setup_child_directory(parent, name, false, final_root) {
                Ok(child) => child,
                Err(error) if missing(&error) => {
                    // FILE_CREATE makes a concurrent replacement fail rather than adopt it.
                    if final_root {
                        created = true;
                        no_reparse_dir::create_private_child(parent, name, user)?
                    } else {
                        no_reparse_dir::setup_child_directory(parent, name, true, false)?
                    }
                }
                Err(error) => return Err(error),
            };
            self.directories.push(child);
        }
        let original = self.directories.last().context("setup root missing")?;
        *reason = "root_owner_query_failed";
        if !security::owner_matches(original, user)? {
            *reason = "root_owner_mismatch";
            bail!("setup root owner differs from caller");
        }
        *reason = "root_verification_failed";
        if created {
            security::verify_private_handle(original, user)?;
        }
        let before = stamp(original)?;
        ensure!(before.directory && before.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "setup root is not an original directory");
        *reason = "root_guard_failed";
        self.guard = Some(no_reparse_dir::create_setup_guard(original.as_handle())?);
        *reason = "root_verification_failed";
        let current = stamp(original)?;
        *reason = "root_owner_query_failed";
        if !security::owner_matches(original, user)? {
            *reason = "root_owner_mismatch";
            bail!("setup root owner changed during guard acquisition");
        }
        *reason = "root_verification_failed";
        self.directories.push(security::pin(path, false)?);
        let actual = stamp(self.directories.last().context("reopened setup root missing")?)?;
        ensure!(current.directory && actual.directory
            && current.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
            && actual.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
            && before.volume == current.volume && before.id == current.id
            && current.volume == actual.volume && current.id == actual.id,
            "setup root changed during guard acquisition");
        let canonical = dunce::canonicalize(path)?;
        self.directories.push(security::pin(&canonical, false)?);
        let canonical_stamp = stamp(self.directories.last().context("canonical setup root missing")?)?;
        ensure!(canonical_stamp.directory
            && canonical_stamp.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
            && canonical_stamp.volume == current.volume && canonical_stamp.id == current.id,
            "canonical setup root differs from original");
        Ok(PreparedRoot {
            root: canonical,
            created,
            volume: current.volume,
            file_id: current.id,
        })
    }

    pub(crate) fn original(&self) -> Result<&OwnedHandle> {
        self.directories.last().context("verified setup root missing")
    }

    /// A missing child completion or first-close failure keeps the original owner alive.
    pub fn finish(mut self) {
        if self.child_unconfirmed {
            self.park(anyhow::anyhow!("elevated setup completion unconfirmed"));
        }
        if let Some(child) = self.child.take() {
            if let Err(error) = close_handle(child) { self.park(error); }
        }
        if let Some(guard) = self.guard.take() {
            if let Err(error) = close_handle(guard) { self.park(error); }
        }
        while let Some(directory) = self.directories.pop() {
            if let Err(error) = close_handle(directory) { self.park(error); }
        }
    }

    fn park(self, cause: Error) -> ! {
        let original = (self, cause);
        {
            use std::io::Write;
            let mut stderr = std::io::stderr();
            let _ = writeln!(stderr, "setup_root_close_unconfirmed");
            let _ = stderr.flush();
        }
        loop {
            std::hint::black_box(&original);
            std::thread::park();
        }
    }
}
