//! Explicit installation only. No daemon, status, or command path calls this automatically.
use crate::{identity, no_reparse_dir, security};
use anyhow::{Context, Result, ensure};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    io::{Error, ErrorKind, Write},
    os::windows::io::{AsRawHandle, OwnedHandle},
    path::{Path, PathBuf},
};
use windows_sys::Win32::{Foundation::*, System::Threading::*, UI::Shell::*};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_GENERIC_WRITE, FILE_READ_DATA, FILE_WRITE_DATA,
};
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    version: u8,
    data_directory: PathBuf,
    user_sid: String,
    root_volume: u64,
    root_file_id: [u8; 16],
}
#[derive(Serialize)]
struct Receipt {
    version: u8,
    #[serde(rename = "type")]
    kind: &'static str,
    state: &'static str,
    stage: &'static str,
    reason: &'static str,
}
fn receipt(state: &'static str, stage: &'static str, reason: &'static str) -> Receipt {
    Receipt {
        version: 1,
        kind: "setup-result",
        state,
        stage,
        reason,
    }
}
pub fn elevate(root: &Path) -> Result<()> {
    let mut phase = "preflight";
    let mut preflight_reason = "preflight_failed";
    let mut lease = crate::setup_root::RootLease::default();
    let result = match elevate_inner(root, &mut phase, &mut preflight_reason, &mut lease) {
        Ok(result) => result,
        Err(_) => {
            if phase == "preflight" {
                receipt("not-started", phase, preflight_reason)
            } else {
                receipt("unknown", phase, "completion_unconfirmed")
            }
        }
    };
    // Do not release the guard while the elevated original might still be running.
    lease.finish();
    // Only this allowlisted receipt crosses the unelevated host boundary; no raw error/credential.
    println!("{}", serde_json::to_string(&result)?);
    Ok(())
}

/// Prepare only the local data root; no elevation, accounts, WFP or setup state.
pub fn prepare_data_root(root: &Path) -> Result<()> {
    let mut reason = "identity_query_failed";
    let mut lease = crate::setup_root::RootLease::default();
    let prepared = crate::security::current_user()
        .and_then(|user| lease.prepare(root, &user, &mut reason));
    let result = match prepared {
        Ok(value) => serde_json::json!({
            "version": 1, "type": "data-root-result", "state": "ready",
            "root": value.root, "created": value.created,
            "volume": value.volume.to_string(),
            "fileId": value.file_id.iter().map(|byte| format!("{byte:02x}")).collect::<String>(),
        }),
        Err(_) => serde_json::json!({
            "version": 1, "type": "data-root-result", "state": "failed", "reason": reason,
        }),
    };
    lease.finish();
    println!("{}", serde_json::to_string(&result)?);
    Ok(())
}

fn elevate_inner(
    root: &Path,
    phase: &mut &'static str,
    preflight_reason: &mut &'static str,
    lease: &mut crate::setup_root::RootLease,
) -> Result<Receipt> {
    *preflight_reason = "identity_query_failed";
    let user = crate::security::current_user()?;
    let prepared = lease.prepare(root, &user, preflight_reason)?;
    let root = prepared.root;
    *preflight_reason = "preflight_failed";
    let executable_path = std::env::current_exe()?;
    let directory = executable_path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("missing setup installation"))?;
    *preflight_reason = "credential_metadata_failed";
    let existing = identity::inspect_setup(&root, lease.original()?, &user)?;
    *preflight_reason = "preflight_failed";
    if let Some((installed, state)) = existing {
        *phase = "verification";
        let network_ready = crate::wfp::verify_for_setup(&installed)?;
        // Inspect every actual helper even when a system component needs repair. Unknown helper
        // permissions must not be converted into an administrator retry.
        let (helper_ready, helpers_host_owned) = crate::identity::runner_readiness(&installed, directory)?;
        if let Some(state) = state.filter(|_| network_ready) {
            if !helper_ready && helpers_host_owned {
                crate::identity::allow_runner(&installed, directory)?;
            }
            if helper_ready || helpers_host_owned {
                // Explicit reuse can finish a missing host-owned state receipt without
                // repeating elevation or recording another full installation event.
                ensure_state(&installed, &state)?;
                return Ok(receipt("configured", "verification", "complete"));
            }
            // A trusted non-user-owned helper that needs RX can only be repaired
            // by the explicit elevated setup path, after a fresh pinned preflight.
        }
        // Only positively missing system state reaches the original explicit elevation path.
        *phase = "preflight";
    }
    let request = Request {
        version: 3,
        data_directory: root.clone(),
        user_sid: user,
        root_volume: prepared.volume,
        root_file_id: prepared.file_id,
    };
    let payload = STANDARD.encode(serde_json::to_vec(&request)?);
    let exe = directory.join("codant-windows-sandbox-setup.exe");
    let executable = crate::to_wide(exe);
    let parameters = crate::to_wide(payload);
    let verb = crate::to_wide("runas");
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of_val(&info) as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
    info.lpVerb = verb.as_ptr();
    info.lpFile = executable.as_ptr();
    info.lpParameters = parameters.as_ptr();
    info.nShow = 0;
    *phase = "elevation";
    lease.child_unconfirmed = true;
    let launched = unsafe { ShellExecuteExW(&mut info) } != 0;
    let error = if launched {
        0
    } else {
        unsafe { GetLastError() }
    };
    if info.hProcess == 0 {
        if !launched { lease.child_unconfirmed = false; }
        return Ok(if launched {
            receipt("unknown", "elevation", "completion_unconfirmed")
        } else if error == ERROR_CANCELLED {
            receipt("cancelled", "elevation", "cancelled")
        } else {
            receipt("not-started", "elevation", "launch_failed")
        });
    }
    lease.child = Some(crate::security::owned_handle(info.hProcess)?);
    let handle = lease.child.as_ref().expect("registered elevated setup process");
    ensure!(
        unsafe { WaitForSingleObject(handle.as_raw_handle() as _, INFINITE) } == WAIT_OBJECT_0,
        "setup completion unconfirmed"
    );
    lease.child_unconfirmed = false;
    let mut code = 1;
    ensure!(
        unsafe { GetExitCodeProcess(handle.as_raw_handle() as _, &mut code) } != 0 && launched,
        "setup completion unconfirmed"
    );
    match code {
        0 => {}
        40 => return Ok(receipt("not-started", "preflight", "elevated_request_invalid")),
        41 => return Ok(receipt("partial", "accounts", "stage_failed")),
        42 => return Ok(receipt("partial", "network", "stage_failed")),
        43 => return Ok(receipt("partial", "installation", "stage_failed")),
        44 => return Ok(receipt("partial", "state", "stage_failed")),
        45 => return Ok(receipt("partial", "installation", "helper_precheck_failed")),
        46 => return Ok(receipt("partial", "installation", "helper_directory_grant_failed")),
        47 => return Ok(receipt("partial", "installation", "helper_final_verification_failed")),
        _ => return Ok(receipt("unknown", "elevation", "completion_unconfirmed")),
    }
    *phase = "verification";
    let (installed, state) = identity::inspect_setup(&root, lease.original()?, &request.user_sid)?
        .context("setup credential record missing")?;
    crate::wfp::verify(&installed)?;
    ensure!(
        state.is_some() && identity::runner_ready(&installed, directory)?,
        "setup access verification incomplete"
    );
    Ok(receipt("configured", "verification", "complete"))
}
pub fn main() -> i32 {
    let mut stage = 40;
    match install(&mut stage) {
        Ok(()) => 0,
        Err(_) => stage,
    }
}
fn install(stage: &mut i32) -> Result<()> {
    let args = std::env::args().collect::<Vec<_>>();
    ensure!(
        args.len() == 2 && args[1].len() <= 16384,
        "invalid setup arguments"
    );
    let request: Request = serde_json::from_slice(&STANDARD.decode(&args[1])?)?;
    ensure!(request.version == 3, "unsupported setup version");
    let _sid = crate::token::LocalSid::from_string(&request.user_sid)?;
    security::require_elevated_effective_token()?;
    let root = security::pin(&request.data_directory, false)?;
    let stamp = crate::checker_code_node::stamp(&root)?;
    ensure!(
        stamp.directory
            && stamp.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
            && stamp.volume == request.root_volume
            && stamp.id == request.root_file_id
            && security::owner_matches(&root, &request.user_sid)?,
        "elevated setup root differs from the original"
    );
    *stage = 45;
    let executable = std::env::current_exe()?;
    let directory = executable.parent().ok_or_else(|| anyhow::anyhow!("missing helper directory"))?;
    let mut helpers = crate::identity::pin_setup_runner(directory, &request.user_sid)?;
    // Mark a stage before its first potentially mutating call. A failure never asserts rollback.
    *stage = 41;
    let (record, state) = identity::provision(&request.data_directory, &root, &request.user_sid)?;
    *stage = 42;
    crate::wfp::install(&record)?;
    let allowed = helpers.allow(&record, stage);
    crate::broker_retirement::combined([allowed, helpers.close()])?;
    *stage = 44;
    ensure_state(&record, &state)?;
    let mut audit = no_reparse_dir::open_setup_file(
        &state,
        "setup-events.jsonl",
        FILE_GENERIC_WRITE & !FILE_WRITE_DATA,
        no_reparse_dir::FILE_OPEN_IF,
    )?;
    let mut bytes = serde_json::to_vec(
        &serde_json::json!({"version":2,"phase":"configured","at":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_secs(),"userSid":request.user_sid}),
    )?;
    bytes.push(b'\n');
    audit.write_all(&bytes)?;
    audit.sync_all()?;
    Ok(())
}

fn ensure_state(record: &identity::Installation, directory: &OwnedHandle) -> Result<()> {
    let state = serde_json::json!({"version":2,"dataDirectory":record.data_directory,"userSid":record.user_sid,"configured":true,"port":record.port});
    match no_reparse_dir::open_setup_file(
        directory, "setup-v2.json", FILE_GENERIC_WRITE, no_reparse_dir::FILE_CREATE,
    ) {
        Ok(mut file) => {
            file.write_all(&serde_json::to_vec(&state)?)?;
            file.sync_all()?;
        }
        Err(error) if error.downcast_ref::<Error>().is_some_and(|e| e.kind() == ErrorKind::AlreadyExists) => {
            let file = no_reparse_dir::open_setup_file(
                directory, "setup-v2.json", FILE_READ_DATA, no_reparse_dir::FILE_OPEN,
            )?;
            ensure!(
                file.metadata()?.len() <= 4096 && serde_json::from_reader::<_, serde_json::Value>(file)? == state,
                "existing setup record differs"
            );
        }
        Err(error) => return Err(error),
    }
    Ok(())
}
