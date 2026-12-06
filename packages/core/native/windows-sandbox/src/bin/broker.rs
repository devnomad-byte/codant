#[cfg(windows)]
fn main() -> anyhow::Result<()> {
    use windows_sys::Win32::System::Diagnostics::Debug::{
        GetErrorMode, SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SetErrorMode,
    };
    // A CLI-owned child must report loading failures, not wait for a host dialog.
    unsafe { SetErrorMode(GetErrorMode() | SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };
    codant_windows_sandbox::broker::main()
}
#[cfg(not(windows))]
fn main() {
    eprintln!("Codant Windows sandbox requires Windows");
    std::process::exit(2);
}
