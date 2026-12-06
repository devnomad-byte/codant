//! No subprocess exists before or after policy installation: GO replaces this PID.
#![cfg(target_os = "macos")]

use std::env;
use std::ffi::{CString, OsString, c_char, c_int};
use std::fs::{self, File, Metadata};
use std::io::{Read, Write};
use std::os::fd::{FromRawFd, IntoRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[link(name = "sandbox")]
unsafe extern "C" {
    fn sandbox_init_with_parameters(
        profile: *const c_char,
        flags: u64,
        parameters: *const *const c_char,
        error: *mut *mut c_char,
    ) -> c_int;
    fn sandbox_free_error(error: *mut c_char);
}
unsafe extern "C" {
    fn execve(path: *const c_char, argv: *const *const c_char, envp: *const *const c_char)
    -> c_int;
    fn close(fd: c_int) -> c_int;
}

type Result<T> = std::result::Result<T, &'static str>;
struct Request {
    id: String,
    executable: PathBuf,
    executable_identity: Metadata,
    roots: Vec<PathBuf>,
    args: Vec<CString>,
}

fn canonical(value: &OsString) -> Result<PathBuf> {
    let path = PathBuf::from(value);
    if !path.is_absolute() || value.as_bytes().len() > 4096 || value.as_bytes().contains(&0) {
        return Err("invalid path");
    }
    let resolved = fs::canonicalize(&path).map_err(|_| "path unavailable")?;
    if resolved != path {
        return Err("path is not canonical");
    }
    Ok(path)
}

fn parse() -> Result<Request> {
    let mut values = Vec::new();
    let mut bytes = 0usize;
    for value in env::args_os().skip(1) {
        bytes = bytes
            .checked_add(value.as_bytes().len() + 1)
            .ok_or("argument budget")?;
        if values.len() >= 2048 || bytes > 1024 * 1024 {
            return Err("argument budget");
        }
        values.push(value);
    }
    let mut values = values.into_iter();
    if values.next().as_deref() != Some(std::ffi::OsStr::new("--execution")) {
        return Err("execution required");
    }
    let id = values
        .next()
        .and_then(|v| v.into_string().ok())
        .ok_or("invalid execution")?;
    if id.len() != 36
        || !id.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
    {
        return Err("invalid execution");
    }
    if values.next().as_deref() != Some(std::ffi::OsStr::new("--executable")) {
        return Err("executable required");
    }
    let executable = canonical(&values.next().ok_or("executable required")?)?;
    let executable_identity =
        fs::symlink_metadata(&executable).map_err(|_| "executable missing")?;
    if !executable_identity.is_file() || executable_identity.mode() & 0o111 == 0 {
        return Err("invalid executable");
    }
    let mut header = [0u8; 16];
    File::open(&executable)
        .and_then(|mut f| f.read_exact(&mut header))
        .map_err(|_| "executable header")?;
    // True thin or universal Mach-O; /usr/bin/git's developer-tools launcher is rejected by host.
    if !matches!(
        &header[..4],
        [0xcf, 0xfa, 0xed, 0xfe] | [0xca, 0xfe, 0xba, 0xbe] | [0xca, 0xfe, 0xba, 0xbf]
    ) {
        return Err("executable is not Mach-O");
    }
    let mut roots = Vec::new();
    loop {
        match values.next().as_deref() {
            Some(value) if value == "--" => break,
            Some(value) if value == "--root" => {
                let root = canonical(&values.next().ok_or("root required")?)?;
                if roots.len() >= 144
                    || !root.is_dir()
                    || broad_root(&root)
                    || roots.contains(&root)
                {
                    return Err("invalid read root");
                }
                roots.push(root);
            }
            _ => return Err("invalid arguments"),
        }
    }
    if roots.is_empty() {
        return Err("read roots required");
    }
    let args = values
        .map(|v| CString::new(v.as_bytes()).map_err(|_| "argument NUL"))
        .collect::<Result<Vec<_>>>()?;
    if args.is_empty() {
        return Err("Git arguments required");
    }
    Ok(Request {
        id,
        executable,
        executable_identity,
        roots,
        args,
    })
}

fn broad_root(path: &Path) -> bool {
    matches!(
        path.to_str(),
        Some(
            "/" | "/usr"
                | "/usr/local"
                | "/opt"
                | "/System"
                | "/System/Library"
                | "/Library"
                | "/Users"
                | "/home"
                | "/private"
                | "/private/var"
                | "/private/tmp"
                | "/dev"
                | "/proc"
        )
    ) || path.parent() == Some(Path::new("/Users"))
        || path.parent() == Some(Path::new("/home"))
}

fn apply(request: &Request) -> Result<()> {
    let mut policy = String::from(
        "(version 1)\n(deny default)\n(allow file-read-metadata file-test-existence)\n(allow sysctl-read)\n(allow file-read* (literal \"/dev/null\") (literal \"/dev/urandom\") (literal (param \"EXECUTABLE\")))\n(allow file-write-data (literal \"/dev/null\"))\n(allow process-exec file-map-executable (literal (param \"EXECUTABLE\")))\n",
    );
    let mut parameters = vec![
        CString::new("EXECUTABLE").unwrap(),
        CString::new(request.executable.as_os_str().as_bytes()).map_err(|_| "executable NUL")?,
    ];
    for (index, root) in request.roots.iter().enumerate() {
        let key = format!("ROOT_{index}");
        policy.push_str(&format!("(allow file-read* (subpath (param \"{key}\")))\n"));
        // Data roots never become loadable-code roots. Only this reviewed platform set can map.
        if matches!(
            root.to_str(),
            Some(
                "/usr/lib"
                    | "/System/Library/Frameworks"
                    | "/System/Library/PrivateFrameworks"
                    | "/System/Library/dyld"
                    | "/private/var/db/dyld"
                    | "/Library/Developer/CommandLineTools/usr/lib"
                    | "/Applications/Xcode.app/Contents/Developer/usr/lib"
            )
        ) {
            policy.push_str(&format!(
                "(allow file-map-executable (subpath (param \"{key}\")))\n"
            ));
        }
        parameters.push(CString::new(key).unwrap());
        parameters.push(CString::new(root.as_os_str().as_bytes()).map_err(|_| "root NUL")?);
    }
    let profile = CString::new(policy).unwrap();
    let mut pointers: Vec<_> = parameters.iter().map(|p| p.as_ptr()).collect();
    pointers.push(std::ptr::null());
    let mut error = std::ptr::null_mut();
    // All parameter/profile storage lives through the synchronous system call.
    let code =
        unsafe { sandbox_init_with_parameters(profile.as_ptr(), 0, pointers.as_ptr(), &mut error) };
    if !error.is_null() {
        unsafe { sandbox_free_error(error) };
    }
    if code != 0 {
        return Err("policy installation failed");
    }
    Ok(())
}

fn authorize(request: &Request) -> Result<()> {
    // FD3 is the host's original duplex socket. It is never used by Git.
    let mut channel = unsafe { UnixStream::from_raw_fd(3) };
    let deadline = Instant::now() + Duration::from_secs(5);
    channel
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|_| "control timeout")?;
    writeln!(channel, "READY codant-macos-git-read 1.0.0 {}", request.id)
        .map_err(|_| "control write")?;
    let expected = format!("GO codant-macos-git-read 1.0.0 {}\n", request.id);
    for expected_byte in expected.bytes() {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or("control deadline")?;
        channel
            .set_read_timeout(Some(remaining))
            .map_err(|_| "control timeout")?;
        let mut byte = [0u8];
        channel
            .read_exact(&mut byte)
            .map_err(|_| "control closed")?;
        if byte[0] != expected_byte {
            return Err("control rejected");
        }
    }
    let original = &request.executable_identity;
    let current = fs::symlink_metadata(&request.executable).map_err(|_| "executable changed")?;
    if !current.is_file()
        || current.dev() != original.dev()
        || current.ino() != original.ino()
        || current.len() != original.len()
        || current.mtime() != original.mtime()
        || current.mtime_nsec() != original.mtime_nsec()
        || current.ctime() != original.ctime()
        || current.ctime_nsec() != original.ctime_nsec()
        || fs::canonicalize(&request.executable).map_err(|_| "executable changed")?
            != request.executable
    {
        return Err("executable changed");
    }
    channel
        .set_write_timeout(Some(
            deadline
                .checked_duration_since(Instant::now())
                .ok_or("control deadline")?,
        ))
        .map_err(|_| "control timeout")?;
    writeln!(channel, "EXEC {}", request.id).map_err(|_| "control write")?;
    // Do not retry close(2) on an ambiguous numeric descriptor. Failure exits this PID.
    if unsafe { close(channel.into_raw_fd()) } != 0 {
        return Err("control close failed");
    }
    Ok(())
}

fn run() -> Result<()> {
    let request = parse()?;
    let executable =
        CString::new(request.executable.as_os_str().as_bytes()).map_err(|_| "executable NUL")?;
    let environment = env::vars_os()
        .map(|(key, value)| {
            let mut bytes = key.as_bytes().to_vec();
            bytes.push(b'=');
            bytes.extend_from_slice(value.as_bytes());
            CString::new(bytes).map_err(|_| "environment NUL")
        })
        .collect::<Result<Vec<_>>>()?;
    let mut argv = vec![executable.as_ptr()];
    argv.extend(request.args.iter().map(|v| v.as_ptr()));
    argv.push(std::ptr::null());
    let mut envp: Vec<_> = environment.iter().map(|v| v.as_ptr()).collect();
    envp.push(std::ptr::null());
    apply(&request)?;
    authorize(&request)?;
    // This replaces the same PID. The installed policy denies every child creation.
    unsafe { execve(executable.as_ptr(), argv.as_ptr(), envp.as_ptr()) };
    eprintln!("codant-macos-git-read: exec failed");
    std::process::exit(126)
}

fn main() {
    if let Err(stage) = run() {
        eprintln!("codant-macos-git-read: {stage}");
        std::process::exit(125);
    }
}
