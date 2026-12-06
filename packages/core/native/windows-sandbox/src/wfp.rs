//! Persistent, account-scoped WFP blocks. Adapted from Codex's wfp.rs primitives.
//! Only explicit elevated setup writes policy; ordinary launches read and compare it.
use crate::{identity::Installation, to_wide};
use anyhow::{ensure, Result};
use sha2::{Digest, Sha256};
use std::{
    mem::zeroed,
    ptr::{null, null_mut},
};
use windows_sys::{
    core::GUID,
    Win32::{
        Foundation::{LocalFree, FWP_E_ALREADY_EXISTS, FWP_E_FILTER_NOT_FOUND, HANDLE},
        NetworkManagement::WindowsFilteringPlatform::*,
        Security::{
            Authorization::*, ACL, DACL_SECURITY_INFORMATION, NO_INHERITANCE, PSECURITY_DESCRIPTOR,
        },
        System::Rpc::RPC_C_AUTHN_DEFAULT,
    },
};

const PROVIDER: GUID = GUID::from_u128(0x9b9cdd40_5aeb_4d98_836e_e61b37434a01);
const SUBLAYER: GUID = GUID::from_u128(0x9b9cdd40_5aeb_4d98_836e_e61b37434a02);
struct Engine(HANDLE);
impl Engine {
    fn open() -> Result<Self> {
        let mut handle = 0;
        ensure!(
            unsafe {
                FwpmEngineOpen0(
                    null(),
                    RPC_C_AUTHN_DEFAULT as u32,
                    null(),
                    null(),
                    &mut handle,
                )
            } == 0,
            "WFP engine unavailable"
        );
        Ok(Self(handle))
    }
}
impl Drop for Engine {
    fn drop(&mut self) {
        unsafe {
            FwpmEngineClose0(self.0);
        }
    }
}
struct User {
    sd: PSECURITY_DESCRIPTOR,
    blob: FWP_BYTE_BLOB,
}
impl User {
    fn new(account: &str) -> Result<Self> {
        let name = to_wide(account);
        let mut access: EXPLICIT_ACCESS_W = unsafe { zeroed() };
        unsafe {
            BuildExplicitAccessWithNameW(
                &mut access,
                name.as_ptr(),
                FWP_ACTRL_MATCH_FILTER,
                GRANT_ACCESS,
                0,
            )
        };
        let mut sd = null_mut();
        let mut size = 0;
        ensure!(
            unsafe {
                BuildSecurityDescriptorW(
                    null(),
                    null(),
                    1,
                    &access,
                    0,
                    null(),
                    null_mut(),
                    &mut size,
                    &mut sd,
                )
            } == 0,
            "WFP identity descriptor failed"
        );
        Ok(Self {
            sd,
            blob: FWP_BYTE_BLOB {
                size,
                data: sd.cast(),
            },
        })
    }
    fn condition(&self) -> FWPM_FILTER_CONDITION0 {
        FWPM_FILTER_CONDITION0 {
            fieldKey: FWPM_CONDITION_ALE_USER_ID,
            matchType: FWP_MATCH_EQUAL,
            conditionValue: FWP_CONDITION_VALUE0 {
                r#type: FWP_SECURITY_DESCRIPTOR_TYPE,
                Anonymous: FWP_CONDITION_VALUE0_0 {
                    sd: &self.blob as *const _ as _,
                },
            },
        }
    }
}
impl Drop for User {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.sd as _);
        }
    }
}
#[derive(Clone, Copy)]
enum Exclude {
    None,
    Protocol,
    Address,
    Port(u16),
}
struct Spec {
    key: GUID,
    layer: GUID,
    exclude: Exclude,
}
fn key(sid: &str, index: usize) -> GUID {
    let hash = Sha256::digest(format!("codant-wfp-v1:{sid}:{index}"));
    GUID::from_u128(u128::from_le_bytes(
        hash[..16].try_into().expect("SHA prefix"),
    ))
}
fn specs(sid: &str, port: Option<u16>) -> Vec<Spec> {
    let mut values = vec![
        (FWPM_LAYER_ALE_AUTH_CONNECT_V6, Exclude::None),
        (FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V4, Exclude::None),
        (FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V6, Exclude::None),
        (FWPM_LAYER_ALE_AUTH_LISTEN_V4, Exclude::None),
        (FWPM_LAYER_ALE_AUTH_LISTEN_V6, Exclude::None),
    ];
    match port {
        None => values.push((FWPM_LAYER_ALE_AUTH_CONNECT_V4, Exclude::None)),
        Some(p) => values.extend([
            (FWPM_LAYER_ALE_AUTH_CONNECT_V4, Exclude::Protocol),
            (FWPM_LAYER_ALE_AUTH_CONNECT_V4, Exclude::Address),
            (FWPM_LAYER_ALE_AUTH_CONNECT_V4, Exclude::Port(p)),
        ]),
    }
    values
        .into_iter()
        .enumerate()
        .map(|(i, (layer, exclude))| Spec {
            key: key(sid, i),
            layer,
            exclude,
        })
        .collect()
}
fn conditions(user: &User, spec: &Spec) -> Vec<FWPM_FILTER_CONDITION0> {
    let mut result = vec![user.condition()];
    let second = match spec.exclude {
        Exclude::None => return result,
        Exclude::Protocol => FWPM_FILTER_CONDITION0 {
            fieldKey: FWPM_CONDITION_IP_PROTOCOL,
            matchType: FWP_MATCH_NOT_EQUAL,
            conditionValue: FWP_CONDITION_VALUE0 {
                r#type: FWP_UINT8,
                Anonymous: FWP_CONDITION_VALUE0_0 { uint8: 6 },
            },
        },
        Exclude::Address => FWPM_FILTER_CONDITION0 {
            fieldKey: FWPM_CONDITION_IP_REMOTE_ADDRESS,
            matchType: FWP_MATCH_NOT_EQUAL,
            conditionValue: FWP_CONDITION_VALUE0 {
                r#type: FWP_UINT32,
                Anonymous: FWP_CONDITION_VALUE0_0 { uint32: 0x7f000001 },
            },
        },
        Exclude::Port(port) => FWPM_FILTER_CONDITION0 {
            fieldKey: FWPM_CONDITION_IP_REMOTE_PORT,
            matchType: FWP_MATCH_NOT_EQUAL,
            conditionValue: FWP_CONDITION_VALUE0 {
                r#type: FWP_UINT16,
                Anonymous: FWP_CONDITION_VALUE0_0 { uint16: port },
            },
        },
    };
    result.push(second);
    result
}
fn same_guid(a: &GUID, b: &GUID) -> bool {
    a.data1 == b.data1 && a.data2 == b.data2 && a.data3 == b.data3 && a.data4 == b.data4
}
#[derive(Debug)]
struct MissingFilter;
impl std::fmt::Display for MissingFilter {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("required persistent WFP filter missing")
    }
}
impl std::error::Error for MissingFilter {}

fn verify_filter(engine: HANDLE, spec: &Spec, user: &User) -> Result<()> {
    let mut raw = null_mut();
    let status = unsafe { FwpmFilterGetByKey0(engine, &spec.key, &mut raw) };
    if status == FWP_E_FILTER_NOT_FOUND as u32 { return Err(MissingFilter.into()); }
    ensure!(status == 0, "required persistent WFP filter cannot be verified");
    struct Held(*mut FWPM_FILTER0);
    impl Drop for Held {
        fn drop(&mut self) {
            unsafe {
                FwpmFreeMemory0((&mut self.0 as *mut *mut FWPM_FILTER0).cast());
            }
        }
    }
    let held = Held(raw);
    let found = unsafe { &*held.0 };
    let expected = conditions(user, spec);
    ensure!(
        found.flags & FWPM_FILTER_FLAG_PERSISTENT != 0
            && found.action.r#type == FWP_ACTION_BLOCK
            && same_guid(&found.layerKey, &spec.layer)
            && same_guid(&found.subLayerKey, &SUBLAYER)
            && !found.providerKey.is_null()
            && same_guid(unsafe { &*found.providerKey }, &PROVIDER),
        "WFP filter policy changed"
    );
    ensure!(
        found.numFilterConditions as usize == expected.len() && !found.filterCondition.is_null(),
        "WFP filter condition count changed"
    );
    for (actual, wanted) in
        unsafe { std::slice::from_raw_parts(found.filterCondition, expected.len()) }
            .iter()
            .zip(expected.iter())
    {
        ensure!(
            same_guid(&actual.fieldKey, &wanted.fieldKey)
                && actual.matchType == wanted.matchType
                && actual.conditionValue.r#type == wanted.conditionValue.r#type,
            "WFP filter scope changed"
        );
        let equal = unsafe {
            match wanted.conditionValue.r#type {
                FWP_UINT8 => {
                    actual.conditionValue.Anonymous.uint8 == wanted.conditionValue.Anonymous.uint8
                }
                FWP_UINT16 => {
                    actual.conditionValue.Anonymous.uint16 == wanted.conditionValue.Anonymous.uint16
                }
                FWP_UINT32 => {
                    actual.conditionValue.Anonymous.uint32 == wanted.conditionValue.Anonymous.uint32
                }
                FWP_SECURITY_DESCRIPTOR_TYPE => {
                    let a = actual.conditionValue.Anonymous.sd;
                    let b = wanted.conditionValue.Anonymous.sd;
                    !a.is_null()
                        && (*a).size == (*b).size
                        && (*a).size <= 65536
                        && !(*a).data.is_null()
                        && std::slice::from_raw_parts((*a).data, (*a).size as usize)
                            == std::slice::from_raw_parts((*b).data, (*b).size as usize)
                }
                _ => false,
            }
        };
        ensure!(equal, "WFP filter value changed");
    }
    Ok(())
}
pub fn verify(record: &Installation) -> Result<()> {
    let engine = Engine::open()?;
    for (account, port) in [(&record.offline, None), (&record.proxy, Some(record.port))] {
        let user = User::new(&account.name)?;
        for spec in specs(&account.sid, port) {
            verify_filter(engine.0, &spec, &user)?
        }
    }
    Ok(())
}

/// Explicit setup may repair a positively absent filter; denied or unknown queries may not
/// silently become elevated retries. Continue through all specs to detect conflicting state.
pub fn verify_for_setup(record: &Installation) -> Result<bool> {
    let engine = Engine::open()?;
    let mut complete = true;
    for (account, port) in [(&record.offline, None), (&record.proxy, Some(record.port))] {
        let user = User::new(&account.name)?;
        for spec in specs(&account.sid, port) {
            match verify_filter(engine.0, &spec, &user) {
                Ok(()) => {},
                Err(error) if error.is::<MissingFilter>() => complete = false,
                Err(error) => return Err(error),
            }
        }
    }
    Ok(complete)
}
// Called only by explicit elevated setup, after the rule transaction has committed.
// Merge host read access into this verified filter; never change container permissions.
fn grant_host_read(engine: HANDLE, spec: &Spec, host: &crate::token::LocalSid) -> Result<()> {
    struct WfpDescriptor(PSECURITY_DESCRIPTOR);
    impl Drop for WfpDescriptor {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { FwpmFreeMemory0((&mut self.0 as *mut PSECURITY_DESCRIPTOR).cast()) };
            }
        }
    }
    struct LocalAcl(*mut ACL);
    impl Drop for LocalAcl {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { LocalFree(self.0 as _) };
            }
        }
    }
    let mut original = null_mut();
    let mut descriptor = null_mut();
    let status = unsafe {
        FwpmFilterGetSecurityInfoByKey0(
            engine,
            &spec.key,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut original,
            null_mut(),
            &mut descriptor,
        )
    };
    let descriptor = WfpDescriptor(descriptor);
    ensure!(
        status == 0 && !descriptor.0.is_null() && !original.is_null(),
        "WFP filter DACL unavailable"
    );
    let mut access: EXPLICIT_ACCESS_W = unsafe { zeroed() };
    access.grfAccessPermissions = FWPM_ACTRL_READ;
    access.grfAccessMode = GRANT_ACCESS;
    access.grfInheritance = NO_INHERITANCE;
    access.Trustee.TrusteeForm = TRUSTEE_IS_SID;
    access.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
    access.Trustee.ptstrName = host.as_ptr().cast();
    let mut merged = null_mut();
    let status = unsafe { SetEntriesInAclW(1, &access, original, &mut merged) };
    let merged = LocalAcl(merged);
    ensure!(
        status == 0 && !merged.0.is_null(),
        "WFP host read grant failed"
    );
    ensure!(
        unsafe {
            FwpmFilterSetSecurityInfoByKey0(
                engine,
                &spec.key,
                DACL_SECURITY_INFORMATION,
                null(),
                null(),
                merged.0,
                null(),
            )
        } == 0,
        "WFP host read grant persistence failed"
    );
    Ok(())
}
pub fn install(record: &Installation) -> Result<()> {
    let engine = Engine::open()?;
    ensure!(
        unsafe { FwpmTransactionBegin0(engine.0, 0) } == 0,
        "WFP transaction failed"
    );
    let result = (|| -> Result<()> {
        let name = to_wide("Codant Windows sandbox v1");
        let mut provider: FWPM_PROVIDER0 = unsafe { zeroed() };
        provider.providerKey = PROVIDER;
        provider.flags = FWPM_PROVIDER_FLAG_PERSISTENT;
        provider.displayData.name = name.as_ptr() as _;
        let status = unsafe { FwpmProviderAdd0(engine.0, &provider, null_mut()) };
        ensure!(
            status == 0 || status == FWP_E_ALREADY_EXISTS as u32,
            "WFP provider failed"
        );
        let mut sublayer: FWPM_SUBLAYER0 = unsafe { zeroed() };
        sublayer.subLayerKey = SUBLAYER;
        sublayer.providerKey = &PROVIDER as *const _ as _;
        sublayer.flags = FWPM_SUBLAYER_FLAG_PERSISTENT;
        sublayer.weight = 0x8000;
        sublayer.displayData.name = name.as_ptr() as _;
        let status = unsafe { FwpmSubLayerAdd0(engine.0, &sublayer, null_mut()) };
        ensure!(
            status == 0 || status == FWP_E_ALREADY_EXISTS as u32,
            "WFP sublayer failed"
        );
        for (account, port) in [(&record.offline, None), (&record.proxy, Some(record.port))] {
            let user = User::new(&account.name)?;
            for spec in specs(&account.sid, port) {
                let mut fields = conditions(&user, &spec);
                let mut filter: FWPM_FILTER0 = unsafe { zeroed() };
                filter.filterKey = spec.key;
                filter.layerKey = spec.layer;
                filter.subLayerKey = SUBLAYER;
                filter.providerKey = &PROVIDER as *const _ as _;
                filter.flags = FWPM_FILTER_FLAG_PERSISTENT;
                filter.action.r#type = FWP_ACTION_BLOCK;
                filter.weight.r#type = FWP_EMPTY;
                filter.numFilterConditions = fields.len() as u32;
                filter.filterCondition = fields.as_mut_ptr();
                filter.displayData.name = name.as_ptr() as _;
                let status = unsafe { FwpmFilterAdd0(engine.0, &filter, null_mut(), null_mut()) };
                ensure!(
                    status == 0 || status == FWP_E_ALREADY_EXISTS as u32,
                    "WFP persistent block failed"
                );
                verify_filter(engine.0, &spec, &user)?;
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        unsafe { FwpmTransactionAbort0(engine.0) };
        return Err(error);
    }
    ensure!(
        unsafe { FwpmTransactionCommit0(engine.0) } == 0,
        "WFP commit failed"
    );
    let host = crate::token::LocalSid::from_string(&record.user_sid)?;
    for (account, port) in [(&record.offline, None), (&record.proxy, Some(record.port))] {
        let user = User::new(&account.name)?;
        for spec in specs(&account.sid, port) {
            verify_filter(engine.0, &spec, &user)?;
            grant_host_read(engine.0, &spec, &host)?;
        }
    }
    verify(record)
}
