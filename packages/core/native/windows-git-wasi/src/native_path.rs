//! Handle-only Windows read capabilities; no ambient path open or write access.
//! API source: Microsoft NtCreateFile docs, windows-sys 0.52.0.
//! https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-ntcreatefile

#[path = "native_path_handle.rs"]
mod handle;
#[path = "native_path_reparse.rs"]
mod reparse;

use std::ffi::OsString;
use std::fs::File;
use std::io;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FileIdentity {
    pub volume: u64,
    pub id: [u8; 16],
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReadNodeKind {
    File,
    Directory,
    Link,
}

#[derive(Debug)]
pub struct LinkTarget {
    pub target: OsString,
    pub relative: bool,
}

pub struct ReadNode {
    file: File,
    initial: handle::Info,
}

pub struct ReadDirectory {
    node: ReadNode,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

impl ReadNode {
    fn capture(file: File) -> io::Result<Self> {
        let initial = handle::inspect(&file)?;
        Ok(Self { file, initial })
    }

    fn check(&self) -> io::Result<handle::Info> {
        let current = handle::inspect(&self.file)?;
        if current != self.initial {
            return Err(invalid(
                "read capability object or reparse classification changed",
            ));
        }
        Ok(current)
    }

    /// Borrow solely for operations on this original object (such as SID checks).
    /// This does not authorize opening any path derived from its display name.
    pub fn as_file(&self) -> &File {
        &self.file
    }

    pub fn identity(&self) -> FileIdentity {
        self.initial.identity
    }

    pub fn kind(&self) -> io::Result<ReadNodeKind> {
        Ok(self.check()?.kind)
    }

    pub fn into_directory(self) -> io::Result<ReadDirectory> {
        if self.kind()? != ReadNodeKind::Directory {
            return Err(io::ErrorKind::NotADirectory.into());
        }
        Ok(ReadDirectory { node: self })
    }

    pub fn link_target(&self) -> io::Result<Option<LinkTarget>> {
        let info = self.check()?;
        if info.kind != ReadNodeKind::Link {
            return Ok(None);
        }
        let target = reparse::read(&self.file, info.tag)?;
        self.check()?;
        Ok(Some(target))
    }
}

impl ReadDirectory {
    /// Accept only an already-authorized object originally opened with CreateFile.
    /// Reopen the same directory through its original handle, never its pathname.
    /// No SHARE_DELETE prevents rename/deletion; it does not freeze reparse tags.
    pub fn capture(original: File) -> io::Result<Self> {
        let original = ReadNode::capture(original)?;
        if original.kind()? != ReadNodeKind::Directory {
            return Err(io::ErrorKind::NotADirectory.into());
        }
        let file = handle::reopen_directory(&original.file)?;
        let reopened = ReadNode::capture(file)?;
        original.check()?;
        if reopened.initial != original.initial {
            return Err(invalid(
                "reopened directory differs from its authorized object",
            ));
        }
        reopened.into_directory()
    }

    pub fn as_file(&self) -> &File {
        self.node.as_file()
    }

    pub fn identity(&self) -> FileIdentity {
        self.node.identity()
    }

    /// Duplicate this same file object without another open operation.
    pub fn try_clone(&self) -> io::Result<Self> {
        let file = self.try_clone_file()?;
        ReadNode::capture(file)?.into_directory()
    }

    pub fn try_clone_file(&self) -> io::Result<File> {
        self.node.check()?;
        let file = self.node.file.try_clone()?;
        if handle::inspect(&file)? != self.node.initial {
            return Err(invalid("cloned directory identity changed"));
        }
        self.node.check()?;
        Ok(file)
    }

    pub fn case_sensitive(&self) -> io::Result<bool> {
        self.node.check()?;
        let value = handle::case_sensitive(&self.node.file)?;
        self.node.check()?;
        Ok(value)
    }

    pub fn child(&self, name: &str) -> io::Result<ReadNode> {
        let sensitive = self.case_sensitive()?;
        let file = handle::child(&self.node.file, name, sensitive)?;
        let node = ReadNode::capture(file)?;
        if self.case_sensitive()? != sensitive {
            return Err(invalid("directory case sensitivity changed during lookup"));
        }
        Ok(node)
    }
}

/// Compare Windows names without locale-sensitive Unicode case conversion.
pub fn names_equal(left: &str, right: &str, case_sensitive: bool) -> io::Result<bool> {
    handle::names_equal(left, right, case_sensitive)
}
