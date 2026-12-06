//! Real fresh roots, original-FD facts and bounded malformed proof frames only.
//! Installation loading is replaced by a RAM identity DTO; no Registry/bind, account or runner.
use crate::{
    acl_sd::AclSd,
    broker_retirement::{close_file, close_handle, combined, has_unconfirmed_close},
    checker_code_access,
    checker_code_node::stamp,
    checker_code_proof,
    checker_input::{InputDomainIdentity, InputOwner},
    checker_input_admission::InputAdmission,
    checker_input_domain::{self, InputDomain},
    fresh_private_directory::Owner as PrivateDirectoryOwner,
    identity::{Account, Installation},
    no_reparse_dir,
    policy_scope::ScopePins,
    protocol::{Launch, NetworkIdentity},
    security,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    mem::ManuallyDrop,
    os::windows::io::{AsHandle, AsRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    ptr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Storage::FileSystem::{FILE_READ_ATTRIBUTES, FILE_WRITE_DATA, READ_CONTROL, WRITE_DAC},
    System::Pipes::PeekNamedPipe,
};

struct Resources {
    creator: Option<PrivateDirectoryOwner>,
    creator_close_started: bool,
    inputs: Vec<(InputOwner, bool)>,
    scope: ScopePins,
    pins: Vec<OwnedHandle>,
    files: Vec<File>,
    outputs: Vec<Arc<Mutex<File>>>,
    file_close_failed: bool,
}
impl Resources {
    fn close_last_file(&mut self, current: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(
            !self.file_close_failed,
            "original file first close unconfirmed"
        );
        current()?;
        let result = close_file(self.files.pop().context("original file absent")?);
        self.file_close_failed = result.is_err();
        result
    }
    fn close(&mut self, end: Instant, current: &impl Fn() -> Result<()>) -> Result<()> {
        while !self.files.is_empty() {
            self.close_last_file(current)?;
        }
        while !self.outputs.is_empty() {
            current()?;
            let original = self.outputs.pop().context("original proof output absent")?;
            let mutex = match Arc::try_unwrap(original) {
                Ok(mutex) => mutex,
                Err(original) => {
                    self.outputs.push(original);
                    anyhow::bail!("original proof output still shared");
                }
            };
            let result = match mutex.into_inner() {
                Ok(file) => close_file(file),
                Err(poisoned) => combined([
                    Err(anyhow::anyhow!("original proof output poisoned")),
                    close_file(poisoned.into_inner()),
                ]),
            };
            self.file_close_failed = result.is_err();
            result?;
        }
        ensure!(
            !self.file_close_failed,
            "original file first close unconfirmed"
        );
        for (input, started) in self.inputs.iter_mut().rev() {
            if !input.is_closed() {
                current()?;
                ensure!(!*started, "input first retirement unconfirmed");
                *started = true;
                input.close_until(end)?;
            }
        }
        self.scope.close(current)?;
        while !self.pins.is_empty() {
            current()?;
            close_handle(self.pins.pop().context("original fixture pin absent")?)?;
        }
        if let Some(creator) = &mut self.creator {
            current()?;
            ensure!(
                !self.creator_close_started,
                "creator first close unconfirmed"
            );
            self.creator_close_started = true;
            creator.close_until(end)?;
            self.creator = None;
        }
        Ok(())
    }
}
struct Retained(Mutex<ManuallyDrop<Resources>>);
impl std::fmt::Display for Retained {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let _original = &self.0;
        f.write_str("original input proof resources retained after unconfirmed first retirement")
    }
}
fn fixture() -> Result<PathBuf> {
    let root = std::env::var_os("CODANT_CHECKER_INPUT_ADMISSION_FIXTURE")
        .map(PathBuf::from)
        .context("fresh D: input admission fixture required")?;
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(root.starts_with(Path::new("D:/")), "fixture must be on D:");
    let parent = root.parent().context("fixture parent absent")?;
    ensure!(
        dunce::canonicalize(parent)? == parent,
        "fixture parent is not canonical"
    );
    match fs::symlink_metadata(&root) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(root),
        Err(error) => Err(error).context("inspect fresh fixture"),
        Ok(_) => anyhow::bail!("fixture exists; no existing directory is adopted"),
    }
}
fn domain(
    identity: InputDomainIdentity,
    request: &Launch,
    installation: &Installation,
) -> InputDomain {
    InputDomain {
        root: identity.root,
        data_directory: request.data_directory.clone(),
        network_mode: request.network.mode.clone(),
        network_owner_id: request.network.owner_id.clone(),
        network_policy_id: request.network.policy_id.clone(),
        selected_account_sid: installation.offline.sid.clone(),
        installation_sha256: crate::checker_code::installation_sha(installation),
        root_volume: identity.root_volume,
        root_file_id: identity.root_file_id,
        dev: identity.dev,
        ino: identity.ino,
    }
}
fn incomplete_proofs(
    own: &mut Resources,
    request: &Launch,
    seal: &str,
    end: Instant,
    current: &impl Fn() -> Result<()>,
) -> Result<()> {
    for items in [
        json!([]),
        json!([{"descriptor":[1],"requireRx":true,"finalPart":false}]),
    ] {
        current()?;
        let first = own.files.len();
        let (input, feed) = crate::process::pipe()?;
        own.files.extend([input, feed]);
        let (output, writer) = crate::process::pipe()?;
        own.files.push(output);
        own.outputs.push(Arc::new(Mutex::new(writer)));
        let batch = json!({
            "version":1,"ownerId":request.owner_id,"executionId":request.execution_id,
            "sealSha256":seal,"sequence":0,"previousSha256":"0".repeat(64),
            "items":items,"last":true
        });
        ensure!(
            serde_json::to_vec(&batch)?.len() < 1024,
            "fixture exceeds tiny pipe budget"
        );
        crate::framed_io::write_frame(&mut own.files[first + 1], &batch)?;
        let result = checker_code_proof::runner_inputs(
            &mut own.files[first],
            own.outputs.last().context("registered output absent")?,
            own.pins[0].as_raw_handle() as _,
            seal,
            &request.owner_id,
            &request.execution_id,
            end,
        );
        let cause = match result {
            Err(cause) => cause,
            Ok(()) => anyhow::bail!("empty/partial proof issued RX"),
        };
        current()?;
        if has_unconfirmed_close(&cause) {
            return Err(cause).context("proof duplicate first close unconfirmed");
        }
        ensure!(
            cause
                .to_string()
                .contains("empty/partial proof cannot issue RX"),
            "malformed proof failed at another gate: {cause:#}"
        );
        let mut available = 0;
        if unsafe {
            PeekNamedPipe(
                own.files[first + 2].as_raw_handle() as _,
                ptr::null_mut(),
                0,
                ptr::null_mut(),
                &mut available,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error()).context("inspect actual proof output");
        }
        ensure!(
            available == 0,
            "malformed last proof emitted an ACK before rejection"
        );
    }
    Ok(())
}

#[test]
fn fresh_domains_reject_misbinding_and_incomplete_rx_proofs() -> Result<()> {
    let root = fixture()?;
    let end = Instant::now() + Duration::from_secs(20);
    let current = || -> Result<()> {
        ensure!(
            Instant::now() < end,
            "original input proof deadline expired"
        );
        Ok(())
    };
    let mut own = Resources {
        creator: None,
        creator_close_started: false,
        inputs: Vec::new(),
        scope: ScopePins::new(),
        pins: Vec::new(),
        files: Vec::new(),
        outputs: Vec::new(),
        file_close_failed: false,
    };
    let body = (|| -> Result<()> {
        current()?;
        own.pins.push(security::owned_handle(unsafe {
            crate::token::get_current_token_for_restriction(false)?
        })?);
        let host_bytes =
            unsafe { crate::token_user::get_user_sid_bytes(own.pins[0].as_raw_handle() as _)? };
        let host =
            crate::winutil::string_from_sid_bytes(&host_bytes).map_err(anyhow::Error::msg)?;
        own.creator = Some(PrivateDirectoryOwner::new());
        own.creator
            .as_mut()
            .context("registered creator absent")?
            .create(
                root.parent().context("fixture parent absent")?,
                root.file_name()
                    .and_then(|name| name.to_str())
                    .context("fixture name is not UTF-8")?,
                "checker-input-admission-component",
                end,
            )?;
        let selected_text = format!(
            "S-1-5-21-{}-{}-{}-4201",
            rand::random::<u32>(),
            rand::random::<u32>(),
            rand::random::<u32>()
        );
        ensure!(selected_text != host, "selected fixture SID is the host");
        let selected = LocalSid::from_string(&selected_text)?;
        let account = Account {
            name: "RAM-only-not-created".into(),
            sid: selected_text,
            protected_password: String::new(),
        };
        // This DTO replaces only installation loading, never an issuer or actual selected token.
        let installation = Installation {
            version: 2,
            user_sid: host.clone(),
            data_directory: root.clone(),
            port: 0,
            offline: account.clone(),
            proxy: account.clone(),
            online: account,
            group: crate::account_group::Group {
                name: "RAM-only-not-created".into(),
                sid: "S-1-5-32-545".into(),
            },
        };
        let request = Launch {
            owner_id: "input-proof-owner".into(),
            execution_id: "input-proof-execution".into(),
            identity: None,
            data_directory: root.clone(),
            workspace_root: root.join("mirror"),
            temp_dir: root.join("temp"),
            cwd: root.join("mirror"),
            mode: "read-only".into(),
            command: vec!["inert-not-executed".into()],
            shell_command: None,
            environment: BTreeMap::new(),
            stdin: None,
            read_only_roots: vec![root.join("invocation/request.json")],
            writable_roots: Vec::new(),
            missing_read_only_roots: Vec::new(),
            network: NetworkIdentity {
                owner_id: "input-proof-owner".into(),
                policy_id: "input-proof-policy".into(),
                mode: "off".into(),
                proxy_port: 0,
                route_sid: String::new(),
            },
        };
        let mut domains = Vec::new();
        for (name, file, bytes) in [
            ("mirror", "input.txt", b"input proof\n".as_slice()),
            ("invocation", "request.json", b"{}\n".as_slice()),
        ] {
            current()?;
            own.inputs.push((InputOwner::new(), false));
            let identity = own
                .inputs
                .last_mut()
                .context("registered input absent")?
                .0
                .create(&root, name, &host, &selected, end)?;
            let issued = domain(identity, &request, &installation);
            own.files.push(
                OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(issued.root.join(file))?,
            );
            own.files
                .last_mut()
                .context("registered fixture writer absent")?
                .write_all(bytes)?;
            current()?;
            own.files
                .last_mut()
                .context("registered fixture writer absent")?
                .sync_all()?;
            own.close_last_file(&current)?;
            own.pins.push(security::pin(&issued.root, false)?);
            issued.validate(&request, &installation)?;
            issued.assert_root(&stamp(own.pins.last().context("root pin absent")?)?)?;
            let sd = AclSd::read(
                own.pins.last().context("root pin absent")?.as_handle(),
                &current,
            )?;
            issued.assert_profile(&sd, &host)?;
            let mut changed = sd.clone();
            let ace = changed
                .aces
                .last_mut()
                .context("selected profile ACE absent")?;
            let mask = u32::from_le_bytes(ace[4..8].try_into()?) | FILE_WRITE_DATA;
            ace[4..8].copy_from_slice(&mask.to_le_bytes());
            ensure!(
                issued.assert_profile(&changed, &host).is_err(),
                "writable selected profile accepted"
            );
            domains.push(issued);
        }
        let mut wrong = domains[0].clone();
        wrong.network_owner_id.push_str("-foreign");
        ensure!(
            wrong.validate(&request, &installation).is_err(),
            "foreign execution accepted"
        );
        wrong = domains[0].clone();
        wrong.selected_account_sid = host.clone();
        ensure!(
            wrong.validate(&request, &installation).is_err(),
            "foreign selected account accepted"
        );
        wrong = domains[0].clone();
        wrong.installation_sha256 = "0".repeat(64);
        ensure!(
            wrong.validate(&request, &installation).is_err(),
            "foreign installation accepted"
        );
        ensure!(
            domains[0].assert_root(&stamp(&own.pins[2])?).is_err(),
            "another original root accepted"
        );
        let admission = InputAdmission::new(&installation, &request, &domains)?;
        ensure!(
            admission.assert_verified().is_err() && !admission.contains(0),
            "unbound/unproved admission issued authority"
        );
        let mut duplicate = domains.clone();
        duplicate[1].root_file_id = duplicate[0].root_file_id.clone();
        duplicate[1].root_volume = duplicate[0].root_volume.clone();
        ensure!(
            InputAdmission::new(&installation, &request, &duplicate).is_err(),
            "duplicate physical domain accepted"
        );
        duplicate[1].root = duplicate[0].root.join("nested");
        ensure!(
            InputAdmission::new(&installation, &request, &duplicate).is_err(),
            "overlapping domain accepted"
        );

        let input = request.workspace_root.join("input.txt");
        for path in [&input, &request.read_only_roots[0]] {
            current()?;
            own.pins.push(no_reparse_dir::open_node_no_reparse(
                path,
                READ_CONTROL | FILE_READ_ATTRIBUTES,
            )?);
        }
        let physical = own.scope.capture(&input, &own.pins[3], &current)?;
        let ancestors = own.scope.route_ancestors(&input, &current)?;
        let original = ancestors
            .iter()
            .find(|node| node.path == domains[0].root)
            .context("actual original root absent from scope")?;
        domains[0].assert_root(&original.version)?;
        domains[0].assert_profile(&crate::acl_inherit::saved(&original.sd, &current)?, &host)?;
        ensure!(
            physical
                .parents
                .iter()
                .any(|key| key.volume == original.version.volume && key.id == original.version.id),
            "physical input not covered by original root"
        );
        own.scope.assert(&input, &own.pins[3])?;
        ensure!(
            own.scope.assert(&input, &own.pins[4]).is_err(),
            "wrong original FD accepted"
        );
        ensure!(
            own.scope
                .assert(&root.join("unknown"), &own.pins[3])
                .is_err(),
            "unissued route accepted"
        );
        let sd = AclSd::read(own.pins[1].as_handle(), &current)?;
        own.pins.push(checker_code_access::impersonation(
            own.pins[0].as_raw_handle() as _,
        )?);
        let proof = own
            .pins
            .last()
            .context("registered host proof token absent")?;
        ensure!(
            checker_code_access::maximum(proof, &sd.raw)? & WRITE_DAC != 0,
            "host negative fixture lacks original mutation rights"
        );
        ensure!(
            checker_code_access::readonly(proof, &sd.raw, checker_code_access::ReadAccess::ReadExecute).is_err(),
            "host token falsely proved selected-account readonly access"
        );
        let seal = checker_input_domain::seal(&request, &domains)?;
        ensure!(
            admission.seal == seal,
            "admission seal differs from original binding"
        );
        incomplete_proofs(&mut own, &request, &seal, end, &current)?;
        current()?;
        Ok(())
    })();
    let closed = own.close(end, &current);
    match closed {
        Ok(()) => body,
        Err(close) => combined([body, Err(close)])
            .map_err(|cause| cause.context(Retained(Mutex::new(ManuallyDrop::new(own))))),
    }
}
