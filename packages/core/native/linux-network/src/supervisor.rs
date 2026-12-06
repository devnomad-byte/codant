// PID-namespace lifecycle derived from Codex linux_run_main and bubblewrap's PID1 contract.
// This process is the namespace's init; the business child never inherits its control FD.
use crate::{control, exec};
use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::time::Duration;

pub fn run(mut channel: UnixStream, command: &[OsString]) -> io::Result<()> {
    if unsafe { libc::getpid() } != 1 { return Err(control::invalid("supervisor is not namespace init")); }
    let (program, args) = command.split_first().ok_or_else(|| control::invalid("empty original command"))?;
    let pid = unsafe { libc::fork() };
    if pid < 0 { return Err(io::Error::last_os_error()); }
    if pid == 0 {
        drop(channel);
        let result = exec::harden().and_then(|()| exec::exec_original(program, args));
        if result.is_err() { eprintln!("CODANT_SANDBOX_EXEC_FAILED"); }
        unsafe { libc::_exit(127); }
    }
    channel.set_nonblocking(true)?;
    let mut result = None;
    let mut stopping = false;
    loop {
        let mut poll = libc::pollfd { fd: channel.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        let count = unsafe { libc::poll(&mut poll, 1, 20) };
        if count < 0 && io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            stopping = true;
        }
        if poll.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
            let mut tag = [0_u8];
            match channel.read(&mut tag) {
                Ok(1) if tag[0] == 4 => stopping = true,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {},
                _ => stopping = true,
            }
        }
        let mut status = 0;
        let found = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
        if found == pid { result = Some(exec::exit_code(status)); stopping = true; }
        if found < 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ECHILD) {
                // All namespace descendants have been reaped, including reparented grandchildren.
                channel.set_nonblocking(false)?;
                channel.set_write_timeout(Some(Duration::from_secs(5)))?;
                channel.write_all(&[5])?;
                channel.write_all(&result.unwrap_or(125_i32).to_be_bytes())?;
                return Ok(());
            }
            if error.kind() != io::ErrorKind::Interrupted { return Err(error); }
        }
        if stopping {
            // kill(-1) cannot reach a process outside this PID namespace; init itself is excluded.
            if unsafe { libc::kill(-1, libc::SIGKILL) } < 0 && io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) {
                return Err(io::Error::last_os_error());
            }
        }
    }
}
