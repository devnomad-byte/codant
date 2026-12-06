//! Resolve only captured edges: no pathname following or ambient namespace lookup.
use crate::checker_code_node::CodeNode;
use anyhow::{Context, Result, ensure};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};
type Identity = (u64, [u8; 16]);
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RouteAncestor {
    pub path: PathBuf,
    pub version: crate::checker_code_node::CodeStamp,
    pub case_sensitive: bool,
    pub sd: Vec<u32>,
}
pub(crate) struct OriginalTree<'a> {
    nodes: &'a [CodeNode],
    roots: Vec<usize>,
    paths: BTreeMap<PathBuf, usize>,
    ancestors: BTreeMap<PathBuf, &'a RouteAncestor>,
}
impl<'a> OriginalTree<'a> {
    pub fn new(
        nodes: &'a [CodeNode],
        root: &Path,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        ensure!(
            nodes.first().is_some_and(|node| node.path == root),
            "original graph root absent"
        );
        Self::forest(nodes, &[0], &[], guard)
    }
    pub fn forest(
        nodes: &'a [CodeNode],
        roots: &[usize],
        ancestors: &'a [RouteAncestor],
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        ensure!(
            !roots.is_empty()
                && roots.iter().all(|i| nodes.get(*i).is_some())
                && nodes.len() + ancestors.len() <= 100_000,
            "original graph root/member budget invalid"
        );
        let mut paths = BTreeMap::new();
        for (index, node) in nodes.iter().enumerate() {
            guard()?;
            ensure!(
                roots
                    .iter()
                    .any(|root| nodes.get(*root).is_some_and(|r| node
                        .path
                        .strip_prefix(&r.path)
                        .is_ok_and(|p| p.components().count() <= 256)))
                    && node.version.is_some()
                    && paths.insert(node.path.clone(), index).is_none(),
                "original graph path/identity missing or duplicate"
            );
        }
        let mut routes = BTreeMap::new();
        for ancestor in ancestors {
            guard()?;
            ensure!(
                ancestor.version.directory && ancestor.version.attributes & 0x400 == 0,
                "original route ancestor is not a direct directory"
            );
            if let Some(old) = routes.insert(ancestor.path.clone(), ancestor) {
                ensure!(old == ancestor, "original route ancestor facts disagree");
            }
            if let Some(index) = paths.get(&ancestor.path) {
                ensure!(
                    nodes[*index].version.as_ref() == Some(&ancestor.version)
                        && nodes[*index].case_sensitive == Some(ancestor.case_sensitive)
                        && nodes[*index].sd == ancestor.sd,
                    "original forest root and ancestor differ"
                );
            }
        }
        Ok(Self {
            nodes,
            roots: roots.to_vec(),
            paths,
            ancestors: routes,
        })
    }
    fn identity(&self, index: usize) -> Result<Identity> {
        let fact = self
            .nodes
            .get(index)
            .context("original graph node absent")?
            .version
            .as_ref()
            .context("original graph version absent")?;
        Ok((fact.volume, fact.id))
    }
    fn directory_case(&self, path: &Path) -> Result<bool> {
        if let Some(index) = self.paths.get(path) {
            let node = &self.nodes[*index];
            ensure!(
                node.version.as_ref().is_some_and(|v| v.directory) && node.link_version.is_none(),
                "original link traversal from nondirectory"
            );
            node.case_sensitive
                .context("original directory case fact absent")
        } else {
            self.ancestors
                .get(path)
                .map(|fact| fact.case_sensitive)
                .context("original route ancestor not captured")
        }
    }
    fn parent(&self, path: &Path) -> Result<PathBuf> {
        let parent = path.parent().context("original link escaped forest")?;
        self.directory_case(parent)?;
        Ok(parent.to_path_buf())
    }
    fn child(&self, parent: &Path, name: &str, guard: &impl Fn() -> Result<()>) -> Result<PathBuf> {
        let sensitive = self.directory_case(parent)?;
        let candidates: Vec<_> = if let Some(index) = self.paths.get(parent) {
            self.nodes[*index]
                .names
                .iter()
                .map(|name| parent.join(name))
                .collect()
        } else {
            // Only original admitted edges; this never enumerates an ancestor directory.
            self.paths
                .keys()
                .chain(self.ancestors.keys())
                .filter(|path| path.parent() == Some(parent))
                .cloned()
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect()
        };
        let mut found = None;
        for path in candidates {
            guard()?;
            let actual = path
                .file_name()
                .and_then(|v| v.to_str())
                .context("invalid original member")?;
            if crate::original_child::names_equal(actual, name, sensitive)? {
                ensure!(found.is_none(), "ambiguous original directory component");
                ensure!(
                    self.paths.contains_key(&path) || self.ancestors.contains_key(&path),
                    "original graph child absent"
                );
                found = Some(path);
            }
        }
        found.context("original link component absent")
    }
    pub fn resolve(&self, index: usize, guard: &impl Fn() -> Result<()>) -> Result<usize> {
        self.resolve_inner(index, &mut BTreeSet::new(), 0, guard)
    }
    fn resolve_inner(
        &self,
        index: usize,
        active: &mut BTreeSet<Identity>,
        depth: usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<usize> {
        guard()?;
        ensure!(depth <= 256, "original link resolution depth exceeded");
        let Some(link) = self
            .nodes
            .get(index)
            .context("original link node absent")?
            .link_version
            .as_ref()
        else {
            return Ok(index);
        };
        let id = self.identity(index)?;
        ensure!(active.insert(id), "original link cycle");
        let text = link.target.replace('\\', "/");
        let (mut current, target) = if link.relative {
            let target = Path::new(&text);
            ensure!(
                !target.has_root()
                    && !target
                        .components()
                        .any(|part| matches!(part, std::path::Component::Prefix(_))),
                "relative original link has rooted or prefixed target"
            );
            (self.parent(&self.nodes[index].path)?, text.as_str())
        } else {
            let mut start = None;
            for path in self
                .roots
                .iter()
                .map(|i| &self.nodes[*i].path)
                .chain(self.ancestors.keys())
            {
                let prefix = path
                    .to_str()
                    .context("invalid original root UTF16")?
                    .replace('\\', "/");
                let prefix = prefix.trim_end_matches('/');
                if let Some(suffix) = text.strip_prefix(prefix) {
                    if (suffix.is_empty() || suffix.starts_with('/'))
                        && start.as_ref().is_none_or(|(p, _): &(PathBuf, &str)| {
                            path.components().count() < p.components().count()
                        })
                    {
                        start = Some((path.clone(), suffix.strip_prefix('/').unwrap_or(suffix)));
                    }
                }
            }
            start.context("original absolute link escaped forest")?
        };
        for component in target.split('/') {
            guard()?;
            self.directory_case(&current)?;
            current = match component {
                "" | "." => current,
                ".." => self.parent(&current)?,
                name => {
                    let child = self.child(&current, name, guard)?;
                    if let Some(index) = self.paths.get(&child) {
                        self.nodes[self.resolve_inner(*index, active, depth + 1, guard)?]
                            .path
                            .clone()
                    } else {
                        child
                    }
                }
            };
        }
        let result = *self
            .paths
            .get(&current)
            .context("original link target outside captured roots")?;
        active.remove(&id);
        Ok(result)
    }
    pub fn validate(&self, guard: &impl Fn() -> Result<()>) -> Result<()> {
        let mut done = BTreeSet::new();
        for root in &self.roots {
            self.visit(*root, &mut BTreeSet::new(), &mut done, 0, guard)?;
        }
        Ok(())
    }
    fn visit(
        &self,
        index: usize,
        active: &mut BTreeSet<Identity>,
        done: &mut BTreeSet<usize>,
        depth: usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        guard()?;
        ensure!(depth <= 256, "original graph depth exceeded");
        let id = self.identity(index)?;
        if done.contains(&index) {
            return Ok(());
        }
        ensure!(active.insert(id), "original graph cycle");
        let node = &self.nodes[index];
        if node.link_version.is_some() {
            self.visit(self.resolve(index, guard)?, active, done, depth + 1, guard)?;
        } else if node.version.as_ref().is_some_and(|v| v.directory) {
            for name in &node.names {
                let child = *self
                    .paths
                    .get(&node.path.join(name))
                    .context("original graph member absent")?;
                self.visit(child, active, done, depth + 1, guard)?;
            }
        }
        active.remove(&id);
        done.insert(index);
        Ok(())
    }
}
