//! Original admitted root and ancestor identities; this issues no ACL permission.
use crate::checker_code_node::stamp;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    os::windows::io::{AsHandle, OwnedHandle},
    path::{Path, PathBuf},
};
use windows_sys::Win32::Storage::FileSystem::{FILE_READ_ATTRIBUTES, FILE_TRAVERSE, READ_CONTROL};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Key {
    pub volume: u64,
    pub id: [u8; 16],
}
impl Key {
    pub fn read(handle: &OwnedHandle) -> Result<Self> {
        let s = stamp(handle)?;
        Ok(Self {
            volume: s.volume,
            id: s.id,
        })
    }
}

pub(crate) fn assert_path_identity(
    name: &Path,
    key: &Key,
    directory_required: bool,
    guard: &impl Fn() -> Result<()>,
) -> Result<()> {
    guard()?;
    let observed = crate::no_reparse_dir::open_node_no_reparse(
        name, FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
    )?;
    let observed_result = (|| {
        let current = stamp(&observed)?;
        ensure!(
            current.volume == key.volume
                && current.id == key.id
                && current.attributes & 0x400 == 0
                && (!directory_required || current.directory)
                && crate::checker_code_registry::canonical_spellings_equal(
                    name,
                    &crate::checker_code_registry::final_path_by_handle(&observed)?,
                ),
            "original path no longer resolves to the admitted object"
        );
        guard()
    })();
    crate::broker_retirement::combined([
        observed_result,
        crate::broker_retirement::close_handle(observed),
    ])
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PhysicalScope {
    pub path: PathBuf,
    pub key: Key,
    pub parents: Vec<Key>,
}
pub(crate) struct ScopePins {
    pub facts: Vec<PhysicalScope>,
    pins: Vec<(Key, OwnedHandle)>,
    spans: Vec<(usize, usize)>,
}
impl ScopePins {
    pub fn new() -> Self {
        Self {
            facts: Vec::new(),
            pins: Vec::new(),
            spans: Vec::new(),
        }
    }
    pub fn capture(
        &mut self,
        path: &Path,
        handle: &OwnedHandle,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<PhysicalScope> {
        guard()?;
        ensure!(self.facts.len() < 100_000, "admitted scope budget exceeded");
        let first = self.pins.len();
        let mut parents = Vec::new();
        for path in path.ancestors().skip(1) {
            guard()?;
            ensure!(
                parents.len() < 256 && self.pins.len() < 100_000,
                "admitted ancestor budget exceeded"
            );
            let handle = crate::no_reparse_dir::open_node_no_reparse(
                path,
                READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
            )?;
            // A placeholder registers the original handle before its fallible metadata query.
            self.pins.push((
                Key {
                    volume: 0,
                    id: [0; 16],
                },
                handle,
            ));
            let pin = self.pins.last_mut().expect("registered admitted ancestor");
            pin.0 = Key::read(&pin.1)?;
            parents.push(pin.0.clone());
        }
        let fact = PhysicalScope {
            path: path.to_path_buf(),
            key: Key::read(handle)?,
            parents,
        };
        self.spans.push((first, self.pins.len()));
        self.facts.push(fact.clone());
        Ok(fact)
    }
    pub fn assert(&self, path: &Path, handle: &OwnedHandle) -> Result<()> {
        let index = self
            .facts
            .iter()
            .position(|fact| crate::checker_code_registry::exact_path_spelling(&fact.path, path))
            .context("original admitted scope missing")?;
        ensure!(
            self.facts[index].key == Key::read(handle)?,
            "original admitted scope identity changed"
        );
        let (first, last) = self.spans[index];
        for (key, handle) in &self.pins[first..last] {
            ensure!(
                *key == Key::read(handle)?,
                "original admitted ancestor identity changed"
            );
        }
        Ok(())
    }
    /// Borrow one already captured ancestor; never reopen a pathname or issue new authority.
    pub fn ancestor_handle(
        &self,
        path: &Path,
        original: &OwnedHandle,
        ancestor: &Path,
    ) -> Result<&OwnedHandle> {
        self.assert(path, original)?;
        let index = self
            .facts
            .iter()
            .position(|fact| crate::checker_code_registry::exact_path_spelling(&fact.path, path))
            .context("original ancestor route absent")?;
        let offset = path
            .ancestors()
            .skip(1)
            .position(|parent| {
                crate::checker_code_registry::exact_path_spelling(parent, ancestor)
            })
            .context("requested object is not an original route ancestor")?;
        let (first, last) = self.spans[index];
        ensure!(first + offset < last, "original ancestor span differs");
        let (key, handle) = &self.pins[first + offset];
        ensure!(
            *key == Key::read(handle)?,
            "original borrowed ancestor identity changed"
        );
        Ok(handle)
    }
    pub fn route_ancestors(
        &self,
        path: &Path,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Vec<crate::original_tree::RouteAncestor>> {
        let index = self
            .facts
            .iter()
            .position(|fact| crate::checker_code_registry::exact_path_spelling(&fact.path, path))
            .context("original admitted route missing")?;
        let (first, last) = self.spans[index];
        let mut result = Vec::new();
        for (path, (key, handle)) in path.ancestors().skip(1).zip(&self.pins[first..last]) {
            guard()?;
            let before = stamp(handle)?;
            ensure!(
                before.volume == key.volume && before.id == key.id,
                "original route ancestor replaced"
            );
            guard()?;
            let case_sensitive = crate::original_child::case_sensitive(handle)?;
            let sd = crate::acl_sd::AclSd::read(handle.as_handle(), guard)?.raw;
            guard()?;
            ensure!(
                stamp(handle)? == before,
                "original route ancestor changed during capture"
            );
            result.push(crate::original_tree::RouteAncestor {
                path: path.to_path_buf(),
                version: before,
                case_sensitive,
                sd,
            });
        }
        guard()?;
        Ok(result)
    }
    pub fn assert_input_route(&self, path: &Path, guard: &impl Fn() -> Result<()>) -> Result<()> {
        let scope = self
            .facts
            .iter()
            .find(|fact| crate::checker_code_registry::exact_path_spelling(&fact.path, path))
            .context("original input namespace facts missing")?;
        ensure!(
            path.ancestors().count() == scope.parents.len() + 1,
            "original input route length changed"
        );
        for (index, (name, key)) in path
            .ancestors()
            .zip(std::iter::once(&scope.key).chain(&scope.parents))
            .enumerate()
        {
            // Resolve the existing admitted name in the current local disk namespace.
            // The reading authority remains with the original pins.
            assert_path_identity(name, key, index != 0, guard)?;
        }
        Ok(())
    }
    pub fn close(&mut self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        while !self.pins.is_empty() {
            guard()?;
            let (_, handle) = self.pins.pop().expect("original admitted ancestor");
            crate::broker_retirement::close_handle(handle)?;
        }
        Ok(())
    }
}
