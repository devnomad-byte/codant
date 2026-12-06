#[path = "engine-config.rs"]
mod configuration;
use sha2::{Digest, Sha256};
use std::io::Read;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-env-changed=CODANT_WINDOWS_GIT_WASM");
    println!("cargo:rerun-if-changed=engine-config.rs");
    let target = std::env::var("TARGET")?;
    println!("cargo:rustc-env=CODANT_GIT_TARGET={target}");
    if !target.contains("windows") {
        return Ok(());
    }
    let input = std::env::var("CODANT_WINDOWS_GIT_WASM")?;
    println!("cargo:rerun-if-changed={input}");
    let file = std::fs::File::open(&input)?;
    if !file.metadata()?.is_file() || file.metadata()?.len() != 3_716_273 {
        return Err("Fixed Git WASM input has invalid type or length".into());
    }
    let mut wasm = Vec::with_capacity(3_716_273);
    file.take(3_716_274).read_to_end(&mut wasm)?;
    if wasm.len() != 3_716_273
        || format!("{:x}", Sha256::digest(&wasm))
            != "71f1fb28af21ec24e046d7833244d2fd9d67a876dc96d7fc6b132f6bca9d5439"
    {
        return Err("Fixed Git WASM checksum mismatch".into());
    }
    // Compilation only. This build tool does not instantiate or execute Git.
    // Windows gives the build script's main thread a small default stack.
    // Compile this bounded, fixed module on one explicitly bounded stack.
    let compiled = std::thread::Builder::new()
        .name("codant-git-compiler".into())
        .stack_size(16 * 1024 * 1024)
        .spawn(move || configuration::engine(&target)?.precompile_module(&wasm))?
        .join()
        .map_err(|_| "Fixed Git compiler thread failed")??;
    let output = std::path::PathBuf::from(std::env::var("OUT_DIR")?).join("fixed_git.cwasm");
    std::fs::write(output, compiled)?;
    Ok(())
}
