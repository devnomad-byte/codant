//! Original code-tree handles, complete security descriptors and checked directory searches.
use crate::{acl_sd::AclSd, read_only_file::FileVersion};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    io,
    mem::{MaybeUninit, size_of},
    os::windows::io::{AsHandle, AsRawHandle, OwnedHandle},
    path::{Path, PathBuf},
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_BASIC_INFO, FILE_ID_INFO, FILE_STANDARD_INFO, FileBasicInfo, FileIdInfo, FileStandardInfo,
    GetFileInformationByHandleEx,
};

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub(crate) struct CodeStamp {
    pub volume: u64,
    pub id: [u8; 16],
    pub attributes: u32,
    creation: i64,
    write: i64,
    change: i64,
    pub size: i64,
    allocation: i64,
    pub links: u32,
    pub directory: bool,
}
impl CodeStamp {
    pub fn write_and_change(&self) -> (i64, i64) {
        (self.write, self.change)
    }
    pub fn same_except_change(&self, after: &Self) -> bool {
        let mut original = self.clone();
        original.change = after.change;
        original == *after
    }

    pub fn same_input_route_directory(&self, after: &Self) -> bool {
        self.directory
            && after.directory
            && self.attributes & 0x400 == 0
            && self.volume == after.volume
            && self.id == after.id
            && self.attributes == after.attributes
            && self.creation == after.creation
            && self.links == after.links
    }

    fn same_directory_except_times(&self, after: &Self) -> bool {
        self.same_input_route_directory(after)
            && self.size == after.size
            && self.allocation == after.allocation
    }
}
pub(crate) fn stamp(handle: &impl AsRawHandle) -> Result<CodeStamp> {
    fn info<T>(handle: &impl AsRawHandle, kind: i32) -> Result<T> {
        let mut value = MaybeUninit::<T>::zeroed();
        if unsafe {
            GetFileInformationByHandleEx(
                handle.as_raw_handle() as _,
                kind,
                value.as_mut_ptr().cast(),
                size_of::<T>() as _,
            )
        } == 0
        {
            return Err(io::Error::last_os_error()).context("capture original code metadata");
        }
        Ok(unsafe { value.assume_init() })
    }
    let id: FILE_ID_INFO = info(handle, FileIdInfo)?;
    let basic: FILE_BASIC_INFO = info(handle, FileBasicInfo)?;
    let standard: FILE_STANDARD_INFO = info(handle, FileStandardInfo)?;
    ensure!(
        standard.DeletePending == 0 && standard.EndOfFile >= 0 && standard.AllocationSize >= 0,
        "code object pending deletion or invalid size"
    );
    Ok(CodeStamp {
        volume: id.VolumeSerialNumber,
        id: id.FileId.Identifier,
        attributes: basic.FileAttributes,
        creation: basic.CreationTime,
        write: basic.LastWriteTime,
        change: basic.ChangeTime,
        size: standard.EndOfFile,
        allocation: standard.AllocationSize,
        links: standard.NumberOfLinks,
        directory: standard.Directory != 0,
    })
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NodeCheckFailure {
    TaskJournal,
    Members,
    Security,
    DirectoryMetadata,
    ObjectFacts,
}
impl std::fmt::Display for NodeCheckFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::TaskJournal | Self::Members => "original code directory members changed",
            _ => "original code or descriptor changed",
        })
    }
}
impl std::error::Error for NodeCheckFailure {}

pub(crate) enum NodeHandle {
    Metadata(OwnedHandle),
    Child(crate::no_reparse_dir::ChildHandle),
    Directory(crate::no_reparse_dir::ListDirectoryHandle),
}
impl NodeHandle {
    fn original(&self) -> &OwnedHandle {
        match self {
            Self::Metadata(handle) => handle,
            Self::Child(handle) => handle.original(),
            Self::Directory(directory) => directory.original(),
        }
    }
    fn into_original(self) -> OwnedHandle {
        match self {
            Self::Metadata(handle) => handle,
            Self::Child(handle) => handle.into_original(),
            Self::Directory(directory) => directory.into_original(),
        }
    }
}
impl From<OwnedHandle> for NodeHandle {
    fn from(handle: OwnedHandle) -> Self {
        Self::Metadata(handle)
    }
}
impl From<crate::no_reparse_dir::ListDirectoryHandle> for NodeHandle {
    fn from(directory: crate::no_reparse_dir::ListDirectoryHandle) -> Self {
        Self::Directory(directory)
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct NodeFacts {
    pub version: CodeStamp,
    pub sd: AclSd,
    pub directory: Option<crate::directory_version::DirectoryVersion>,
    pub link: Option<crate::read_link::LinkVersion>,
    pub file: Option<FileVersion>,
    pub names: Option<Vec<String>>,
    pub case_sensitive: Option<bool>,
}
impl NodeFacts {
    pub(crate) fn only_data_directory_times_changed(&self, after: &Self) -> bool {
        let (Some(before_dir), Some(after_dir)) = (&self.directory, &after.directory) else {
            return false;
        };
        self.version.write_and_change() != after.version.write_and_change()
            && self.version.same_directory_except_times(&after.version)
            && before_dir.stamp == self.version
            && after_dir.stamp == after.version
            && before_dir.legacy_volume == after_dir.legacy_volume
            && before_dir.legacy_index == after_dir.legacy_index
            && before_dir.node_version[..7] == after_dir.node_version[..7]
            && self.names.is_some()
            && self.names == after.names
            && self.case_sensitive.is_some()
            && self.case_sensitive == after.case_sensitive
            && self.sd == after.sd
            && self.file.is_none()
            && after.file.is_none()
            && self.link.is_none()
            && after.link.is_none()
    }
}
pub(crate) struct CodeNode {
    pub path: PathBuf,
    pub handle: Option<NodeHandle>,
    pub lease: Option<crate::read_only_file::ReadOnlyFileLease>,
    pub version: Option<CodeStamp>,
    pub directory_version: Option<crate::directory_version::DirectoryVersion>,
    pub file_version: Option<FileVersion>,
    pub sd: Vec<u32>,
    pub sha256: Option<[u8; 32]>,
    pub names: Vec<String>,
    names_captured: bool,
    pub link: Option<PathBuf>,
    pub link_version: Option<crate::read_link::LinkVersion>,
    pub case_sensitive: Option<bool>,
}
impl CodeNode {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            handle: None,
            lease: None,
            version: None,
            directory_version: None,
            file_version: None,
            sd: Vec::new(),
            sha256: None,
            names: Vec::new(),
            names_captured: false,
            link: None,
            link_version: None,
            case_sensitive: None,
        }
    }
    pub fn handle(&self) -> Result<&OwnedHandle> {
        self.handle
            .as_ref()
            .map(NodeHandle::original)
            .context("code handle not registered")
    }
    pub fn open_original(
        &mut self,
        original: &OwnedHandle,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.handle.is_none(),
            "original root owner already registered"
        );
        guard()?;
        let before = stamp(original)?;
        self.handle = Some(NodeHandle::Child(
            crate::no_reparse_dir::reopen_original_read(original, !before.directory)?,
        ));
        guard()?;
        ensure!(
            stamp(self.handle()?)? == before && crate::original_child::tag(self.handle()?)? == 0,
            "original root changed during synchronous reopen"
        );
        if before.directory {
            let Some(NodeHandle::Child(handle)) = self.handle.take() else {
                unreachable!()
            };
            self.handle = Some(NodeHandle::Directory(handle.into_directory()));
        } else {
            self.lease = Some(crate::read_only_file::ReadOnlyFileLease::reopen(original)?);
            guard()?;
            let version = crate::read_only_file::FileVersion::read(
                self.lease
                    .as_ref()
                    .expect("registered original root lease")
                    .borrowed_handle()?,
            )?;
            ensure!(
                version.volume_serial_number == before.volume && version.file_id == before.id,
                "original root lease FullID differs"
            );
        }
        guard()?;
        ensure!(
            stamp(original)? == before && stamp(self.handle()?)? == before,
            "original root metadata changed during reopen"
        );
        Ok(())
    }
    pub fn open_child(
        &mut self,
        parent: &CodeNode,
        name: &str,
        acl_access: u32,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.handle.is_none() && self.path == parent.path.join(name),
            "child owner/path already differs"
        );
        guard()?;
        let sensitive = crate::original_child::case_sensitive(parent.handle()?)?;
        ensure!(
            parent.case_sensitive == Some(sensitive),
            "original parent case baseline changed"
        );
        self.handle = Some(NodeHandle::Child(
            crate::no_reparse_dir::open_relative_child(
                parent.handle()?,
                name,
                sensitive,
                acl_access,
                false,
            )?,
        ));
        guard()?;
        ensure!(
            crate::original_child::case_sensitive(parent.handle()?)? == sensitive,
            "original parent case flags changed during child open"
        );
        let before = stamp(self.handle()?)?;
        let tag = crate::original_child::tag(self.handle()?)?;
        if tag == 0 && before.directory {
            let Some(NodeHandle::Child(original)) = self.handle.take() else {
                unreachable!()
            };
            self.handle = Some(NodeHandle::Directory(original.into_directory()));
        }
        if tag == 0 && !before.directory {
            self.lease = Some(crate::read_only_file::ReadOnlyFileLease::open_relative(
                parent.handle()?,
                name,
                sensitive,
            )?);
            guard()?;
            let original = crate::read_only_file::FileVersion::read(
                self.lease
                    .as_ref()
                    .expect("registered child lease")
                    .borrowed_handle()?,
            )?;
            ensure!(
                original.volume_serial_number == before.volume
                    && original.file_id == before.id
                    && crate::original_child::case_sensitive(parent.handle()?)? == sensitive,
                "original relative lease identity/parent changed"
            );
        }
        ensure!(
            stamp(self.handle()?)? == before,
            "original child changed during classification"
        );
        guard()
    }
    fn directory(&mut self) -> Result<&mut crate::no_reparse_dir::ListDirectoryHandle> {
        match self.handle.as_mut() {
            Some(NodeHandle::Directory(directory)) => Ok(directory),
            _ => anyhow::bail!("original synchronous directory handle not registered"),
        }
    }
    pub fn read_names(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        let sensitive = crate::original_child::case_sensitive(self.handle()?)?;
        ensure!(
            self.case_sensitive.is_none_or(|old| old == sensitive),
            "original directory case baseline changed"
        );
        let names = crate::read_directory::capture(self.directory()?, guard)?;
        ensure!(
            crate::original_child::case_sensitive(self.handle()?)? == sensitive,
            "original directory case flags changed during enumeration"
        );
        self.names = names;
        self.names_captured = true;
        self.case_sensitive = Some(sensitive);
        Ok(())
    }
    fn directory_fact(
        &self,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Option<crate::directory_version::DirectoryVersion>> {
        match self.handle.as_ref() {
            Some(NodeHandle::Directory(directory)) => {
                crate::directory_version::DirectoryVersion::read(directory, guard).map(Some)
            }
            _ => Ok(None),
        }
    }
    fn link_fact(
        &self,
        before: &CodeStamp,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Option<crate::read_link::LinkVersion>> {
        if before.attributes & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            == 0
        {
            return Ok(None);
        }
        match self.handle.as_ref() {
            Some(NodeHandle::Child(child)) => {
                crate::read_link::LinkVersion::read(child, guard).map(Some)
            }
            _ => anyhow::bail!("original synchronous link handle not registered"),
        }
    }
    pub fn current_facts(&mut self, guard: &impl Fn() -> Result<()>) -> Result<NodeFacts> {
        guard()?;
        let before = stamp(self.handle()?)?;
        let directory = self.directory_fact(guard)?;
        let link = self.link_fact(&before, guard)?;
        let file = self
            .lease
            .as_ref()
            .map(|lease| FileVersion::read(lease.borrowed_handle()?))
            .transpose()?;
        ensure!(
            directory.as_ref().is_none_or(|fact| fact.stamp == before),
            "directory version differs from original code stamp"
        );
        let sensitive = if directory.is_some() {
            Some(crate::original_child::case_sensitive(self.handle()?)?)
        } else {
            None
        };
        let names = if self.names_captured {
            Some(crate::read_directory::capture(self.directory()?, guard)?)
        } else {
            None
        };
        let sd = AclSd::read(self.handle()?.as_handle(), guard)?;
        ensure!(
            (20..=65536).contains(&(sd.raw.len() * size_of::<u32>()))
                && sd.control & windows_sys::Win32::Security::SE_SELF_RELATIVE != 0,
            "code descriptor exceeds original metadata budget or is not self relative"
        );
        guard()?;
        ensure!(
            self.directory_fact(guard)? == directory
                && self.link_fact(&before, guard)? == link
                && self
                    .lease
                    .as_ref()
                    .map(|lease| FileVersion::read(lease.borrowed_handle()?))
                    .transpose()?
                    == file
                && (sensitive.is_none()
                    || Some(crate::original_child::case_sensitive(self.handle()?)?) == sensitive)
                && stamp(self.handle()?)? == before,
            "code metadata changed while capturing SD"
        );
        Ok(NodeFacts {
            version: before,
            sd,
            directory,
            link,
            file,
            names,
            case_sensitive: sensitive,
        })
    }
    pub fn prepared_facts(&self, guard: &impl Fn() -> Result<()>) -> Result<NodeFacts> {
        Ok(NodeFacts {
            version: self
                .version
                .clone()
                .context("prepared node version absent")?,
            sd: crate::acl_inherit::saved(&self.sd, guard)?,
            directory: self.directory_version.clone(),
            link: self.link_version.clone(),
            file: self.file_version.clone(),
            names: self.names_captured.then(|| self.names.clone()),
            case_sensitive: self.case_sensitive,
        })
    }
    pub fn snapshot(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        let facts = self.current_facts(guard)?;
        ensure!(
            self.case_sensitive
                .is_none_or(|original| Some(original) == facts.case_sensitive),
            "original code directory case baseline changed"
        );
        ensure!(
            self.link_version.as_ref().is_none_or(|original| facts
                .link
                .as_ref()
                .is_some_and(|now| original.raw == now.raw)),
            "original code link payload changed"
        );
        ensure!(
            facts
                .names
                .as_ref()
                .is_none_or(|names| *names == self.names),
            "original code directory members changed"
        );
        self.version = Some(facts.version);
        self.sd = facts.sd.raw;
        self.directory_version = facts.directory;
        self.file_version = facts.file;
        self.case_sensitive = facts.case_sensitive;
        self.link = facts.link.as_ref().map(|fact| PathBuf::from(&fact.target));
        self.link_version = facts.link;
        Ok(())
    }
    pub fn check(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        let facts = self.current_facts(guard)?;
        self.check_facts(&facts)
    }
    pub(crate) fn check_facts(&self, facts: &NodeFacts) -> Result<()> {
        if let Some(names) = &facts.names {
            if *names != self.names {
                let ordinary = |name: &&String| name.as_str() != "task-state.sqlite-journal";
                let mismatch = if names.iter().filter(ordinary).eq(self.names.iter().filter(ordinary)) {
                    NodeCheckFailure::TaskJournal
                } else {
                    NodeCheckFailure::Members
                };
                return Err(mismatch.into());
            }
        }
        ensure!(
            facts.sd.raw == self.sd && facts.case_sensitive == self.case_sensitive,
            NodeCheckFailure::Security
        );
        let same_object_facts = facts.file == self.file_version && facts.link == self.link_version;
        if !same_object_facts
            || Some(&facts.version) != self.version.as_ref()
            || facts.directory != self.directory_version
        {
            let metadata_only = same_object_facts
                && self.version.as_ref().is_some_and(|before| {
                    before.same_input_route_directory(&facts.version)
                })
                && self.directory_version.as_ref().zip(facts.directory.as_ref()).is_some_and(
                    |(before, after)| before.legacy_volume == after.legacy_volume
                        && before.legacy_index == after.legacy_index
                );
            return Err(if metadata_only {
                NodeCheckFailure::DirectoryMetadata
            } else {
                NodeCheckFailure::ObjectFacts
            }
            .into());
        }
        Ok(())
    }
    pub fn digest(&self, hash: &mut Sha256, root: &Path) -> Result<()> {
        hash.update(serde_json::to_vec(&(
            self.path.strip_prefix(root)?,
            &self.version,
            &self.sd,
            &self.sha256,
            &self.names,
            &self.link,
        ))?);
        Ok(())
    }
    pub fn close(&mut self) -> Result<()> {
        if let Some(lease) = &mut self.lease {
            lease.close()?;
        }
        self.lease = None;
        if let Some(handle) = self.handle.take() {
            crate::broker_retirement::close_handle(handle.into_original())?;
        }
        Ok(())
    }
}
