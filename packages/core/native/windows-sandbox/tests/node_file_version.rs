#![cfg(windows)]
use anyhow::{Context, Result, ensure};
use codant_windows_sandbox::read_only_file::ReadOnlyFileLease;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::windows::{io::IntoRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use windows_sys::Win32::{Foundation::CloseHandle, Storage::FileSystem::FILE_ATTRIBUTE_READONLY};

#[test]
fn original_handle_version_matches_fixed_node_bigint_stats() -> Result<()> {
    let node =
        PathBuf::from(std::env::var_os("CODANT_TEST_NODE").context("missing fixed test Node")?);
    ensure!(
        node == Path::new("D:/nodejs/node.exe"),
        "test Node must be the reviewed D:/nodejs/node.exe"
    );
    let parent = std::env::temp_dir();
    ensure!(
        parent.is_absolute() && parent.starts_with(Path::new("D:/")),
        "identity fixture temp_dir must be on D:"
    );
    let root = parent.join(format!(
        "codant-node-version-{}-{:032x}",
        std::process::id(),
        rand::random::<u128>()
    ));
    fs::create_dir(&root).context("create fresh identity fixture")?;
    // These two new files remain as evidence; this test never removes a path.
    let inputs: [(&str, &[u8], bool); 2] = [
        ("normal.txt", b"original normal bytes\n", false),
        ("readonly.txt", b"original read-only bytes\n", true),
    ];
    let mut leases = Vec::new();
    let mut result = (|| -> Result<()> {
        let mut paths = Vec::new();
        let mut captures = Vec::new();
        for (name, bytes, readonly) in inputs {
            let path = root.join(name);
            let mut writer = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)?;
            let mut written = writer
                .write_all(bytes)
                .and_then(|()| writer.sync_all())
                .context("write original identity fixture bytes");
            if unsafe { CloseHandle(writer.into_raw_handle() as _) } == 0 {
                let close = anyhow::Error::from(std::io::Error::last_os_error())
                    .context("identity fixture writer first close failed");
                written = Err(match written {
                    Ok(()) => close,
                    Err(original) => close.context(original),
                });
            }
            written?;
            if readonly {
                let mut permissions = fs::metadata(&path)?.permissions();
                permissions.set_readonly(true);
                fs::set_permissions(&path, permissions)?;
            }
            // Register before capture so every returned lease is explicitly closed below.
            leases.push(ReadOnlyFileLease::open(&path)?);
            let capture = leases
                .last_mut()
                .unwrap()
                .capture(Instant::now() + Duration::from_secs(10), &|| Ok(()))?;
            ensure!(
                capture.sha256 == <[u8; 32]>::from(Sha256::digest(bytes)),
                "original fixture SHA mismatch"
            );
            ensure!(
                capture.node_version == capture.version.node_version(),
                "capture did not retain the original Node projection"
            );
            ensure!(
                capture.node_version[4] == if readonly { "33060" } else { "33206" },
                "original file mode projection mismatch"
            );
            paths.push(path);
            captures.push(capture);
        }
        // Fixed code reads only the two supplied files; no shell, addons, project or helper.
        let script = r#"
const fs = require('node:fs');
if (process.versions.node !== '24.18.0' || process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('unexpected fixed Node runtime');
const version = s => [s.dev,s.ino,s.uid,s.gid,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].map(String);
const rows = process.argv.slice(1).map(path => {
  const named = version(fs.lstatSync(path, {bigint:true}));
  const fd = fs.openSync(path, 'r');
  try { return [named, version(fs.fstatSync(fd, {bigint:true}))]; }
  finally { fs.closeSync(fd); }
});
process.stdout.write(JSON.stringify(rows));
"#;
        let output = Command::new(&node)
            .env_clear()
            .env(
                "SystemRoot",
                std::env::var_os("SystemRoot").context("missing Windows system root")?,
            )
            .env(
                "WINDIR",
                std::env::var_os("SystemRoot").context("missing Windows system root")?,
            )
            .env("TEMP", &parent)
            .env("TMP", &parent)
            .args(["--no-addons", "-e", script])
            .args(&paths)
            .current_dir(&root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(0x08000000)
            .output()
            .context("wait for fixed Node stat process and output")?;
        ensure!(
            output.status.success(),
            "fixed Node stat failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        ensure!(
            output.stderr.is_empty(),
            "fixed Node stat wrote unexpected stderr"
        );
        let rows: Vec<[[String; 9]; 2]> = serde_json::from_slice(&output.stdout)?;
        ensure!(
            rows.len() == captures.len(),
            "fixed Node stat row count mismatch"
        );
        for (index, capture) in captures.iter().enumerate() {
            ensure!(
                rows[index][0] == capture.node_version && rows[index][1] == capture.node_version,
                "original lstat/fstat nine-field identity mismatch for {}",
                inputs[index].0
            );
            ensure!(
                leases[index].capture(Instant::now() + Duration::from_secs(10), &|| Ok(()))?
                    == *capture,
                "original file changed while Node read its identity"
            );
        }
        let mut synthetic = captures[0].version.clone();
        synthetic.legacy_volume_serial_number = u32::MAX;
        synthetic.legacy_index_number = i64::MIN + 1;
        let projected = synthetic.node_version();
        ensure!(
            projected[0] == "4294967295" && projected[1] == "-9223372036854775807",
            "legacy identity lost its signed 64-bit or unsigned volume representation"
        );
        synthetic.attributes |= FILE_ATTRIBUTE_READONLY;
        ensure!(
            synthetic.node_version()[4] == "33060",
            "read-only mode mismatch"
        );
        const EPOCH: i64 = 116_444_736_000_000_000;
        const WRAP: i64 = EPOCH + 4_294_967_296 * 10_000_000;
        for (ticks, expected) in [
            (EPOCH - 1, "4294967295999999900"),
            (EPOCH, "0"),
            (WRAP - 1, "4294967295999999900"),
            (WRAP, "0"),
            (WRAP + 1, "100"),
        ] {
            synthetic.last_write_time = ticks;
            synthetic.change_time = ticks;
            let projected = synthetic.node_version();
            ensure!(
                projected[7] == expected && projected[8] == expected,
                "fixed Node FILETIME projection mismatch at {ticks}"
            );
        }
        Ok(())
    })();
    for lease in &mut leases {
        if let Err(close) = lease.close() {
            result = Err(match result {
                Ok(()) => close,
                Err(original) => close.context(original),
            });
        }
    }
    result
}
