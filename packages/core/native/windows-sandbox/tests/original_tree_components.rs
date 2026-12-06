//! One original-tree component group; the outer runner prepares only its new D: fixture.
use crate::{
    broker_retirement::{close_file, combined},
    checker_code_node::CodeNode,
    no_reparse_dir,
    original_tree::OriginalTree,
    read_link,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::OpenOptions,
    io::Write,
    mem::ManuallyDrop,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use windows_sys::Win32::System::SystemServices::IO_REPARSE_TAG_SYMLINK;

const ORIGINAL_BYTES: &[u8] = b"original tree component\n";

struct Owners {
    nodes: Vec<CodeNode>,
}
impl Owners {
    fn child(&mut self, name: &str, current: &impl Fn() -> Result<()>) -> Result<usize> {
        current()?;
        let path = self.nodes[0].path.join(name);
        let index = self.nodes.len();
        self.nodes.push(CodeNode::new(path));
        let (parents, children) = self.nodes.split_at_mut(index);
        children[0].open_child(
            &parents[0],
            name,
            windows_sys::Win32::Storage::FileSystem::WRITE_DAC,
            current,
        )?;
        Ok(index)
    }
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
        f.write_str("original-tree owner retained after unconfirmed first close")
    }
}
fn fixture() -> Result<(PathBuf, bool)> {
    let root = std::env::var_os("CODANT_ORIGINAL_TREE_FIXTURE")
        .map(PathBuf::from)
        .context("outer-prepared D: original-tree fixture required")?;
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.starts_with(Path::new("D:/")) && root.file_name().is_some(),
        "original-tree fixture must be on D:"
    );
    ensure!(
        dunce::canonicalize(&root)? == root,
        "outer-prepared fixture must be an existing canonical directory"
    );
    let symlink = match std::env::var("CODANT_ORIGINAL_TREE_SYMLINK") {
        Ok(value) if value == "1" => true,
        Ok(value) if value == "0" => false,
        Err(std::env::VarError::NotPresent) => false,
        _ => anyhow::bail!("optional symlink flag must be exactly 0 or 1"),
    };
    Ok((root, symlink))
}
fn report(root: &Path, value: &Value, current: &impl Fn() -> Result<()>) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(
        bytes.len() <= 64 * 1024,
        "original-tree report exceeds budget"
    );
    current()?;
    // Output is a sibling of input: it cannot change a captured input directory's members.
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(root.join("result.json"))?;
    let written = (|| -> Result<()> {
        current()?;
        file.write_all(&bytes)?;
        current()?;
        file.sync_all()?;
        Ok(())
    })();
    combined([written, close_file(file)])
}

#[test]
fn original_parent_children_link_facts_and_internal_closure_use_actual_readers() -> Result<()> {
    let (root, symlink) = fixture()?;
    let input = root.join("input");
    let end = Instant::now() + Duration::from_secs(30);
    let current = || -> Result<()> {
        ensure!(Instant::now() < end, "original-tree deadline expired");
        Ok(())
    };
    let mut own = Owners { nodes: Vec::new() };
    let body = (|| -> Result<()> {
        current()?;
        own.nodes.push(CodeNode::new(input.clone()));
        own.nodes[0].handle =
            Some(no_reparse_dir::open_list_directory_no_reparse(&input, 0)?.into());
        own.nodes[0].read_names(&current)?;
        own.nodes[0].snapshot(&current)?;
        let mut expected = vec!["dir", "file", "junction"];
        if symlink {
            expected.push("symlink");
        }
        ensure!(
            own.nodes[0].names == expected,
            "unexpected prepared input members"
        );
        let mut cases = Vec::new();
        let mut directory_index = 0;
        let mut junction_index = 0;
        for name in ["file", "dir", "junction"]
            .into_iter()
            .chain(symlink.then_some("symlink"))
        {
            current()?;
            let index = own.child(name, &current)?;
            let node = &mut own.nodes[index];
            if name == "dir" {
                node.read_names(&current)?;
                ensure!(
                    node.names.is_empty(),
                    "fixture target directory is not empty"
                );
                directory_index = index;
            }
            node.snapshot(&current)?;
            let stamp = node
                .version
                .as_ref()
                .context("original child stamp missing")?
                .clone();
            let (node_version, payload) = if name == "file" {
                let fact = node
                    .lease
                    .as_mut()
                    .context("relative file lease missing")?
                    .capture(end, &current)?;
                let expected_sha: [u8; 32] = Sha256::digest(ORIGINAL_BYTES).into();
                ensure!(
                    fact.version.size == ORIGINAL_BYTES.len() as u64
                        && fact.sha256 == expected_sha
                        && fact.version.volume_serial_number == stamp.volume
                        && fact.version.file_id == stamp.id,
                    "original relative file bytes or FullID differ"
                );
                node.sha256 = Some(fact.sha256);
                (
                    fact.node_version,
                    json!({"sha256": fact.sha256.iter().map(|byte| format!("{byte:02x}")).collect::<String>()}),
                )
            } else if name == "dir" {
                let fact = node
                    .directory_version
                    .as_ref()
                    .context("relative directory fact missing")?;
                (fact.node_version.clone(), Value::Null)
            } else {
                let fact = node
                    .link_version
                    .as_ref()
                    .context("original FD link fact missing")?;
                let decoded = read_link::decode(&fact.raw, fact.tag)?;
                ensure!(
                    decoded.target == fact.target
                        && decoded.relative == fact.relative
                        && decoded.tag == fact.tag
                        && fact.stamp == stamp,
                    "original link payload and saved fact differ"
                );
                if name == "junction" {
                    junction_index = index;
                }
                (
                    fact.node_version.clone(),
                    json!({
                        "bytes": fact.raw.len(), "sha256": format!("{:x}", Sha256::digest(&fact.raw))
                    }),
                )
            };
            node.check(&current)?;
            cases.push(json!({
                "name": name, "nodeVersion": node_version, "volume": stamp.volume.to_string(),
                "fileId": stamp.id.iter().map(|byte| format!("{byte:02x}")).collect::<String>(),
                "payload": payload,
            }));
        }
        {
            let graph = OriginalTree::new(&own.nodes, &input, &current)?;
            ensure!(
                graph.resolve(junction_index, &current)? == directory_index,
                "junction did not resolve to the original internal directory"
            );
            graph.validate(&current)?;
        }

        // Pure decoder data: substitute "d😀" differs from print "decoy"; no OS link is created.
        let mut raw = vec![0u8; 36];
        raw[..4].copy_from_slice(&IO_REPARSE_TAG_SYMLINK.to_le_bytes());
        raw[4..6].copy_from_slice(&28u16.to_le_bytes());
        raw[10..12].copy_from_slice(&6u16.to_le_bytes());
        raw[12..14].copy_from_slice(&6u16.to_le_bytes());
        raw[14..16].copy_from_slice(&10u16.to_le_bytes());
        raw[16..20].copy_from_slice(&1u32.to_le_bytes());
        for (out, unit) in raw[20..].chunks_exact_mut(2).zip("d😀decoy".encode_utf16()) {
            current()?;
            out.copy_from_slice(&unit.to_le_bytes());
        }
        let decoded = read_link::decode(&raw, IO_REPARSE_TAG_SYMLINK)?;
        ensure!(
            decoded.target == "d😀" && decoded.relative,
            "decoder trusted display name"
        );
        for (range, replacement) in [
            (4..6, vec![0, 0]),
            (8..10, vec![1, 0]),
            (16..20, vec![2, 0, 0, 0]),
        ] {
            current()?;
            let mut invalid = raw.clone();
            invalid[range].copy_from_slice(&replacement);
            ensure!(
                read_link::decode(&invalid, IO_REPARSE_TAG_SYMLINK).is_err(),
                "malformed reparse metadata was accepted"
            );
        }

        // These graph-only rows own no native handles and issue no capability or physical proof.
        let mut ram = own
            .nodes
            .iter()
            .map(|original| {
                let mut node = CodeNode::new(original.path.clone());
                node.version = original.version.clone();
                node.directory_version = original.directory_version.clone();
                node.link_version = original.link_version.clone();
                node.link = original.link.clone();
                node.names = original.names.clone();
                node.case_sensitive = original.case_sensitive;
                node.sha256 = original.sha256;
                node
            })
            .collect::<Vec<_>>();
        let original = ram[junction_index]
            .link_version
            .clone()
            .context("RAM link source missing")?;
        for target in [
            root.join("outside-only-ram"),
            input.join("missing-only-ram"),
            input.join("junction"),
        ] {
            current()?;
            ram[junction_index]
                .link_version
                .as_mut()
                .context("RAM link missing")?
                .target = target
                .to_str()
                .context("RAM fixture path is not UTF16/UTF8")?
                .into();
            let graph = OriginalTree::new(&ram, &input, &current)?;
            ensure!(
                graph.resolve(junction_index, &current).is_err(),
                "outside, missing or cyclic graph target was accepted"
            );
        }
        ram[junction_index].link_version = Some(original.clone());
        let mut alias = CodeNode::new(input.join("ram-alias"));
        alias.version = Some(original.stamp.clone());
        alias.link = Some(PathBuf::from(&original.target));
        alias.link_version = Some(original);
        ram.push(alias);
        ram[0].names.push("ram-alias".into());
        ram[0].names.sort();
        let graph = OriginalTree::new(&ram, &input, &current)?;
        ensure!(
            graph.resolve(ram.len() - 1, &current)? == directory_index,
            "second internal alias lost the original target"
        );
        graph.validate(&current)?;

        for node in &mut own.nodes {
            current()?;
            node.check(&current)?;
        }
        report(&root, &json!({"version": 1, "cases": cases}), &current)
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
