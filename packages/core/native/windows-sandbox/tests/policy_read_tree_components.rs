//! One real forest component group. No Policy/apply, ACL, account, child or model is used.
use super::{PolicyReadTree, ReadRoot};
use crate::{
    broker_retirement::{close_file, close_handle, combined},
    no_reparse_dir,
    policy_scope::ScopePins,
    policy_targets::{PROTECTED, READ},
};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::Write,
    mem::ManuallyDrop,
    os::windows::io::OwnedHandle,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use windows_sys::Win32::Storage::FileSystem::{FILE_READ_ATTRIBUTES, FILE_TRAVERSE, READ_CONTROL};

struct Owners {
    tree: PolicyReadTree,
    scope: ScopePins,
    roots: Vec<(PathBuf, OwnedHandle, u8)>,
    writers: Vec<File>,
    writer_failed: bool,
}
impl Owners {
    fn close_writer(&mut self, current: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(
            !self.writer_failed,
            "original writer first close unconfirmed"
        );
        current()?;
        let closed = close_file(self.writers.pop().context("original writer missing")?);
        self.writer_failed = closed.is_err();
        closed
    }
    fn close(&mut self, current: &impl Fn() -> Result<()>) -> Result<()> {
        ensure!(
            !self.writer_failed,
            "original writer first close unconfirmed"
        );
        while !self.writers.is_empty() {
            self.close_writer(current)?;
        }
        self.tree.close(current)?;
        ensure!(self.tree.is_closed(), "original forest owner still active");
        self.scope.close(current)?;
        while !self.roots.is_empty() {
            current()?;
            let (_, handle, _) = self.roots.pop().context("original root missing")?;
            close_handle(handle)?;
        }
        Ok(())
    }
}
struct Retained {
    _original: ManuallyDrop<Owners>,
}
impl std::fmt::Display for Retained {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("prepared forest original owner retained after unconfirmed first close")
    }
}
fn fixture() -> Result<PathBuf> {
    let root = std::env::var_os("CODANT_POLICY_READ_TREE_FIXTURE")
        .map(PathBuf::from)
        .context("outer-prepared D: forest fixture required")?;
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.starts_with(Path::new("D:/")) && root.file_name().is_some(),
        "forest fixture must be on D:"
    );
    ensure!(
        dunce::canonicalize(&root)? == root,
        "fixture is not canonical"
    );
    Ok(root)
}

#[test]
fn original_policy_read_forest_retains_deep_inputs_and_rejects_new_members() -> Result<()> {
    let root = fixture()?;
    let input = root.join("input");
    let workspace = input.join("workspace");
    let resources = input.join("resources");
    let invocation = input.join("invocation.json");
    let end = Instant::now() + Duration::from_secs(20);
    let current = || -> Result<()> {
        ensure!(Instant::now() < end, "original forest deadline expired");
        Ok(())
    };
    // The empty forest and every original root/ancestor live here before preparation begins.
    let mut own = Owners {
        tree: PolicyReadTree::new(),
        scope: ScopePins::new(),
        roots: Vec::new(),
        writers: Vec::new(),
        writer_failed: false,
    };
    let body = (|| -> Result<()> {
        for (path, roles) in [
            (&workspace, READ),
            (&resources, READ | PROTECTED),
            (&invocation, READ | PROTECTED),
        ] {
            current()?;
            let handle = no_reparse_dir::open_node_no_reparse(
                path,
                READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
            )?;
            own.roots.push((path.clone(), handle, roles));
            let (_, handle, _) = &own.roots[own.roots.len() - 1];
            own.scope.capture(path, handle, &current)?;
        }
        let roots = own
            .roots
            .iter()
            .map(|(path, original, roles)| -> Result<_> {
                Ok(ReadRoot {
                    path,
                    original,
                    roles: *roles,
                    ancestors: own.scope.route_ancestors(path, &current)?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        own.tree.prepare(&roots, end, &current)?;
        drop(roots);
        own.tree.assert_prepared(&current)?;
        ensure!(
            own.tree
                .nodes
                .iter()
                .all(|node| node.path.starts_with(&workspace)
                    || node.path.starts_with(&resources)
                    || node.path == invocation),
            "forest invented an ambient ancestor or outside input"
        );
        for (path, bytes) in [
            (workspace.join("a.txt"), b"workspace a\n".as_slice()),
            (
                workspace.join("src/b.txt"),
                b"workspace deep b\n".as_slice(),
            ),
            (resources.join("c.txt"), b"resource c\n".as_slice()),
            (invocation.clone(), b"{\"action\":\"check\"}\n".as_slice()),
        ] {
            current()?;
            let index = own
                .tree
                .nodes
                .iter()
                .position(|node| node.path == path)
                .context("required deep forest input missing")?;
            let fact = own
                .tree
                .files
                .get(index)
                .and_then(Option::as_ref)
                .context("original forest file fact missing")?;
            let expected: [u8; 32] = Sha256::digest(bytes).into();
            let node = &own.tree.nodes[index];
            let stamp = node
                .version
                .as_ref()
                .context("original forest stamp missing")?;
            ensure!(
                fact.sha256 == expected
                    && fact.version.size == bytes.len() as u64
                    && fact.version.volume_serial_number == stamp.volume
                    && fact.version.file_id == stamp.id,
                "deep forest bytes or original FullID differ"
            );
        }
        for name in ["internal-junction", "cross-junction"] {
            current()?;
            let node = own
                .tree
                .nodes
                .iter()
                .find(|node| node.path == workspace.join(name))
                .context("forest junction was omitted")?;
            ensure!(
                node.link_version.is_some(),
                "junction lost its original link facts"
            );
        }

        // This is only an existing write-open probe. It never truncates, creates or writes data.
        current()?;
        match OpenOptions::new()
            .write(true)
            .open(workspace.join("src/b.txt"))
        {
            Err(cause) => ensure!(
                cause.raw_os_error() == Some(32),
                "deep write-open was rejected for a different reason: {cause}"
            ),
            Ok(file) => {
                own.writers.push(file);
                let closed = own.close_writer(&current);
                return combined([
                    Err(anyhow::anyhow!("deep file permitted a second writer")),
                    closed,
                ]);
            }
        }
        let facts = |tree: &PolicyReadTree| {
            (
                tree.nodes
                    .iter()
                    .map(|node| {
                        (
                            node.path.clone(),
                            node.version.clone(),
                            node.sd.clone(),
                            node.names.clone(),
                            node.directory_version.clone(),
                            node.link_version.clone(),
                            node.sha256,
                            node.link.clone(),
                            node.case_sensitive,
                        )
                    })
                    .collect::<Vec<_>>(),
                tree.files.clone(),
            )
        };
        let before = facts(&own.tree);
        current()?;
        own.writers.push(
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(workspace.join("src/added-after-prepare.txt"))?,
        );
        let written = (|| -> Result<()> {
            current()?;
            let file = own
                .writers
                .last_mut()
                .context("new member writer missing")?;
            file.write_all(b"safe new forest member\n")?;
            current()?;
            file.sync_all()?;
            Ok(())
        })();
        let closed = own.close_writer(&current);
        combined([written, closed])?;
        ensure!(
            own.tree.assert_prepared(&current).is_err(),
            "new deep directory member passed prepared verification"
        );
        current()?;
        ensure!(
            facts(&own.tree) == before,
            "failed prepared check refreshed original facts"
        );
        Ok(())
    })();
    // Capture the existing C-close budget once; preparation is never renewed or retried.
    let close_end = Instant::now() + Duration::from_secs(10);
    let closing = || -> Result<()> {
        ensure!(
            Instant::now() < close_end,
            "original forest close deadline expired"
        );
        Ok(())
    };
    // No ACL was applied: this closes only original readers, not a fabricated revocation proof.
    let closed = own.close(&closing);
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
