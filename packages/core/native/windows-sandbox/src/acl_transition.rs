//! Exact read-only ACL facts; validation never grants or changes access.
use crate::{acl_sd::sid_bytes, read_only_file::FileVersion, token::LocalSid};
use anyhow::{Context, Result, ensure};
use std::os::windows::io::BorrowedHandle;
use windows_sys::Win32::{
    Security::{GENERIC_MAPPING, MapGenericMask},
    Storage::FileSystem::{
        DELETE, FILE_ALL_ACCESS, FILE_DELETE_CHILD, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ,
        FILE_GENERIC_WRITE,
    },
};

const RX: u32 = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
const WRITE_DENY: u32 = FILE_GENERIC_WRITE | DELETE | FILE_DELETE_CHILD;

#[derive(Clone, Copy, Debug, Default)]
pub struct AccountDelta {
    pub read_execute: bool,
    pub deny_read: bool,
    pub deny_write: bool,
    pub deny_flags: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AclSnapshot {
    pub version: FileVersion,
    pub owner: Option<Vec<u8>>,
    pub group: Option<Vec<u8>>,
    pub control: u16,
    pub revision: u32,
    pub dacl_present: bool,
    pub dacl_null: bool,
    pub dacl_defaulted: bool,
    pub acl_revision: Option<u8>,
    pub aces: Vec<Vec<u8>>,
}

impl AclSnapshot {
    pub fn read(
        handle: BorrowedHandle<'_>,
        assert_current: &impl Fn() -> Result<()>,
    ) -> Result<Self> {
        assert_current()?;
        let version = FileVersion::read(handle)?;
        assert_current()?;
        let sd = crate::acl_sd::AclSd::read(handle, assert_current)?;
        assert_current()?;
        let after = FileVersion::read(handle)?;
        assert_current()?;
        ensure!(after == version, "original file changed during ACL capture");
        Ok(Self {
            version,
            owner: sd.owner,
            group: sd.group,
            control: sd.control,
            revision: sd.revision,
            dacl_present: sd.dacl_present,
            dacl_null: sd.dacl_null,
            dacl_defaulted: sd.dacl_defaulted,
            acl_revision: sd.acl_revision,
            aces: sd.aces,
        })
    }

    pub fn ensure_cap_absent(&self, cap: &LocalSid) -> Result<()> {
        let cap = unsafe { sid_bytes(cap.as_ptr()) }?;
        no_cap(&self.aces, &cap)
    }

    pub fn validate_apply(
        &self,
        after: &Self,
        account: &LocalSid,
        cap: &LocalSid,
        delta: AccountDelta,
    ) -> Result<()> {
        self.same_object_and_header(after)?;
        self.ensure_cap_absent(cap)?;
        ensure!(
            (!delta.deny_read && !delta.deny_write && delta.deny_flags == 0)
                || ((delta.deny_read || delta.deny_write) && matches!(delta.deny_flags, 3 | 0x10)),
            "undeclared account deny inheritance"
        );
        let account = unsafe { sid_bytes(account.as_ptr()) }?;
        let cap = unsafe { sid_bytes(cap.as_ptr()) }?;
        ensure!(account != cap, "account and execution cap must differ");
        let before = self
            .aces
            .iter()
            .map(|raw| decode(raw))
            .collect::<Result<Vec<_>>>()?;
        let rx =
            delta.read_execute && !before.iter().any(|ace| ace.kind == 1 && ace.mask & RX != 0);
        let deny = if delta.deny_read {
            FILE_GENERIC_READ
        } else {
            0
        } | if delta.deny_write { WRITE_DENY } else { 0 };
        let mut updated = Vec::new();
        let mut caps = 0;
        let mut allow_seen = false;
        for raw in &after.aces {
            let ace = decode(raw)?;
            if ace.sid == cap.as_slice() {
                ensure!(
                    is_cap(&ace) && !allow_seen,
                    "execution cap does not match its ordered fixed deny"
                );
                caps += 1;
            } else {
                allow_seen |= ace.kind == 0;
                updated.push((raw, ace));
            }
        }
        ensure!(caps == 1, "authorization must contain one execution cap");
        let mut next = 0;
        for (raw, old) in self.aces.iter().zip(&before) {
            loop {
                let (new_raw, new) = updated.get(next).context("original ACE was removed")?;
                if raw == *new_raw
                    || (old.sid == account.as_slice()
                        && new.sid == account.as_slice()
                        && old.kind == new.kind
                        && old.flags == new.flags
                        && raw.len() == new_raw.len()
                        && new.mask & old.mask == old.mask
                        && new.mask != old.mask
                        && (new.mask & !old.mask)
                            & !(if old.kind == 0 {
                                if rx { RX } else { 0 }
                            } else {
                                deny
                            })
                            == 0)
                {
                    next += 1;
                    break;
                }
                ensure!(
                    new_account(new, &account, delta, rx, deny),
                    "original ACE identity, order, multiplicity or rights changed"
                );
                next += 1;
            }
        }
        for (_, ace) in &updated[next..] {
            ensure!(
                new_account(ace, &account, delta, rx, deny),
                "undeclared appended ACE"
            );
        }
        Ok(())
    }

    pub fn validate_revoke(&self, closed: &Self, cap: &LocalSid) -> Result<()> {
        self.same_object_and_header(closed)?;
        closed.ensure_cap_absent(cap)?;
        let cap = unsafe { sid_bytes(cap.as_ptr()) }?;
        let mut expected = Vec::new();
        let mut caps = 0;
        for raw in &self.aces {
            let ace = decode(raw)?;
            if ace.sid == cap.as_slice() {
                ensure!(is_cap(&ace), "applied execution cap is not the fixed deny");
                caps += 1;
            } else {
                expected.push(raw);
            }
        }
        ensure!(
            caps == 1 && expected.into_iter().eq(closed.aces.iter()),
            "revocation changed an ACE other than the original execution cap"
        );
        Ok(())
    }

    fn same_object_and_header(&self, after: &Self) -> Result<()> {
        let mut version = after.version.clone();
        version.change_time = self.version.change_time;
        ensure!(
            self.version == version,
            "non-ctime original file identity changed"
        );
        ensure!(
            self.owner == after.owner
                && self.group == after.group
                && self.control == after.control
                && self.revision == after.revision
                && self.dacl_present == after.dacl_present
                && self.dacl_null == after.dacl_null
                && self.dacl_defaulted == after.dacl_defaulted
                && self.acl_revision == after.acl_revision,
            "original security descriptor header changed"
        );
        Ok(())
    }
}

pub(crate) fn no_cap(aces: &[Vec<u8>], cap: &[u8]) -> Result<()> {
    for raw in aces {
        ensure!(
            decode(raw)?.sid != cap,
            "execution cap already present before authorization"
        );
    }
    Ok(())
}

struct Ace<'a> {
    kind: u8,
    flags: u8,
    mask: u32,
    sid: &'a [u8],
}

fn decode(raw: &[u8]) -> Result<Ace<'_>> {
    ensure!(
        raw.len() >= 16
            && matches!(raw[0], 0 | 1)
            && raw[1] & !0x1f == 0
            && usize::from(u16::from_le_bytes([raw[2], raw[3]])) == raw.len()
            && raw[8] == 1
            && raw[9] <= 15
            && 16 + usize::from(raw[9]) * 4 == raw.len(),
        "unsupported or malformed original ACE"
    );
    let mut mask = u32::from_le_bytes(raw[4..8].try_into().expect("checked ACE mask"));
    let mapping = GENERIC_MAPPING {
        GenericRead: FILE_GENERIC_READ,
        GenericWrite: FILE_GENERIC_WRITE,
        GenericExecute: FILE_GENERIC_EXECUTE,
        GenericAll: FILE_ALL_ACCESS,
    };
    unsafe { MapGenericMask(&mut mask, &mapping) };
    Ok(Ace {
        kind: raw[0],
        flags: raw[1],
        mask,
        sid: &raw[8..],
    })
}

fn is_cap(ace: &Ace<'_>) -> bool {
    ace.kind == 1 && matches!(ace.flags, 0 | 3) && ace.mask == WRITE_DENY
}

fn new_account(ace: &Ace<'_>, account: &[u8], delta: AccountDelta, rx: bool, deny: u32) -> bool {
    ace.sid == account
        && if ace.kind == 0 {
            rx && matches!(ace.flags, 0 | 3) && ace.mask == RX
        } else {
            (ace.flags == delta.deny_flags || (delta.deny_flags == 3 && ace.flags == 0))
                && ace.mask != 0
                && ace.mask & !deny == 0
                && ((delta.deny_read && ace.mask == FILE_GENERIC_READ)
                    || (delta.deny_write && ace.mask == WRITE_DENY)
                    || ace.mask == deny)
        }
}
