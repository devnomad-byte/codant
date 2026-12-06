#![cfg(windows)]
use anyhow::{Result, ensure};
use codant_windows_sandbox::{
    read_only_file::ReadOnlyFileLease, security, token::LocalSid, winutil::to_wide,
};
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    fs::{self, File, OpenOptions},
    io::Write,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, IntoRawHandle},
        process::CommandExt,
    },
    path::PathBuf,
    process::Command,
    ptr,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::CloseHandle,
    Security::{Authorization::*, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION},
    Storage::FileSystem::DELETE,
    System::Memory::*,
};

fn fixture() -> Result<PathBuf> {
    fixture_in(std::env::temp_dir())
}
fn fixture_in(parent: PathBuf) -> Result<PathBuf> {
    let root = parent.join(format!(
        "codant-read-lease-{}-{:016x}",
        std::process::id(),
        rand::random::<u64>()
    ));
    ensure!(root.is_absolute(), "fixture root must be absolute");
    fs::create_dir(&root)?;
    Ok(root)
}
fn input(root: &std::path::Path, name: &str, bytes: &[u8]) -> Result<PathBuf> {
    let path = root.join(name);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    ensure!(
        unsafe { CloseHandle(file.into_raw_handle() as _) } != 0,
        "fixture writer close failed"
    );
    Ok(path)
}
fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(10)
}

#[test]
fn original_file_lease_blocks_writes_and_preserves_observable_acl_changes() -> Result<()> {
    let root = fixture_in(PathBuf::from(
        std::env::var_os("USERPROFILE")
            .ok_or_else(|| anyhow::anyhow!("missing fixture user profile"))?,
    ))?;
    let bytes = vec![b'x'; 131_073];
    let path = input(&root, "input.txt", &bytes)?;
    let full_control = OpenOptions::new()
        .access_mode(windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS)
        .open(&path)?;
    ensure!(
        unsafe { CloseHandle(full_control.into_raw_handle() as _) } != 0,
        "original full-control check close failed"
    );
    let mut lease = ReadOnlyFileLease::open(&path)?;
    let original = lease.capture(deadline(), &|| Ok(()))?;
    assert_eq!(original.sha256, <[u8; 32]>::from(Sha256::digest(&bytes)));
    let reader = File::open(&path)?;
    let mut second = ReadOnlyFileLease::open(&path)?;
    assert_eq!(second.capture(deadline(), &|| Ok(()))?, original);
    assert!(OpenOptions::new().write(true).open(&path).is_err());
    // Request DELETE access without actually renaming or deleting anything.
    assert!(OpenOptions::new().access_mode(DELETE).open(&path).is_err());

    // Add RX for this same owner only, retaining the entire original DACL.
    let sid = LocalSid::from_string(&security::current_user()?)?;
    let name = to_wide(path.as_os_str());
    let (mut descriptor, mut owner, mut dacl) = (ptr::null_mut(), ptr::null_mut(), ptr::null_mut());
    assert_eq!(
        unsafe {
            GetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                ptr::null_mut(),
                &mut dacl,
                ptr::null_mut(),
                &mut descriptor,
            )
        },
        0
    );
    let _original_descriptor = security::OwnedDescriptor(descriptor);
    assert_ne!(
        unsafe { windows_sys::Win32::Security::EqualSid(owner, sid.as_ptr()) },
        0
    );
    let access = EXPLICIT_ACCESS_W {
        grfAccessPermissions: windows_sys::Win32::Storage::FileSystem::FILE_GENERIC_READ
            | windows_sys::Win32::Storage::FileSystem::FILE_GENERIC_EXECUTE,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: 0,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: ptr::null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_USER,
            ptstrName: sid.as_ptr().cast(),
        },
    };
    let mut merged = ptr::null_mut();
    assert_eq!(
        unsafe { SetEntriesInAclW(1, &access, dacl, &mut merged) },
        0
    );
    let _merged_descriptor = security::OwnedDescriptor(merged.cast());
    assert_eq!(
        unsafe {
            SetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                merged,
                ptr::null_mut(),
            )
        },
        0
    );
    let mut after = lease.capture(deadline(), &|| Ok(()))?;
    assert_ne!(after.version.change_time, original.version.change_time);
    after.version.change_time = original.version.change_time;
    after.node_version = after.version.node_version();
    assert_eq!(after, original);

    second.close()?;
    ensure!(
        unsafe { CloseHandle(reader.into_raw_handle() as _) } != 0,
        "reader close failed"
    );
    lease.close()?;
    assert!(lease.capture(deadline(), &|| Ok(())).is_err());
    let writer = OpenOptions::new().write(true).open(&path)?;
    ensure!(
        unsafe { CloseHandle(writer.into_raw_handle() as _) } != 0,
        "post-lease writer close failed"
    );
    assert_eq!(fs::read(&path)?, bytes);
    Ok(())
}

#[test]
fn existing_writer_and_live_writable_mapping_exclude_original_lease() -> Result<()> {
    let root = fixture()?;
    let path = input(&root, "mapping.txt", b"safe")?;
    let writer = OpenOptions::new().read(true).write(true).open(&path)?;
    assert!(ReadOnlyFileLease::open(&path).is_err());
    let mapping = unsafe {
        CreateFileMappingW(
            writer.as_raw_handle() as _,
            ptr::null(),
            PAGE_READWRITE,
            0,
            0,
            ptr::null(),
        )
    };
    ensure!(mapping != 0, "create fixture mapping failed");
    let view = unsafe { MapViewOfFile(mapping, FILE_MAP_WRITE, 0, 0, 4) };
    ensure!(!view.Value.is_null(), "map fixture view failed");
    ensure!(
        unsafe { CloseHandle(writer.into_raw_handle() as _) } != 0,
        "mapping writer close failed"
    );
    ensure!(
        unsafe { CloseHandle(mapping) } != 0,
        "mapping handle close failed"
    );
    assert!(ReadOnlyFileLease::open(&path).is_err());
    ensure!(
        unsafe { UnmapViewOfFile(view) } != 0,
        "fixture view close failed"
    );
    let mut lease = ReadOnlyFileLease::open(&path)?;
    assert_eq!(
        lease.capture(deadline(), &|| Ok(()))?.sha256,
        <[u8; 32]>::from(Sha256::digest(b"safe"))
    );
    lease.close()?;
    Ok(())
}

#[test]
fn unsafe_file_shapes_and_cancelled_capture_never_gain_a_fact() -> Result<()> {
    let root = fixture()?;
    assert!(ReadOnlyFileLease::open(&root).is_err());
    let linked = input(&root, "linked.txt", b"linked")?;
    fs::hard_link(&linked, root.join("second-link.txt"))?;
    let mut lease = ReadOnlyFileLease::open(&linked)?;
    assert!(lease.capture(deadline(), &|| Ok(())).is_err());
    lease.close()?;
    // Create only a junction inside this fresh fixture; no command consumes model text.
    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path (Join-Path $env:CODANT_LEASE_FIXTURE 'junction') -Target $env:CODANT_LEASE_FIXTURE | Out-Null"])
        .env("CODANT_LEASE_FIXTURE", &root).creation_flags(0x08000000).output()?;
    ensure!(output.status.success(), "fixture junction creation failed");
    assert!(ReadOnlyFileLease::open(&root.join("junction/linked.txt")).is_err());
    let bytes = vec![b'c'; 131_073];
    let path = input(&root, "cancel.txt", &bytes)?;
    let mut lease = ReadOnlyFileLease::open(&path)?;
    let calls = Cell::new(0);
    assert!(
        lease
            .capture(deadline(), &|| {
                calls.set(calls.get() + 1);
                ensure!(calls.get() < 7, "original owner cancelled");
                Ok(())
            })
            .is_err()
    );
    assert_eq!(calls.get(), 7);
    assert!(OpenOptions::new().write(true).open(&path).is_err());
    assert!(
        lease
            .capture(Instant::now() - Duration::from_millis(1), &|| Ok(()))
            .is_err()
    );
    lease.close()?;
    assert_eq!(fs::read(path)?, bytes);
    Ok(())
}
