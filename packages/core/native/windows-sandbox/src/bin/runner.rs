#[cfg(windows)]
fn main() -> anyhow::Result<()> {
    use windows_sys::Win32::System::Diagnostics::Debug::{
        GetErrorMode, SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SetErrorMode,
    };
    // Preserve inherited policy; restricted targets inherit these process-local flags.
    unsafe { SetErrorMode(GetErrorMode() | SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX) };
    codant_windows_sandbox::runner::main()
}
#[cfg(not(windows))]
fn main() {
    eprintln!("Codant Windows runner requires Windows");
    std::process::exit(2);
}
