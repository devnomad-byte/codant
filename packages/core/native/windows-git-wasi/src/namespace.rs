//! Handle-backed Windows logical namespace for the fixed Git guest.
//! Mounts and containing-directory case rules come only from the trusted issuer.

use crate::budget::{Budget, Failure};
use crate::native_path::{ReadDirectory, ReadNode, ReadNodeKind, names_equal};
use crate::windows_path::{LogicalPath, MAX_PATH_BYTES, invalid, link_text};
use std::fs::File;
use std::io;
use std::sync::Arc;
use wasmtime_wasi::{FsPerms, WasiCtxBuilder};

#[path = "path_response.rs"]
mod response;
pub use response::{MapOperation, MapResponse};

/// A logical mount may project an already-frozen metadata directory. Neither
/// its logical spelling nor its case rules grants access to a new host object.
pub struct ReadMount {
    logical: LogicalPath,
    case_sensitive: Vec<bool>,
    directory: ReadDirectory,
    // Keep the issuer's original path chain stable for the full mount lifetime.
    _ancestors: Vec<ReadDirectory>,
}

impl ReadMount {
    pub fn new(
        logical: &str,
        containing_directory_case_rules: Vec<bool>,
        directory: ReadDirectory,
    ) -> io::Result<Self> {
        let logical = LogicalPath::absolute(logical)?;
        if logical.components.is_empty()
            || containing_directory_case_rules.len() != logical.components.len()
        {
            return Err(invalid(
                "Git mount requires an exact root and its original case rules",
            ));
        }
        Ok(Self {
            logical,
            case_sensitive: containing_directory_case_rules,
            directory,
            _ancestors: Vec::new(),
        })
    }

    pub(crate) fn with_ancestors(mut self, ancestors: Vec<ReadDirectory>) -> Self {
        self._ancestors = ancestors;
        self
    }
}

pub struct Namespace {
    mounts: Vec<ReadMount>,
    pub(crate) budget: Arc<Budget>,
}

enum Position {
    Virtual(u64),
    Directory {
        handle: ReadDirectory,
        mount: usize,
        relative: Vec<String>,
    },
    Node {
        handle: ReadNode,
        mount: usize,
        relative: Vec<String>,
    },
}

pub struct ResolvedPath {
    pub response: MapResponse,
    // The ownership import borrows this already-authorized object, never its name.
    file: Option<File>,
}

impl ResolvedPath {
    pub fn as_file(&self) -> Option<&File> {
        self.file.as_ref()
    }
}

impl Namespace {
    pub fn new(mounts: Vec<ReadMount>, budget: Arc<Budget>) -> io::Result<Self> {
        if mounts.is_empty() || mounts.len() > 512 {
            return Err(invalid("Windows Git mount count is outside its bound"));
        }
        for (index, mount) in mounts.iter().enumerate() {
            for previous in &mounts[..index] {
                if !previous.logical.prefix_matches(&mount.logical)? {
                    continue;
                }
                for (at, (left, right)) in previous
                    .logical
                    .components
                    .iter()
                    .zip(&mount.logical.components)
                    .enumerate()
                {
                    if !names_equal(
                        left,
                        right,
                        previous.case_sensitive[at] || mount.case_sensitive[at],
                    )? {
                        break;
                    }
                    if previous.case_sensitive[at] != mount.case_sensitive[at] {
                        return Err(invalid("Conflicting original directory case rules"));
                    }
                }
                if previous
                    .logical
                    .matches_components(&mount.logical, &previous.case_sensitive)?
                    && previous.logical.components.len() == mount.logical.components.len()
                {
                    return Err(invalid("Duplicate Windows logical mount"));
                }
            }
        }
        Ok(Self { mounts, budget })
    }

    fn guard(&self) -> io::Result<()> {
        self.budget.check().map_err(io::Error::other)
    }

    fn denied(&self, cause: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> io::Error {
        self.budget.fail(Failure::ReadBoundary);
        io::Error::new(io::ErrorKind::PermissionDenied, cause)
    }

    fn observed<T>(&self, result: io::Result<T>) -> io::Result<T> {
        result.map_err(|error| match error.kind() {
            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => error,
            _ => self.denied(error),
        })
    }

    fn mount_at(&self, logical: &LogicalPath) -> io::Result<Option<usize>> {
        for (index, mount) in self.mounts.iter().enumerate() {
            if logical.components.len() == mount.logical.components.len()
                && mount
                    .logical
                    .matches_components(logical, &mount.case_sensitive)?
            {
                return Ok(Some(index));
            }
        }
        Ok(None)
    }

    fn virtual_at(&self, logical: &LogicalPath) -> io::Result<Option<(u64, LogicalPath)>> {
        for (index, mount) in self.mounts.iter().enumerate() {
            if logical.components.len() < mount.logical.components.len()
                && mount
                    .logical
                    .matches_components(logical, &mount.case_sensitive)?
            {
                // Compute the synthetic node from the bounded manifest rather
                // than storing every ancestor and copying long path prefixes.
                let count = logical.components.len();
                return Ok(Some((
                    index as u64 * 1025 + count as u64 + 1,
                    LogicalPath {
                        prefix: mount.logical.prefix.clone(),
                        components: mount.logical.components[..count].to_vec(),
                    },
                )));
            }
        }
        Ok(None)
    }

    fn under_mount(&self, logical: &LogicalPath) -> io::Result<bool> {
        for mount in &self.mounts {
            if logical.components.len() >= mount.logical.components.len()
                && mount
                    .logical
                    .matches_components(logical, &mount.case_sensitive)?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Reuse the original held objects in every Store; never open their names.
    pub fn register(&self, builder: &mut WasiCtxBuilder) -> wasmtime::Result<()> {
        self.guard()?;
        for (index, mount) in self.mounts.iter().enumerate() {
            let handle = self.observed(mount.directory.try_clone_file())?;
            builder.preopened_dir_handle(handle, mount_name(index), FsPerms::ReadOnly)?;
        }
        self.guard()?;
        Ok(())
    }

    pub fn resolve(
        &self,
        initial_cwd: &str,
        supplied_cwd: &str,
        path: &str,
        operation: MapOperation,
    ) -> io::Result<ResolvedPath> {
        self.guard()?;
        let cwd = LogicalPath::absolute(if supplied_cwd.is_empty() {
            initial_cwd
        } else {
            supplied_cwd
        })
        .map_err(|error| self.denied(error))?;
        if !self.under_mount(&cwd)? {
            return Err(self.denied("Git cwd is outside its authorized mounts"));
        }
        let (mut logical, mut pending) =
            LogicalPath::request(&cwd, path).map_err(|error| self.denied(error))?;
        let initial = self
            .virtual_at(&logical)?
            .ok_or_else(|| self.denied("Unauthorized drive or share"))?;
        logical = initial.1;
        let mut stack = vec![Position::Virtual(initial.0)];
        let mut links = 0usize;
        let mut steps = 0usize;
        while let Some(part) = pending.pop_front() {
            self.guard()?;
            steps += 1;
            if steps > 8192 {
                return Err(self.denied("Git path resolution step limit exceeded"));
            }
            if matches!(stack.last(), Some(Position::Node { .. })) {
                return Err(io::Error::from(io::ErrorKind::NotADirectory));
            }
            if part == "." {
                continue;
            }
            if part == ".." {
                if logical.components.pop().is_some() {
                    stack.pop();
                }
                continue;
            }
            logical.components.push(part.clone());
            if logical.text().len() > MAX_PATH_BYTES {
                return Err(self.denied("Resolved Git path exceeds its bound"));
            }
            // Exact nested mounts project their frozen object instead of an
            // ambient child with the same spelling in the parent worktree.
            if let Some(index) = self.mount_at(&logical)? {
                let mount = &self.mounts[index];
                logical = mount.logical.clone();
                stack.push(Position::Directory {
                    handle: self.observed(mount.directory.try_clone())?,
                    mount: index,
                    relative: Vec::new(),
                });
                continue;
            }
            let Some(Position::Directory {
                handle: parent,
                mount,
                relative,
            }) = stack.last()
            else {
                let entry = self
                    .virtual_at(&logical)?
                    .ok_or_else(|| self.denied("Git path is outside its authorized mounts"))?;
                logical = entry.1;
                stack.push(Position::Virtual(entry.0));
                continue;
            };
            let mount = *mount;
            let mut relative = relative.clone();
            relative.push(part);
            let node = self.observed(parent.child(relative.last().unwrap()))?;
            let kind = self.observed(node.kind())?;
            if kind == ReadNodeKind::Link && (operation.follows_final() || !pending.is_empty()) {
                links += 1;
                if links > 40 {
                    return Err(self.denied("Git symbolic link limit exceeded"));
                }
                let link = self
                    .observed(node.link_target())?
                    .ok_or_else(|| self.denied("Git link identity changed"))?;
                let target = link_text(&link.target, link.relative).map_err(|e| self.denied(e))?;
                logical.components.pop();
                let (next, mut parts) =
                    LogicalPath::request(&logical, &target).map_err(|e| self.denied(e))?;
                parts.append(&mut pending);
                if parts.len() > 1024 {
                    return Err(self.denied("Git link expansion exceeds its bound"));
                }
                pending = parts;
                let initial = self
                    .virtual_at(&next)?
                    .ok_or_else(|| self.denied("Git link leaves its authorized drives"))?;
                logical = initial.1;
                stack = vec![Position::Virtual(initial.0)];
                continue;
            }
            stack.push(if kind == ReadNodeKind::Directory {
                Position::Directory {
                    handle: self.observed(node.into_directory())?,
                    mount,
                    relative,
                }
            } else {
                Position::Node {
                    handle: node,
                    mount,
                    relative,
                }
            });
        }
        self.guard()?;
        self.finish(logical, stack.pop().unwrap(), operation)
    }

    fn finish(
        &self,
        logical: LogicalPath,
        position: Position,
        operation: MapOperation,
    ) -> io::Result<ResolvedPath> {
        let logical = logical.text();
        match position {
            Position::Virtual(id) => {
                if !operation.accepts_virtual() {
                    return Err(
                        self.denied("Virtual Git ancestor is not a readable host directory")
                    );
                }
                Ok(ResolvedPath {
                    response: MapResponse::virtual_directory(logical, id),
                    file: None,
                })
            }
            Position::Directory {
                handle,
                mount,
                relative,
            } => {
                if operation == MapOperation::ReadLink {
                    return Err(invalid("Path is not a symbolic link"));
                }
                let file = self.observed(handle.try_clone_file())?;
                Ok(ResolvedPath {
                    response: MapResponse::mapped(logical, mapped_name(mount, &relative)),
                    file: Some(file),
                })
            }
            Position::Node {
                handle,
                mount,
                relative,
            } => {
                let kind = self.observed(handle.kind())?;
                if matches!(operation, MapOperation::OpenDirectory | MapOperation::Chdir) {
                    return Err(io::Error::from(io::ErrorKind::NotADirectory));
                }
                let response = if operation == MapOperation::ReadLink {
                    if kind != ReadNodeKind::Link {
                        return Err(invalid("Path is not a symbolic link"));
                    }
                    let link = self
                        .observed(handle.link_target())?
                        .ok_or_else(|| self.denied("Git link identity changed"))?;
                    let target =
                        link_text(&link.target, link.relative).map_err(|e| self.denied(e))?;
                    MapResponse::link(logical, target)
                } else {
                    MapResponse::mapped(logical, mapped_name(mount, &relative))
                };
                Ok(ResolvedPath {
                    response,
                    file: Some(self.observed(handle.as_file().try_clone())?),
                })
            }
        }
    }
}

fn mount_name(index: usize) -> String {
    format!("/codant/git/r{index}")
}

fn mapped_name(index: usize, relative: &[String]) -> String {
    if relative.is_empty() {
        mount_name(index)
    } else {
        format!("{}/{}", mount_name(index), relative.join("/"))
    }
}
