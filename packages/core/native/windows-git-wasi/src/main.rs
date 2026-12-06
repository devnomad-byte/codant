#[cfg(windows)]
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let result = match args.get(1).map(String::as_str) {
        Some("--broker") if args.len() == 2 => codant_windows_git_wasi::broker::run(),
        Some("--guest") if args.len() == 2 => codant_windows_git_wasi::guest::run(),
        _ => Err(anyhow::anyhow!("Invalid fixed Git helper mode")),
    };
    if result.is_err() {
        // No raw request/path/config is copied to persistent diagnostics.
        eprintln!("Codant Windows Git execution or resource closure failed");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("Codant Windows Git helper requires Windows");
    std::process::exit(1);
}
