// Actual isolated-netns stage; only original bootstrap capabilities can permit exec.
use crate::control::{self, EXEC_GO, INNER_READY};
use crate::{exec, seccomp};
use std::ffi::OsString;
use std::io;
use std::net::{Ipv4Addr, TcpListener};
use std::os::fd::{FromRawFd, OwnedFd};
use std::time::Instant;

pub fn run(fd: libc::c_int, proxy: bool, command: &[OsString]) -> io::Result<()> {
    let deadline = Instant::now() + control::BOOTSTRAP_TIMEOUT;
    // This is the inode that executed this helper, not a path reopened from argv/PATH.
    drop(exec::claim_artifact()?);
    exec::harden()?;
    require_zero_capabilities()?;
    let mut channel = control::claim_channel(fd, 3)?;
    if proxy {
        let listener = bind_listener()?;
        control::set_deadline(&channel, deadline)?;
        control::send_listener(&channel, &listener)?;
        let port = listener.local_addr()?.port();
        drop(listener);
        configure_env(port)?;
    }
    // Host Unix service sockets are not a filesystem/desktop escape, even in full INET mode.
    seccomp::apply(true)?;
    control::set_deadline(&channel, deadline)?;
    control::send_tag(&mut channel, INNER_READY)?;
    control::expect_tag(&mut channel, EXEC_GO)?;
    crate::supervisor::run(channel, command)
}

fn configure_env(port: u16) -> io::Result<()> {
    if port == 0 { return Err(control::invalid("inner port was not assigned")); }
    let url = format!("http://127.0.0.1:{port}");
    // One freshly exec'ed, single-threaded process. No host endpoint is retained.
    for key in [
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "WS_PROXY", "WSS_PROXY", "FTP_PROXY",
        "YARN_HTTP_PROXY", "YARN_HTTPS_PROXY", "NPM_CONFIG_HTTP_PROXY",
        "NPM_CONFIG_HTTPS_PROXY", "NPM_CONFIG_PROXY", "BUNDLE_HTTP_PROXY",
        "BUNDLE_HTTPS_PROXY", "PIP_PROXY", "DOCKER_HTTP_PROXY", "DOCKER_HTTPS_PROXY",
    ] {
        unsafe {
            std::env::set_var(key, &url);
            std::env::set_var(key.to_ascii_lowercase(), &url);
        }
    }
    unsafe {
        std::env::set_var("NO_PROXY", "");
        std::env::set_var("no_proxy", "");
    }
    Ok(())
}

fn bind_listener() -> io::Result<TcpListener> {
    match TcpListener::bind((Ipv4Addr::LOCALHOST, 0)) {
        Ok(listener) => Ok(listener),
        Err(error) if matches!(error.raw_os_error(), Some(libc::EADDRNOTAVAIL | libc::ENETUNREACH)) => {
            bring_loopback_up()?;
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        }
        Err(error) => Err(error),
    }
}

// The original bwrap cap-drop must have completed, not merely appeared in argv.
fn require_zero_capabilities() -> io::Result<()> {
    #[repr(C)]
    struct Header { version: u32, pid: i32 }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Data { effective: u32, permitted: u32, inheritable: u32 }
    let mut header = Header { version: 0x2008_0522, pid: 0 };
    let mut data = [Data { effective: 0, permitted: 0, inheritable: 0 }; 2];
    if unsafe { libc::syscall(libc::SYS_capget, &mut header, data.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if data.iter().any(|value| value.effective != 0 || value.permitted != 0 || value.inheritable != 0) {
        return Err(control::invalid("bwrap retained process capabilities"));
    }
    Ok(())
}

// Codex loopback fallback: it runs only inside the newly isolated namespace.
fn bring_loopback_up() -> io::Result<()> {
    let raw = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, 0) };
    if raw < 0 { return Err(io::Error::last_os_error()); }
    let socket = unsafe { OwnedFd::from_raw_fd(raw) };
    let mut request = unsafe { std::mem::zeroed::<libc::ifreq>() };
    request.ifr_name[0] = b'l' as libc::c_char;
    request.ifr_name[1] = b'o' as libc::c_char;
    if unsafe { libc::ioctl(raw, libc::SIOCGIFFLAGS as libc::Ioctl, &mut request) } < 0 {
        return Err(io::Error::last_os_error());
    }
    let flags = unsafe { request.ifr_ifru.ifru_flags };
    if flags & (libc::IFF_UP as libc::c_short) == 0 {
        request.ifr_ifru.ifru_flags = flags | libc::IFF_UP as libc::c_short;
        if unsafe { libc::ioctl(raw, libc::SIOCSIFFLAGS as libc::Ioctl, &request) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    let address = libc::sockaddr_in {
        sin_family: libc::AF_INET as libc::sa_family_t, sin_port: 0,
        sin_addr: libc::in_addr { s_addr: libc::htonl(libc::INADDR_LOOPBACK) }, sin_zero: [0; 8],
    };
    unsafe { request.ifr_ifru.ifru_addr = *(&address as *const libc::sockaddr_in as *const libc::sockaddr); }
    if unsafe { libc::ioctl(raw, libc::SIOCSIFADDR as libc::Ioctl, &request) } < 0 {
        let error = io::Error::last_os_error();
        if !matches!(error.raw_os_error(), Some(libc::EEXIST | libc::EPERM)) { return Err(error); }
    }
    drop(socket);
    Ok(())
}
