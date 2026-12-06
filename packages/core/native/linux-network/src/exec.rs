// Derived from Codex exec_util.rs and linux_run_main.rs. No runtime toolchain is invoked.
use crate::control::{cloexec, invalid};
use std::ffi::{CString, OsStr, OsString};
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;

pub fn claim_artifact() -> io::Result<File> {
    cloexec(4, true)?;
    let file = unsafe { File::from_raw_fd(4) };
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err(invalid("artifact FD4 is not a regular nonempty executable"));
    }
    Ok(file)
}

pub fn claim_bwrap() -> io::Result<File> {
    cloexec(5, true)?;
    let file = unsafe { File::from_raw_fd(5) };
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 || metadata.mode() & 0o022 != 0 || metadata.mode() & 0o111 == 0 {
        return Err(invalid("bwrap FD5 is not an original trusted executable"));
    }
    Ok(file)
}

pub fn exec(program: &OsStr, args: &[OsString]) -> io::Result<()> {
    exec_argv(program, args, false)
}

// Only the original business argv resolves PATH, after inner seccomp is installed.
pub fn exec_original(program: &OsStr, args: &[OsString]) -> io::Result<()> {
    exec_argv(program, args, true)
}

fn exec_argv(program: &OsStr, args: &[OsString], search_path: bool) -> io::Result<()> {
    let program = CString::new(program.as_bytes()).map_err(|_| invalid("executable contains NUL"))?;
    let mut strings = Vec::with_capacity(args.len() + 1);
    strings.push(program.clone());
    for arg in args {
        strings.push(CString::new(arg.as_os_str().as_bytes()).map_err(|_| invalid("argv contains NUL"))?);
    }
    let mut pointers: Vec<*const libc::c_char> = strings.iter().map(|value| value.as_ptr()).collect();
    pointers.push(std::ptr::null());
    unsafe {
        if search_path { libc::execvp(program.as_ptr(), pointers.as_ptr()); }
        else { libc::execv(program.as_ptr(), pointers.as_ptr()); }
    }
    Err(io::Error::last_os_error())
}

pub fn harden() -> io::Result<()> {
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &limit) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // Called only before fork/threads, and again in the freshly exec'ed inner helper.
    for key in std::env::vars_os().map(|(key, _)| key).collect::<Vec<_>>() {
        if key.as_os_str().as_bytes().starts_with(b"LD_") {
            unsafe { std::env::remove_var(key); }
        }
    }
    Ok(())
}

pub fn die_with_parent(expected_parent: libc::pid_t) -> io::Result<()> {
    if unsafe { libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::getppid() } != expected_parent {
        return Err(invalid("native parent exited during setup"));
    }
    Ok(())
}

pub fn wait(pid: libc::pid_t) -> io::Result<i32> {
    loop {
        let mut status = 0;
        let result = unsafe { libc::waitpid(pid, &mut status, 0) };
        if result == pid { return Ok(status); }
        if result < 0 {
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::Interrupted { return Err(error); }
        }
    }
}

pub fn exit_code(status: i32) -> i32 {
    if libc::WIFEXITED(status) { libc::WEXITSTATUS(status) }
    else if libc::WIFSIGNALED(status) { 128 + libc::WTERMSIG(status) }
    else { 125 }
}

pub fn make_inheritable(file: &File) -> io::Result<()> {
    cloexec(file.as_raw_fd(), false)
}

pub struct Signals { file: File, previous: libc::sigset_t }
impl Signals {
    pub fn block() -> io::Result<Self> {
        let mut mask = unsafe { std::mem::zeroed::<libc::sigset_t>() };
        let mut previous = unsafe { std::mem::zeroed::<libc::sigset_t>() };
        unsafe { libc::sigemptyset(&mut mask); }
        for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP, libc::SIGQUIT] {
            if unsafe { libc::sigaddset(&mut mask, signal) } != 0 { return Err(io::Error::last_os_error()); }
        }
        if unsafe { libc::sigprocmask(libc::SIG_BLOCK, &mask, &mut previous) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let raw = unsafe { libc::signalfd(-1, &mask, libc::SFD_CLOEXEC | libc::SFD_NONBLOCK) };
        if raw < 0 {
            let error = io::Error::last_os_error();
            unsafe { libc::sigprocmask(libc::SIG_SETMASK, &previous, std::ptr::null_mut()); }
            return Err(error);
        }
        Ok(Self { file: unsafe { File::from_raw_fd(raw) }, previous })
    }
    pub fn fd(&self) -> libc::c_int { self.file.as_raw_fd() }
    pub fn restore_for_child(&self) -> io::Result<()> {
        if unsafe { libc::sigprocmask(libc::SIG_SETMASK, &self.previous, std::ptr::null_mut()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
    pub fn take(&self) -> io::Result<Option<i32>> {
        let mut item = unsafe { std::mem::zeroed::<libc::signalfd_siginfo>() };
        let bytes = unsafe { libc::read(self.fd(), (&mut item as *mut libc::signalfd_siginfo).cast(),
            std::mem::size_of_val(&item)) };
        if bytes < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::WouldBlock || error.kind() == io::ErrorKind::Interrupted {
                return Ok(None);
            }
            return Err(error);
        }
        if bytes as usize != std::mem::size_of_val(&item) {
            return Err(invalid("original signal descriptor returned a partial event"));
        }
        let signal = item.ssi_signo as i32;
        if ![libc::SIGINT, libc::SIGTERM, libc::SIGHUP, libc::SIGQUIT].contains(&signal) {
            return Err(invalid("unrequested native signal"));
        }
        Ok(Some(signal))
    }
}
impl Drop for Signals {
    fn drop(&mut self) {
        unsafe { libc::sigprocmask(libc::SIG_SETMASK, &self.previous, std::ptr::null_mut()); }
    }
}

pub struct Child { pid: libc::pid_t, status: Option<i32>, owned: bool }
impl Child {
    pub fn new(pid: libc::pid_t) -> Self { Self { pid, status: None, owned: true } }
    pub fn poll(&mut self) -> io::Result<Option<i32>> {
        if self.status.is_some() { return Ok(self.status); }
        let mut status = 0;
        let result = unsafe { libc::waitpid(self.pid, &mut status, libc::WNOHANG) };
        if result == self.pid { self.status = Some(status); self.owned = false; }
        else if result < 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ECHILD) { self.owned = false; }
            if error.kind() != io::ErrorKind::Interrupted { return Err(error); }
        }
        Ok(self.status)
    }
    pub fn signal(&self, signal: i32) -> io::Result<()> {
        if !self.owned || self.status.is_some() { return Ok(()); }
        if unsafe { libc::kill(self.pid, signal) } != 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ESRCH) { return Err(error); }
        }
        Ok(())
    }
}
impl Drop for Child {
    fn drop(&mut self) {
        if self.owned && self.status.is_none() {
            let _ = self.signal(libc::SIGKILL);
            if let Ok(status) = wait(self.pid) { self.status = Some(status); }
        }
    }
}
