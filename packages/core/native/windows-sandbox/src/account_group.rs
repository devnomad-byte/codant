//! One installation-owned local group supplies the normal filesystem access check.
//! Its SID must never be added to the execution token's restricting SID list.
use crate::{token::LocalSid, winutil};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::{
    ffi::c_void,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    NetworkManagement::NetManagement::{
        NERR_Success, NetApiBufferFree, NetLocalGroupAdd, NetLocalGroupAddMembers,
        NetLocalGroupGetMembers, LOCALGROUP_INFO_0, LOCALGROUP_MEMBERS_INFO_0,
    },
    Security::{EqualSid, IsValidSid},
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Group {
    pub name: String,
    pub sid: String,
}

struct NetBuffer(*mut u8);
impl Drop for NetBuffer {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                NetApiBufferFree(self.0.cast::<c_void>());
            }
        }
    }
}

pub fn create(name: &str, members: [&str; 3]) -> Result<Group> {
    let name_wide = winutil::to_wide(name);
    let info = LOCALGROUP_INFO_0 {
        lgrpi0_name: name_wide.as_ptr() as _,
    };
    let status = unsafe {
        NetLocalGroupAdd(
            null(),
            0,
            (&info as *const LOCALGROUP_INFO_0).cast(),
            null_mut(),
        )
    };
    ensure!(
        status == NERR_Success,
        "sandbox group creation failed or name already exists; retained setup requires inspection"
    );
    let group = Group {
        name: name.to_owned(),
        sid: winutil::string_from_sid_bytes(&winutil::resolve_sid(name)?)
            .map_err(anyhow::Error::msg)?,
    };
    let sids = members
        .iter()
        .map(|sid| LocalSid::from_string(sid))
        .collect::<Result<Vec<_>>>()?;
    let entries = sids
        .iter()
        .map(|sid| LOCALGROUP_MEMBERS_INFO_0 {
            lgrmi0_sid: sid.as_ptr(),
        })
        .collect::<Vec<_>>();
    let status = unsafe {
        NetLocalGroupAddMembers(null(), name_wide.as_ptr(), 0, entries.as_ptr().cast(), 3)
    };
    ensure!(
        status == NERR_Success,
        "sandbox group membership installation incomplete"
    );
    verify(&group, members)?;
    Ok(group)
}

pub fn verify(group: &Group, members: [&str; 3]) -> Result<()> {
    let actual = winutil::string_from_sid_bytes(&winutil::resolve_sid(&group.name)?)
        .map_err(anyhow::Error::msg)?;
    ensure!(actual == group.sid, "sandbox group identity changed");
    ensure!(
        members[0] != members[1] && members[0] != members[2] && members[1] != members[2],
        "sandbox account identities are not distinct"
    );
    ensure!(
        !members.contains(&group.sid.as_str()),
        "sandbox group is an account identity"
    );
    let expected = members
        .iter()
        .map(|sid| LocalSid::from_string(sid))
        .collect::<Result<Vec<_>>>()?;
    let name = winutil::to_wide(&group.name);
    let mut buffer = NetBuffer(null_mut());
    let mut read = 0;
    let mut total = 0;
    let mut resume = 0;
    // Three direct member SIDs fit in one bounded response. Never accept a partial
    // enumeration or recursively expand nested groups into apparent membership.
    let status = unsafe {
        NetLocalGroupGetMembers(
            null(),
            name.as_ptr(),
            0,
            &mut buffer.0,
            4096,
            &mut read,
            &mut total,
            &mut resume,
        )
    };
    ensure!(
        status == NERR_Success && read == 3 && total == 3 && !buffer.0.is_null(),
        "sandbox group must contain exactly its three accounts"
    );
    let entries =
        unsafe { std::slice::from_raw_parts(buffer.0.cast::<LOCALGROUP_MEMBERS_INFO_0>(), 3) };
    let mut seen = [false; 3];
    for entry in entries {
        ensure!(
            !entry.lgrmi0_sid.is_null() && unsafe { IsValidSid(entry.lgrmi0_sid) } != 0,
            "sandbox group member SID invalid"
        );
        let index = expected
            .iter()
            .position(|sid| unsafe { EqualSid(entry.lgrmi0_sid, sid.as_ptr()) } != 0)
            .ok_or_else(|| anyhow::anyhow!("sandbox group has an unexpected member"))?;
        ensure!(!seen[index], "sandbox group member repeated");
        seen[index] = true;
    }
    ensure!(
        seen.iter().all(|present| *present),
        "sandbox group membership incomplete"
    );
    Ok(())
}
