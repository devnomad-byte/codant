//! One physical code generation's cross-broker shared/exclusive byte-range lease.
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsHandle, AsRawHandle},
    },
    path::Path,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION},
    Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE, LOCKFILE_EXCLUSIVE_LOCK,
        LOCKFILE_FAIL_IMMEDIATELY, LockFileEx, UnlockFileEx,
    },
    System::IO::OVERLAPPED,
};

pub(crate) struct CodeLock {
    file: Option<File>,
    exclusive: bool,
    shared: bool,
    failed: bool,
    parent: Option<std::os::windows::io::OwnedHandle>,
}
impl CodeLock {
    pub fn path_for(
        root: &Path,
        volume: u64,
        id: &[u8; 16],
        host: &str,
    ) -> Result<std::path::PathBuf> {
        let key = format!("{:x}", Sha256::digest(format!("{volume}:{id:?}:{host}")));
        Ok(root
            .parent()
            .context("code root has no parent")?
            .join(format!(".codant-checker-code-{key}.lease")))
    }
    pub fn register(
        slot: &mut Option<Self>,
        root: &Path,
        volume: u64,
        id: &[u8; 16],
        host: &str,
    ) -> Result<()> {
        let path = Self::path_for(root, volume, id, host)?;
        Self::register_path(slot, &path, host)
    }
    pub fn register_path(slot: &mut Option<Self>, path: &Path, host: &str) -> Result<()> {
        Self::register_for_owner(slot, path, host, false)
    }

    pub(crate) fn register_setup_path(slot: &mut Option<Self>, path: &Path, host: &str) -> Result<()> {
        crate::security::require_elevated_effective_token()?;
        Self::register_for_owner(slot, path, host, true)
    }

    fn register_for_owner(slot: &mut Option<Self>, path: &Path, host: &str, elevated_setup: bool) -> Result<()> {
        ensure!(slot.is_none(), "code lock already registered");
        *slot = Some(Self {
            file: None,
            exclusive: false,
            shared: false,
            failed: false,
            parent: None,
        });
        let original = slot.as_mut().expect("registered code lock");
        let parent_path = path.parent().context("code control has no parent")?;
        original.parent = Some(crate::security::pin(parent_path, false)?);
        if !elevated_setup {
            crate::security::verify_owner(parent_path, host)?;
        }
        crate::security::helper_access(
            original
                .parent
                .as_ref()
                .expect("registered lock parent")
                .as_raw_handle() as _,
            host,
            &[],
        )?;
        let opened = OpenOptions::new()
            .read(true)
            .write(true)
            .access_mode(
                windows_sys::Win32::Foundation::GENERIC_READ
                    | windows_sys::Win32::Foundation::GENERIC_WRITE
                    | windows_sys::Win32::Storage::FileSystem::WRITE_DAC
                    | windows_sys::Win32::Storage::FileSystem::WRITE_OWNER,
            )
            .create_new(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path);
        let created = match opened {
            Ok(file) => {
                original.file = Some(file);
                true
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                original.file = Some(
                    OpenOptions::new()
                        .read(true)
                        .write(true)
                        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                        .open(&path)?,
                );
                false
            }
            Err(cause) => return Err(cause).context("open code generation lock"),
        };
        let file = original.file.as_ref().expect("registered code lock file");
        ensure!(
            crate::read_only_file::FileVersion::read(file.as_handle())?.size == 0,
            "code control object is not an empty direct file"
        );
        if created {
            if elevated_setup {
                crate::security::protect_setup(file, host, false)?;
            } else {
                crate::security::protect(
                    file.as_raw_handle() as _,
                    windows_sys::Win32::Security::Authorization::SE_FILE_OBJECT,
                    host,
                    "",
                    false,
                )?;
            }
        }
        crate::security::helper_access(file.as_raw_handle() as _, host, &[])?;
        Ok(())
    }
    fn acquire(
        &mut self,
        exclusive: bool,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            !self.failed && !self.exclusive && (!self.shared || !exclusive),
            "invalid original code lock state"
        );
        loop {
            guard()?;
            ensure!(
                Instant::now() < end,
                "code generation is busy or preparation expired"
            );
            let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
            let flags = LOCKFILE_FAIL_IMMEDIATELY
                | if exclusive {
                    LOCKFILE_EXCLUSIVE_LOCK
                } else {
                    0
                };
            if unsafe {
                LockFileEx(
                    self.file
                        .as_ref()
                        .context("code lock closed")?
                        .as_raw_handle() as _,
                    flags,
                    0,
                    1,
                    0,
                    &mut overlapped,
                )
            } != 0
            {
                if exclusive {
                    self.exclusive = true;
                } else {
                    self.shared = true;
                }
                return Ok(());
            }
            let cause = io::Error::last_os_error();
            ensure!(
                matches!(cause.raw_os_error(), Some(v) if v == ERROR_LOCK_VIOLATION as i32 || v == ERROR_SHARING_VIOLATION as i32),
                "code generation lock failed: {cause}"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    pub fn shared(&mut self, end: Instant, guard: &impl Fn() -> Result<()>) -> Result<()> {
        self.acquire(false, end, guard)
    }
    pub fn exclusive(&mut self, end: Instant, guard: &impl Fn() -> Result<()>) -> Result<()> {
        self.acquire(true, end, guard)
    }
    pub fn release_shared(&mut self) -> Result<()> {
        ensure!(self.shared && !self.exclusive, "code shared lease not held");
        self.unlock()?;
        self.shared = false;
        Ok(())
    }
    pub fn is_exclusive(&self) -> bool {
        self.exclusive
    }
    pub fn downgrade(&mut self) -> Result<()> {
        ensure!(
            self.exclusive && !self.shared && !self.failed,
            "code exclusive lease not held"
        );
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        if unsafe {
            LockFileEx(
                self.file
                    .as_ref()
                    .context("code lock closed")?
                    .as_raw_handle() as _,
                LOCKFILE_FAIL_IMMEDIATELY,
                0,
                1,
                0,
                &mut overlapped,
            )
        } == 0
        {
            return Err(io::Error::last_os_error())
                .context("overlap original exclusive code lease");
        }
        self.shared = true;
        self.unlock()?; // Microsoft guarantees the first unlock releases the exclusive lock.
        self.exclusive = false;
        Ok(())
    }
    fn unlock(&mut self) -> Result<()> {
        ensure!(!self.failed, "original code unlock already failed");
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        if unsafe {
            UnlockFileEx(
                self.file
                    .as_ref()
                    .context("code lock closed")?
                    .as_raw_handle() as _,
                0,
                1,
                0,
                &mut overlapped,
            )
        } == 0
        {
            self.failed = true;
            return Err(io::Error::last_os_error()).context("original code first unlock failed");
        }
        Ok(())
    }
    pub fn close(&mut self) -> Result<()> {
        ensure!(!self.failed, "original code unlock was unconfirmed");
        if self.exclusive {
            self.unlock()?;
            self.exclusive = false;
        }
        if self.shared {
            self.unlock()?;
            self.shared = false;
        }
        if let Some(file) = self.file.take() {
            crate::broker_retirement::close_file(file)?;
        }
        if let Some(parent) = self.parent.take() {
            crate::broker_retirement::close_handle(parent)?;
        }
        Ok(())
    }
}
