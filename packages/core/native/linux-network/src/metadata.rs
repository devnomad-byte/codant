// Synthetic mount ownership adapted from Codex linux-sandbox/bwrap.rs and linux_run_main.rs.
// Only registered empty directories are retired. No recursive removal and no stale PID guessing.
use crate::control;
use std::collections::hash_map::DefaultHasher;
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

struct Entry { path: PathBuf, parent: File, name: CString, lease: File, lock: File, record: PathBuf }
pub struct Targets { entries: Vec<Entry> }

fn locked(file: &File, operation: i32) -> io::Result<()> {
    if unsafe { libc::flock(file.as_raw_fd(), operation) } < 0 { return Err(io::Error::last_os_error()); }
    Ok(())
}
fn regular(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new().read(true).write(true).create(true).mode(0o600)
        .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW).open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.nlink() != 1 || meta.mode() & 0o077 != 0 {
        return Err(control::invalid("synthetic registry file is not private"));
    }
    Ok(file)
}
fn source(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new().read(true).custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW).open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.uid() != unsafe { libc::geteuid() } || meta.nlink() != 1 || meta.mode() & 0o077 != 0 {
        return Err(control::invalid("synthetic registry source is not private"));
    }
    Ok(file)
}
fn registry(path: &Path) -> io::Result<PathBuf> {
    let state = path.parent().ok_or_else(|| control::invalid("registry root missing"))?;
    let sandbox = state.parent().ok_or_else(|| control::invalid("registry root missing"))?;
    if !path.is_absolute() || path.file_name().is_none_or(|name| name != "linux-mounts")
        || state.file_name().is_none_or(|name| name != "state") || sandbox.file_name().is_none_or(|name| name != "sandbox") {
        return Err(control::invalid("registry is not a fixed host state location"));
    }
    for item in [sandbox, state, path] {
        if item != sandbox {
            match fs::DirBuilder::new().mode(0o700).create(item) {
                Ok(()) => {}, Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}, Err(error) => return Err(error),
            }
        }
        let meta = fs::symlink_metadata(item)?;
        if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 || fs::canonicalize(item)? != item {
            return Err(control::invalid("synthetic registry directory is not private"));
        }
    }
    Ok(path.to_path_buf())
}
impl Targets {
    pub fn register(missing: &[PathBuf], workspace: Option<&Path>, registry_root: &Path) -> io::Result<Self> {
        let mut targets = Self { entries: Vec::new() };
        let Some(workspace) = workspace else {
            if !missing.is_empty() { return Err(control::invalid("missing metadata without original workspace")); }
            return Ok(targets);
        };
        if !workspace.is_absolute() || fs::canonicalize(workspace)? != workspace { return Err(control::invalid("original metadata workspace changed")); }
        let paths: Vec<PathBuf> = [".git", ".codant", ".agents"].iter().map(|name| workspace.join(name)).collect();
        if missing.iter().any(|path| !paths.contains(path)) { return Err(control::invalid("metadata target is outside original workspace")); }
        let base = registry(registry_root)?;
        for path in &paths {
            let parent_path = path.parent().ok_or_else(|| control::invalid("metadata has no parent"))?;
            if !path.is_absolute() || fs::canonicalize(parent_path)? != parent_path {
                return Err(control::invalid("metadata parent changed"));
            }
            let file_name = path.file_name().ok_or_else(|| control::invalid("metadata has no name"))?;
            if ![".git", ".codant", ".agents"].iter().any(|name| file_name == *name) {
                return Err(control::invalid("unrecognized synthetic metadata name"));
            }
            let name = CString::new(file_name.as_bytes()).map_err(|_| control::invalid("metadata contains NUL"))?;
            let parent = OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC).open(parent_path)?;
            let mut hash = DefaultHasher::new(); path.hash(&mut hash);
            let stem = format!("{:016x}", hash.finish());
            let lock = regular(&base.join(format!("{stem}.lock")))?;
            locked(&lock, libc::LOCK_EX)?;
            let lease = regular(&base.join(format!("{stem}.lease")))?;
            let created = if missing.contains(path) {
                let created = unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } == 0;
                if !created && io::Error::last_os_error().raw_os_error() != Some(libc::EEXIST) { return Err(io::Error::last_os_error()); }
                created
            } else { false };
            let meta = fs::symlink_metadata(path)?;
            if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } {
                if missing.contains(path) { return Err(control::invalid("synthetic mount target changed")); }
                locked(&lock, libc::LOCK_UN)?; continue;
            }
            let record = base.join(format!("{stem}.{}.{}.{}.{}.source", meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()));
            let expected = format!("{}\n{}:{}\n", path.display(), meta.dev(), meta.ino());
            if created {
                // New source is immutable; prior retained registrations remain available for diagnosis.
                let mut source = OpenOptions::new().write(true).create_new(true).mode(0o600).custom_flags(libc::O_NOFOLLOW).open(&record)?;
                source.write_all(expected.as_bytes())?; source.sync_all()?;
            } else {
                let original = match source(&record) {
                    Ok(file) => file,
                    Err(error) if error.kind() == io::ErrorKind::NotFound && !missing.contains(path) => { locked(&lock, libc::LOCK_UN)?; continue; },
                    Err(error) => return Err(error),
                };
                let mut text = String::new(); original.take(8193).read_to_string(&mut text)?;
                if text.len() > 8192 || text != expected { return Err(control::invalid("pre-existing metadata is not this registered target")); }
            }
            locked(&lease, libc::LOCK_SH)?;
            locked(&lock, libc::LOCK_UN)?;
            targets.entries.push(Entry { path: path.clone(), parent, name, lease, lock, record });
        }
        Ok(targets)
    }
    pub fn settle(&mut self) -> io::Result<()> {
        for entry in self.entries.iter().rev() {
            locked(&entry.lock, libc::LOCK_EX)?;
            locked(&entry.lease, libc::LOCK_UN)?;
            if let Err(error) = locked(&entry.lease, libc::LOCK_EX | libc::LOCK_NB) {
                if error.raw_os_error() == Some(libc::EWOULDBLOCK) { locked(&entry.lock, libc::LOCK_UN)?; continue; }
                return Err(error);
            }
            let meta = fs::symlink_metadata(&entry.path)?;
            let original = source(&entry.record)?;
            let mut text = String::new(); original.take(8193).read_to_string(&mut text)?;
            if !meta.is_dir() || text != format!("{}\n{}:{}\n", entry.path.display(), meta.dev(), meta.ino()) {
                return Err(control::invalid("synthetic target ownership changed; retained"));
            }
            // unlinkat(AT_REMOVEDIR) atomically refuses nonempty directories. Parent FD is original.
            if unsafe { libc::unlinkat(entry.parent.as_raw_fd(), entry.name.as_ptr(), libc::AT_REMOVEDIR) } < 0 {
                return Err(io::Error::last_os_error());
            }
            // Registry evidence is retained; a later execution uses a fresh inode-specific record.
            locked(&entry.lock, libc::LOCK_UN)?;
        }
        self.entries.clear();
        Ok(())
    }
}
