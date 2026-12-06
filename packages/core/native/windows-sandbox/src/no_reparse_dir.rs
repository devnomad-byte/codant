// Adapted from OpenAI Codex; see source-provenance.json.
//! Opens local directories without traversing reparse points. Callers choose
//! access, sharing, and creation behavior and retain handles for their operation.
//! Handle-relative guard files keep pinned directories from becoming reparses.

use anyhow::Context;
use anyhow::Result;
use anyhow::bail;
use anyhow::ensure;
use rand::RngCore;
use std::ffi::OsStr;
use std::ffi::c_void;
use std::mem::size_of;
use std::mem::size_of_val;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::io::BorrowedHandle;
use std::os::windows::io::FromRawHandle;
use std::os::windows::io::OwnedHandle;
use std::path::Component;
use std::path::Path;
use std::path::Prefix;
use std::ptr;
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
use windows_sys::Win32::Foundation::NTSTATUS;
use windows_sys::Win32::Foundation::RtlNtStatusToDosError;
use windows_sys::Win32::Foundation::UNICODE_STRING;
use windows_sys::Win32::Storage::FileSystem::DELETE;
use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL;
use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
use windows_sys::Win32::Storage::FileSystem::FILE_LIST_DIRECTORY;
use windows_sys::Win32::Storage::FileSystem::FILE_READ_DATA;
use windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_WRITE;
use windows_sys::Win32::Storage::FileSystem::FILE_TRAVERSE;
use windows_sys::Win32::Storage::FileSystem::QueryDosDeviceW;
use windows_sys::Win32::Storage::FileSystem::READ_CONTROL;
use windows_sys::Win32::Storage::FileSystem::SYNCHRONIZE;
use windows_sys::Win32::Storage::FileSystem::WRITE_DAC;
use windows_sys::Win32::Storage::FileSystem::WRITE_OWNER;
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK_0;
use windows_sys::Win32::System::Kernel::OBJ_CASE_INSENSITIVE;
use windows_sys::Win32::System::Kernel::OBJ_DONT_REPARSE;

pub(crate) const FILE_OPEN: u32 = 1;
pub(crate) const FILE_CREATE: u32 = 2;
pub(crate) const FILE_OPEN_IF: u32 = 3;
const FILE_DIRECTORY_FILE: u32 = 1;
const FILE_NON_DIRECTORY_FILE: u32 = 0x40;
const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x20;
const FILE_DELETE_ON_CLOSE: u32 = 0x1000;
const STATUS_REPARSE_POINT_ENCOUNTERED: NTSTATUS = 0xC000_050B_u32 as i32;

#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root_directory: HANDLE,
    object_name: *const UNICODE_STRING,
    attributes: u32,
    security_descriptor: *const c_void,
    security_quality_of_service: *const c_void,
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtCreateFile(
        file_handle: *mut HANDLE,
        desired_access: u32,
        object_attributes: *const ObjectAttributes,
        io_status_block: *mut IO_STATUS_BLOCK,
        allocation_size: *const i64,
        file_attributes: u32,
        share_access: u32,
        create_disposition: u32,
        create_options: u32,
        ea_buffer: *const c_void,
        ea_length: u32,
    ) -> NTSTATUS;
}

/// Whether a no-reparse open may create the final directory.
#[derive(Clone, Copy, Debug)]
pub enum DirectoryOpenDisposition {
    OpenExisting,
    OpenOrCreate,
}

/// Validates an absolute local-drive directory path without accessing the filesystem.
///
/// Relative components and alternate data streams are not directory targets.
pub fn validate_local_directory_path(path: &Path) -> Result<()> {
    ensure!(
        path.is_absolute(),
        "directory path must be absolute: {}",
        path.display()
    );
    let mut components = path.components();
    match components.next() {
        Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) => {}
        _ => bail!(
            "directory path must have a local disk prefix: {}",
            path.display()
        ),
    }
    for component in components {
        match component {
            Component::RootDir => {}
            Component::Normal(name) if !name.to_string_lossy().contains(':') => {}
            Component::Normal(_) => bail!("directory path cannot contain alternate data streams"),
            Component::ParentDir | Component::CurDir | Component::Prefix(_) => {
                bail!("directory path cannot contain relative or nested prefix components");
            }
        }
    }
    Ok(())
}

fn local_disk_nt_path(path: &Path) -> Result<Vec<u16>> {
    validate_local_directory_path(path)?;
    let offset = match path.components().next() {
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::VerbatimDisk(_)) => 4,
        _ => 0,
    };
    let source: Vec<u16> = path.as_os_str().encode_wide().collect();
    let drive = [source[offset], u16::from(b':'), 0];
    let mut mapping = vec![0_u16; 32_768];
    // Windows 10 applies OBJ_DONT_REPARSE to the Object Manager's drive alias.
    // Resolve that alias alone. NtCreateFile still verifies all file path components.
    let written = unsafe { QueryDosDeviceW(drive.as_ptr(), mapping.as_mut_ptr(), mapping.len() as u32) };
    if written == 0 {
        return Err(std::io::Error::last_os_error()).context("resolve local disk drive");
    }
    let end = mapping
        .get(..written as usize)
        .and_then(|names| names.iter().position(|unit| *unit == 0))
        .context("invalid local disk mapping")?;
    mapping.truncate(end);
    let volume = br"\Device\HarddiskVolume";
    let direct = mapping.split_at_checked(volume.len()).is_some_and(|(prefix, number)| {
        prefix.iter().zip(volume).all(|(&unit, expected)| {
            u8::try_from(unit).is_ok_and(|unit| unit.eq_ignore_ascii_case(expected))
        }) && !number.is_empty()
            && number.iter().all(|unit| (u16::from(b'0')..=u16::from(b'9')).contains(unit))
    });
    ensure!(direct, "drive does not map directly to a disk volume");
    mapping.extend(source.into_iter().skip(offset + 2).map(|unit| {
        if unit == u16::from(b'/') { u16::from(b'\\') } else { unit }
    }));
    mapping.push(0);
    Ok(mapping)
}

/// Opens a directory without following a reparse point in any path component.
/// Parent directories must exist even when creating the final directory.
///
/// Retain the handle through handle-based security mutations. To also prevent
/// renaming or deleting the directory, omit `FILE_SHARE_DELETE` and request
/// access that participates in sharing checks, such as `FILE_TRAVERSE`.
pub fn open_directory_no_reparse(
    path: &Path,
    desired_access: u32,
    share_access: u32,
    disposition: DirectoryOpenDisposition,
) -> Result<OwnedHandle> {
    let mut nt_path = local_disk_nt_path(path)?;
    open_no_reparse(
        /*root_directory*/ 0,
        &mut nt_path,
        desired_access,
        share_access,
        match disposition {
            DirectoryOpenDisposition::OpenExisting => FILE_OPEN,
            DirectoryOpenDisposition::OpenOrCreate => FILE_OPEN_IF,
        },
        FILE_DIRECTORY_FILE,
    )
    .with_context(|| format!("open directory {}", path.display()))
}

/// Pin either an existing file or directory without following any reparse component.
pub fn open_node_no_reparse(path: &Path, desired_access: u32) -> Result<OwnedHandle> {
    open_existing_node_no_reparse(
        path,
        desired_access,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        0,
    )
}

/// Only the dedicated synchronous directory opener can issue this cursor.
pub(crate) struct ListDirectoryHandle(OwnedHandle);
impl ListDirectoryHandle {
    pub fn original(&self) -> &OwnedHandle {
        &self.0
    }
    pub fn into_original(self) -> OwnedHandle {
        self.0
    }
}

/// A directory cursor is never issued from an asynchronous metadata-only open.
pub(crate) fn open_list_directory_no_reparse(
    path: &Path,
    acl_access: u32,
) -> Result<ListDirectoryHandle> {
    ensure!(
        acl_access & !(WRITE_DAC | WRITE_OWNER) == 0,
        "invalid directory ACL access"
    );
    Ok(ListDirectoryHandle(open_existing_node_no_reparse(
        path,
        FILE_LIST_DIRECTORY
            | FILE_READ_ATTRIBUTES
            | READ_CONTROL
            | FILE_TRAVERSE
            | SYNCHRONIZE
            | acl_access,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
    )?))
}

/// A synchronous no-follow child, registered by its owner before querying it.
pub(crate) struct ChildHandle(OwnedHandle);
impl ChildHandle {
    pub fn original(&self) -> &OwnedHandle {
        &self.0
    }
    pub fn into_original(self) -> OwnedHandle {
        self.0
    }
    pub fn into_directory(self) -> ListDirectoryHandle {
        ListDirectoryHandle(self.0)
    }
}

pub(crate) fn open_relative_child(
    parent: &OwnedHandle,
    name: &str,
    sensitive: bool,
    acl_access: u32,
    regular: bool,
) -> Result<ChildHandle> {
    ensure!(
        !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\', ':', '\0']),
        "invalid literal child component"
    );
    ensure!(
        acl_access & !(WRITE_DAC | WRITE_OWNER) == 0,
        "invalid child ACL access"
    );
    let mut name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    Ok(ChildHandle(open_with_attributes(
        parent.as_raw_handle() as HANDLE,
        &mut name,
        FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE | acl_access,
        if regular {
            FILE_SHARE_READ
        } else {
            FILE_SHARE_READ | FILE_SHARE_WRITE
        },
        FILE_OPEN,
        0x0020_0000
            | FILE_SYNCHRONOUS_IO_NONALERT
            | if regular { FILE_NON_DIRECTORY_FILE } else { 0 },
        if sensitive {
            0
        } else {
            OBJ_CASE_INSENSITIVE as u32
        },
        None,
    )?))
}

/// Reopen exactly the original file object; the empty name is not a pathname lookup.
pub(crate) fn reopen_original_read(original: &OwnedHandle, regular: bool) -> Result<ChildHandle> {
    Ok(ChildHandle(open_with_attributes(
        original.as_raw_handle() as HANDLE,
        &mut [0],
        FILE_READ_DATA
            | FILE_READ_ATTRIBUTES
            | READ_CONTROL
            | SYNCHRONIZE
            | if regular { 0 } else { FILE_TRAVERSE },
        if regular {
            FILE_SHARE_READ
        } else {
            FILE_SHARE_READ | FILE_SHARE_WRITE
        },
        FILE_OPEN,
        0x0020_0000
            | FILE_SYNCHRONOUS_IO_NONALERT
            | if regular {
                FILE_NON_DIRECTORY_FILE
            } else {
                FILE_DIRECTORY_FILE
            },
        0,
        None,
    )?))
}

/// A synchronous data-read handle whose share mode excludes writers and deletion.
pub fn open_read_only_file_no_reparse(path: &Path) -> Result<OwnedHandle> {
    open_existing_node_no_reparse(
        path,
        FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE,
        FILE_SHARE_READ,
        FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
    )
}

fn open_existing_node_no_reparse(
    path: &Path,
    desired_access: u32,
    share_access: u32,
    create_options: u32,
) -> Result<OwnedHandle> {
    let mut nt_path = local_disk_nt_path(path)?;
    open_no_reparse(0, &mut nt_path, desired_access, share_access, FILE_OPEN, create_options)
}

/// Like `open_existing_node_no_reparse`, but reports absence only when the
/// final NT file open says the node or one of its path components is missing.
/// Drive mapping and path validation errors remain hard failures.
pub(crate) fn open_existing_node_no_reparse_if_missing(
    path: &Path,
    desired_access: u32,
    share_access: u32,
    create_options: u32,
) -> Result<Option<OwnedHandle>> {
    let mut nt_path = local_disk_nt_path(path)?;
    match open_no_reparse(0, &mut nt_path, desired_access, share_access, FILE_OPEN, create_options) {
        Ok(handle) => Ok(Some(handle)),
        Err(error) if is_missing_nt_open(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

fn is_missing_nt_open(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        cause
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    })
}

#[cfg(test)]
mod missing_open_tests {
    #[test]
    fn only_nt_open_not_found_is_treated_as_absence() {
        let missing = anyhow::Error::new(std::io::Error::from(std::io::ErrorKind::NotFound));
        let denied = anyhow::Error::new(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        assert!(super::is_missing_nt_open(&missing));
        assert!(!super::is_missing_nt_open(&denied));
    }
}

/// Open only the fixed setup record names relative to their original directories.
pub(crate) fn open_setup_file(
    parent: &OwnedHandle,
    name: &str,
    access: u32,
    disposition: u32,
) -> Result<std::fs::File> {
    ensure!(
        matches!(name, "accounts-v2.json" | "setup-v2.json" | "setup-events.jsonl"),
        "invalid setup record name"
    );
    let mut name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let held = open_no_reparse(
        parent.as_raw_handle() as HANDLE,
        &mut name,
        access | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ,
        disposition,
        FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
    )?;
    let metadata = crate::checker_code_node::stamp(&held)?;
    ensure!(
        !metadata.directory && metadata.links == 1 && metadata.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "setup record is not an original regular file"
    );
    Ok(std::fs::File::from(held))
}

/// Open or exclusively create one ordinary setup ancestor relative to its pinned parent.
/// A new intermediate directory intentionally receives the platform's inherited ACL.
pub(crate) fn setup_child_directory(
    parent: &OwnedHandle,
    name: &OsStr,
    create: bool,
    final_root: bool,
) -> Result<OwnedHandle> {
    let literal = name.to_str().context("setup child name is not UTF-8")?;
    ensure!(
        !literal.is_empty()
            && literal != "."
            && literal != ".."
            && !literal.contains(['/', '\\', ':', '\0'])
            && !literal.ends_with(['.', ' ']),
        "invalid setup child basename"
    );
    let mut name: Vec<u16> = name.encode_wide().chain(Some(0)).collect();
    open_no_reparse(
        parent.as_raw_handle() as HANDLE,
        &mut name,
        FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE
            | if final_root { READ_CONTROL } else { 0 },
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        if create { FILE_CREATE } else { FILE_OPEN },
        FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
    )
}

/// Open or create a fixed private provisioning directory relative to its pinned parent.
pub(crate) fn open_setup_directory_for_provision(
    parent: &OwnedHandle,
    name: &str,
) -> Result<OwnedHandle> {
    ensure!(matches!(name, "sandbox" | "secrets" | "state" | "runtime"), "invalid setup directory name");
    let mut name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    open_no_reparse(
        parent.as_raw_handle() as HANDLE,
        &mut name,
        FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE | READ_CONTROL | WRITE_DAC | WRITE_OWNER,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        FILE_OPEN_IF,
        FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
    )
}

/// Creates only one absent protected name relative to the original workspace handle.
pub(crate) fn create_metadata_directory(parent: &OwnedHandle, name: &OsStr) -> Result<OwnedHandle> {
    ensure!(
        matches!(name.to_str(), Some(".git" | ".codant" | ".agents")),
        "invalid protected child name"
    );
    let mut name: Vec<u16> = name.encode_wide().chain(Some(0)).collect();
    open_no_reparse(
        parent.as_raw_handle() as HANDLE,
        &mut name,
        READ_CONTROL
            | windows_sys::Win32::Storage::FileSystem::WRITE_DAC
            | FILE_READ_ATTRIBUTES
            | windows_sys::Win32::Storage::FileSystem::FILE_TRAVERSE
            | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        FILE_CREATE,
        FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
    )
}

/// Creates one fresh host-private child with its final protected DACL atomically.
pub(crate) fn create_private_child(
    parent: &OwnedHandle,
    name: &OsStr,
    host: &str,
) -> Result<OwnedHandle> {
    create_profile_child(parent, name, host, None)
}

/// Exclusively create a fixed private store file under its already pinned parent.
pub(crate) fn create_private_storage_file(
    parent: &OwnedHandle,
    name: &str,
    host: &str,
) -> Result<OwnedHandle> {
    ensure!(matches!(name, "command-rules.sqlite" | "input-queue.sqlite")
        || name.ends_with(".jsonl") && !name.contains(['/', '\\', ':', '\0']), "invalid private store file");
    create_private_file(
        parent,
        name,
        host,
        READ_CONTROL | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
    )
}

/// Create one original active record. Its retained handle is the only retirement authority.
pub(crate) fn create_business_record(
    parent: &OwnedHandle,
    name: &str,
    host: &str,
) -> Result<OwnedHandle> {
    ensure!(
        name.strip_suffix(".json").is_some_and(|hash| {
            hash.len() == 64
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }),
        "invalid business record name"
    );
    create_private_file(
        parent,
        name,
        host,
        windows_sys::Win32::Foundation::GENERIC_READ
            | windows_sys::Win32::Foundation::GENERIC_WRITE
            | DELETE
            | SYNCHRONIZE,
        FILE_SHARE_READ,
    )
}

fn create_private_file(
    parent: &OwnedHandle,
    name: &str,
    host: &str,
    access: u32,
    share: u32,
) -> Result<OwnedHandle> {
    let descriptor = crate::security::descriptor(&format!(
        "O:{host}D:P(A;;GA;;;{host})(A;;GA;;;SY)(A;;GA;;;BA)"
    ))?;
    let mut name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    open_with_attributes(
        parent.as_raw_handle() as HANDLE,
        &mut name,
        access,
        share,
        FILE_CREATE,
        FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
        OBJ_CASE_INSENSITIVE as u32 | OBJ_DONT_REPARSE as u32,
        Some(&descriptor),
    )
}

/// Fresh exact checker input; only the internally selected account acquires RX.
pub(crate) fn create_checker_input_child(
    parent: &OwnedHandle,
    name: &OsStr,
    host: &str,
    selected: &str,
) -> Result<OwnedHandle> {
    let _validated = crate::token::LocalSid::from_string(selected)?;
    create_profile_child(parent, name, host, Some(selected))
}

fn create_profile_child(
    parent: &OwnedHandle,
    name: &OsStr,
    host: &str,
    selected: Option<&str>,
) -> Result<OwnedHandle> {
    let literal = name.to_str().context("private child name is not UTF-8")?;
    ensure!(
        !literal.is_empty()
            && literal != "."
            && literal != ".."
            && !literal.contains(['/', '\\', ':', '\0'])
            && !literal.ends_with(['.', ' ']),
        "invalid private child basename"
    );
    let rx = selected.map_or(String::new(), |sid| format!("(A;OICI;0x1200a9;;;{sid})"));
    let descriptor = crate::security::descriptor(&format!(
        "O:{host}D:P(A;OICI;GA;;;{host})(A;OICI;GA;;;SY)(A;OICI;GA;;;BA){rx}"
    ))?;
    let mut name: Vec<u16> = name.encode_wide().chain(Some(0)).collect();
    open_with_attributes(
        parent.as_raw_handle() as HANDLE,
        &mut name,
        READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE
            | if selected.is_some() { windows_sys::Win32::Storage::FileSystem::WRITE_DAC } else { 0 },
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        FILE_CREATE,
        FILE_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT,
        OBJ_CASE_INSENSITIVE as u32 | OBJ_DONT_REPARSE as u32,
        Some(&descriptor),
    )
}

/// Keeps a directory nonempty, preventing in-place reparse conversion while the
/// returned handle is held. The fresh file cannot be renamed or deleted by other
/// opens and uses delete-on-close cleanup after the guard and its duplicates close.
///
/// Creation is relative to the pinned directory, never to its mutable pathname.
/// The caller must still validate that pathname after installing the guard and
/// retain its directory pins alongside the guard throughout privileged work.
pub fn create_directory_guard(directory: BorrowedHandle<'_>) -> Result<OwnedHandle> {
    let mut random = [0_u8; 8];
    rand::rngs::OsRng
        .try_fill_bytes(&mut random)
        .context("generate sandbox directory guard name")?;
    let guard_id = u64::from_le_bytes(random);
    let name = format!(".codex-provisioning-{guard_id:016x}.guard");
    let mut name: Vec<u16> = OsStr::new(&name).encode_wide().chain(Some(0)).collect();
    open_no_reparse(
        directory.as_raw_handle() as HANDLE,
        &mut name,
        FILE_READ_DATA | DELETE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        FILE_CREATE,
        FILE_NON_DIRECTORY_FILE | FILE_DELETE_ON_CLOSE,
    )
    .context("create sandbox directory guard")
}

/// One original setup may own the data root at a time; never open an existing guard.
pub(crate) fn create_setup_guard(directory: BorrowedHandle<'_>) -> Result<OwnedHandle> {
    let mut name: Vec<u16> = OsStr::new(".codant-sandbox-setup-v2.guard")
        .encode_wide()
        .chain(Some(0))
        .collect();
    open_no_reparse(
        directory.as_raw_handle() as HANDLE,
        &mut name,
        FILE_READ_DATA | DELETE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        FILE_CREATE,
        FILE_NON_DIRECTORY_FILE | FILE_DELETE_ON_CLOSE,
    )
    .context("create exclusive setup root guard")
}

pub(crate) fn open_no_reparse(
    root_directory: HANDLE,
    name: &mut [u16],
    desired_access: u32,
    share_access: u32,
    disposition: u32,
    create_options: u32,
) -> Result<OwnedHandle> {
    open_with_attributes(
        root_directory,
        name,
        desired_access,
        share_access,
        disposition,
        create_options,
        OBJ_CASE_INSENSITIVE as u32 | OBJ_DONT_REPARSE as u32,
        None,
    )
}

fn open_with_attributes(
    root_directory: HANDLE,
    name: &mut [u16],
    desired_access: u32,
    share_access: u32,
    disposition: u32,
    create_options: u32,
    attributes: u32,
    descriptor: Option<&crate::security::OwnedDescriptor>,
) -> Result<OwnedHandle> {
    let name_length = u16::try_from((name.len() - 1) * size_of::<u16>())
        .context("no-reparse path is too long")?;
    let maximum_length = u16::try_from(size_of_val(name)).context("no-reparse path is too long")?;
    let object_name = UNICODE_STRING {
        Length: name_length,
        MaximumLength: maximum_length,
        Buffer: name.as_mut_ptr(),
    };
    let object_attributes = ObjectAttributes {
        length: size_of::<ObjectAttributes>() as u32,
        root_directory,
        object_name: &object_name,
        attributes,
        security_descriptor: descriptor.map_or(ptr::null(), |sd| sd.0.cast_const()),
        security_quality_of_service: ptr::null(),
    };
    let mut io_status_block = IO_STATUS_BLOCK {
        Anonymous: IO_STATUS_BLOCK_0 { Status: 0 },
        Information: 0,
    };
    let mut handle = 0;
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            desired_access,
            &object_attributes,
            &mut io_status_block,
            ptr::null(),
            FILE_ATTRIBUTE_NORMAL,
            share_access,
            disposition,
            create_options,
            ptr::null(),
            /*ea_length*/ 0,
        )
    };
    if status < 0 {
        if status == STATUS_REPARSE_POINT_ENCOUNTERED {
            bail!("path contains a reparse point");
        }
        let error = unsafe { RtlNtStatusToDosError(status) };
        return Err(std::io::Error::from_raw_os_error(error as i32)).context("NtCreateFile");
    }
    ensure!(
        handle != 0 && handle != INVALID_HANDLE_VALUE,
        "NtCreateFile returned an invalid handle"
    );
    Ok(unsafe { OwnedHandle::from_raw_handle(handle as *mut c_void) })
}
