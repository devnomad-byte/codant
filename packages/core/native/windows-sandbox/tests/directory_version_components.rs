//! One real metadata component group; no child, ACL, account, broker or model is started.
use crate::{
    broker_retirement::{close_file, combined},
    checker_code_node::CodeNode,
    no_reparse_dir,
};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    mem::ManuallyDrop,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_READONLY;

struct Owners {
    nodes: Vec<CodeNode>,
}
impl Owners {
    fn close(&mut self, current: &impl Fn() -> Result<()>) -> Result<()> {
        while let Some(node) = self.nodes.last_mut() {
            current()?;
            node.close()?;
            self.nodes.pop();
        }
        Ok(())
    }
}
struct Retained {
    _original: ManuallyDrop<Owners>,
}
impl std::fmt::Display for Retained {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("directory metadata original owner retained after unconfirmed first close")
    }
}
fn fixture() -> Result<PathBuf> {
    let root = std::env::var_os("CODANT_DIRECTORY_METADATA_FIXTURE")
        .map(PathBuf::from)
        .context("fresh D: metadata fixture path required")?;
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.starts_with(Path::new("D:/")) && root.file_name().is_some(),
        "metadata fixture must be on D:"
    );
    let parent = root.parent().context("metadata fixture parent missing")?;
    ensure!(
        dunce::canonicalize(parent)? == parent,
        "metadata fixture parent must be canonical"
    );
    fs::create_dir(&root)
        .context("metadata fixture must be new; no existing output overwritten")?;
    Ok(root)
}
fn report(path: &Path, bytes: &[u8], current: &impl Fn() -> Result<()>) -> Result<()> {
    ensure!(
        bytes.len() <= 64 * 1024,
        "metadata report exceeds byte budget"
    );
    current()?;
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let written = (|| -> Result<()> {
        current()?;
        file.write_all(bytes)?;
        current()?;
        file.sync_all()?;
        Ok(())
    })();
    combined([written, close_file(file)])
}

#[test]
fn original_directory_versions_match_normal_and_readonly_node9_facts() -> Result<()> {
    let root = fixture()?;
    let end = Instant::now() + Duration::from_secs(30);
    let current = || -> Result<()> {
        ensure!(Instant::now() < end, "original metadata deadline expired");
        Ok(())
    };
    let mut own = Owners { nodes: Vec::new() };
    let body = (|| -> Result<()> {
        let mut cases = Vec::new();
        for (name, readonly) in [("normal", false), ("readonly", true)] {
            current()?;
            let path = root.join(name);
            fs::create_dir(&path)?;
            current()?;
            let mut permissions = fs::metadata(&path)?.permissions();
            ensure!(
                !permissions.readonly(),
                "fresh directory unexpectedly readonly"
            );
            if readonly {
                permissions.set_readonly(true);
                current()?;
                // Only this new directory's attribute changes, before its first capture.
                fs::set_permissions(&path, permissions)?;
            }
            current()?;
            let index = own.nodes.len();
            own.nodes.push(CodeNode::new(path.clone()));
            own.nodes[index].handle =
                Some(no_reparse_dir::open_list_directory_no_reparse(&path, 0)?.into());
            let node = &mut own.nodes[index];
            node.snapshot(&current)?;
            let original = node
                .directory_version
                .as_ref()
                .context("actual CodeNode did not retain its directory version")?;
            ensure!(
                (original.stamp.attributes & FILE_ATTRIBUTE_READONLY != 0) == readonly,
                "original handle attribute differs from prepared fixture"
            );
            ensure!(
                original.node_version[4]
                    == (0o40000u32 | if readonly { 0o444 } else { 0o666 }).to_string()
                    && original.node_version[6] == "0",
                "original Node9 directory mode or size differs"
            );
            let stamp = original.stamp.clone();
            let node_version = original.node_version.clone();
            let legacy = (original.legacy_volume, original.legacy_index);
            node.check(&current)?;
            let final_version = node
                .directory_version
                .as_ref()
                .context("CodeNode.check discarded its original directory version")?;
            ensure!(
                final_version.stamp == stamp
                    && final_version.node_version == node_version
                    && (final_version.legacy_volume, final_version.legacy_index) == legacy,
                "CodeNode.check refreshed the original directory baseline"
            );
            cases.push(json!({
                "name": name,
                "nodeVersion": node_version,
                "volume": stamp.volume.to_string(),
                "fileId": stamp.id.iter().map(|byte| format!("{byte:02x}")).collect::<String>(),
            }));
        }
        let bytes = serde_json::to_vec(&json!({"version": 1, "cases": cases}))?;
        // Sibling output cannot alter either captured directory; existence alone is no close proof.
        report(&root.join("result.json"), &bytes, &current)
    })();
    let closed = own.close(&current);
    match closed {
        Ok(()) => body,
        Err(close) => {
            let retained = Retained {
                _original: ManuallyDrop::new(own),
            };
            combined([body, Err(close)]).map_err(|cause| cause.context(retained))
        }
    }
}
