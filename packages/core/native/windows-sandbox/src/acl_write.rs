//! Original ACL helper receipts. A successful setter is distinct from a proved result.
use crate::{
    acl_sd::{AclSd, dacl_facts},
    checker_code_node::{CodeStamp, stamp},
};
use anyhow::{Result, ensure};
use std::{
    os::windows::io::{AsRawHandle, BorrowedHandle, OwnedHandle},
    ptr,
};
use windows_sys::Win32::Security::ACL;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum WriteState {
    #[default]
    Unplanned,
    Noop,
    Attempted,
    Committed,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DirectFact {
    pub version: CodeStamp,
    pub sd: AclSd,
}
impl DirectFact {
    pub fn read(handle: BorrowedHandle<'_>, guard: &impl Fn() -> Result<()>) -> Result<Self> {
        guard()?;
        let version = stamp(&handle)?;
        let sd = AclSd::read(handle, guard)?;
        guard()?;
        ensure!(
            stamp(&handle)? == version,
            "ACL target changed during receipt capture"
        );
        Ok(Self { version, sd })
    }
}
#[derive(Clone, Debug, Default)]
pub(crate) struct AclWrite {
    pub state: WriteState,
    pub before: Option<DirectFact>,
    pub planned: Vec<u32>,
    pub planned_revision: Option<u8>,
    pub planned_aces: Vec<Vec<u8>>,
    pub after: Option<DirectFact>,
}
impl AclWrite {
    /// Only the actual helper's still-owned ACL pointers may reach this method.
    pub unsafe fn prepare(
        &mut self,
        handle: isize,
        original: *mut ACL,
        planned: Option<*mut ACL>,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            self.state == WriteState::Unplanned,
            "ACL receipt already planned"
        );
        let borrowed = unsafe { BorrowedHandle::borrow_raw(handle as _) };
        self.before = Some(DirectFact::read(borrowed, guard)?);
        let before = self.before.as_ref().expect("registered original ACL fact");
        let original = if original.is_null() {
            (None, Vec::new())
        } else {
            let (revision, aces) = unsafe { dacl_facts(original, guard) }?;
            (Some(revision), aces)
        };
        ensure!(
            original == (before.sd.acl_revision, before.sd.aces.clone()),
            "helper source ACL differs from original receipt"
        );
        if let Some(planned) = planned {
            let (revision, aces) = unsafe { dacl_facts(planned, guard) }?;
            let length = unsafe { (*planned).AclSize } as usize;
            self.planned.resize(length.div_ceil(4), 0);
            unsafe {
                ptr::copy_nonoverlapping(
                    planned.cast::<u8>(),
                    self.planned.as_mut_ptr().cast(),
                    length,
                )
            };
            self.planned_revision = Some(revision);
            self.planned_aces = aces;
            guard()?;
            self.state = WriteState::Attempted;
        } else {
            self.state = WriteState::Noop;
        }
        Ok(())
    }
    pub fn prove_direct(
        &mut self,
        handle: &OwnedHandle,
        guard: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        ensure!(
            matches!(self.state, WriteState::Noop | WriteState::Committed),
            "ACL helper operation was not completed"
        );
        let actual = DirectFact::read(
            unsafe { BorrowedHandle::borrow_raw(handle.as_raw_handle()) },
            guard,
        )?;
        let before = self.before.as_ref().expect("prepared original ACL receipt");
        if self.state == WriteState::Noop {
            ensure!(actual == *before, "no-op ACL helper changed original facts");
        } else {
            ensure!(
                before.version.same_except_change(&actual.version),
                "ACL write changed a non-ctime file fact"
            );
            let expected = crate::acl_inherit::direct(
                &before.sd,
                &self.planned,
                before.version.directory,
                guard,
            )?;
            if !crate::acl_inherit::equal(&expected, &actual.sd) {
                let first_ace = (0..expected.aces.len().max(actual.sd.aces.len()))
                    .find(|i| expected.aces.get(*i) != actual.sd.aces.get(*i))
                    .map(|i| (i, expected.aces.get(i), actual.sd.aces.get(i)));
                ensure!(
                    false,
                    "ACL result differs from the actual helper payload: FullID={:x}/{:x?}; expected header={:?}, actual header={:?}; ACE counts={}/{}, first difference={:?}",
                    actual.version.volume,
                    actual.version.id,
                    (
                        expected.control,
                        expected.revision,
                        expected.dacl_present,
                        expected.dacl_null,
                        expected.dacl_defaulted,
                        expected.acl_revision
                    ),
                    (
                        actual.sd.control,
                        actual.sd.revision,
                        actual.sd.dacl_present,
                        actual.sd.dacl_null,
                        actual.sd.dacl_defaulted,
                        actual.sd.acl_revision
                    ),
                    expected.aces.len(),
                    actual.sd.aces.len(),
                    first_ace
                );
            }
        }
        self.after = Some(actual);
        Ok(())
    }
    pub fn metadata_bytes(&self) -> usize {
        self.before
            .iter()
            .chain(self.after.iter())
            .map(|fact| {
                fact.sd.raw.len() * 4 + fact.sd.aces.iter().map(Vec::len).sum::<usize>() + 256
            })
            .sum::<usize>()
            + self.planned.len() * 4
            + self.planned_aces.iter().map(Vec::len).sum::<usize>()
    }
}

pub(crate) fn observe(
    tree: Option<&mut crate::policy_read_tree::PolicyReadTree>,
    handle: &OwnedHandle,
    guard: &impl Fn() -> Result<()>,
    operation: impl FnOnce(Option<&mut AclWrite>) -> Result<()>,
) -> Result<()> {
    match tree {
        Some(tree) => tree.record_write(handle, guard, operation),
        None => operation(None),
    }
}

pub(crate) fn observe_revoke(
    tree: Option<&mut crate::policy_read_tree::PolicyReadTree>,
    handle: &OwnedHandle,
    guard: &impl Fn() -> Result<()>,
    mut operation: impl FnMut(Option<&mut AclWrite>) -> Result<()>,
) -> Result<()> {
    match tree {
        Some(tree) => tree.record_revoke(handle, guard, operation),
        None => operation(None),
    }
}
