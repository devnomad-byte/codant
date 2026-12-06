//! Dedicated-account credentials. Machine DPAPI is always paired with a protected DACL.
use crate::{account_group, no_reparse_dir, security, winutil};
use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{Error, ErrorKind, Write};
use std::os::windows::io::{AsHandle, AsRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::time::Instant;
use windows_sys::Win32::NetworkManagement::NetManagement::*;
use windows_sys::Win32::Storage::FileSystem::{FILE_READ_DATA, READ_CONTROL, WRITE_DAC, WRITE_OWNER};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Account {
    pub name: String,
    pub sid: String,
    pub protected_password: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Installation {
    pub version: u8,
    pub user_sid: String,
    pub data_directory: PathBuf,
    pub port: u16,
    pub offline: Account,
    pub proxy: Account,
    pub online: Account,
    pub group: account_group::Group,
}

pub fn key(root: &Path, user: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("codant-windows-v2\0{}\0{user}", root.display()).as_bytes())
    )
}
pub fn native_port(root: &Path, user: &str) -> u16 {
    let digest = Sha256::digest(key(root, user).as_bytes());
    20000 + u16::from_le_bytes([digest[0], digest[1]]) % 30000
}
pub fn credential_path(root: &Path) -> PathBuf {
    root.join("sandbox/secrets/accounts-v2.json")
}
pub fn load(root: &Path) -> Result<Installation> {
    let user = security::current_user()?;
    let _held = security::verify_private(&root.join("sandbox/secrets"), &user)?;
    let _credential = crate::no_reparse_dir::open_node_no_reparse(
        &credential_path(root),
        windows_sys::Win32::Storage::FileSystem::READ_CONTROL
            | windows_sys::Win32::Storage::FileSystem::FILE_READ_DATA,
    )?;
    let file = std::fs::File::open(credential_path(root))?;
    ensure!(
        file.metadata()?.len() <= 16384,
        "credential record too large"
    );
    let record: Installation = serde_json::from_reader(file)?;
    record.verify(&dunce::canonicalize(root)?, &user)?;
    Ok(record)
}
impl Installation {
    pub fn account(&self, mode: &str) -> Result<&Account> {
        match mode {
            "off" => Ok(&self.offline),
            "proxy" => Ok(&self.proxy),
            "full" => Ok(&self.online),
            _ => anyhow::bail!("invalid network identity"),
        }
    }
    fn verify(&self, root: &Path, user: &str) -> Result<()> {
        ensure!(
            self.version == 2
                && self.user_sid == user
                && self.data_directory == root
                && self.port == native_port(root, user),
            "installation identity mismatch"
        );
        let id = key(root, user);
        for (account, prefix) in [
            (&self.offline, "cdn2O"),
            (&self.proxy, "cdn2P"),
            (&self.online, "cdn2F"),
        ] {
            ensure!(
                account.name == format!("{prefix}{}", &id[..12]),
                "sandbox account name differs from installation"
            );
            ensure!(
                winutil::local_user_flags(&account.name)?.is_some(),
                "sandbox local account missing"
            );
            let actual = winutil::string_from_sid_bytes(&winutil::resolve_sid(&account.name)?)
                .map_err(anyhow::Error::msg)?;
            ensure!(actual == account.sid, "sandbox account identity changed");
        }
        ensure!(
            self.group.name == format!("CodantSandboxV2_{}", &id[..12]),
            "sandbox group name differs from installation"
        );
        account_group::verify(
            &self.group,
            [&self.offline.sid, &self.proxy.sid, &self.online.sid],
        )
    }
}
pub fn password(account: &Account) -> Result<String> {
    String::from_utf8(crate::dpapi::unprotect(
        &STANDARD.decode(&account.protected_password)?,
    )?)
    .map_err(Into::into)
}

fn create_account(name: &str) -> Result<Account> {
    use rand::RngCore;
    let mut entropy = [0u8; 48];
    rand::rngs::OsRng.fill_bytes(&mut entropy);
    let password = format!("C!a9{}", STANDARD.encode(entropy));
    let nw = winutil::to_wide(name);
    let pw = winutil::to_wide(&password);
    let comment = winutil::to_wide("Codant isolated command identity v2");
    let info = USER_INFO_1 {
        usri1_name: nw.as_ptr() as _,
        usri1_password: pw.as_ptr() as _,
        usri1_password_age: 0,
        usri1_priv: USER_PRIV_USER,
        usri1_home_dir: std::ptr::null_mut(),
        usri1_comment: comment.as_ptr() as _,
        usri1_flags: UF_SCRIPT | UF_DONT_EXPIRE_PASSWD,
        usri1_script_path: std::ptr::null_mut(),
    };
    let status = unsafe {
        NetUserAdd(
            std::ptr::null(),
            1,
            (&info as *const USER_INFO_1).cast(),
            std::ptr::null_mut(),
        )
    };
    ensure!(status==NERR_Success,"sandbox account creation failed or name already exists; retained setup requires inspection");
    let sid =
        winutil::string_from_sid_bytes(&winutil::resolve_sid(name)?).map_err(anyhow::Error::msg)?;
    let encrypted = crate::dpapi::protect(password.as_bytes())?;
    Ok(Account {
        name: name.to_owned(),
        sid,
        protected_password: STANDARD.encode(encrypted),
    })
}

pub(crate) fn provision(
    root: &Path,
    original: &OwnedHandle,
    user: &str,
) -> Result<(Installation, OwnedHandle)> {
    let sandbox = security::private_directory(original, "sandbox", user)?;
    let secrets = security::private_directory(&sandbox, "secrets", user)?;
    let state = security::private_directory(&sandbox, "state", user)?;
    let _runtime = security::private_directory(&sandbox, "runtime", user)?;
    if let Some(record) = credential_for_setup(&secrets, root, user)? {
        return Ok((record, state));
    }
    let id = key(root, user);
    let offline = create_account(&format!("cdn2O{}", &id[..12]))?;
    let proxy = create_account(&format!("cdn2P{}", &id[..12]))?;
    let online = create_account(&format!("cdn2F{}", &id[..12]))?;
    let group = account_group::create(
        &format!("CodantSandboxV2_{}", &id[..12]),
        [&offline.sid, &proxy.sid, &online.sid],
    )?;
    let record = Installation {
        version: 2,
        user_sid: user.to_owned(),
        data_directory: root.to_owned(),
        port: native_port(root, user),
        offline,
        proxy,
        online,
        group,
    };
    record.verify(root, user)?;
    let mut file = no_reparse_dir::open_setup_file(
        &secrets,
        "accounts-v2.json",
        windows_sys::Win32::Foundation::GENERIC_WRITE | READ_CONTROL | WRITE_DAC | WRITE_OWNER,
        no_reparse_dir::FILE_CREATE,
    )?;
    security::protect_setup(&file, user, false)?;
    file.write_all(&serde_json::to_vec(&record)?)?;
    file.sync_all()?;
    Ok((record, state))
}

fn credential_for_setup(
    secrets: &OwnedHandle,
    root: &Path,
    user: &str,
) -> Result<Option<Installation>> {
    let Some(file) = setup_existing(no_reparse_dir::open_setup_file(
        secrets,
        "accounts-v2.json",
        READ_CONTROL | FILE_READ_DATA,
        no_reparse_dir::FILE_OPEN,
    ))? else {
        return Ok(None);
    };
    security::verify_private_handle(secrets, user)?;
    ensure!(
        file.metadata()?.len() <= 16384,
        "credential record too large"
    );
    let record: Installation = serde_json::from_reader::<File, Installation>(file)?;
    record.verify(root, user)?;
    Ok(Some(record))
}

fn setup_existing<T>(opened: Result<T>) -> Result<Option<T>> {
    match opened {
        Ok(held) => Ok(Some(held)),
        Err(error) if error.downcast_ref::<Error>().is_some_and(|e| e.kind() == ErrorKind::NotFound) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Read the installation and return the original validated state directory, if complete.
pub(crate) fn inspect_setup(
    root: &Path,
    original: &OwnedHandle,
    user: &str,
) -> Result<Option<(Installation, Option<OwnedHandle>)>> {
    let open = |parent, name| {
        setup_existing(no_reparse_dir::setup_child_directory(parent, OsStr::new(name), false, true))
    };
    let Some(sandbox) = open(original, "sandbox")? else { return Ok(None) };
    let Some(secrets) = open(&sandbox, "secrets")? else { return Ok(None) };
    let Some(installation) = credential_for_setup(&secrets, root, user)? else { return Ok(None) };
    let state = open(&sandbox, "state")?;
    let runtime = open(&sandbox, "runtime")?;
    for held in [Some(&sandbox), Some(&secrets), state.as_ref(), runtime.as_ref()].into_iter().flatten() {
        ensure!(security::owner_matches(held, user)?, "setup directory has an unexpected owner");
        security::verify_private_handle(held, user)?;
    }
    Ok(Some((installation, state.filter(|_| runtime.is_some()))))
}

fn runner_sids(installation: &Installation) -> Result<Vec<crate::token::LocalSid>> {
    [
        &installation.offline,
        &installation.proxy,
        &installation.online,
    ]
    .iter()
    .map(|account| crate::token::LocalSid::from_string(&account.sid))
    .collect()
}

/// Original installation objects held across provisioning and elevated setup.
pub(crate) struct SetupRunner {
    objects: Vec<(PathBuf, std::os::windows::io::OwnedHandle)>,
    user_sid: String,
    writable: Vec<(usize, OwnedHandle)>,
    refresh_lock: Option<crate::checker_code_lock::CodeLock>,
}

const HELPER_RX_LOCK: &str = ".codant-helper-rx.lease";

pub(crate) fn pin_setup_runner(directory: &Path, user: &str) -> Result<SetupRunner> {
    let mut objects = vec![(directory.to_owned(), security::pin(directory, false)?)];
    for name in ["codant-windows-sandbox.exe", "codant-windows-sandbox-setup.exe", "codant-command-runner.exe"] {
        let path = directory.join(name);
        let held = crate::no_reparse_dir::open_read_only_file_no_reparse(&path)?;
        objects.push((path, held));
    }
    // Before accounts, WFP or helper ACL writes, every original object must be trusted.
    // An empty SID list is intentional: no readiness conclusion is taken here.
    for (_, held) in &objects {
        security::helper_access(held.as_raw_handle() as _, user, &[])?;
    }
    Ok(SetupRunner {
        objects,
        user_sid: user.to_owned(),
        writable: Vec::new(),
        refresh_lock: None,
    })
}

fn same_setup_object(original: &std::os::windows::io::OwnedHandle, reopened: &std::os::windows::io::OwnedHandle) -> Result<()> {
    let before = crate::checker_code_node::stamp(original)?;
    let after = crate::checker_code_node::stamp(reopened)?;
    ensure!(before.volume == after.volume && before.id == after.id && before.directory == after.directory,
        "setup helper object identity changed");
    Ok(())
}

impl SetupRunner {
    pub(crate) fn prepare(
        original: &mut Option<Self>,
        installation: &Installation,
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<PathBuf> {
        ensure!(original.is_none(), "fixed helper installation already held");
        let process = std::env::current_exe()?;
        let directory = process.parent().ok_or_else(|| anyhow::anyhow!("missing helper directory"))?;
        ensure!(dunce::canonicalize(directory)? == directory, "helper directory is not canonical");
        *original = Some(pin_setup_runner(directory, &installation.user_sid)?);
        let runner = original.as_mut().expect("registered fixed helper installation");
        runner.refresh(&runner_sids(installation)?, end, guard)?;
        Ok(runner.objects[3].0.clone())
    }

    fn refresh(
        &mut self,
        accounts: &[crate::token::LocalSid],
        end: Instant,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        use windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;
        let current = || {
            guard()?;
            ensure!(Instant::now() < end, "fixed helper RX preparation expired");
            Ok(())
        };
        let missing = || {
            let mut pending = Vec::new();
            for (index, (_, held)) in self.objects.iter().enumerate() {
                current()?;
                if index != 0 {
                    ensure!(crate::read_only_file::FileVersion::read(held.as_handle())?.links == 1,
                        "fixed helper has multiple hard links");
                }
                let access = security::helper_access(held.as_raw_handle() as _, &self.user_sid, accounts)?;
                if !access.ready {
                    ensure!(access.host_owned, "fixed helper RX requires explicit setup for this owner");
                    pending.push(index);
                }
            }
            Ok::<_, anyhow::Error>(pending)
        };
        if missing()?.is_empty() {
            return Ok(());
        }
        // All per-user writers use the fixed lock inside this pinned installation directory.
        let directory = &self.objects[0].0;
        crate::checker_code_lock::CodeLock::register_path(
            &mut self.refresh_lock, &directory.join(HELPER_RX_LOCK), &self.user_sid,
        )?;
        self.refresh_lock.as_mut().expect("registered helper RX lock").exclusive(end, &current)?;
        for index in missing()? {
            current()?;
            let (path, held) = &self.objects[index];
            let writable = no_reparse_dir::open_node_no_reparse(path, FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC)?;
            self.writable.push((index, writable));
            let (_, writable) = self.writable.last().expect("registered helper RX writer");
            same_setup_object(held, writable)?;
            if index != 0 {
                ensure!(crate::read_only_file::FileVersion::read(writable.as_handle())?.links == 1,
                    "fixed helper has multiple hard links");
            }
            ensure!(security::helper_access(writable.as_raw_handle() as _, &self.user_sid, accounts)?.host_owned,
                "fixed helper owner changed before RX refresh");
        }
        for (index, writable) in &self.writable {
            current()?;
            let (_, held) = &self.objects[*index];
            same_setup_object(held, writable)?;
            if *index != 0 {
                ensure!(crate::read_only_file::FileVersion::read(writable.as_handle())?.links == 1,
                    "fixed helper has multiple hard links");
            }
            security::grant_local_helper_read(writable.as_raw_handle() as _, &self.user_sid, accounts)?;
            ensure!(security::helper_access(held.as_raw_handle() as _, &self.user_sid, accounts)?.ready,
                "original fixed helper RX is incomplete");
        }
        ensure!(missing()?.is_empty(), "fixed helper RX preparation is incomplete");
        self.release_writers()
    }

    fn release_writers(&mut self) -> Result<()> {
        let closed = crate::broker_retirement::combined(self.writable.drain(..)
            .map(|(_, handle)| crate::broker_retirement::close_handle(handle)));
        let unlocked = if let Some(lock) = &mut self.refresh_lock {
            lock.close().map(|()| { self.refresh_lock = None; })
        } else { Ok(()) };
        crate::broker_retirement::combined([closed, unlocked])
    }

    pub(crate) fn close(&mut self) -> Result<()> {
        let writers = self.release_writers();
        let pins = crate::broker_retirement::combined(self.objects.drain(..)
            .map(|(_, handle)| crate::broker_retirement::close_handle(handle)));
        crate::broker_retirement::combined([writers, pins])
    }

    pub(crate) fn allow(&mut self, installation: &Installation, stage: &mut i32) -> Result<()> {
        use crate::no_reparse_dir::{open_directory_no_reparse, open_node_no_reparse, DirectoryOpenDisposition};
        use windows_sys::Win32::Storage::FileSystem::{FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, READ_CONTROL, WRITE_DAC};
        *stage = 46;
        ensure!(self.user_sid == installation.user_sid, "setup helper user changed");
        security::require_elevated_effective_token()?;
        let sids = runner_sids(installation)?;
        let end = crate::desktop_bootstrap::deadline_after_start().1;
        crate::checker_code_lock::CodeLock::register_setup_path(
            &mut self.refresh_lock, &self.objects[0].0.join(HELPER_RX_LOCK), &self.user_sid,
        )?;
        self.refresh_lock.as_mut().expect("registered setup helper RX lock").exclusive(end, &|| Ok(()))?;
        // Recheck all original objects with the actual provisioned identities before writing.
        for (_, held) in &self.objects {
            security::helper_access(held.as_raw_handle() as _, &self.user_sid, &sids)?;
        }
        let (directory, original) = &self.objects[0];
        let owner = security::helper_owner_identity(original.as_raw_handle() as _)?;
        let writable = open_directory_no_reparse(directory, FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC,
            FILE_SHARE_READ | FILE_SHARE_WRITE, DirectoryOpenDisposition::OpenExisting)?;
        same_setup_object(original, &writable)?;
        security::helper_access(original.as_raw_handle() as _, &self.user_sid, &sids)?;
        security::helper_access(writable.as_raw_handle() as _, &self.user_sid, &sids)?;
        ensure!(security::helper_owner_identity(writable.as_raw_handle() as _)? == owner, "helper directory owner changed");
        security::grant_setup_helper_directory_read(writable.as_raw_handle() as _, &self.user_sid, &sids)?;
        ensure!(security::helper_owner_identity(original.as_raw_handle() as _)? == owner, "helper directory owner changed");
        security::helper_access(original.as_raw_handle() as _, &self.user_sid, &sids)?;
        *stage = 47;
        for (path, original) in self.objects.iter().skip(1) {
            let access = security::helper_access(original.as_raw_handle() as _, &self.user_sid, &sids)?;
            if access.ready { continue; }
            ensure!(access.host_owned, "non-user-owned helper did not inherit RX");
            let owner = security::helper_owner_identity(original.as_raw_handle() as _)?;
            let writable = open_node_no_reparse(path, FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC)?;
            same_setup_object(original, &writable)?;
            ensure!(security::helper_access(original.as_raw_handle() as _, &self.user_sid, &sids)?.host_owned,
                "helper owner changed before RX update");
            ensure!(security::helper_access(writable.as_raw_handle() as _, &self.user_sid, &sids)?.host_owned,
                "helper owner changed before RX update");
            security::grant_helper_read(writable.as_raw_handle() as _, &self.user_sid, &sids, false)?;
            ensure!(security::helper_owner_identity(original.as_raw_handle() as _)? == owner, "helper owner changed");
            ensure!(security::helper_access(original.as_raw_handle() as _, &self.user_sid, &sids)?.ready,
                "helper RX update was not confirmed");
        }
        for (_, original) in &self.objects {
            ensure!(security::helper_access(original.as_raw_handle() as _, &self.user_sid, &sids)?.ready,
                "helper RX refresh incomplete");
        }
        Ok(())
    }
}

// Keep every original object pinned while inspecting or updating this fixed installation.
fn runner_objects(directory: &Path) -> Result<Vec<(PathBuf, std::os::windows::io::OwnedHandle)>> {
    use windows_sys::Win32::Storage::FileSystem::READ_CONTROL;
    let mut objects = Vec::new();
    for name in [
        None,
        Some("codant-windows-sandbox.exe"),
        Some("codant-windows-sandbox-setup.exe"),
        Some("codant-command-runner.exe"),
    ] {
        let path = name.map_or_else(|| directory.to_owned(), |name| directory.join(name));
        let metadata = std::fs::symlink_metadata(&path)?;
        ensure!(
            !metadata.file_type().is_symlink()
                && if name.is_none() {
                    metadata.is_dir()
                } else {
                    metadata.is_file()
                },
            "helper object type changed"
        );
        let held = crate::no_reparse_dir::open_node_no_reparse(&path, READ_CONTROL)?;
        objects.push((path, held));
    }
    Ok(objects)
}

pub(crate) fn runner_readiness(installation: &Installation, directory: &Path) -> Result<(bool, bool)> {
    let sids = runner_sids(installation)?;
    let mut ready = true;
    let mut host_owned = true;
    for (_, held) in runner_objects(directory)? {
        let access = security::helper_access(held.as_raw_handle() as _, &installation.user_sid, &sids)?;
        ready &= access.ready;
        host_owned &= access.host_owned;
    }
    Ok((ready, host_owned))
}

pub fn runner_ready(installation: &Installation, directory: &Path) -> Result<bool> {
    Ok(runner_readiness(installation, directory)?.0)
}

pub fn allow_runner(installation: &Installation, directory: &Path) -> Result<()> {
    let accounts = runner_sids(installation)?;
    let mut original = pin_setup_runner(directory, &installation.user_sid)?;
    let result = original.refresh(&accounts, crate::desktop_bootstrap::deadline_after_start().1, &|| Ok(()));
    crate::broker_retirement::combined([result, original.close()])
}

#[cfg(test)]
#[path = "../tests/helper_rx.rs"]
mod helper_rx_tests;
