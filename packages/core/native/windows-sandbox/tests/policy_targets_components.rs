//! One real prepared-target component group; no Policy/apply, installation, broker or target runs.
use crate::{
    broker_retirement::{close_file, close_handle, combined},
    checker_code_node::{CodeStamp, stamp},
    no_reparse_dir,
    policy_targets::{DATA, PROTECTED, PolicyTargets, READ, WRITE},
    protocol::{Launch, NetworkIdentity},
};
use anyhow::{Context, Error, Result, ensure};
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    mem::ManuallyDrop,
    os::windows::io::{AsRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_READ_ATTRIBUTES, READ_CONTROL,
};

// Valid SID strings are parsed in memory only. No account/SID is installed or granted access.
const ACCOUNT: &str = "S-1-5-21-3284112031-2284112031-1284112031-4101";
const GROUP: &str = "S-1-5-21-3284112031-2284112031-1284112031-4102";

struct Owners {
    root: PathBuf,
    targets: Vec<PolicyTargets>,
    observers: Vec<OwnedHandle>,
}
impl Owners {
    fn close(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        while let Some(targets) = self.targets.last_mut() {
            targets.close(guard)?;
            ensure!(targets.pins.is_empty(), "original target handles remain");
            self.targets.pop();
        }
        while let Some(handle) = self.observers.pop() {
            close_handle(handle)?;
        }
        Ok(())
    }
}
struct Unconfirmed {
    cause: Error,
    original: ManuallyDrop<Owners>,
}
impl std::fmt::Debug for Unconfirmed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Unconfirmed")
            .field("fixture", &self.original.root)
            .field("cause", &self.cause)
            .finish()
    }
}
impl std::fmt::Display for Unconfirmed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "prepared-target original fixture close unconfirmed: {}",
            self.cause
        )
    }
}
impl std::error::Error for Unconfirmed {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.cause.as_ref())
    }
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let write = file
        .write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(Error::from);
    combined([write, close_file(file)])
}
fn read_original(path: &Path) -> Result<Vec<u8>> {
    let mut file = File::open(path)?;
    let mut bytes = Vec::new();
    let read = (&mut file)
        .take(129)
        .read_to_end(&mut bytes)
        .map(|_| ())
        .map_err(Error::from);
    combined([read, close_file(file)])?;
    Ok(bytes)
}
fn fixture() -> Result<PathBuf> {
    let root = PathBuf::from(
        std::env::var_os("CODANT_POLICY_TARGET_FIXTURE")
            .context("CODANT_POLICY_TARGET_FIXTURE must name a fresh dedicated D: directory")?,
    );
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.starts_with(Path::new("D:/")) && root.file_name().is_some(),
        "fixture must be on D:"
    );
    let parent = root.parent().context("fixture parent missing")?;
    ensure!(
        dunce::canonicalize(parent)? == parent,
        "fixture parent must be canonical"
    );
    fs::create_dir(&root).context("fixture must be new; existing evidence is never overwritten")?;
    Ok(root)
}
fn request(root: &Path) -> Result<Launch> {
    fs::create_dir(root)?;
    let (workspace, data) = (root.join("workspace"), root.join("data"));
    let temp = data.join("sandbox/runtime/prepared-owner-01/prepared-execution-01/temp");
    for path in [
        &workspace,
        &temp,
        &root.join("readonly-directory"),
        &data.join("history"),
        &data.join("sandbox/secrets"),
        &data.join("sandbox/state"),
    ] {
        fs::create_dir_all(path)?;
    }
    write_new(
        &root.join("readonly-file.txt"),
        b"original prepared input\n",
    )?;
    Ok(Launch {
        owner_id: "prepared-owner-01".into(),
        execution_id: "prepared-execution-01".into(),
        identity: None,
        data_directory: data,
        workspace_root: workspace.clone(),
        temp_dir: temp,
        cwd: workspace.clone(),
        mode: "workspace-write".into(),
        command: vec!["inert-component-no-command-is-executed".into()],
        shell_command: None,
        environment: BTreeMap::new(),
        stdin: None,
        read_only_roots: vec![
            root.join("readonly-file.txt"),
            root.join("readonly-directory"),
        ],
        writable_roots: vec![workspace.clone()],
        missing_read_only_roots: [".git", ".codant", ".agents"]
            .map(|name| workspace.join(name))
            .to_vec(),
        network: NetworkIdentity {
            owner_id: "prepared-network-01".into(),
            policy_id: "fixture".into(),
            mode: "off".into(),
            proxy_port: 0,
            route_sid: ACCOUNT.into(),
        },
    })
}
fn capture(
    owners: &mut Owners,
    request: &Launch,
    guard: &impl Fn() -> Result<()>,
) -> Result<usize> {
    owners
        .targets
        .push(PolicyTargets::new(request, ACCOUNT, GROUP)?);
    let slot = owners.targets.len() - 1;
    let owner = &mut owners.targets[slot];
    owner.pin(&request.workspace_root, READ)?;
    owner.pin(&request.workspace_root, WRITE)?;
    owner.pin(&request.temp_dir, WRITE)?;
    for path in &request.read_only_roots {
        owner.pin(path, READ | PROTECTED)?;
    }
    for path in [
        request.data_directory.join("history"),
        request.data_directory.join("sandbox/secrets"),
        request.data_directory.join("sandbox/state"),
    ] {
        owner.pin(&path, DATA)?;
    }
    ensure!(
        owner.pins.len() == 7,
        "all existing targets must be registered before missing-name creation"
    );
    ensure!(
        owner.indices(READ).len() == 3
            && owner.indices(WRITE).len() == 2
            && owner.indices(PROTECTED).len() == 2
            && owner.indices(DATA).len() == 3,
        "original existing role indices changed"
    );
    for index in 0..owner.pins.len() {
        guard()?;
        let actual = stamp(&owner.get(index).1)?;
        ensure!(
            actual.id != [0; 16] && actual.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "original target lacks full non-reparse identity"
        );
    }
    owner.freeze_missing(request)?;
    owner.assert_current(guard)?;
    Ok(slot)
}
fn same_object(before: &CodeStamp, after: &CodeStamp) -> bool {
    (
        before.volume,
        before.id,
        before.directory,
        before.attributes,
    ) == (after.volume, after.id, after.directory, after.attributes)
}
fn already_exists(cause: &Error) -> bool {
    cause.chain().any(|error| {
        error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io| io.kind() == std::io::ErrorKind::AlreadyExists)
    })
}

#[test]
fn prepared_targets_keep_original_bindings_relative_creates_and_first_close_ownership() -> Result<()>
{
    let root = fixture()?;
    let mut owners = Owners {
        root,
        targets: Vec::new(),
        observers: Vec::new(),
    };
    let end = Instant::now() + Duration::from_secs(30);
    let guard = || {
        ensure!(Instant::now() < end, "original component budget expired");
        Ok(())
    };
    let body = (|| -> Result<()> {
        // Scenario 1: complete actual capture, FullID role merge, and three parent-relative creates.
        let first = request(&owners.root.join("complete"))?;
        // Create the fixture alias before capture: original no-delete-sharing pins then stay untouched.
        let original = &first.read_only_roots[0];
        let alias = original.with_file_name("same-object-alias.txt");
        fs::hard_link(original, &alias)?;
        let slot = capture(&mut owners, &first, &guard)?;
        let owner = &mut owners.targets[slot];
        owner.assert_binding(&first, ACCOUNT, GROUP)?;
        ensure!(
            owner.assert_binding(&first, GROUP, ACCOUNT).is_err(),
            "prepared account/group roles switched"
        );
        let mut changed = first.clone();
        changed.command.push("different-but-never-executed".into());
        ensure!(
            owner.assert_binding(&changed, ACCOUNT, GROUP).is_err(),
            "prepared argv switched"
        );
        changed = first.clone();
        changed.writable_roots.clear();
        ensure!(
            owner.assert_binding(&changed, ACCOUNT, GROUP).is_err(),
            "prepared target roles switched"
        );

        // Both hardlink names are created only inside this new fixture. No ACL is applied.
        let index = owner.index(original)?;
        let original_raw = owner.get(index).1.as_raw_handle();
        let before = stamp(&owner.get(index).1)?;
        let count = owner.pins.len();
        ensure!(
            owner.pin(&alias, WRITE | DATA)? == index && owner.pins.len() == count + 1,
            "same FullID did not merge roles while retaining the alias pin"
        );
        ensure!(
            owner.get(index).1.as_raw_handle() == original_raw,
            "original physical operation handle was replaced"
        );
        ensure!(
            same_object(&before, &stamp(&owner.pins[count].1)?),
            "alias is not the same actual FullID"
        );
        for role in [READ, WRITE, PROTECTED, DATA] {
            ensure!(
                owner.indices(role).contains(&index),
                "merged role was dropped"
            );
        }
        let workspace = owner.index(&first.workspace_root)?;
        let parent = stamp(&owner.get(workspace).1)?;
        let existing = owner.pins.len();
        for slot in 0..first.missing_read_only_roots.len() {
            let index = owner.create_missing(slot, &guard)?;
            ensure!(
                owner.pins.len() == existing + slot + 1
                    && owner.index(&first.missing_read_only_roots[slot])? == index,
                "created directory was not retained by the original owner"
            );
            let actual = stamp(&owner.get(index).1)?;
            ensure!(
                actual.directory
                    && actual.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
                    && actual.volume == parent.volume
                    && actual.id != parent.id,
                "relative create did not return one new non-reparse directory"
            );
            ensure!(
                owner.indices(PROTECTED).contains(&index) && !owner.indices(WRITE).contains(&index),
                "missing metadata role changed"
            );
        }
        owner.assert_current(&guard)?;
        ensure!(
            same_object(&parent, &stamp(&owner.get(workspace).1)?),
            "original parent FullID changed"
        );
        match no_reparse_dir::create_metadata_directory(&owner.get(workspace).1, OsStr::new(".git"))
        {
            Err(cause) => ensure!(
                already_exists(&cause),
                "existing exact name failed for an unrelated cause: {cause:#}"
            ),
            Ok(handle) => {
                owners.observers.push(handle);
                anyhow::bail!("FILE_CREATE silently accepted an existing protected directory");
            }
        }

        // Scenario 2: third-name collision retains both earlier children and every existing pin.
        let second = request(&owners.root.join("third-name-collision"))?;
        let slot = capture(&mut owners, &second, &guard)?;
        let collision = &second.missing_read_only_roots[2];
        fs::create_dir(collision)?;
        let marker = collision.join("fixture-existing-third.txt");
        write_new(&marker, b"preserve this original third directory\n")?;
        owners.observers.push(no_reparse_dir::open_node_no_reparse(
            collision,
            FILE_READ_ATTRIBUTES | READ_CONTROL,
        )?);
        let observer = owners
            .observers
            .last()
            .context("missing registered collision observer")?;
        let original_third = stamp(observer)?;
        let owner = &mut owners.targets[slot];
        let existing = owner.pins.len();
        let original_ids = (0..existing)
            .map(|index| stamp(&owner.get(index).1))
            .collect::<Result<Vec<_>>>()?;
        owner.create_missing(0, &guard)?;
        owner.create_missing(1, &guard)?;
        let collision_error = match owner.create_missing(2, &guard) {
            Err(cause) => cause,
            Ok(_) => anyhow::bail!("existing third name was adopted"),
        };
        ensure!(
            already_exists(&collision_error),
            "third-name collision failed for an unrelated cause: {collision_error:#}"
        );
        ensure!(
            owner.pins.len() == existing + 2 && owner.index(collision).is_err(),
            "collision replaced or discarded original target ownership"
        );
        for (index, original) in original_ids.iter().enumerate() {
            ensure!(
                same_object(original, &stamp(&owner.get(index).1)?),
                "existing target identity changed on partial failure"
            );
        }
        for path in &second.missing_read_only_roots[..2] {
            let index = owner.index(path)?;
            ensure!(
                stamp(&owner.get(index).1)?.directory && owner.indices(PROTECTED).contains(&index),
                "earlier created target was lost after collision"
            );
        }
        ensure!(
            same_object(&original_third, &stamp(observer)?),
            "existing third directory was replaced"
        );
        ensure!(
            read_original(&marker)? == b"preserve this original third directory\n",
            "existing third directory contents changed"
        );
        // No assert_current success or authorization is claimed after the missing-slot collision.
        Ok(())
    })();
    match owners.close(&guard) {
        Ok(()) => body,
        Err(cleanup) => Err(Error::new(Unconfirmed {
            cause: combined([body, Err(cleanup)]).expect_err("fixture cleanup failed"),
            original: ManuallyDrop::new(owners),
        })),
    }
}
