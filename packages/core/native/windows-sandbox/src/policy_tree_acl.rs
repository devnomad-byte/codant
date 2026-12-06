//! One prepared business forest's authenticated ACL expectations.
use crate::{
    acl_inherit,
    acl_sd::AclSd,
    acl_write::{AclWrite, WriteState},
    checker_code_node::{CodeNode, CodeStamp, NodeFacts},
    original_tree::RouteAncestor,
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use std::{collections::BTreeMap, path::PathBuf};
use windows_sys::Win32::Security::SE_DACL_PROTECTED;

struct Expected {
    path: PathBuf,
    version: CodeStamp,
    sd: AclSd,
    node: Option<usize>,
    parent: Option<usize>,
    case: Option<bool>,
    touched: bool,
}
struct Boundary {
    nodes: Vec<NodeFacts>,
    ancestors: Vec<RouteAncestor>,
}
pub(crate) struct TreeAcl {
    rows: Vec<Expected>,
    cap: Vec<u8>,
    applied: Option<Boundary>,
    closed: Option<Boundary>,
    revoking: bool,
    input_retirement: bool,
}
pub(crate) fn charge(budget: &mut usize, bytes: usize) -> Result<()> {
    *budget = budget
        .checked_add(bytes)
        .context("ACL forest metadata overflow")?;
    ensure!(
        *budget <= 32 * 1024 * 1024,
        "ACL forest metadata budget exceeded"
    );
    Ok(())
}
fn sd_bytes(sd: &AclSd) -> usize {
    sd.raw.len() * 4 + sd.aces.iter().map(Vec::len).sum::<usize>() + 256
}
fn node_bytes(node: &NodeFacts) -> usize {
    sd_bytes(&node.sd)
        + node
            .names
            .iter()
            .flatten()
            .map(|n| n.len() + 24)
            .sum::<usize>()
        + node
            .link
            .as_ref()
            .map_or(0, |link| link.raw.len() + link.target.len() + 256)
        + 512
}
pub(crate) fn validate_node(
    before: &NodeFacts,
    actual: &NodeFacts,
    sd: &AclSd,
    touched: bool,
) -> Result<()> {
    ensure!(
        acl_inherit::equal(sd, &actual.sd),
        "read-tree SD differs from authenticated ACL expectation"
    );
    let mut expected = before.clone();
    if touched {
        ensure!(
            before.version.same_except_change(&actual.version),
            "ACL propagation changed non-ctime metadata"
        );
        expected.version = actual.version.clone();
        expected.sd = actual.sd.clone();
        let change = actual.version.write_and_change().1;
        if let Some(file) = &mut expected.file {
            file.change_time = change;
        }
        if let Some(directory) = &mut expected.directory {
            directory.stamp = actual.version.clone();
            directory.node_version[8] = crate::read_only_file::node_time(change);
        }
        if let Some(link) = &mut expected.link {
            link.stamp = actual.version.clone();
            link.node_version[8] = crate::read_only_file::node_time(change);
        }
    }
    ensure!(
        expected == *actual,
        "read-tree non-ACL fact or unapproved ctime changed"
    );
    Ok(())
}
impl TreeAcl {
    pub fn new(
        nodes: &[CodeNode],
        ancestors: &[RouteAncestor],
        cap: &LocalSid,
        budget: &mut usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        Self::baseline(nodes, ancestors, cap, false, budget, guard)
    }
    pub fn input_retirement(
        nodes: &[CodeNode],
        ancestors: &[RouteAncestor],
        selected: &LocalSid,
        budget: &mut usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        Self::baseline(nodes, ancestors, selected, true, budget, guard)
    }
    fn baseline(
        nodes: &[CodeNode],
        ancestors: &[RouteAncestor],
        cap: &LocalSid,
        existing_input_rx: bool,
        budget: &mut usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        let cap = unsafe { crate::acl_sd::sid_bytes(cap.as_ptr()) }?;
        let mut paths = BTreeMap::new();
        for ancestor in ancestors {
            guard()?;
            paths.insert(
                ancestor.path.clone(),
                Expected {
                    path: ancestor.path.clone(),
                    version: ancestor.version.clone(),
                    sd: acl_inherit::saved(&ancestor.sd, guard)?,
                    node: None,
                    parent: None,
                    case: Some(ancestor.case_sensitive),
                    touched: false,
                },
            );
        }
        for (index, node) in nodes.iter().enumerate() {
            guard()?;
            paths.insert(
                node.path.clone(),
                Expected {
                    path: node.path.clone(),
                    version: node
                        .version
                        .clone()
                        .context("original node version absent")?,
                    sd: acl_inherit::saved(&node.sd, guard)?,
                    node: Some(index),
                    parent: None,
                    case: node.case_sensitive,
                    touched: false,
                },
            );
        }
        let mut rows: Vec<_> = paths.into_values().collect();
        rows.sort_by_key(|row| row.path.components().count());
        let index: BTreeMap<_, _> = rows
            .iter()
            .enumerate()
            .map(|(i, r)| (r.path.clone(), i))
            .collect();
        for row in &mut rows {
            guard()?;
            if !existing_input_rx {
                crate::acl_transition::no_cap(&row.sd.aces, &cap)?;
            }
            charge(budget, sd_bytes(&row.sd) + 256)?;
            row.parent = row.path.parent().and_then(|p| index.get(p).copied());
        }
        Ok(Self {
            rows,
            cap,
            applied: None,
            closed: None,
            revoking: false,
            input_retirement: existing_input_rx,
        })
    }
    pub fn observe(
        &mut self,
        write: &AclWrite,
        budget: &mut usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.closed.is_none() && (self.applied.is_none() || self.revoking),
            "ACL write outside original phase"
        );
        let before = write
            .before
            .as_ref()
            .context("original ACL receipt absent")?;
        let after = write
            .after
            .as_ref()
            .context("proved direct ACL receipt absent")?;
        let mut active = vec![false; self.rows.len()];
        for (i, row) in self.rows.iter_mut().enumerate() {
            guard()?;
            if row.version.volume != before.version.volume || row.version.id != before.version.id {
                continue;
            }
            ensure!(
                (row.touched && row.version.same_except_change(&before.version)
                    || !row.touched && row.version == before.version)
                    && acl_inherit::equal(&row.sd, &before.sd),
                "ACL helper before-fact differs from its authenticated predecessor"
            );
            if write.state == WriteState::Committed {
                charge(
                    budget,
                    sd_bytes(&after.sd).saturating_sub(sd_bytes(&row.sd)),
                )?;
                row.sd = after.sd.clone();
                row.touched = true;
                active[i] = true;
            }
        }
        for i in 0..self.rows.len() {
            guard()?;
            if active[i] {
                continue;
            }
            let Some(parent) = self.rows[i].parent.filter(|p| active[*p]) else {
                continue;
            };
            if self.rows[i].sd.control & SE_DACL_PROTECTED != 0 {
                continue;
            }
            let sd = acl_inherit::inherit(
                &self.rows[parent].sd,
                &self.rows[i].sd,
                self.rows[i].version.directory,
                guard,
            )?;
            charge(
                budget,
                sd_bytes(&sd).saturating_sub(sd_bytes(&self.rows[i].sd)),
            )?;
            self.rows[i].sd = sd;
            self.rows[i].touched = true;
            active[i] = true;
        }
        Ok(())
    }
    fn capture(
        &mut self,
        nodes: &mut [CodeNode],
        ancestors: &[RouteAncestor],
        budget: &mut usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<Boundary> {
        let mut actual_ancestors = BTreeMap::new();
        for actual in ancestors {
            guard()?;
            if let Some(old) = actual_ancestors.insert(actual.path.clone(), actual) {
                ensure!(old == actual, "current ancestor facts disagree");
            }
        }
        let mut facts: Vec<Option<NodeFacts>> = (0..nodes.len()).map(|_| None).collect();
        for row in &mut self.rows {
            guard()?;
            if let Some(index) = row.node {
                let actual = nodes[index].current_facts(guard)?;
                let prepared = match &self.applied {
                    Some(applied) => applied.nodes[index].clone(),
                    None => nodes[index].prepared_facts(guard)?,
                };
                validate_node(&prepared, &actual, &row.sd, row.touched)?;
                charge(budget, node_bytes(&actual))?;
                row.version = actual.version.clone();
                row.sd = actual.sd.clone();
                row.touched = false;
                facts[index] = Some(actual);
            } else {
                let actual = actual_ancestors
                    .get(&row.path)
                    .context("original ancestor current fact absent")?;
                ensure!(
                    actual.case_sensitive == row.case.context("ancestor case absent")?
                        && (if row.touched {
                            row.version.same_except_change(&actual.version)
                        } else {
                            row.version == actual.version
                        }),
                    "ancestor identity, case or unapproved ctime changed"
                );
                let sd = acl_inherit::saved(&actual.sd, guard)?;
                ensure!(
                    acl_inherit::equal(&row.sd, &sd) && (row.touched || row.sd.raw == sd.raw),
                    "ancestor SD differs from authenticated inheritance"
                );
                charge(budget, sd_bytes(&sd) + 256)?;
                row.version = actual.version.clone();
                row.sd = sd;
                row.touched = false;
            }
        }
        Ok(Boundary {
            nodes: facts
                .into_iter()
                .map(|fact| fact.context("original read-tree fact absent"))
                .collect::<Result<_>>()?,
            ancestors: actual_ancestors.into_values().cloned().collect(),
        })
    }
    pub fn finish_apply(
        &mut self,
        nodes: &mut [CodeNode],
        ancestors: &[RouteAncestor],
        budget: &mut usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.applied.is_none() && !self.revoking,
            "original apply phase already ended"
        );
        self.applied = Some(self.capture(nodes, ancestors, budget, guard)?);
        Ok(())
    }
    pub fn begin_revoke(
        &mut self,
        nodes: &mut [CodeNode],
        ancestors: &[RouteAncestor],
        budget: &mut usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        self.revoking = true;
        let actual = self.capture(nodes, ancestors, budget, guard)?;
        if let Some(applied) = &self.applied {
            ensure!(
                actual.nodes == applied.nodes && actual.ancestors == applied.ancestors,
                "quiescent original tree differs from applied facts"
            );
        }
        Ok(())
    }
    pub fn finish_revoke(
        &mut self,
        nodes: &mut [CodeNode],
        ancestors: &[RouteAncestor],
        budget: &mut usize,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.revoking && self.closed.is_none(),
            "original revoke phase not active"
        );
        let closed = self.capture(nodes, ancestors, budget, guard)?;
        for row in &self.rows {
            guard()?;
            if !self.input_retirement || row.node.is_some() {
                crate::acl_transition::no_cap(&row.sd.aces, &self.cap)?;
            }
        }
        self.closed = Some(closed);
        Ok(())
    }
    pub fn is_closed(&self) -> bool {
        self.closed.is_some()
    }
}
#[cfg(test)]
#[path = "../tests/policy_tree_acl_components.rs"]
mod tests;
