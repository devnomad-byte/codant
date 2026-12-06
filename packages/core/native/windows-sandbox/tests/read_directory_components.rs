//! One real directory component group; no ACL, account, broker, process or model is used.
use crate::{
    broker_retirement::{close_file, combined},
    checker_code_node::CodeNode,
    no_reparse_dir,
};
use anyhow::{Context, Result, ensure};
use std::{
    fs::{self, OpenOptions},
    mem::{ManuallyDrop, offset_of},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use windows_sys::Win32::Storage::FileSystem::FILE_ID_EXTD_DIR_INFO;

struct Owners {
    nodes: Vec<CodeNode>,
}
impl Owners {
    fn open(
        &mut self,
        physical: &Path,
        diagnostic: PathBuf,
        current: &impl Fn() -> Result<()>,
    ) -> Result<usize> {
        current()?;
        let index = self.nodes.len();
        self.nodes.push(CodeNode::new(diagnostic));
        self.nodes[index].handle =
            Some(no_reparse_dir::open_list_directory_no_reparse(physical, 0)?.into());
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
        f.write_str("directory component original owner retained after unconfirmed first close")
    }
}
fn empty_file(path: &Path, current: &impl Fn() -> Result<()>) -> Result<()> {
    current()?;
    // Immediately transfer every successful file open to the real first-close primitive.
    close_file(OpenOptions::new().write(true).create_new(true).open(path)?)
}
fn missing(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .err()
        .is_some_and(|cause| cause.kind() == std::io::ErrorKind::NotFound)
}
fn fixture() -> Result<PathBuf> {
    let root = std::env::var_os("CODANT_READ_DIRECTORY_FIXTURE")
        .map(PathBuf::from)
        .context("fresh D: directory fixture path required")?;
    no_reparse_dir::validate_local_directory_path(&root)?;
    ensure!(
        root.starts_with(Path::new("D:/")) && root.file_name().is_some(),
        "directory fixture must be on D:"
    );
    let parent = root.parent().context("directory fixture parent missing")?;
    ensure!(
        dunce::canonicalize(parent)? == parent,
        "directory fixture parent must be canonical"
    );
    fs::create_dir(&root)
        .context("directory fixture must be new; no existing output overwritten")?;
    Ok(root)
}

#[test]
fn original_directory_fd_restarts_pages_orders_utf16_and_rejects_new_members() -> Result<()> {
    let root = fixture()?;
    let end = Instant::now() + Duration::from_secs(30);
    let current = || -> Result<()> {
        ensure!(Instant::now() < end, "original directory deadline expired");
        Ok(())
    };
    let mut own = Owners { nodes: Vec::new() };
    let body = (|| -> Result<()> {
        let empty = root.join("empty");
        let populated = root.join("populated");
        for directory in [&empty, &populated] {
            current()?;
            fs::create_dir(directory)?;
        }

        // 1. Accurate EOF and Restart operate on the original empty directory handle.
        let empty_index = own.open(&empty, empty.clone(), &current)?;
        let node = &mut own.nodes[empty_index];
        node.snapshot(&current)?;
        for _ in 0..2 {
            current()?;
            node.read_names(&current)?;
            ensure!(node.names.is_empty(), "empty original FD gained members");
        }
        node.check(&current)?;

        // 2. The 600 ASCII names are each 20 UTF16 units: their records exceed one 64KiB page.
        let mut expected = (0..600u32)
            .map(|index| format!("entry-{index:014}"))
            .collect::<Vec<_>>();
        ensure!(
            600 * (offset_of!(FILE_ID_EXTD_DIR_INFO, FileName) + 40).next_multiple_of(8)
                > 64 * 1024,
            "directory fixture no longer requires multiple actual pages"
        );
        // ASCII precedes the emoji's surrogate pair, which precedes U+E000 under JS/UTF16 sort.
        expected.extend(["plain.txt".into(), "😀.txt".into(), "\u{e000}.txt".into()]);
        for name in expected.iter().rev() {
            empty_file(&populated.join(name), &current)?;
        }
        let diagnostic = root.join("diagnostic-directory-never-created");
        ensure!(missing(&diagnostic), "diagnostic path unexpectedly exists");
        let index = own.open(&populated, diagnostic.clone(), &current)?;
        let node = &mut own.nodes[index];
        node.snapshot(&current)?;
        for _ in 0..2 {
            current()?;
            node.read_names(&current)?;
            ensure!(
                node.names == expected,
                "original FD pages, Restart or UTF16 order differ"
            );
        }
        node.check(&current)?;
        ensure!(
            missing(&diagnostic),
            "directory read created diagnostic path"
        );

        // 3. Original CodeNode.check consumes the real member list and preserves its baseline.
        empty_file(
            &populated.join("added-after-original-snapshot.txt"),
            &current,
        )?;
        let cause = node
            .check(&current)
            .err()
            .context("new original-directory member passed CodeNode.check")?;
        ensure!(
            cause.to_string().contains("members changed"),
            "member change lost its actual cause: {cause:#}"
        );
        ensure!(
            node.names == expected,
            "failed check replaced original names"
        );
        Ok(())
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
