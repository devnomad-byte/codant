#![cfg(windows)]
use anyhow::{Context, Result, ensure};
use codant_windows_sandbox::{
    acl,
    acl_transition::{AccountDelta, AclSnapshot},
    policy::Policy,
    protocol::{Launch, NetworkIdentity},
    security,
    token::LocalSid,
};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsHandle, IntoRawHandle},
    },
    path::Path,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::CloseHandle,
    Security::GetLengthSid,
    Storage::FileSystem::{FILE_ALL_ACCESS, FILE_WRITE_DATA},
};

fn sid_bytes(sid: &LocalSid) -> Vec<u8> {
    unsafe { std::slice::from_raw_parts(sid.as_ptr().cast(), GetLengthSid(sid.as_ptr()) as usize) }
        .to_vec()
}
fn snapshot(path: &Path) -> Result<AclSnapshot> {
    let file = File::open(path)?;
    let result = AclSnapshot::read(file.as_handle(), &|| Ok(()));
    ensure!(
        unsafe { CloseHandle(file.into_raw_handle() as _) } != 0,
        "observer first close failed"
    );
    result
}

#[test]
fn original_policy_certifies_only_its_exact_file_acl_transition() -> Result<()> {
    let temp = std::env::temp_dir();
    ensure!(
        temp.is_absolute() && temp.starts_with(Path::new("D:/")),
        "fixture must stay on D:"
    );
    let root = temp.join(format!(
        "codant-acl-facts-{}-{:032x}",
        std::process::id(),
        rand::random::<u128>()
    ));
    fs::create_dir(&root)?;
    let host_text = security::current_user()?;
    let host = LocalSid::from_string(&host_text)?;
    security::verify_owner(&root, &host_text).context("verify fresh fixture root owner")?;
    // D: may inherit only Modify. Grant this owner on this new, still-empty root.
    unsafe {
        acl::ensure_allow_mask_aces_with_inheritance(&root, &[host.as_ptr()], FILE_ALL_ACCESS, 3)?;
    }
    let workspace = root.join("workspace");
    let data = root.join("data");
    let private_temp = data.join("sandbox/runtime/owner-12345678/execution-12345678");
    for path in [
        &workspace,
        &private_temp,
        &data.join("sandbox/secrets"),
        &data.join("sandbox/state"),
    ] {
        fs::create_dir_all(path)?;
    }
    let inputs = [root.join("input.txt"), data.join("config.toml")];
    for path in &inputs {
        let mut writer = OpenOptions::new().write(true).create_new(true).open(path)?;
        let written = writer
            .write_all(b"original immutable bytes\n")
            .and_then(|()| writer.sync_all());
        ensure!(
            unsafe { CloseHandle(writer.into_raw_handle() as _) } != 0,
            "writer first close failed"
        );
        written?;
        let full = OpenOptions::new()
            .access_mode(FILE_ALL_ACCESS)
            .open(path)
            .with_context(|| format!("fixture full-control precheck {}", path.display()))?;
        ensure!(
            unsafe { CloseHandle(full.into_raw_handle() as _) } != 0,
            "owner precheck first close failed"
        );
    }
    let account_text = Policy::capture()?.capability;
    let group_text = Policy::capture()?.capability;
    let account = LocalSid::from_string(&account_text)?;
    let group = LocalSid::from_string(&group_text)?;
    let mut policy = Policy::capture()?;
    let cap = LocalSid::from_string(&policy.capability)?;
    ensure!(
        account_text != group_text
            && account_text != policy.capability
            && group_text != policy.capability,
        "fixture SIDs must be distinct"
    );
    let before = inputs
        .iter()
        .map(|path| snapshot(path))
        .collect::<Result<Vec<_>>>()?;
    for old in &before {
        ensure!(
            old.owner.as_deref() == Some(sid_bytes(&host).as_slice()),
            "fixture is not owned by the current user"
        );
        for sid in [&account, &group, &cap] {
            old.ensure_cap_absent(sid)?;
        }
    }
    let request = Launch {
        owner_id: "owner-12345678".into(),
        execution_id: "execution-12345678".into(),
        identity: None,
        data_directory: dunce::canonicalize(&data)?,
        workspace_root: dunce::canonicalize(&workspace)?,
        temp_dir: dunce::canonicalize(&private_temp)?,
        cwd: dunce::canonicalize(&workspace)?,
        mode: "read-only".into(),
        command: vec!["unused-policy-fixture".into()],
        shell_command: None,
        environment: Default::default(),
        stdin: None,
        read_only_roots: inputs
            .iter()
            .map(dunce::canonicalize)
            .collect::<std::io::Result<_>>()?,
        writable_roots: vec![],
        missing_read_only_roots: vec![],
        network: NetworkIdentity {
            owner_id: "owner-12345678".into(),
            policy_id: "policy-12345678".into(),
            mode: "off".into(),
            proxy_port: 0,
            route_sid: "unused".into(),
        },
    };
    let mut close_started = false;
    let result = (|| -> Result<()> {
        policy
            .prepare_read_only(
                &request,
                &account_text,
                &group_text,
                Instant::now() + Duration::from_secs(20),
                &|| Ok(()),
            )
            .context("prepare original Policy")?;
        policy
            .apply(&request, &account_text, &group_text, &|| Ok(()))
            .context("apply original Policy")?;
        let applied = inputs
            .iter()
            .map(|path| snapshot(path))
            .collect::<Result<Vec<_>>>()?;
        for (index, (old, after)) in before.iter().zip(&applied).enumerate() {
            let delta = AccountDelta {
                read_execute: true,
                deny_read: index == 1,
                deny_write: index == 1,
                deny_flags: if index == 1 { 3 } else { 0 },
            };
            old.validate_apply(after, &account, &cap, delta)?;
            if index == 1 {
                ensure!(
                    after.aces.iter().any(|raw| raw[0] == 1
                        && raw.get(8..) == Some(sid_bytes(&account).as_slice())
                        && u32::from_le_bytes(raw[4..8].try_into().expect("ACE mask"))
                            & FILE_WRITE_DATA
                            != 0),
                    "data account lacks a data-write deny"
                );
            }
            ensure!(
                after.ensure_cap_absent(&cap).is_err(),
                "missing original cap deny"
            );
            ensure!(
                OpenOptions::new().write(true).open(&inputs[index]).is_err(),
                "original input was writable while held"
            );
            let mut bad = after.clone();
            let raw = bad
                .aces
                .iter_mut()
                .find(|raw| raw.get(8..) == Some(sid_bytes(&cap).as_slice()))
                .context("missing cap ACE")?;
            raw[1] = 8;
            ensure!(
                old.validate_apply(&bad, &account, &cap, delta).is_err(),
                "inherit-only cap accepted"
            );
            bad = after.clone();
            bad.owner.as_mut().context("missing fixture owner")?.push(0);
            ensure!(
                old.validate_apply(&bad, &account, &cap, delta).is_err(),
                "owner mutation accepted"
            );
            bad = after.clone();
            bad.control ^= 0x1000;
            ensure!(
                old.validate_apply(&bad, &account, &cap, delta).is_err(),
                "control mutation accepted"
            );
            bad = after.clone();
            bad.aces
                .push(old.aces.first().context("missing fixture ACE")?.clone());
            ensure!(
                old.validate_apply(&bad, &account, &cap, delta).is_err(),
                "unrelated ACE accepted"
            );
            bad = after.clone();
            bad.version.size += 1;
            ensure!(
                old.validate_apply(&bad, &account, &cap, delta).is_err(),
                "non-ctime version mutation accepted"
            );
            bad = after.clone();
            let raw = bad
                .aces
                .iter_mut()
                .find(|raw| raw[0] == 0 && raw.get(8..) == Some(sid_bytes(&account).as_slice()))
                .context("missing original account RX")?;
            let mask = u32::from_le_bytes(raw[4..8].try_into()?) | FILE_WRITE_DATA;
            raw[4..8].copy_from_slice(&mask.to_le_bytes());
            ensure!(
                old.validate_apply(&bad, &account, &cap, delta).is_err(),
                "account write grant accepted"
            );
            ensure!(
                old.validate_apply(after, &account, &cap, AccountDelta::default())
                    .is_err(),
                "wrong path roles accepted"
            );
        }
        close_started = true;
        let end = Instant::now() + Duration::from_secs(10);
        policy.close_until(end).context("close original Policy")?;
        policy.finish_admission_until(end)?;
        for (path, authorized) in inputs.iter().zip(&applied) {
            let closed = snapshot(path)?;
            authorized.validate_revoke(&closed, &cap)?;
            closed.ensure_cap_absent(&cap)?;
            let writer = OpenOptions::new().write(true).open(path)?;
            ensure!(
                unsafe { CloseHandle(writer.into_raw_handle() as _) } != 0,
                "post-policy writer first close failed"
            );
            ensure!(
                fs::read(path)? == b"original immutable bytes\n",
                "fixture bytes changed"
            );
        }
        Ok(())
    })();
    if close_started {
        return result;
    }
    let end = Instant::now() + Duration::from_secs(10);
    let closed = policy
        .close_until(end)
        .and_then(|()| policy.finish_admission_until(end));
    match (result, closed) {
        (Err(original), Err(cleanup)) => {
            Err(original.context(format!("fixture policy cleanup also failed: {cleanup:#}")))
        }
        (Err(original), Ok(())) => Err(original),
        (Ok(()), closed) => closed,
    }
}
