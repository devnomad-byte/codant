//! Host-owned discovery index only. Records never issue read or write permission.
use crate::{
    checker_code_lock::CodeLock, checker_code_node::stamp, checker_code_protocol::CodeDomain,
    checker_code_tree::CodeTree,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
        io::{AsHandle, AsRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    time::Instant,
};
use windows_sys::Win32::{
    Foundation::HANDLE,
    Storage::FileSystem::*,
    UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath},
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CodeRecord {
    pub host_executable: PathBuf,
    pub root: PathBuf,
    pub manifest_sha256: String,
    pub root_volume: String,
    pub root_file_id: String,
}

/// Windows may preserve the `\\?\` spelling for long local paths while
/// `dunce::canonicalize` removes it for shorter paths. Treat only that exact
/// local-disk spelling change as the same lexical route; do not fold path
/// component case, separators, dot components, UNC paths, or device aliases.
fn path_key(path: &Path) -> Option<Vec<u16>> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    const VERBATIM: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    let is_disk = wide.len() >= 7
        && wide[..4] == VERBATIM
        && matches!(wide[4], 65..=90 | 97..=122)
        && wide[5] == b':' as u16
        && wide[6] == b'\\' as u16;
    let key = if is_disk {
        wide[4..].to_vec()
    } else {
        wide
    };
    if key.len() < 3
        || !matches!(key[0], 65..=90 | 97..=122)
        || key[1] != b':' as u16
        || key[2] != b'\\' as u16
    {
        return None;
    }
    let mut component = 3;
    for index in 3..key.len() {
        match key[index] {
            value if value == b'/' as u16 || value == 0 || value == b':' as u16 => return None,
            value if value == b'\\' as u16 => {
                if index == component
                    || matches!(&key[component..index], [v] if *v == b'.' as u16)
                    || matches!(&key[component..index], [a, b] if *a == b'.' as u16 && *b == b'.' as u16)
                {
                    return None;
                }
                component = index + 1;
            }
            _ => {}
        }
    }
    if component < key.len() {
        if matches!(&key[component..], [v] if *v == b'.' as u16)
            || matches!(&key[component..], [a, b] if *a == b'.' as u16 && *b == b'.' as u16)
        {
            return None;
        }
    } else if key.len() > 3 {
        return None;
    }
    Some(key)
}

pub(crate) fn same_path(left: &Path, right: &Path) -> bool {
    path_key(left).is_some() && path_key(left) == path_key(right)
}

fn comparison_key(path: &Path) -> Option<Vec<u16>> {
    let mut key = path_key(path).or_else(|| legacy_comparison_key(path))?;
    // Overlap checks are conservative and case-insensitive; authority admission
    // continues to use the exact spelling checks above.
    for unit in &mut key {
        if (b'A' as u16..=b'Z' as u16).contains(unit) {
            *unit += 32;
        }
    }
    Some(key)
}

/// Normalize old registry spellings for overlap detection only. This never
/// produces a path that is opened or used to issue authority; a relevant old
/// record must still pass no-reparse FullID validation in `registered_root`.
fn legacy_comparison_key(path: &Path) -> Option<Vec<u16>> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    const VERBATIM: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    let is_verbatim_disk = wide.len() >= 7
        && wide[..4] == VERBATIM
        && matches!(wide[4], 65..=90 | 97..=122)
        && wide[5] == b':' as u16
        && wide[6] == b'\\' as u16;
    let source = if is_verbatim_disk { &wide[4..] } else { &wide[..] };
    if source.len() < 3
        || !matches!(source[0], 65..=90 | 97..=122)
        || source[1] != b':' as u16
        || source[2] != b'\\' as u16
    {
        return None;
    }
    let mut components: Vec<&[u16]> = Vec::new();
    let mut start = 3;
    for index in 3..=source.len() {
        if index != source.len()
            && source[index] != b'\\' as u16
            && source[index] != b'/' as u16
        {
            if source[index] == 0 || source[index] == b':' as u16 {
                return None;
            }
            continue;
        }
        let part = &source[start..index];
        if !part.is_empty() && !matches!(part, [v] if *v == b'.' as u16) {
            if matches!(part, [a, b] if *a == b'.' as u16 && *b == b'.' as u16) {
                components.pop()?;
            } else {
                components.push(part);
            }
        }
        start = index + 1;
    }
    let mut key = vec![source[0], b':' as u16, b'\\' as u16];
    if (b'a' as u16..=b'z' as u16).contains(&key[0]) {
        key[0] -= 32;
    }
    for (index, part) in components.iter().enumerate() {
        if index > 0 {
            key.push(b'\\' as u16);
        }
        key.extend_from_slice(part);
    }
    Some(key)
}

pub(crate) fn same_route(left: &Path, right: &Path) -> bool {
    comparison_key(left).is_some() && comparison_key(left) == comparison_key(right)
}

pub(crate) fn relative_route(parent: &Path, child: &Path) -> Option<PathBuf> {
    let parent = comparison_key(parent)?;
    let child = comparison_key(child)?;
    if child == parent {
        return Some(PathBuf::new());
    }
    if !child.starts_with(&parent)
        || (parent.last() != Some(&(b'\\' as u16))
            && child.get(parent.len()) != Some(&(b'\\' as u16)))
    {
        return None;
    }
    let start = parent.len() + usize::from(parent.last() != Some(&(b'\\' as u16)));
    Some(PathBuf::from(std::ffi::OsString::from_wide(&child[start..])))
}

pub(crate) fn path_spelling(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().collect()
}

pub(crate) fn exact_path_spelling(left: &Path, right: &Path) -> bool {
    left.as_os_str().encode_wide().eq(right.as_os_str().encode_wide())
}

fn contains_units(parent: &[u16], child: &[u16]) -> bool {
    child.starts_with(parent)
        && (child.len() == parent.len()
            || parent.last() == Some(&(b'\\' as u16))
            || child.get(parent.len()) == Some(&(b'\\' as u16)))
}

pub(crate) fn contains_path(parent: &Path, child: &Path) -> bool {
    let (Some(parent), Some(child)) = (comparison_key(parent), comparison_key(child)) else {
        return false;
    };
    contains_units(&parent, &child)
}

#[cfg(test)]
fn contains_exact_drive_path(parent: &Path, child: &Path) -> bool {
    let (Some(parent), Some(child)) = (path_key(parent), path_key(child)) else {
        return false;
    };
    contains_units(&parent, &child)
}

#[cfg(test)]
pub(crate) fn same_prefix_contains_path(parent: &Path, child: &Path) -> bool {
    let prefix = |path: &Path| {
        let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide.len() >= 7
            && wide[..4] == [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16]
            && matches!(wide[4], 65..=90 | 97..=122)
            && wide[5] == b':' as u16
            && wide[6] == b'\\' as u16
    };
    prefix(parent) == prefix(child) && contains_exact_drive_path(parent, child)
}

pub(crate) fn is_supported_path(path: &Path) -> bool {
    path_key(path).is_some()
}

pub(crate) fn canonical_spellings_equal(left: &Path, right: &Path) -> bool {
    exact_path_spelling(left, right) || verbatim_disk_alias(left, right)
}

/// Resolve a pathname only after its original object is pinned with the
/// local-disk no-reparse opener. The returned name is a comparison label; the
/// original handle remains the authority for later operations.
pub(crate) fn final_path_by_handle(handle: &impl AsRawHandle) -> Result<PathBuf> {
    let mut units = vec![0u16; 32_768];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            handle.as_raw_handle() as HANDLE,
            units.as_mut_ptr(),
            units.len() as u32,
            0,
        )
    };
    if length == 0 {
        return Err(std::io::Error::last_os_error()).context("resolve pinned local path name");
    }
    ensure!(
        (length as usize) < units.len(),
        "pinned local path name exceeds its metadata budget"
    );
    let path = PathBuf::from(std::ffi::OsString::from_wide(&units[..length as usize]));
    ensure!(
        is_supported_path(&path),
        "pinned object did not resolve to a supported local disk path"
    );
    Ok(path)
}

pub(crate) fn intersects_path(left: &Path, right: &Path) -> bool {
    contains_path(left, right) || contains_path(right, left)
}

fn same_code_record(left: &CodeRecord, right: &CodeRecord) -> bool {
    same_path(&left.host_executable, &right.host_executable)
        && same_path(&left.root, &right.root)
        && left.manifest_sha256 == right.manifest_sha256
        && left.root_volume == right.root_volume
        && left.root_file_id == right.root_file_id
}

fn verbatim_disk_alias(left: &Path, right: &Path) -> bool {
    if !is_supported_path(left) || !is_supported_path(right) {
        return false;
    }
    let left_units: Vec<u16> = left.as_os_str().encode_wide().collect();
    let right_units: Vec<u16> = right.as_os_str().encode_wide().collect();
    const VERBATIM: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    let left_verbatim = left_units.len() >= 7
        && left_units[..4] == VERBATIM
        && matches!(left_units[4], 65..=90 | 97..=122)
        && left_units[5] == b':' as u16
        && left_units[6] == b'\\' as u16;
    let right_verbatim = right_units.len() >= 7
        && right_units[..4] == VERBATIM
        && matches!(right_units[4], 65..=90 | 97..=122)
        && right_units[5] == b':' as u16
        && right_units[6] == b'\\' as u16;
    (left_verbatim && !right_verbatim && left_units[4..] == right_units)
        || (right_verbatim && !left_verbatim && right_units[4..] == left_units)
}

#[cfg(test)]
mod path_identity_tests {
    use super::{
        canonical_spellings_equal, contains_path, final_path_by_handle, is_supported_path,
        path_key, same_path, same_prefix_contains_path, verbatim_disk_alias,
    };
    use std::path::{Path, PathBuf};

    #[test]
    fn accepts_only_the_exact_verbatim_disk_prefix_alias() {
        let ordinary = Path::new(r"D:\fixture\root");
        let verbatim = Path::new(r"\\?\D:\fixture\root");
        assert!(verbatim_disk_alias(ordinary, verbatim));
        assert_eq!(path_key(ordinary), path_key(verbatim));
        assert!(contains_path(ordinary, Path::new(r"\\?\D:\fixture\root\child")));
        assert!(!contains_path(
            ordinary,
            Path::new(r"\\?\D:\fixture\root-other")
        ));
        assert!(!contains_path(
            ordinary,
            Path::new(r"\\?\D:\fixture\root\..\outside")
        ));
        assert!(!same_prefix_contains_path(
            ordinary,
            Path::new(r"\\?\D:\fixture\root\child")
        ));
        assert!(!verbatim_disk_alias(
            ordinary,
            Path::new(r"\\?\D:\fixture\Root")
        ));
        assert!(!verbatim_disk_alias(
            ordinary,
            Path::new(r"\\?\D:\fixture\root\child")
        ));
        assert!(!verbatim_disk_alias(
            Path::new(r"\\server\share\root"),
            Path::new(r"\\?\UNC\server\share\root")
        ));
        assert!(!is_supported_path(Path::new(r"\\?\D:\fixture\root\.")));
        assert!(!is_supported_path(Path::new(r"\\?\D:\fixture\root\..\outside")));
        assert!(!is_supported_path(Path::new(r"\\?\D:\fixture\\root")));
        assert!(!is_supported_path(Path::new(r"\\?\D:/fixture/root")));
        assert!(!is_supported_path(Path::new(r"\\?\D:\fixture\root\")));
        assert_ne!(
            path_key(Path::new(r"\\?\D:\fixture\Root")),
            path_key(ordinary)
        );
        assert_ne!(
            path_key(Path::new(r"\\?\d:\fixture\root")),
            path_key(ordinary)
        );
        assert!(contains_path(
            Path::new(r"\\?\D:\fixture\root"),
            Path::new(r"\\?\d:\fixture\root\child")
        ));
        assert!(!same_prefix_contains_path(
            Path::new(r"\\?\D:\fixture\root"),
            Path::new(r"\\?\d:\fixture\root\child")
        ));
        assert!(!verbatim_disk_alias(
            Path::new(r"D:\fixture\root"),
            Path::new(r"\\?\d:\fixture\root")
        ));
    }

    #[test]
    fn only_exact_or_verbatim_prefix_spellings_are_admitted() {
        assert!(canonical_spellings_equal(
            Path::new(r"C:\Program Files\Codant"),
            Path::new(r"\\?\C:\Program Files\Codant")
        ));
        assert!(!canonical_spellings_equal(
            Path::new(r"C:\PROGRA~1\Codant"),
            Path::new(r"\\?\C:\Program Files\Codant")
        ));
        assert!(!canonical_spellings_equal(
            Path::new(r"C:\program files\Codant"),
            Path::new(r"\\?\C:\Program Files\Codant")
        ));
    }

    #[test]
    fn upgraded_registry_replaces_only_the_verified_slot() -> anyhow::Result<()> {
        use super::{CodeDomain, CodeLock, CodeRecord, CodeRegistry, stamp};
        use std::{
            fs,
            io::Write,
            time::{Duration, Instant, SystemTime, UNIX_EPOCH},
        };
        use windows_sys::Win32::Storage::FileSystem::{FILE_READ_ATTRIBUTES, FILE_TRAVERSE};

        let suffix = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let fixture = std::env::temp_dir().join(format!("codant-code-replacement-{suffix}"));
        fs::create_dir(&fixture)?;
        let root = fixture.join("checker-runtime");
        let previous = fixture.join("previous");
        fs::create_dir(&root)?;
        fs::create_dir(&previous)?;
        let open = |path: &Path| {
            crate::no_reparse_dir::open_node_no_reparse(path, FILE_READ_ATTRIBUTES | FILE_TRAVERSE)
        };
        let pin = open(&root)?;
        let current = stamp(&pin)?;
        let previous_pin = open(&previous)?;
        let previous = stamp(&previous_pin)?;
        assert_ne!(previous.id, current.id);
        let domain = CodeDomain {
            version: 1,
            host_executable: fixture.join("codant.exe"),
            root,
            manifest_sha256: "a".repeat(64),
            root_volume: current.volume.to_string(),
            root_file_id: current.id.iter().map(|byte| format!("{byte:02x}")).collect(),
            seal_sha256: "b".repeat(64),
            installation_sha256: "c".repeat(64),
        };
        let candidate = CodeRecord::from(&domain);
        let outdated = CodeRecord {
            host_executable: PathBuf::from(format!(r"\\?\{}", candidate.host_executable.display())),
            root: final_path_by_handle(&pin)?,
            root_volume: previous.volume.to_string(),
            root_file_id: previous.id.iter().map(|byte| format!("{byte:02x}")).collect(),
            ..candidate.clone()
        };
        let index = fixture.join("index.json");
        let original = serde_json::to_vec(&[candidate.clone(), outdated])?;
        let mut file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&index)?;
        file.write_all(&original)?;
        let mut registry = CodeRegistry::new();
        registry.file = Some(file);
        let end = Instant::now() + Duration::from_secs(10);
        let guard = || Ok(());
        assert!(registry.load(None, end, &guard).is_err());
        let mut unrelated = candidate.clone();
        unrelated.host_executable.set_file_name("different.exe");
        assert!(registry.load(Some(&unrelated), end, &guard).is_err());
        let mut wrong_id = candidate.clone();
        wrong_id.root_file_id = "0".repeat(32);
        assert!(registry.load(Some(&wrong_id), end, &guard).is_err());

        let host = crate::security::current_user()?;
        CodeLock::register_path(&mut registry.control, &fixture.join("admission.lease"), &host)?;
        registry.control.as_mut().unwrap().shared(end, &guard)?;
        registry.exclusive(Some(&candidate), end, &guard)?;
        assert!(!registry.contains(&candidate));
        let mut wrong_manifest = domain.clone();
        wrong_manifest.manifest_sha256 = "d".repeat(64);
        assert!(registry.register(&wrong_manifest).is_err());
        registry.records[0].host_executable.set_file_name("different.exe");
        assert!(registry.register(&domain).is_err());
        assert_eq!(fs::read(&index)?, original);
        registry.load(Some(&candidate), end, &guard)?;
        registry.register(&domain)?;
        registry.load(None, end, &guard)?;
        assert_eq!(registry.records, [candidate.clone()]);
        assert!(registry.contains(&candidate));
        registry.close(&guard)?;
        crate::broker_retirement::close_handle(previous_pin)?;
        crate::broker_retirement::close_handle(pin)?;
        fs::remove_file(fixture.join("admission.lease"))?;
        fs::remove_file(index)?;
        fs::remove_dir(fixture.join("previous"))?;
        fs::remove_dir(domain.root)?;
        fs::remove_dir(fixture)?;
        Ok(())
    }

    #[test]
    fn final_path_is_resolved_from_the_pinned_local_handle() -> anyhow::Result<()> {
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos();
        let original = std::env::temp_dir().join(format!("codant-pinned-path-{suffix}"));
        std::fs::create_dir(&original)?;
        let resolved = (|| -> anyhow::Result<PathBuf> {
            let handle = crate::no_reparse_dir::open_node_no_reparse(
                &original,
                windows_sys::Win32::Storage::FileSystem::READ_CONTROL
                    | windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES
                    | windows_sys::Win32::Storage::FileSystem::FILE_TRAVERSE,
            )?;
            let path = final_path_by_handle(&handle);
            let close = crate::broker_retirement::close_handle(handle);
            crate::broker_retirement::combined([
                path.as_ref()
                    .map(|_| ())
                    .map_err(|error| anyhow::anyhow!("capture pinned test path: {error:#}")),
                close,
            ])?;
            path
        })();
        let cleanup = std::fs::remove_dir(&original);
        let resolved = resolved?;
        cleanup?;
        assert!(same_path(&original, &resolved));
        Ok(())
    }
}

impl From<&CodeDomain> for CodeRecord {
    fn from(value: &CodeDomain) -> Self {
        Self {
            host_executable: value.host_executable.clone(),
            root: value.root.clone(),
            manifest_sha256: value.manifest_sha256.clone(),
            root_volume: value.root_volume.clone(),
            root_file_id: value.root_file_id.clone(),
        }
    }
}
pub(crate) struct CodeRegistry {
    control: Option<CodeLock>,
    file: Option<File>,
    directory: Option<OwnedHandle>,
    path: PathBuf,
    pub records: Vec<CodeRecord>,
    resolved_roots: Vec<Option<PathBuf>>,
    pending_replacement: Option<CodeRecord>,
    resolved_paths: std::collections::BTreeMap<Vec<u16>, PathBuf>,
    conflicts: Vec<Option<CodeLock>>,
    conflict_trees: Vec<CodeTree>,
    namespace: Vec<crate::checker_code_node::CodeNode>,
    scopes: crate::policy_scope::ScopePins,
    conflict_roots: Vec<(u64, [u8; 16])>,
    failed: bool,
}
impl CodeRegistry {
    pub fn new() -> Self {
        Self {
            control: None,
            file: None,
            directory: None,
            path: PathBuf::new(),
            records: Vec::new(),
            resolved_roots: Vec::new(),
            pending_replacement: None,
            resolved_paths: std::collections::BTreeMap::new(),
            conflicts: Vec::new(),
            conflict_trees: Vec::new(),
            namespace: Vec::new(),
            scopes: crate::policy_scope::ScopePins::new(),
            conflict_roots: Vec::new(),
            failed: false,
        }
    }
    pub fn open(
        &mut self,
        host: &str,
        replacement: Option<&CodeRecord>,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(self.control.is_none(), "code registry already accepted");
        let mut raw = std::ptr::null_mut();
        let status = unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, 0, &mut raw) };
        ensure!(
            status >= 0 && !raw.is_null(),
            "original LocalAppData unavailable"
        );
        let mut length = 0;
        while length < 32768 && unsafe { *raw.add(length) } != 0 {
            length += 1;
        }
        let path = if length < 32768 {
            Some(PathBuf::from(std::ffi::OsString::from_wide(unsafe {
                std::slice::from_raw_parts(raw, length)
            })))
        } else {
            None
        };
        unsafe {
            windows::Win32::System::Com::CoTaskMemFree(Some(raw.cast()));
        }
        let base = path.context("original LocalAppData path exceeds budget")?;
        let base_handle = crate::no_reparse_dir::open_node_no_reparse(
            &base,
            READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
        )?;
        let resolved_base = final_path_by_handle(&base_handle);
        let close_base = crate::broker_retirement::close_handle(base_handle);
        crate::broker_retirement::combined([
            resolved_base
                .as_ref()
                .map(|_| ())
                .map_err(|error| anyhow::anyhow!("resolve original LocalAppData: {error:#}")),
            close_base,
        ])?;
        let base = resolved_base?;
        let directory = base.join("CodantCheckerCode-v1");
        match std::fs::create_dir(&directory) {
            Ok(()) => {
                self.directory = Some(crate::security::pin(&directory, true)?);
                crate::security::protect(
                    self.directory
                        .as_ref()
                        .expect("registered registry directory")
                        .as_raw_handle() as _,
                    windows_sys::Win32::Security::Authorization::SE_FILE_OBJECT,
                    host,
                    "",
                    true,
                )?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                self.directory = Some(crate::security::verify_private(&directory, host)?);
            }
            Err(error) => return Err(error).context("create original code registry directory"),
        }
        self.path = directory.join("index.json");
        CodeLock::register_path(&mut self.control, &directory.join("admission.lease"), host)?;
        self.control
            .as_mut()
            .expect("registered registry control")
            .shared(end, guard)?;
        match OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&self.path)
        {
            Ok(file) => self.file = Some(file),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.exclusive(replacement, end, guard)?;
                let opened = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(&self.path);
                match opened {
                    Ok(file) => {
                        self.file = Some(file);
                        self.save()?;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        self.file = Some(
                            OpenOptions::new()
                                .read(true)
                                .write(true)
                                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                                .open(&self.path)?,
                        )
                    }
                    Err(error) => return Err(error.into()),
                }
                self.control
                    .as_mut()
                    .expect("registry control")
                    .downgrade()?;
            }
            Err(error) => return Err(error.into()),
        }
        let file = self.file.as_ref().expect("registered registry file");
        crate::read_only_file::FileVersion::read(file.as_handle())?;
        crate::security::helper_access(file.as_raw_handle() as _, host, &[])?;
        self.load(replacement, end, guard)
    }
    pub fn exclusive(
        &mut self,
        replacement: Option<&CodeRecord>,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let lock = self.control.as_mut().context("registry control missing")?;
        if !lock.is_exclusive() {
            lock.release_shared()?;
            lock.exclusive(end, guard)?;
        }
        if self.file.is_some() {
            self.load(replacement, end, guard)?;
        }
        Ok(())
    }
    pub fn contains(&self, domain: &CodeRecord) -> bool {
        self.pending_replacement.is_none()
            && self.records
                .iter()
                .zip(&self.resolved_roots)
                .any(|(record, root)| root.is_some() && same_code_record(record, domain))
    }
    pub fn resolved_path(&self, path: &Path) -> Option<&Path> {
        self.resolved_paths
            .get(&path_spelling(path))
            .map(PathBuf::as_path)
    }
    pub fn reject_control_writes(&self, paths: &[PathBuf], host: &str) -> Result<()> {
        let private = self.path.parent().context("registry path unavailable")?;
        for path in paths {
            ensure!(
                !intersects_path(path, private),
                "write root intersects protected code registry"
            );
            for (row, root) in self.records.iter().zip(&self.resolved_roots) {
                let root = match root {
                    Some(root) => root.clone(),
                    None => registered_root_candidate(row)?,
                };
                let control = control_path_at(row, &root, host)?;
                ensure!(
                    !intersects_path(path, &control),
                    "write root intersects original code lease control"
                );
            }
        }
        Ok(())
    }

    pub fn reject_config_overlap(&self, path: &Path, host: &str) -> Result<()> {
        self.reject_control_writes(&[path.to_path_buf()], host)?;
        for (row, original) in self.records.iter().zip(&self.resolved_roots) {
            let root = match original {
                Some(root) => root.clone(),
                None => registered_root_candidate(row)?,
            };
            ensure!(
                !intersects_path(path, &root),
                "trusted config protection intersects original checker code"
            );
        }
        Ok(())
    }
    pub fn register(&mut self, domain: &CodeDomain) -> Result<()> {
        ensure!(
            self.control.as_ref().is_some_and(CodeLock::is_exclusive),
            "code registration requires original exclusive admission"
        );
        domain.validate()?;
        let new_record = CodeRecord::from(domain);
        if let Some(expected) = &self.pending_replacement {
            ensure!(
                same_code_record(expected, &new_record),
                "pending code replacement differs from the verified generation"
            );
        }
        for (old, resolved) in self.records.iter().zip(&self.resolved_roots) {
            if !same_path(&old.root, &domain.root) {
                continue;
            }
            if self.pending_replacement.is_some() {
                ensure!(
                    same_path(&old.host_executable, &new_record.host_executable),
                    "pending code replacement intersects a different host executable"
                );
            }
            if resolved.is_some() && !exact_path_spelling(&old.root, &domain.root) {
                ensure!(
                    same_code_record(old, &new_record),
                    "registered code path alias refers to a different generation"
                );
                if self.pending_replacement.is_none() {
                    return Ok(());
                }
            }
        }
        let mut records = Vec::with_capacity(self.records.len());
        let mut resolved_roots = Vec::with_capacity(self.resolved_roots.len());
        for (old, root) in self.records.drain(..).zip(self.resolved_roots.drain(..)) {
            if !same_path(&old.root, &domain.root) {
                records.push(old);
                resolved_roots.push(root);
            }
        }
        self.records = records;
        self.resolved_roots = resolved_roots;
        self.records.push(new_record);
        self.resolved_roots.push(Some(domain.root.clone()));
        ensure!(
            self.records.len() <= 100_000,
            "code registry entry budget exhausted"
        );
        self.save()?;
        self.pending_replacement = None;
        Ok(())
    }
    fn load(
        &mut self,
        replacement: Option<&CodeRecord>,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let file = self.file.as_mut().context("index file missing")?;
        let before = crate::read_only_file::FileVersion::read(file.as_handle())?;
        ensure!(
            before.size > 0 && before.size <= 32 * 1024 * 1024,
            "code registry exceeds metadata budget"
        );
        file.seek(SeekFrom::Start(0))?;
        let mut bytes = vec![0; before.size as usize];
        for chunk in bytes.chunks_mut(65536) {
            guard()?;
            file.read_exact(chunk)?;
        }
        ensure!(
            crate::read_only_file::FileVersion::read(file.as_handle())? == before,
            "code registry changed outside admission lock"
        );
        let records: Vec<CodeRecord> = serde_json::from_slice(&bytes)?;
        ensure!(
            records.len() <= 100_000,
            "code registry exceeds entry budget"
        );
        let mut roots = std::collections::BTreeSet::new();
        for row in &records {
            ensure!(
                // Older v1 registries could contain both ordinary and verbatim
                // spellings. Preserve that read compatibility; conflicts below
                // still pin and compare each record's physical FullID.
                roots.insert(row.root.clone())
                    && row.host_executable.is_absolute()
                    && row.root
                        == row
                            .host_executable
                            .parent()
                            .context("invalid code registry host")?
                            .join("checker-runtime")
                    && crate::checker_code_protocol::hex(&row.manifest_sha256, 64)
                    && crate::checker_code_protocol::hex(&row.root_file_id, 32)
                    && !row.root_volume.is_empty()
                    && row.root_volume.bytes().all(|v| v.is_ascii_digit()),
                "untrusted code registry record"
            );
        }
        let mut resolved_roots = Vec::with_capacity(records.len());
        let mut pending_replacement = None;
        for row in &records {
            guard()?;
            ensure!(Instant::now() < end, "registered code path verification expired");
            let resolved = match registered_root(row, replacement)? {
                RegisteredRoot::Verified(path) => Some(path),
                RegisteredRoot::Missing => None,
                RegisteredRoot::Replaced => {
                    pending_replacement = replacement.cloned();
                    None
                }
            };
            resolved_roots.push(resolved);
        }
        self.records = records;
        self.resolved_roots = resolved_roots;
        self.pending_replacement = pending_replacement;
        Ok(())
    }
    fn save(&mut self) -> Result<()> {
        let bytes = serde_json::to_vec(&self.records)?;
        ensure!(
            bytes.len() <= 32 * 1024 * 1024,
            "code registry exceeds metadata budget"
        );
        let file = self
            .file
            .as_mut()
            .context("registered index file missing")?;
        file.seek(SeekFrom::Start(0))?;
        file.set_len(0)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    }
    pub fn conflicts(
        &mut self,
        paths: &[PathBuf],
        observed_roots: &std::collections::BTreeMap<(u64, [u8; 16]), PathBuf>,
        own: Option<&CodeDomain>,
        host: &str,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        for (row, root) in self.records.iter().zip(&self.resolved_roots) {
            guard()?;
            ensure!(Instant::now() < end, "registered code conflict scan expired");
            let identity = record_root_id(row)?;
            let observed = observed_roots.get(&identity);
            let root = if let Some(observed) = observed {
                observed.clone()
            } else if let Some(root) = root {
                root.clone()
            } else {
                let candidate = registered_root_candidate(row)?;
                if !paths.iter().any(|path| intersects_path(path, &candidate)) {
                    continue;
                }
                let RegisteredRoot::Verified(root) = registered_root(row, None)? else {
                    anyhow::bail!("ACL scope intersects a missing registered code root");
                };
                root
            };
            if observed.is_none()
                && !paths.iter().any(|path| intersects_path(path, &root))
            {
                continue;
            }
            if observed.is_some() && !paths.iter().any(|path| intersects_path(path, &root)) {
                // A FullID match is stronger than a legacy lexical route, but the
                // discovered route is still pinned and rechecked below.
                anyhow::bail!("registered code FullID route changed during admission");
            }
            if own.is_some_and(|own| {
                same_code_record(&CodeRecord::from(own), row)
                    && paths
                        .iter()
                        .filter(|path| intersects_path(path, &root))
                        .all(|path| contains_path(&root, path))
            }) {
                continue;
            }
            self.conflict_trees.push(CodeTree::new(root.clone()));
            let tree = self
                .conflict_trees
                .last_mut()
                .expect("registered conflict root");
            tree.pin_root()?;
            let actual = stamp(tree.nodes[0].handle()?)?;
            ensure!(
                actual.volume.to_string() == row.root_volume
                    && actual
                        .id
                        .iter()
                        .map(|v| format!("{v:02x}"))
                        .collect::<String>()
                        == row.root_file_id,
                "registered code root replaced"
            );
            if own.is_some_and(|code| {
                actual.volume.to_string() == code.root_volume
                    && actual
                        .id
                        .iter()
                        .map(|v| format!("{v:02x}"))
                        .collect::<String>()
                        == code.root_file_id
            }) {
                tree.close()?;
                self.conflict_trees.pop();
                continue;
            }
            if self
                .conflict_roots
                .contains(&(actual.volume, actual.id))
            {
                tree.close()?;
                self.conflict_trees.pop();
                continue;
            }
            self.conflicts.push(None);
            CodeLock::register(
                self.conflicts.last_mut().expect("registered conflict slot"),
                &root,
                actual.volume,
                &actual.id,
                host,
            )?;
            self.conflicts
                .last_mut()
                .and_then(Option::as_mut)
                .context("registered conflict lease missing")?
                .exclusive(end, guard)?;
            self.conflict_roots.push((actual.volume, actual.id));
        }
        Ok(())
    }
    pub fn admit(
        &mut self,
        paths: &[PathBuf],
        own: Option<&CodeDomain>,
        host: &str,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.namespace.is_empty(),
            "ordinary code admission already captured"
        );
        ensure!(
            paths.len() <= 100_000,
            "ordinary admission root count exceeded"
        );
        let mut discovered = Vec::new();
        let mut observed_roots = std::collections::BTreeMap::new();
        let mut bytes = 0usize;
        for path in paths {
            guard()?;
            ensure!(Instant::now() < end, "ordinary ACL admission expired");
            ensure!(
                is_supported_path(path),
                "ordinary ACL root has unsupported path spelling"
            );
            self.namespace
                .push(crate::checker_code_node::CodeNode::new(path.clone()));
            let node = self
                .namespace
                .last_mut()
                .expect("registered propagation pin");
            node.handle = Some(
                crate::no_reparse_dir::open_node_no_reparse(
                    path,
                    READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
                )?
                .into(),
            );
            let version = stamp(node.handle()?)?;
            let actual = final_path_by_handle(node.handle()?)?;
            ensure!(
                canonical_spellings_equal(&actual, path),
                "ordinary ACL root is not the original canonical name"
            );
            self.resolved_paths
                .insert(path_spelling(path), actual.clone());
            if own.is_some_and(|code| contains_path(&code.root, &actual)) {
                node.close()?;
                self.namespace.pop();
                continue;
            }
            ensure!(
                !intersects_path(
                    &actual,
                    self.path.parent().context("registry directory missing")?
                ),
                "ordinary ACL root is a protected code coordination object"
            );
            for (row, root) in self.records.iter().zip(&self.resolved_roots) {
                let root = match root {
                    Some(root) => root.clone(),
                    None => registered_root_candidate(row)?,
                };
                let control = control_path_at(row, &root, host)?;
                ensure!(
                    !intersects_path(&actual, &control),
                    "ordinary ACL root is an original code lease file"
                );
            }
            if own.is_some_and(|code| intersects_path(&actual, &code.root)) {
                anyhow::bail!("ordinary alias would mutate issued fixed code");
            }
            discovered.push(actual.clone());
            if own.is_some_and(|code| {
                version.volume.to_string() == code.root_volume
                    && version
                        .id
                        .iter()
                        .map(|v| format!("{v:02x}"))
                        .collect::<String>()
                        == code.root_file_id
            }) {
                anyhow::bail!("ordinary alias would mutate issued fixed code");
            }
            let private = stamp(
                self.directory
                    .as_ref()
                    .context("registry directory handle missing")?,
            )?;
            ensure!(
                (version.volume, version.id) != (private.volume, private.id),
                "ordinary ACL root aliases protected code registry"
            );
            ensure!(
                version.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
                "unresolved ACL propagation reparse"
            );
            for (row, root) in self.records.iter().zip(&self.resolved_roots) {
                if version.volume.to_string() == row.root_volume
                    && version
                        .id
                        .iter()
                        .map(|v| format!("{v:02x}"))
                        .collect::<String>()
                        == row.root_file_id
                {
                    discovered.push(root.clone().unwrap_or_else(|| actual.clone()));
                    observed_roots.insert((version.volume, version.id), actual.clone());
                }
            }
            bytes = bytes
                .checked_add(serde_json::to_vec(&(path, &version))?.len())
                .context("admission metadata count overflow")?;
            ensure!(
                bytes <= 32 * 1024 * 1024,
                "ordinary ACL propagation metadata budget exceeded"
            );
            ensure!(
                stamp(node.handle()?)? == version,
                "ACL propagation namespace changed during discovery"
            );
            node.version = Some(version);
            let fact = self.scopes.capture(path, node.handle()?, &|| {
                guard()?;
                ensure!(Instant::now() < end, "ordinary ACL scope expired");
                Ok(())
            })?;
            bytes = bytes
                .checked_add(serde_json::to_vec(&fact)?.len())
                .context("scope metadata overflow")?;
            ensure!(
                bytes <= 32 * 1024 * 1024,
                "ordinary ACL scope budget exceeded"
            );
        }
        self.conflicts(&discovered, &observed_roots, own, host, end, guard)
    }
    pub fn assert_admitted(&self, path: &std::path::Path, handle: &OwnedHandle) -> Result<()> {
        self.scopes.assert(path, handle)?;
        let node = self
            .namespace
            .iter()
            .find(|node| exact_path_spelling(&node.path, path))
            .context("target was not in original code admission")?;
        let original = node
            .version
            .as_ref()
            .context("admitted target identity missing")?;
        let pinned = stamp(node.handle()?)?;
        let actual = stamp(handle)?;
        ensure!(
            (original.volume, original.id, original.directory)
                == (pinned.volume, pinned.id, pinned.directory)
                && (original.volume, original.id, original.directory)
                    == (actual.volume, actual.id, actual.directory),
            "prepared target differs from original admitted FullID"
        );
        Ok(())
    }
    pub fn business_control(&self) -> Result<(&std::path::Path, &OwnedHandle)> {
        Ok((
            self.path
                .parent()
                .context("original control path missing")?,
            self.directory
                .as_ref()
                .context("original control handle missing")?,
        ))
    }
    pub fn ancestor_handle(
        &self,
        path: &std::path::Path,
        original: &OwnedHandle,
        ancestor: &std::path::Path,
    ) -> Result<&OwnedHandle> {
        self.assert_admitted(path, original)?;
        self.scopes.ancestor_handle(path, original, ancestor)
    }
    pub fn route_ancestors(
        &self,
        path: &std::path::Path,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Vec<crate::original_tree::RouteAncestor>> {
        self.scopes.route_ancestors(path, guard)
    }
    pub fn assert_input_route(
        &self,
        path: &std::path::Path,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        self.scopes.assert_input_route(path, guard)
    }
    pub fn business_scope(
        &self,
        path: &std::path::Path,
        handle: &OwnedHandle,
    ) -> Result<crate::policy_scope::PhysicalScope> {
        self.assert_admitted(path, handle)?;
        self.scopes
            .facts
            .iter()
            .find(|fact| exact_path_spelling(&fact.path, path))
            .cloned()
            .context("original business scope missing")
    }
    pub fn close(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(!self.failed, "original registry close failed");
        let result = (|| -> Result<()> {
            while let Some(lock) = self.conflicts.last_mut() {
                if let Some(lock) = lock {
                    lock.close()?;
                }
                self.conflicts.pop();
            }
            while let Some(tree) = self.conflict_trees.last_mut() {
                tree.close()?;
                self.conflict_trees.pop();
            }
            self.conflict_roots.clear();
            while let Some(node) = self.namespace.last_mut() {
                node.close()?;
                self.namespace.pop();
            }
            self.scopes.close(guard)?;
            if let Some(file) = self.file.take() {
                crate::broker_retirement::close_file(file)?;
            }
            if let Some(control) = &mut self.control {
                control.close()?;
            }
            self.control = None;
            if let Some(directory) = self.directory.take() {
                crate::broker_retirement::close_handle(directory)?;
            }
            Ok(())
        })();
        if result.is_err() {
            self.failed = true;
        }
        result
    }
}
fn control_path_at(row: &CodeRecord, root: &Path, host: &str) -> Result<PathBuf> {
    let (volume, id) = record_root_id(row)?;
    CodeLock::path_for(root, volume, &id, host)
}

fn record_root_id(row: &CodeRecord) -> Result<(u64, [u8; 16])> {
    let volume = row.root_volume.parse::<u64>()?;
    let mut id = [0u8; 16];
    ensure!(row.root_file_id.len() == 32, "invalid registered FullID");
    for (index, byte) in id.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&row.root_file_id[index * 2..index * 2 + 2], 16)?;
    }
    Ok((volume, id))
}

enum RegisteredRoot {
    Verified(PathBuf),
    Missing,
    Replaced,
}

pub(crate) const STALE_CODE_REGISTRY: &str = "native_prepare_code_registry_stale";

#[derive(Debug)]
pub(crate) struct StaleCodeRegistry;

impl std::fmt::Display for StaleCodeRegistry {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("legacy code registry root no longer matches its original FullID")
    }
}

impl std::error::Error for StaleCodeRegistry {}

/// Read the recorded route without reparse traversal. Only first preparation
/// can carry a replacement, and its original tree root must remain pinned.
fn registered_root(row: &CodeRecord, replacement: Option<&CodeRecord>) -> Result<RegisteredRoot> {
    let handle = match crate::no_reparse_dir::open_existing_node_no_reparse_if_missing(
        &row.root,
        READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        0,
    )? {
        Some(handle) => handle,
        None => return Ok(RegisteredRoot::Missing),
    };
    let observed = (|| -> Result<_> { Ok((stamp(&handle)?, final_path_by_handle(&handle)?)) })();
    let close = crate::broker_retirement::close_handle(handle);
    crate::broker_retirement::combined([
        observed
            .as_ref()
            .map(|_| ())
            .map_err(|error| anyhow::anyhow!("capture legacy registry FullID: {error:#}")),
        close,
    ])?;
    let (observed, actual) = observed?;
    let identity = (observed.volume, observed.id);
    ensure!(
        observed.directory && observed.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "registered code root is not a direct directory"
    );
    if record_root_id(row)? == identity {
        return Ok(RegisteredRoot::Verified(actual));
    }
    if let Some(candidate) = replacement {
        if same_path(&row.host_executable, &candidate.host_executable)
            && same_path(&row.root, &candidate.root)
            && same_path(&actual, &candidate.root)
            && record_root_id(candidate)? == identity
        {
            return Ok(RegisteredRoot::Replaced);
        }
    }
    Err(StaleCodeRegistry.into())
}

/// Build a conservative route for an absent legacy root from its deepest
/// existing ancestor. This is used only to decide whether an action overlaps a
/// missing record; it never grants access or replaces a pinned-root check.
fn registered_root_candidate(row: &CodeRecord) -> Result<PathBuf> {
    let mut probe = row.root.clone();
    let mut suffix = Vec::new();
    loop {
        match crate::no_reparse_dir::open_existing_node_no_reparse_if_missing(
            &probe,
            READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            0,
        )? {
            Some(handle) => {
                let resolved = final_path_by_handle(&handle);
                let close = crate::broker_retirement::close_handle(handle);
                crate::broker_retirement::combined([
                    resolved
                        .as_ref()
                        .map(|_| ())
                        .map_err(|error| anyhow::anyhow!("resolve legacy code ancestor: {error:#}")),
                    close,
                ])?;
                let mut candidate = resolved?;
                for component in suffix.iter().rev() {
                    candidate.push(component);
                }
                ensure!(
                    is_supported_path(&candidate),
                    "legacy code candidate has unsupported local path spelling"
                );
                return Ok(candidate);
            }
            None => {
                let parent = probe
                    .parent()
                    .context("legacy code root has no existing local ancestor")?;
                let name = probe
                    .file_name()
                    .context("legacy code root has an invalid missing component")?;
                suffix.push(name.to_os_string());
                probe = parent.to_path_buf();
            }
        }
    }
}

