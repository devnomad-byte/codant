fn main() {
    #[cfg(target_os = "windows")]
    let backend = codant_desktop::windows::WindowsBackend::new();
    #[cfg(target_os = "macos")]
    let backend = codant_desktop::macos::MacBackend::new();
    #[cfg(target_os = "linux")]
    let backend = codant_desktop::linux::LinuxBackend::new();
    let result = backend
        .map_err(|_| "desktop initialization unavailable")
        .and_then(codant_desktop::transport::run);
    if let Err(message) = result {
        // Fixed diagnostics only. No screen, clipboard, target title or typed text in stderr.
        eprintln!("{message}");
        std::process::exit(1);
    }
}
