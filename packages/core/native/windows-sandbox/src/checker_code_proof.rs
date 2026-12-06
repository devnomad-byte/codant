//! Private bounded SD exchange; the broker retains the original handles throughout.
use crate::{
    checker_code_access::ReadAccess,
    checker_code_protocol::CodeDomain,
    checker_code_tree::CodeTree,
    framed_io::{read_frame, wait_for_complete_frame, write_frame},
    policy_read_tree::PolicyReadTree,
    protocol::{Frame, Message, VERSION},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io,
    sync::{Arc, Mutex},
    time::Instant,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Item {
    descriptor: Vec<u32>,
    access: ReadAccess,
    final_part: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Batch {
    version: u8,
    owner_id: String,
    execution_id: String,
    seal_sha256: String,
    sequence: u32,
    previous_sha256: String,
    items: Vec<Item>,
    last: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ack {
    version: u8,
    owner_id: String,
    execution_id: String,
    sequence: u32,
    digest: String,
    complete: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProofFailure {
    FixedTree,
    InputTree,
    InputRouteCapture,
    InputRouteChanged,
    Exchange,
    Deadline,
    Token,
    Descriptor,
    FixedAccess,
    InputAccess,
}
impl ProofFailure {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::FixedTree => "native_proof_fixed_tree_failed",
            Self::InputTree => "native_proof_input_tree_failed",
            Self::InputRouteCapture => "native_proof_input_route_failed",
            Self::InputRouteChanged => "native_proof_input_route_changed",
            Self::Exchange => "native_proof_exchange_failed",
            Self::Deadline => "native_proof_deadline_expired",
            Self::Token => "native_proof_runner_token_failed",
            Self::Descriptor => "native_proof_descriptor_failed",
            Self::FixedAccess => "native_proof_fixed_access_failed",
            Self::InputAccess => "native_proof_input_access_failed",
        }
    }
}
impl std::fmt::Display for ProofFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.code())
    }
}
impl std::error::Error for ProofFailure {}

#[derive(Deserialize)]
#[serde(untagged)]
enum ProofResponse {
    Ack(Ack),
    Runner(Frame),
}

impl ProofResponse {
    fn verify(self, batch: &Batch, digest: &str, input_rx: bool) -> Result<()> {
        let code = match self {
            Self::Ack(ack) => {
                ensure!(
                    ack.version == VERSION
                        && ack.owner_id == batch.owner_id
                        && ack.execution_id == batch.execution_id
                        && ack.sequence == batch.sequence
                        && ack.digest == digest
                        && ack.complete == batch.last,
                    ProofFailure::Exchange
                );
                return Ok(());
            }
            Self::Runner(Frame {
                version: VERSION,
                owner_id,
                execution_id,
                message: Message::Failure { stage, code },
            }) if owner_id == batch.owner_id
                && execution_id == batch.execution_id
                && stage == "runner" =>
            {
                code
            }
            _ => return Err(ProofFailure::Exchange.into()),
        };
        let expected_access = if input_rx {
            ProofFailure::InputAccess
        } else {
            ProofFailure::FixedAccess
        };
        let failure = [
            ProofFailure::Deadline,
            ProofFailure::Token,
            ProofFailure::Descriptor,
            expected_access,
        ]
        .into_iter()
        .find(|reason| reason.code() == code)
        .unwrap_or(ProofFailure::Exchange);
        Err(failure.into())
    }
}

fn wait_for_proof(pipe: &File, end: Instant) -> Result<()> {
    wait_for_complete_frame(pipe, end).map_err(|cause| {
        let failure = if cause.kind() == io::ErrorKind::TimedOut {
            ProofFailure::Deadline
        } else {
            ProofFailure::Exchange
        };
        anyhow::Error::new(cause).context(failure)
    })
}

const MAX_BATCH_ITEMS_BYTES: usize = 48 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProofSetup {
    pub owner_id: String,
    pub execution_id: String,
    pub account_sid: String,
    pub capability: String,
    pub route_sid: String,
    pub code_domain: CodeDomain,
    pub deadline_ms: u64,
}

pub(crate) fn broker(
    tree: &mut CodeTree,
    domain: &CodeDomain,
    owner: &str,
    execution: &str,
    input: &mut File,
    output: &Arc<Mutex<File>>,
    end: Instant,
    guard: &impl Fn() -> Result<()>,
) -> Result<()> {
    ensure!(
        tree.seal(guard).context(ProofFailure::FixedTree)? == domain.seal_sha256,
        ProofFailure::FixedTree
    );
    send_descriptors(
        tree.nodes
            .iter()
            .map(|v| (v.sd.as_slice(), ReadAccess::ReadExecute))
            .chain(tree.ancestors.iter().enumerate().map(|(index, v)| {
                let access = if index < tree.metadata_ancestors {
                    ReadAccess::Attributes
                } else {
                    ReadAccess::Immutable
                };
                (v.sd.as_slice(), access)
            })),
        &domain.seal_sha256,
        owner,
        execution,
        input,
        output,
        end,
        guard,
        false,
    )?;
    ensure!(
        tree.seal(guard).context(ProofFailure::FixedTree)? == domain.seal_sha256,
        ProofFailure::FixedTree
    );
    Ok(())
}
pub(crate) fn broker_inputs(
    tree: &mut PolicyReadTree,
    seal: &str,
    owner: &str,
    execution: &str,
    input: &mut File,
    output: &Arc<Mutex<File>>,
    end: Instant,
    guard: &impl Fn() -> Result<()>,
) -> Result<()> {
    tree.assert_prepared(guard).context(ProofFailure::InputTree)?;
    ensure!(!tree.nodes.is_empty(), ProofFailure::InputTree);
    send_descriptors(
        tree.nodes.iter().map(|v| (v.sd.as_slice(), ReadAccess::ReadExecute)),
        seal,
        owner,
        execution,
        input,
        output,
        end,
        guard,
        true,
    )?;
    tree.assert_prepared(guard).context(ProofFailure::InputTree)
}
#[allow(clippy::too_many_arguments)]
fn send_descriptors<'a>(
    descriptors: impl IntoIterator<Item = (&'a [u32], ReadAccess)>,
    seal: &str,
    owner: &str,
    execution: &str,
    input: &mut File,
    output: &Arc<Mutex<File>>,
    end: Instant,
    guard: &impl Fn() -> Result<()>,
    input_rx: bool,
) -> Result<()> {
    ensure!(
        crate::checker_code_protocol::hex(seal, 64),
        "invalid proof seal"
    );
    let mut sequence = 0;
    let mut previous = "0".repeat(64);
    let mut items = Vec::new();
    let mut items_bytes = 2; // Opening and closing brackets of the JSON array.
    let mut bytes = 0usize;
    let mut count = 0usize;
    for (sd, access) in descriptors {
        guard()?;
        ensure!(Instant::now() < end, ProofFailure::Deadline);
        count += 1;
        ensure!(!sd.is_empty(), "empty original proof descriptor");
        for (part, words) in sd.chunks(4096).enumerate() {
            let item = Item {
                descriptor: words.to_vec(),
                access,
                final_part: (part + 1) * 4096 >= sd.len(),
            };
            let size = serde_json::to_vec(&item)?.len();
            bytes = bytes
                .checked_add(size)
                .context("code proof size overflow")?;
            ensure!(
                bytes <= 32 * 1024 * 1024 && count <= 100_000,
                "code token proof cumulative budget exceeded"
            );
            ensure!(
                size + 2 <= MAX_BATCH_ITEMS_BYTES,
                "code proof item exceeds batch budget"
            );
            if items_bytes + usize::from(!items.is_empty()) + size > MAX_BATCH_ITEMS_BYTES {
                exchange(
                    input,
                    output,
                    owner,
                    execution,
                    seal,
                    sequence,
                    &mut previous,
                    std::mem::take(&mut items),
                    false,
                    end,
                    guard,
                    input_rx,
                )?;
                sequence += 1;
                items_bytes = 2;
            }
            items_bytes += usize::from(!items.is_empty()) + size;
            items.push(item);
        }
    }
    exchange(
        input,
        output,
        owner,
        execution,
        seal,
        sequence,
        &mut previous,
        items,
        true,
        end,
        guard,
        input_rx,
    )?;
    Ok(())
}
#[allow(clippy::too_many_arguments)]
fn exchange(
    input: &mut File,
    output: &Arc<Mutex<File>>,
    owner: &str,
    execution: &str,
    seal: &str,
    sequence: u32,
    previous: &mut String,
    items: Vec<Item>,
    last: bool,
    end: Instant,
    guard: &impl Fn() -> Result<()>,
    input_rx: bool,
) -> Result<()> {
    guard()?;
    ensure!(Instant::now() < end, ProofFailure::Deadline);
    let batch = Batch {
        version: 1,
        owner_id: owner.into(),
        execution_id: execution.into(),
        seal_sha256: seal.into(),
        sequence,
        previous_sha256: previous.clone(),
        items,
        last,
    };
    let digest = format!("{:x}", Sha256::digest(serde_json::to_vec(&batch)?));
    write_frame(
        &mut *output
            .lock()
            .map_err(|_| ProofFailure::Exchange)?,
        &batch,
    )
    .context(ProofFailure::Exchange)?;
    wait_for_proof(input, end)?;
    guard()?;
    let response: ProofResponse = read_frame(input)
        .context(ProofFailure::Exchange)?
        .context(ProofFailure::Exchange)?;
    response.verify(&batch, &digest, input_rx)?;
    *previous = digest;
    Ok(())
}
pub(crate) fn runner(
    input: &mut File,
    output: &Arc<Mutex<File>>,
    token: isize,
    domain: &CodeDomain,
    owner: &str,
    execution: &str,
    end: Instant,
) -> Result<()> {
    domain.validate()?;
    runner_descriptors(
        input,
        output,
        token,
        &domain.seal_sha256,
        owner,
        execution,
        end,
        false,
    )
}
pub(crate) fn runner_inputs(
    input: &mut File,
    output: &Arc<Mutex<File>>,
    token: isize,
    seal: &str,
    owner: &str,
    execution: &str,
    end: Instant,
) -> Result<()> {
    runner_descriptors(input, output, token, seal, owner, execution, end, true)
}
#[allow(clippy::too_many_arguments)]
fn runner_descriptors(
    input: &mut File,
    output: &Arc<Mutex<File>>,
    token: isize,
    seal: &str,
    owner: &str,
    execution: &str,
    end: Instant,
    input_rx: bool,
) -> Result<()> {
    ensure!(
        crate::checker_code_protocol::hex(seal, 64),
        "invalid proof seal"
    );
    let duplicate =
        crate::checker_code_access::impersonation(token).context(ProofFailure::Token)?;
    let result = (|| -> Result<()> {
        let (mut sequence, mut previous, mut bytes, mut count) =
            (0, "0".repeat(64), 0usize, 0usize);
        let mut pending = Vec::new();
        let mut pending_rx = None;
        loop {
            ensure!(Instant::now() < end, ProofFailure::Deadline);
            wait_for_proof(input, end)?;
            let batch: Batch =
                read_frame(&mut *input)?.context("missing original code proof batch")?;
            ensure!(
                batch.version == 1
                    && batch.owner_id == owner
                    && batch.execution_id == execution
                    && batch.seal_sha256 == seal
                    && batch.sequence == sequence
                    && batch.previous_sha256 == previous
                    && (!batch.items.is_empty() || batch.last),
                "invalid code proof sequence"
            );
            bytes = bytes
                .checked_add(serde_json::to_vec(&batch.items)?.len())
                .context("proof byte count overflow")?;
            ensure!(
                bytes <= 32 * 1024 * 1024 && count <= 100_000,
                "actual token proof cumulative budget exceeded"
            );
            for item in &batch.items {
                ensure!(Instant::now() < end, ProofFailure::Deadline);
                ensure!(
                    !item.descriptor.is_empty()
                        && item.descriptor.len() <= 4096
                        && (!input_rx || item.access == ReadAccess::ReadExecute)
                        && pending_rx.is_none_or(|access| access == item.access),
                    "invalid split SD proof"
                );
                pending_rx = Some(item.access);
                pending.extend_from_slice(&item.descriptor);
                ensure!(
                    pending.len() <= 16384,
                    "split original SD exceeds extent budget"
                );
                if item.final_part {
                    descriptor(&pending).context(ProofFailure::Descriptor)?;
                    crate::checker_code_access::readonly(&duplicate, &pending, item.access)
                        .context(if input_rx {
                            ProofFailure::InputAccess
                        } else {
                            ProofFailure::FixedAccess
                        })?;
                    pending.clear();
                    pending_rx = None;
                    count += 1;
                    ensure!(count <= 100_000, "actual descriptor count exceeded");
                }
            }
            if batch.last {
                ensure!(
                    count > 0 && pending.is_empty(),
                    "empty/partial proof cannot issue RX"
                );
            }
            let digest = format!("{:x}", Sha256::digest(serde_json::to_vec(&batch)?));
            let ack = Ack {
                version: 1,
                owner_id: owner.into(),
                execution_id: execution.into(),
                sequence,
                digest: digest.clone(),
                complete: batch.last,
            };
            write_frame(
                &mut *output
                    .lock()
                    .map_err(|_| anyhow::anyhow!("actual proof writer poisoned"))?,
                &ack,
            )?;
            if batch.last {
                return Ok(());
            }
            sequence += 1;
            previous = digest;
        }
    })();
    crate::broker_retirement::combined([result, crate::broker_retirement::close_handle(duplicate)])
}
fn descriptor(words: &[u32]) -> Result<()> {
    ensure!((5..=16384).contains(&words.len()), "invalid proof SD size");
    let raw = unsafe { std::slice::from_raw_parts(words.as_ptr().cast::<u8>(), words.len() * 4) };
    ensure!(
        raw[0] == 1 && u16::from_le_bytes([raw[2], raw[3]]) & 0x8000 != 0,
        "proof SD must be self relative"
    );
    for (index, is_acl) in [(4, false), (8, false), (12, true), (16, true)] {
        let at = u32::from_le_bytes(raw[index..index + 4].try_into().expect("SD offset")) as usize;
        if at == 0 {
            continue;
        }
        ensure!(
            at % 4 == 0 && at >= 20 && at + 8 <= raw.len(),
            "proof SD relative offset outside original bytes"
        );
        let length = if is_acl {
            u16::from_le_bytes([raw[at + 2], raw[at + 3]]) as usize
        } else {
            8 + 4 * raw[at + 1] as usize
        };
        ensure!(
            length >= 8 && at + length <= raw.len(),
            "proof SD SID/ACL extent outside original bytes"
        );
    }
    ensure!(
        unsafe { windows_sys::Win32::Security::IsValidSecurityDescriptor(words.as_ptr() as _) }
            != 0,
        "invalid original proof SD"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn proof_failure_cannot_ack_or_cross_scope() {
        let batch = Batch {
            version: VERSION,
            owner_id: "original-owner".into(),
            execution_id: "original-execution".into(),
            seal_sha256: "a".repeat(64),
            sequence: 3,
            previous_sha256: "b".repeat(64),
            items: Vec::new(),
            last: true,
        };
        let digest = "c".repeat(64);
        let ack = json!({
            "version": 1, "ownerId": batch.owner_id, "executionId": batch.execution_id,
            "sequence": 3, "digest": digest, "complete": true,
        });
        let frame: ProofResponse = serde_json::from_value(ack.clone()).unwrap();
        assert!(frame.verify(&batch, &digest, false).is_ok());
        let mut wrong_digest = ack;
        wrong_digest["digest"] = json!("bad");
        let frame: ProofResponse = serde_json::from_value(wrong_digest).unwrap();
        assert_eq!(
            frame.verify(&batch, &digest, false).unwrap_err().downcast_ref::<ProofFailure>(),
            Some(&ProofFailure::Exchange)
        );

        for (owner, code, is_input, expected) in [
            ("original-owner", ProofFailure::FixedAccess.code(), false, ProofFailure::FixedAccess),
            ("original-owner", ProofFailure::InputAccess.code(), true, ProofFailure::InputAccess),
            ("original-owner", ProofFailure::FixedAccess.code(), true, ProofFailure::Exchange),
            ("other-owner", ProofFailure::FixedAccess.code(), false, ProofFailure::Exchange),
            ("original-owner", "unknown-proof-code", false, ProofFailure::Exchange),
        ] {
            let frame: ProofResponse = serde_json::from_value(json!({
                "version": 1, "ownerId": owner, "executionId": batch.execution_id,
                "message": {"type": "failure", "stage": "runner", "code": code}
            })).unwrap();
            let error = frame.verify(&batch, &digest, is_input).unwrap_err();
            assert_eq!(error.downcast_ref::<ProofFailure>(), Some(&expected));
        }
    }
}
