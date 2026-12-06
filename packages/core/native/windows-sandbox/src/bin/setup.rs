#[cfg(windows)]
fn main() {std::process::exit(codant_windows_sandbox::setup::main());}
#[cfg(not(windows))]
fn main() {eprintln!("Codant Windows setup requires Windows");std::process::exit(2);}
