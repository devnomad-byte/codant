//! One real component group. No CodeRegistry/KnownFolder, Policy, account, runner or broker is started.
use crate::{
    acl,
    broker_retirement::{close_file, close_handle, combined},
    no_reparse_dir,
    policy_admission::{BusinessAdmission, Record, Scope},
    policy_scope::ScopePins,
    policy_targets::{DATA, PROTECTED, READ, WRITE},
    read_only_file::FileVersion,
    security,
    token::LocalSid,
};
use anyhow::{Context, Error, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    mem::ManuallyDrop,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsHandle, AsRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    sync::mpsc::{self, Receiver, Sender},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Security::{
        Authorization::{SE_FILE_OBJECT, SetSecurityInfo},
        DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, PROTECTED_DACL_SECURITY_INFORMATION,
    },
    Storage::FileSystem::*,
};

fn guard(end: Instant) -> Result<()> {
    ensure!(Instant::now() < end, "original component deadline expired");
    Ok(())
}
fn pin(path: &Path) -> Result<OwnedHandle> {
    no_reparse_dir::open_node_no_reparse(
        path,
        READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
    )
}
fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let write = file
        .write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(Error::from);
    combined([write, close_file(file)])
}
fn snapshot(path: &Path) -> Result<(FileVersion, Vec<u8>)> {
    snapshot_with_owner(path, None)
}
fn snapshot_with_owner(path: &Path, owner: Option<&str>) -> Result<(FileVersion, Vec<u8>)> {
    let mut file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let body = (|| -> Result<_> {
        if let Some(host) = owner {
            security::verify_private_handle(&file, host)?;
            ensure!(
                security::helper_access(file.as_raw_handle() as _, host, &[])?.host_owned,
                "new record did not retain the explicit host owner"
            );
        }
        let before = FileVersion::read(file.as_handle())?;
        ensure!(
            before.size <= 65536,
            "fixture record observer budget exceeded"
        );
        let mut bytes = Vec::new();
        (&mut file).take(65537).read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() as u64 == before.size && FileVersion::read(file.as_handle())? == before,
            "fixture record changed during observation"
        );
        Ok((before, bytes))
    })();
    let (value, outcome) = match body {
        Ok(value) => (Some(value), Ok(())),
        Err(cause) => (None, Err(cause)),
    };
    combined([outcome, close_file(file)])?;
    value.context("original record observer yielded no value")
}
fn record_path(control: &Path, cap: &str) -> PathBuf {
    control
        .join("business-active-v1")
        .join(format!("{:x}.json", Sha256::digest(cap.as_bytes())))
}

struct Actor {
    admission: BusinessAdmission,
    scopes: ScopePins,
    handles: Vec<OwnedHandle>,
    closed: bool,
    failed: bool,
}
impl Actor {
    fn new() -> Self {
        Self {
            admission: BusinessAdmission::new(),
            scopes: ScopePins::new(),
            handles: Vec::new(),
            closed: false,
            failed: false,
        }
    }
    fn prepare(
        &mut self,
        control: &Path,
        host: &str,
        account: &str,
        group: &str,
        cap: &str,
        targets: &[(PathBuf, u8)],
        end: Instant,
    ) -> Result<()> {
        let current = || guard(end);
        self.handles.push(security::verify_private(control, host)?);
        let (sid, group_sid, cap_sid) = (
            LocalSid::from_string(account)?,
            LocalSid::from_string(group)?,
            LocalSid::from_string(cap)?,
        );
        let mut scopes = Vec::new();
        for (path, role) in targets {
            self.handles.push(pin(path)?);
            let handle = &self.handles[self.handles.len() - 1];
            let raw = handle.as_raw_handle() as _;
            let changing = unsafe {
                match *role {
                    READ => acl::policy_allow_changes(raw, &[sid.as_ptr()], false)?,
                    DATA => {
                        acl::policy_deny_changes(raw, sid.as_ptr(), true)?
                            || acl::policy_deny_changes(raw, sid.as_ptr(), false)?
                    }
                    WRITE => acl::policy_allow_changes(
                        raw,
                        &[group_sid.as_ptr(), cap_sid.as_ptr()],
                        true,
                    )?,
                    PROTECTED => acl::policy_deny_changes(raw, cap_sid.as_ptr(), false)?,
                    _ => anyhow::bail!("unexpected component role"),
                }
            };
            ensure!(
                changing == matches!(*role, WRITE | PROTECTED),
                "real no-op classifier disagrees with fixture"
            );
            scopes.push(Scope {
                physical: self.scopes.capture(path, handle, &current)?,
                roles: *role,
                mutating: changing,
            });
        }
        let record = Record {
            version: 1,
            binding: Sha256::digest(cap.as_bytes()).into(),
            cap: cap.into(),
            account: account.into(),
            group: group.into(),
            scopes,
        };
        self.admission
            .prepare(control, &self.handles[0], host, record, end, &current)
    }
    fn close(&mut self, end: Instant) -> Result<()> {
        if self.closed {
            return Ok(());
        }
        ensure!(!self.failed, "original actor first close is unconfirmed");
        let closed = (|| -> Result<()> {
            while !self.handles.is_empty() {
                guard(end)?;
                close_handle(self.handles.pop().context("original target missing")?)?;
            }
            self.scopes.close(&|| guard(end))?;
            self.admission.finish_until(end)?;
            self.closed = true;
            Ok(())
        })();
        if closed.is_err() {
            self.failed = true;
        }
        closed
    }
}
// A first-close error retains the original resource owner; Drop cannot retry its handles.
struct Retained<T> {
    _original: ManuallyDrop<T>,
}
impl<T> std::fmt::Display for Retained<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("component resources retained after unconfirmed first close")
    }
}
fn result<T: Send + Sync + 'static>(body: Result<()>, closed: Result<()>, owner: T) -> Result<()> {
    match closed {
        Ok(()) => body,
        Err(close) => {
            let retained = Retained {
                _original: ManuallyDrop::new(owner),
            };
            combined([body, Err(close)]).map_err(|cause| cause.context(retained))
        }
    }
}
struct Worker {
    release: Sender<()>,
    thread: Option<JoinHandle<Result<()>>>,
}
impl Worker {
    fn finish(&mut self, end: Instant) -> Result<()> {
        let _ = self.release.send(()); // A failed actor may already have dropped its receiver; its original result is joined below.
        if let Some(thread) = &self.thread {
            while !thread.is_finished() {
                guard(end)?;
                thread::sleep(Duration::from_millis(2));
            }
        }
        if let Some(thread) = self.thread.take() {
            thread
                .join()
                .map_err(|_| anyhow::anyhow!("original component thread panicked"))??;
        }
        Ok(())
    }
}
struct Fixture {
    root: PathBuf,
    handles: Vec<OwnedHandle>,
    actors: Vec<Actor>,
    workers: Vec<Worker>,
}
impl Fixture {
    fn close(&mut self, end: Instant) -> Result<()> {
        for worker in &self.workers {
            let _ = worker.release.send(());
        }
        let mut closed = self
            .workers
            .iter_mut()
            .map(|worker| worker.finish(end))
            .collect::<Vec<_>>();
        closed.extend(self.actors.iter_mut().map(|actor| actor.close(end)));
        while let Some(handle) = self.handles.pop() {
            closed.push(close_handle(handle));
        }
        combined(closed)
    }
    fn start(
        &mut self,
        control: &Path,
        host: &str,
        account: &str,
        group: &str,
        cap: &str,
        targets: &[(PathBuf, u8)],
        end: Instant,
    ) -> Result<Receiver<Result<(), String>>> {
        let (release, wait) = mpsc::channel();
        let (ready, observed) = mpsc::channel();
        let control = control.to_owned();
        let host = host.to_owned();
        let account = account.to_owned();
        let group = group.to_owned();
        let cap = cap.to_owned();
        let targets = targets.to_vec();
        let original = thread::Builder::new()
            .spawn(move || {
                let mut actor = Actor::new();
                let body = (|| -> Result<()> {
                    if let Err(cause) =
                        actor.prepare(&control, &host, &account, &group, &cap, &targets, end)
                    {
                        let _ = ready.send(Err(format!("{cause:#}")));
                        return Err(cause);
                    }
                    ready
                        .send(Ok(()))
                        .map_err(|_| anyhow::anyhow!("original ready observer gone"))?;
                    wait.recv_timeout(end.saturating_duration_since(Instant::now()))
                        .context("original finish gate not released")?;
                    Ok(())
                })();
                let closed = actor.close(end);
                result(body, closed, actor)
            })
            .context("start original component thread")?;
        self.workers.push(Worker {
            release,
            thread: Some(original),
        });
        Ok(observed)
    }
}
fn ready(receiver: Receiver<Result<(), String>>, end: Instant) -> Result<()> {
    receiver
        .recv_timeout(end.saturating_duration_since(Instant::now()))
        .context("compatible actor did not become ready while its peer remained active")?
        .map_err(|cause| anyhow::anyhow!(cause))
}
fn fixture() -> Result<Fixture> {
    let root = std::env::var_os("CODANT_BUSINESS_ACTIVE_FIXTURE")
        .map(PathBuf::from)
        .context("fresh D: fixture path required")?;
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.starts_with(Path::new("D:/")) && root.file_name().is_some(),
        "fixture must be on D:"
    );
    ensure!(
        dunce::canonicalize(root.parent().context("fixture parent missing")?)?
            == root.parent().context("fixture parent missing")?,
        "fixture parent must be canonical"
    );
    fs::create_dir(&root).context("fixture must be new; no existing output is overwritten")?;
    Ok(Fixture {
        root,
        handles: Vec::new(),
        actors: Vec::new(),
        workers: Vec::new(),
    })
}

#[test]
fn business_admission_preserves_parallel_readers_conflicts_and_original_retirement() -> Result<()> {
    let mut own = fixture()?;
    let end = Instant::now() + Duration::from_secs(30);
    let body = (|| -> Result<()> {
        let host = security::current_user()?;
        security::verify_owner(&own.root, &host)?;
        own.handles.push(pin(&own.root)?);
        // Only this fresh empty root gains owner FA. No ancestor/system DACL or host deny is touched.
        let sd = security::descriptor(&format!("D:P(A;OICI;FA;;;{host})"))?;
        let (mut dacl, mut present, mut defaulted) = (std::ptr::null_mut(), 0, 0);
        ensure!(
            unsafe { GetSecurityDescriptorDacl(sd.0, &mut present, &mut dacl, &mut defaulted) }
                != 0
                && present != 0,
            "fixture DACL unavailable"
        );
        ensure!(
            unsafe {
                SetSecurityInfo(
                    own.handles[0].as_raw_handle() as _,
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    dacl,
                    std::ptr::null_mut(),
                )
            } == 0,
            "fixture owner FA failed"
        );
        let (control, business) = (own.root.join("control"), own.root.join("business"));
        fs::create_dir(&control)?;
        fs::create_dir(&business)?;
        own.handles.push(security::pin(&control, true)?);
        security::protect(
            own.handles[own.handles.len() - 1].as_raw_handle() as _,
            SE_FILE_OBJECT,
            &host,
            "",
            true,
        )?;
        own.handles.push(security::verify_private(&control, &host)?);
        let domain = format!(
            "S-1-5-21-{}-{}-{}",
            rand::random::<u32>(),
            rand::random::<u32>(),
            rand::random::<u32>()
        );
        ensure!(!host.starts_with(&domain), "fixture domain matches host");
        let (account, group) = (format!("{domain}-4101"), format!("{domain}-4102"));
        let caps = (4201..4207)
            .map(|rid| format!("{domain}-{rid}"))
            .collect::<Vec<_>>();
        let (read, data, sibling, alias) = (
            business.join("read.txt"),
            business.join("data.txt"),
            business.join("sibling.txt"),
            business.join("alias.txt"),
        );
        for path in [&read, &data, &sibling] {
            write_new(path, b"inert business component bytes\n")?;
        }
        fs::hard_link(&read, &alias)?;
        let sid = LocalSid::from_string(&account)?;
        for (path, role) in [(&read, READ), (&data, DATA)] {
            own.handles.push(pin(path)?);
            let handle = &own.handles[own.handles.len() - 1];
            unsafe {
                if role == READ {
                    acl::policy_allow(
                        handle.as_raw_handle() as _,
                        &[sid.as_ptr()],
                        false,
                        None,
                        &|| Ok(()),
                    )?;
                } else {
                    acl::policy_deny(
                        handle.as_raw_handle() as _,
                        sid.as_ptr(),
                        true,
                        None,
                        &|| Ok(()),
                    )?;
                    acl::policy_deny(
                        handle.as_raw_handle() as _,
                        sid.as_ptr(),
                        false,
                        None,
                        &|| Ok(()),
                    )?;
                }
            }
        }
        // 1. Distinct OS threads prove that a held reader does not retain a global mutex.
        let targets = vec![(read.clone(), READ), (data.clone(), DATA)];
        ready(
            own.start(&control, &host, &account, &group, &caps[0], &targets, end)?,
            end,
        )?;
        let path_a = record_path(&control, &caps[0]);
        let original_a = snapshot_with_owner(&path_a, Some(&host))?;
        own.actors.push(Actor::new());
        let duplicate = own.actors.last_mut().unwrap();
        let cause = duplicate
            .prepare(&control, &host, &account, &group, &caps[0], &targets, end)
            .err()
            .context("exclusive creation accepted a duplicate active record")?;
        ensure!(
            cause
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::AlreadyExists),
            "duplicate did not fail at native exclusive creation: {cause:#}"
        );
        duplicate.close(end)?;
        ensure!(
            snapshot(&path_a)? == original_a,
            "duplicate changed or retired the original active record"
        );
        ready(
            own.start(&control, &host, &account, &group, &caps[1], &targets, end)?,
            end,
        )?;
        let path_b = record_path(&control, &caps[1]);
        let original_b = snapshot(&path_b)?;
        ensure!(
            snapshot(&path_a)? == original_a,
            "parallel reader rewrote original durable entry"
        );

        // 2. Physical alias and ancestor collide; disjoint siblings may share all ancestors.
        for (number, path, role) in [
            (2, &alias, PROTECTED),
            (3, &business, WRITE),
            (4, &sibling, WRITE),
        ] {
            own.actors.push(Actor::new());
            let index = own.actors.len() - 1;
            let actor = &mut own.actors[index];
            let admission = actor.prepare(
                &control,
                &host,
                &account,
                &group,
                &caps[number],
                &[(path.clone(), role)],
                end,
            );
            if number == 4 {
                admission?;
            } else {
                let cause = admission.err().context("physical collision was admitted")?;
                ensure!(
                    cause.to_string().contains("busy"),
                    "collision lost actionable busy cause: {cause:#}"
                );
            }
            actor.close(end)?;
        }

        // 3. A malformed discovery record is negative input, never a fabricated issuer.
        let bad = control
            .join("business-active-v1")
            .join(format!("{}.json", "0".repeat(64)));
        write_new(&bad, b"unknown-record-version-and-incomplete-body\n")?;
        let original_bad = snapshot(&bad)?;
        own.actors.push(Actor::new());
        let index = own.actors.len() - 1;
        let actor = &mut own.actors[index];
        let cause = actor
            .prepare(&control, &host, &account, &group, &caps[5], &targets, end)
            .err()
            .context("unknown record was silently ignored")?;
        ensure!(
            cause.to_string().contains("unconfirmed"),
            "unknown record was reported as ordinary contention: {cause:#}"
        );
        actor.close(end)?;
        ensure!(
            snapshot(&bad)? == original_bad
                && snapshot(&path_a)? == original_a
                && snapshot(&path_b)? == original_b,
            "scan changed an original record"
        );
        own.workers[0].finish(end)?;
        ensure!(
            fs::symlink_metadata(&path_a)
                .err()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound),
            "original retired record remains"
        );
        ensure!(
            snapshot(&path_b)? == original_b && snapshot(&bad)? == original_bad,
            "retirement changed another owner or unknown record"
        );
        own.workers[1].finish(end)?;
        ensure!(
            fs::symlink_metadata(&path_b)
                .err()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                && snapshot(&bad)? == original_bad,
            "last owner retirement lost durable unknown evidence"
        );
        Ok(())
    })();
    let closed = own.close(end);
    result(body, closed, own)
}
