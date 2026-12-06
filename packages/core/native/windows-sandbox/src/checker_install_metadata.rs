//! Attribute access for the pinned ancestors of a managed checker installation.
use crate::{
    acl_sd::AclSd,
    checker_code_access::DIRECTORY_STAT_ACCESS,
    checker_code_node::{CodeNode, stamp},
    checker_code_registry::{canonical_spellings_equal, final_path_by_handle},
    token::LocalSid,
};
use anyhow::{Context, Result, ensure};
use std::{
    ffi::OsString,
    mem::size_of,
    os::windows::{
        ffi::OsStringExt,
        io::{AsHandle, AsRawHandle},
    },
    path::{Path, PathBuf},
    ptr,
};
use windows_sys::Win32::{
    Foundation::{GENERIC_ALL, GENERIC_EXECUTE, GENERIC_READ, GENERIC_WRITE},
    Security::{
        ACL, AddAce, GetLengthSid, INHERITED_ACE, INHERIT_ONLY_ACE, InitializeAcl, SE_DACL_PROTECTED,
    },
    Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_TRAVERSE, READ_CONTROL, WRITE_DAC,
    },
    UI::Shell::{FOLDERID_Profile, SHGetKnownFolderPath},
};

fn profile() -> Result<PathBuf> {
    let mut raw = ptr::null_mut();
    let status = unsafe { SHGetKnownFolderPath(&FOLDERID_Profile, 0, 0, &mut raw) };
    let result = (|| {
        ensure!(status >= 0 && !raw.is_null(), "checker owner profile unavailable");
        let length = (0..32768)
            .find(|&offset| unsafe { *raw.add(offset) } == 0)
            .context("checker owner profile exceeds path budget")?;
        Ok(PathBuf::from(OsString::from_wide(unsafe {
            std::slice::from_raw_parts(raw, length)
        })))
    })();
    unsafe { windows::Win32::System::Com::CoTaskMemFree(Some(raw.cast())) };
    result
}

pub(crate) fn ancestor_count(host: &Path, owner: &str, ancestors: &[CodeNode]) -> Result<usize> {
    let [payload, slot, programs, profile_pin, ..] = ancestors else {
        return Ok(0);
    };
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let msi_slot = if arch == "x64" { "app" } else { "app-arm64" };
    let slot_name = slot.path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
    // The Windows ZIP installer currently ships only x64. Its versioned slot is a build digest prefix.
    let zip_slot = arch == "x64"
        && slot_name.strip_prefix("windows-x64-").is_some_and(|suffix| {
            let (digest, recovery) = suffix.split_once("-recovery-").unwrap_or((suffix, ""));
            digest.len() == 16
                && digest.bytes().all(|ch| ch.is_ascii_digit() || (b'a'..=b'f').contains(&ch))
                && (suffix == digest || matches!(recovery.as_bytes(), [b'1'..=b'8']))
        });
    if !(slot_name == msi_slot || zip_slot)
        || programs.path.file_name().and_then(|name| name.to_str()) != Some(".codant-programs")
        || payload.path.file_name().and_then(|name| name.to_str()) != Some("payload")
        || !canonical_spellings_equal(host, &payload.path.join("codant.exe"))
    {
        return Ok(0);
    }
    let broker = payload.path.join("native")
        .join(format!("windows-{arch}"))
        .join("codant-windows-sandbox.exe");
    if !canonical_spellings_equal(&std::env::current_exe()?, &broker) {
        return Ok(0);
    }
    ensure!(
        crate::security::current_user()? == owner
            && canonical_spellings_equal(&final_path_by_handle(profile_pin.handle()?)?, &profile()?),
        "managed checker installation is outside its original owner profile"
    );
    Ok(3)
}

fn attribute_aces(sd: &AclSd, accounts: &[LocalSid]) -> Result<Vec<Vec<u8>>> {
    ensure!(sd.dacl_present && !sd.dacl_null, "checker installation DACL unavailable");
    let mut aces = sd.aces.clone();
    let mut position = aces.iter()
        .position(|ace| u32::from(ace[1]) & INHERITED_ACE != 0)
        .unwrap_or(aces.len());
    for account in accounts {
        let len = unsafe { GetLengthSid(account.as_ptr()) } as usize;
        ensure!((8..=68).contains(&len), "invalid installed sandbox account SID");
        let sid = unsafe { std::slice::from_raw_parts(account.as_ptr().cast::<u8>(), len) };
        let mut ace = vec![0, 0]; // ACCESS_ALLOWED_ACE, direct and non-inheriting.
        ace.extend_from_slice(&((8 + len) as u16).to_le_bytes());
        ace.extend_from_slice(&DIRECTORY_STAT_ACCESS.to_le_bytes());
        ace.extend_from_slice(sid);
        if !aces.contains(&ace) {
            aces.insert(position, ace);
            position += 1;
        }
    }
    // A new explicit allow must not take precedence over an existing inherited deny.
    if aces.len() != sd.aces.len() {
        for ace in &sd.aces {
            if matches!(ace[0], 1 | 6 | 10 | 12) && u32::from(ace[1]) & INHERIT_ONLY_ACE == 0 {
                let mask = u32::from_le_bytes(ace.get(4..8).context("truncated checker installation deny ACE")?.try_into()?);
                ensure!(mask & (DIRECTORY_STAT_ACCESS | GENERIC_READ | GENERIC_WRITE | GENERIC_EXECUTE | GENERIC_ALL) == 0,
                    "checker installation ACL denies attribute access");
            }
        }
    }
    Ok(aces)
}

pub(crate) fn ready(
    nodes: &[CodeNode], accounts: &[LocalSid], guard: &impl Fn() -> Result<()>,
) -> Result<bool> {
    for node in nodes {
        let sd = crate::acl_inherit::saved(&node.sd, guard)?;
        if attribute_aces(&sd, accounts)? != sd.aces {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) fn prepare(
    nodes: &mut [CodeNode],
    host: &str,
    accounts: &[LocalSid],
    guard: &impl Fn() -> Result<()>,
) -> Result<()> {
    for node in nodes {
        node.check(guard)?;
        let original = crate::acl_inherit::saved(&node.sd, guard)?;
        let aces = attribute_aces(&original, accounts)?;
        if aces == original.aces {
            continue;
        }
        let writable = crate::no_reparse_dir::open_node_no_reparse(
            &node.path, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | FILE_TRAVERSE,
        )?;
        let update = (|| {
            let before = stamp(node.handle()?)?;
            ensure!(
                before.directory && before.attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
                    && stamp(&writable)? == before
                    && canonical_spellings_equal(&final_path_by_handle(&writable)?, &node.path)
                    && crate::security::owner_matches(&writable, host)?,
                "checker installation ancestor changed or is not owned by the host"
            );
            let sd = AclSd::read(writable.as_handle(), guard)?;
            ensure!(crate::acl_inherit::equal(&original, &sd), "checker installation ACL changed before update");
            let length = size_of::<ACL>() + aces.iter().map(Vec::len).sum::<usize>();
            ensure!(length <= u16::MAX as usize, "checker installation ACL exceeds size budget");
            let revision = u32::from(original.acl_revision
                .context("checker installation ACL revision unavailable")?);
            let mut storage = vec![0u32; length.div_ceil(4)];
            let acl = storage.as_mut_ptr().cast::<ACL>();
            ensure!(unsafe { InitializeAcl(acl, length as u32, revision) } != 0, "initialize checker installation ACL failed");
            for ace in &aces {
                guard()?;
                ensure!(unsafe { AddAce(acl, revision, u32::MAX, ace.as_ptr().cast(), ace.len() as u32) } != 0,
                    "append checker installation ACE failed");
            }
            guard()?;
            crate::security::set_local_dacl(writable.as_raw_handle() as _, acl, original.control)?;
            node.snapshot(guard)?;
            let observed = crate::acl_inherit::saved(&node.sd, guard)?;
            ensure!(
                before.same_except_change(&stamp(node.handle()?)?)
                    && observed.owner == original.owner && observed.group == original.group
                    && observed.acl_revision == original.acl_revision && observed.dacl_defaulted == original.dacl_defaulted
                    && observed.control & SE_DACL_PROTECTED == original.control & SE_DACL_PROTECTED
                    && observed.aces == aces,
                "checker installation attribute update not confirmed"
            );
            Ok(())
        })();
        crate::broker_retirement::combined([update, crate::broker_retirement::close_handle(writable)])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attributes_insert_only_direct_aces_before_inherited_entries() -> Result<()> {
        let sd = crate::security::descriptor("O:SYG:SYD:P(D;;WD;;;WD)(A;;FA;;;SY)(A;ID;FR;;;BU)")?;
        let mut before = unsafe { AclSd::from_native(sd.0, None, &|| Ok(())) }?;
        let accounts = ["S-1-5-21-100-200-300-1001", "S-1-5-21-100-200-300-1002", "S-1-5-21-100-200-300-1003"]
            .into_iter().map(LocalSid::from_string).collect::<Result<Vec<_>>>()?;
        let aces = attribute_aces(&before, &accounts)?;
        assert_eq!(aces.len(), before.aces.len() + accounts.len());
        assert_eq!(aces[..2], before.aces[..2]);
        assert_eq!(aces[5], before.aces[2]);
        for (ace, account) in aces[2..5].iter().zip(&accounts) {
            assert_eq!(&ace[..2], &[0, 0]);
            assert_eq!(ace[4..8], DIRECTORY_STAT_ACCESS.to_le_bytes());
            let len = unsafe { GetLengthSid(account.as_ptr()) } as usize;
            assert_eq!(&ace[8..], unsafe { std::slice::from_raw_parts(account.as_ptr().cast::<u8>(), len) });
        }
        before.aces = aces.clone();
        assert_eq!(attribute_aces(&before, &accounts)?, aces);
        for mask in ["GR", "GW", "0x100000"] {
            let denied = crate::security::descriptor(&format!("O:SYG:SYD:P(A;;FA;;;SY)(D;ID;{mask};;;WD)"))?;
            let denied = unsafe { AclSd::from_native(denied.0, None, &|| Ok(())) }?;
            assert!(attribute_aces(&denied, &accounts).is_err());
        }
        Ok(())
    }
}
