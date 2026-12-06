// Same-inode two-stage startup. Fork precedes all relay work; no detached workers.
#![cfg(target_os = "linux")]
mod control;
mod exec;
mod inner;
mod relay;
mod seccomp;
mod supervisor;
mod metadata;

use std::ffi::{OsStr, OsString};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Instant;

const ARTIFACT: &str = "/proc/self/fd/4";

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if args == [OsString::from("--version")] {
        println!("codant-linux-network {}", control::VERSION);
        return;
    }
    let result = if args.first().is_some_and(|arg| arg == "--inner") {
        inner_args(&args).and_then(|(fd, proxy, command)| inner::run(fd, proxy, command)).map(|()| 0)
    } else {
        outer(&args)
    };
    match result {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            let message: String = error.to_string().chars().take(512).collect();
            eprintln!("CODANT_NETWORK_UNAVAILABLE: {message}");
            std::process::exit(125);
        }
    }
}

fn inner_args(args: &[OsString]) -> io::Result<(libc::c_int, bool, &[OsString])> {
    if args.len() < 6 || args[1] != "--control-fd" || args[4] != "--" || (args[3] != "proxy" && args[3] != "direct") {
        return Err(control::invalid("invalid inner bootstrap argv"));
    }
    let text = args[2].to_str().ok_or_else(|| control::invalid("invalid control descriptor"))?;
    let fd = text.parse::<libc::c_int>().map_err(|_| control::invalid("invalid control descriptor"))?;
    if fd != 3 || text != fd.to_string() {
        return Err(control::invalid("inner control descriptor is reserved"));
    }
    Ok((fd, args[3] == "proxy", &args[5..]))
}

fn outer(args: &[OsString]) -> io::Result<i32> {
    let host_parent = unsafe { libc::getppid() };
    exec::die_with_parent(host_parent)?;
    let deadline = Instant::now() + control::BOOTSTRAP_TIMEOUT;
    if args.len() < 16 || args[0] != "--execution" || args[2] != "--network" || args[4] != "--proxy-port" || args[6] != "--bwrap" || args[8] != "--registry" || args[10] != "--metadata-root" {
        return Err(control::invalid("invalid outer bootstrap argv"));
    }
    let execution_id = args[1].to_str().ok_or_else(|| control::invalid("invalid execution identity"))?;
    if execution_id.len() != 36 || !execution_id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') { return Err(control::invalid("invalid execution identity")); }
    let mode = args[3].to_str().ok_or_else(|| control::invalid("invalid network mode"))?;
    if !["off", "proxy", "full"].contains(&mode) { return Err(control::invalid("invalid network mode")); }
    let port_text = args[5].to_str().ok_or_else(|| control::invalid("invalid trusted proxy port"))?;
    let host_port = port_text.parse::<u16>().map_err(|_| control::invalid("invalid trusted proxy port"))?;
    if (mode == "proxy") != (host_port != 0) || port_text != host_port.to_string() {
        return Err(control::invalid("invalid trusted proxy port"));
    }
    let bwrap = &args[7];
    if !Path::new(bwrap).is_absolute() || bwrap != "/proc/self/fd/5" {
        return Err(control::invalid("bwrap must be the trusted absolute executable"));
    }
    let registry_root = PathBuf::from(&args[9]);
    let metadata_root = if args[11] == "-" { None } else { Some(Path::new(&args[11])) };
    let mut offset = 12;
    let mut missing = Vec::new();
    while args.get(offset).is_some_and(|arg| arg == "--missing") {
        let path = args.get(offset + 1).ok_or_else(|| control::invalid("missing metadata path"))?;
        missing.push(PathBuf::from(path)); offset += 2;
        if missing.len() > 64 { return Err(control::invalid("too many metadata targets")); }
    }
    if args.get(offset).is_none_or(|arg| arg != "--") { return Err(control::invalid("missing bwrap separator")); }
    let bwrap_args = &args[offset + 1..];
    let separator = bwrap_args.iter().position(|arg| arg == "--")
        .ok_or_else(|| control::invalid("original bwrap command separator is missing"))?;
    let original = &bwrap_args[separator + 1..];
    let prefix = &bwrap_args[..separator];
    if original.is_empty()
        || ["--unshare-user", "--unshare-pid", "--as-pid-1", "--unshare-ipc",
            "--new-session", "--die-with-parent"].iter()
            .any(|flag| !prefix.iter().any(|arg| arg.as_os_str() == OsStr::new(flag)))
        || !prefix.windows(2).any(|pair| pair[0] == "--cap-drop" && pair[1] == "ALL")
        || (mode != "full" && !prefix.iter().any(|arg| arg == "--unshare-net"))
        || prefix.iter().any(|arg| arg == "--preserve-fds") {
        return Err(control::invalid("original bwrap isolation is incomplete"));
    }
    // Only these inherited capabilities are claimed. Nothing is opened from cwd/PATH.
    let mut node = control::claim_channel(3, 3)?;
    let artifact = exec::claim_artifact()?;
    let bwrap_artifact = exec::claim_bwrap()?;
    exec::harden()?;
    // Host rechecks its actual issuer before any synthetic path or target is created.
    control::node_gate(&mut node, execution_id, deadline)?;
    let mut metadata = metadata::Targets::register(&missing, metadata_root, &registry_root)?;
    let signals = exec::Signals::block()?;
    let (host_control, inner_control) = UnixStream::pair()?;
    let host_control = UnixStream::from(control::relocate(OwnedFd::from(host_control))?);
    let inner_control = UnixStream::from(control::relocate(OwnedFd::from(inner_control))?);
    let control_fd = 3;
    let mut wrapped: Vec<OsString> = prefix.to_vec();
    // bwrap inherits non-CLOEXEC FDs; FD3/4 are prepared explicitly below.
    wrapped.extend([
        OsString::from("--"), OsString::from(ARTIFACT), OsString::from("--inner"),
        OsString::from("--control-fd"), OsString::from(control_fd.to_string()),
        OsString::from(if mode == "proxy" { "proxy" } else { "direct" }), OsString::from("--"),
    ]);
    wrapped.extend_from_slice(original);
    let parent = unsafe { libc::getpid() };
    let pid = unsafe { libc::fork() };
    if pid < 0 { return Err(io::Error::last_os_error()); }
    if pid == 0 {
        // FD3 belongs exclusively to the host startup gate and never enters bwrap.
        drop(node);
        drop(host_control);
        let child_result = (|| {
            signals.restore_for_child()?;
            drop(signals);
            exec::die_with_parent(parent)?;
            exec::make_inheritable(&artifact)?;
            if unsafe { libc::dup2(inner_control.as_raw_fd(), control_fd) } < 0 { return Err(io::Error::last_os_error()); }
            control::cloexec(control_fd, false)?;
            drop(inner_control);
            // Fixed bwrap uses execv. The original command is not executed by this stage.
            exec::exec(bwrap.as_os_str(), &wrapped)
        })();
        if child_result.is_err() {
            eprintln!("CODANT_NETWORK_UNAVAILABLE: original bwrap bootstrap failed");
        }
        unsafe { libc::_exit(125); }
    }
    let mut child = exec::Child::new(pid);
    drop(artifact);
    drop(bwrap_artifact);
    drop(inner_control);
    let mut host_control = host_control;
    control::set_deadline(&host_control, deadline)?;
    let listener = if mode == "proxy" { Some(control::receive_listener(&host_control)?) } else { None };
    control::set_deadline(&host_control, deadline)?;
    control::expect_tag(&mut host_control, control::INNER_READY)?;
    control::set_deadline(&host_control, deadline)?;
    control::send_tag(&mut host_control, control::EXEC_GO)?;
    node.write_all(format!("SPAWNED {execution_id}\n").as_bytes())?;
    node.set_nonblocking(true)?;
    host_control.set_nonblocking(true)?;
    let mut stop = false;
    let mut pending = Vec::new();
    let mut settled = Vec::new();
    let status = relay::run(listener, host_port, &mut child, &signals, &mut || {
        let mut bytes = [0_u8; 128];
        match node.read(&mut bytes) {
            Ok(0) => stop = true,
            Ok(count) => {
                pending.extend_from_slice(&bytes[..count]);
                if pending.len() > 128 { return Err(control::invalid("oversized stop frame")); }
                if pending.ends_with(b"\n") {
                    if pending != format!("STOP {execution_id}\n").as_bytes() { return Err(control::invalid("invalid stop frame")); }
                    stop = true; pending.clear();
                }
            },
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {},
            Err(error) => return Err(error),
        }
        if stop { match host_control.write(&[4]) { Ok(_) => {}, Err(error) if error.kind() == io::ErrorKind::WouldBlock || error.kind() == io::ErrorKind::BrokenPipe => {}, Err(error) => return Err(error) }; }
        loop {
            match host_control.read(&mut bytes) {
                Ok(0) => break,
                Ok(count) => { settled.extend_from_slice(&bytes[..count]); if settled.len() > 5 { return Err(control::invalid("invalid inner tree receipt")); } },
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    })?;
    if settled.len() != 5 || settled[0] != 5 || exec::exit_code(status) != 0 { return Err(control::invalid("original PID namespace tree did not confirm closure")); }
    let exit_code = i32::from_be_bytes(settled[1..5].try_into().map_err(|_| control::invalid("invalid exit receipt"))?);
    drop(host_control);
    metadata.settle()?;
    node.set_nonblocking(false)?;
    node.write_all(format!("EXIT {execution_id} {exit_code}\nSETTLED {execution_id}\n").as_bytes())?;
    Ok(exit_code)
}
