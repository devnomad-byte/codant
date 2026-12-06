//! Trusted acquisition of one Windows directory capability and its case facts.
//! CreateFileW/GetFinalPathNameByHandleW contracts and windows-sys 0.52.0:
//! https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilew
//! https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfinalpathnamebyhandlew

use crate::namespace::ReadMount;
use crate::native_path::ReadDirectory;
use crate::windows_path::{LogicalPath, invalid};
use std::fs::File;
use std::io;
use std::mem::{MaybeUninit, size_of};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::ptr;
use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_NAME_NORMALIZED,
    FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, FileAttributeTagInfo,
    GetFileInformationByHandleEx, GetFinalPathNameByHandleW, OPEN_EXISTING, READ_CONTROL,
    VOLUME_NAME_DOS,
};

const MAX_WIDE_PATH: usize = 32768;

/// The caller has already authorized the canonical logical root. No guest JSON
/// or supplied case flag can manufacture this object. Ancestors are host-only
/// lifetime pins; they are never registered as guest preopens.
pub struct CapturedDirectory {
    logical: String,
    directory: ReadDirectory,
    ancestors: Vec<ReadDirectory>,
    case_sensitive: Vec<bool>,
}

fn plain_directory(file: &File) -> io::Result<()> {
    let mut info = MaybeUninit::<FILE_ATTRIBUTE_TAG_INFO>::zeroed();
    // The buffer is exactly the SDK's FILE_ATTRIBUTE_TAG_INFO, and the File
    // owns this handle throughout the synchronous metadata query.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle() as HANDLE,
            FileAttributeTagInfo,
            info.as_mut_ptr().cast(),
            size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    if info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid(
            "Git root acquisition cannot traverse a reparse object",
        ));
    }
    if info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    Ok(())
}

fn volume_or_share(prefix: &str) -> io::Result<ReadDirectory> {
    let path = if let Some(unc) = prefix.strip_prefix("//") {
        format!("\\\\?\\UNC\\{}\\", unc.replace('/', "\\"))
    } else {
        format!("\\\\?\\{prefix}\\")
    };
    let mut wide: Vec<u16> = path.encode_utf16().collect();
    if wide.len() >= MAX_WIDE_PATH - 1 {
        return Err(invalid(
            "Git volume or share name exceeds the Windows path limit",
        ));
    }
    wide.push(0);
    // This is the only ambient open: just the volume/share root, never the
    // caller's multi-component target. NULL attributes forbid inheritance.
    // Omitting SHARE_DELETE pins this object against rename and deletion.
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES | READ_CONTROL,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            0,
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    if raw == 0 {
        return Err(invalid("CreateFileW returned no root handle"));
    }
    // Ownership transfers exactly once; every later failure drops this File.
    let file = unsafe { File::from_raw_handle(raw as _) };
    plain_directory(&file)?;
    let directory = ReadDirectory::capture(file)?;

    // A DOS alias may conceal a directory path (SUBST). Require an actual
    // volume/share starting point so no physical ancestor escapes this walk.
    // A drive mapping to a share root is fine: the logical spelling stays the
    // caller's spelling, while all authority remains on the acquired object.
    let mut final_name = vec![0u16; MAX_WIDE_PATH];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            directory.as_file().as_raw_handle() as HANDLE,
            final_name.as_mut_ptr(),
            final_name.len() as u32,
            FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
        )
    };
    if length == 0 {
        return Err(io::Error::last_os_error());
    }
    if length as usize >= final_name.len() {
        return Err(invalid(
            "Resolved Git volume or share name exceeds its bound",
        ));
    }
    let final_name = String::from_utf16(&final_name[..length as usize])
        .map_err(|_| invalid("Git volume or share name is not Unicode"))?;
    if !LogicalPath::absolute(&final_name)?.components.is_empty() {
        return Err(invalid(
            "Git root alias hides unobserved directory ancestors",
        ));
    }
    plain_directory(directory.as_file())?;
    directory.case_sensitive()?;
    Ok(directory)
}

impl CapturedDirectory {
    pub fn capture(logical: &str) -> io::Result<Self> {
        let parsed = LogicalPath::absolute(logical)?;
        if parsed.text() != logical || parsed.components.is_empty() {
            return Err(invalid(
                "Git grant requires a canonical exact directory root",
            ));
        }
        let mut current = volume_or_share(&parsed.prefix)?;
        let mut ancestors = Vec::with_capacity(parsed.components.len());
        let mut case_sensitive = Vec::with_capacity(parsed.components.len());
        for component in &parsed.components {
            plain_directory(current.as_file())?;
            let sensitive = current.case_sensitive()?;
            // child() uses NtCreateFile relative to this original handle, for
            // one component only, with OPEN_REPARSE_POINT and no SHARE_DELETE.
            let child = current.child(component)?;
            plain_directory(child.as_file())?;
            let next = child.into_directory()?;
            if current.case_sensitive()? != sensitive {
                return Err(invalid("Git containing-directory case rule changed"));
            }
            ancestors.push(current);
            case_sensitive.push(sensitive);
            current = next;
        }

        // ReOpenFile captures the same final object with the existing readonly
        // capability policy. Do not reopen the authorized root by pathname.
        let identity = current.identity();
        let directory = ReadDirectory::capture(current.try_clone_file()?)?;
        if directory.identity() != identity {
            return Err(invalid(
                "Git final directory identity changed during capture",
            ));
        }
        let captured = Self {
            logical: logical.to_owned(),
            directory,
            ancestors,
            case_sensitive,
        };
        captured.check()?;
        Ok(captured)
    }

    fn check(&self) -> io::Result<()> {
        for (ancestor, &sensitive) in self.ancestors.iter().zip(&self.case_sensitive) {
            plain_directory(ancestor.as_file())?;
            // This also rechecks the original FileID/type held by ReadDirectory.
            if ancestor.case_sensitive()? != sensitive {
                return Err(invalid(
                    "Captured Git containing-directory case rule changed",
                ));
            }
        }
        plain_directory(self.directory.as_file())?;
        self.directory.case_sensitive()?;
        Ok(())
    }

    pub fn directory(&self) -> &ReadDirectory {
        &self.directory
    }

    pub fn logical(&self) -> &str {
        &self.logical
    }

    pub fn into_mount(self) -> io::Result<ReadMount> {
        self.check()?;
        let Self {
            logical,
            directory,
            ancestors,
            case_sensitive,
        } = self;
        Ok(ReadMount::new(&logical, case_sensitive, directory)?.with_ancestors(ancestors))
    }

    /// Project a frozen physical directory at an already-captured original
    /// logical location. Both acquisitions stay pinned; no string grants access.
    pub fn project(self, original: CapturedDirectory) -> io::Result<ReadMount> {
        self.check()?;
        original.check()?;
        let Self {
            directory,
            mut ancestors,
            ..
        } = self;
        let Self {
            logical,
            directory: original_directory,
            ancestors: original_ancestors,
            case_sensitive,
        } = original;
        ancestors.extend(original_ancestors);
        ancestors.push(original_directory);
        Ok(ReadMount::new(&logical, case_sensitive, directory)?.with_ancestors(ancestors))
    }
}
