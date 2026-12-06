// Actual TUI submission owner and API schemas; persistence and transport are finite RAM ports.
// Source loader only reads fixed code. No filesystem writes, deletion, network or child commands.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSourceLoader } from "./fixtures/source-vm.mjs";

test("original opened upload is atomically checked before recovering the draft", async () => {
  const loader = createSourceLoader();
  const modes = ["plan", "confirm", "auto", "full"];
  const restrict = (mode, ceiling) =>
    modes[Math.min(modes.indexOf(mode), modes.indexOf(ceiling ?? mode))];
  const api = await loader.sourceGraph(
    [
      ["attemptFor", "api/client-outbox-schema"],
      ["clientOutboxEnvelopeSchema", "api/client-outbox-schema"],
      ["verifyOutboxReceipt", "api/client-outbox-schema"],
      ["outboxOriginalFingerprint", "api/client-outbox-schema"],
      ["checkOutboxOriginal", "api/client-outbox-schema"],
      ["SessionQueueClientError", "api/session-queue-client"],
      ["queuedInputBodySchema", "api/session-queue-protocol"],
      ["queuedInputSnapshotSchema", "api/session-queue-protocol"],
      ["sessionActivityIdentitySchema", "api/session-queue-protocol"],
      ["sessionClaimInputControlParamsSchema", "api/session-queue-protocol"],
      ["sessionQueueUploadRecoveryResponseSchema", "api/session-queue-protocol"],
    ],
    new Map([["@codant/core/ant", { constrainPermissionMode: restrict }]]),
  );
  let refusalFailure = false;
  class RamOutbox {
    rows = new Map();
    create(envelope) {
      const row = { envelope: api.clientOutboxEnvelopeSchema.parse(envelope), phase: "saved" };
      this.rows.set(envelope.operationId, row);
      return {
        ready: Promise.resolve(),
        attempted: async (target, body) => {
          assert.equal(row.phase, "saved");
          row.attempt = api.attemptFor(envelope, target, body);
          row.phase = "attempted";
        },
        refused: async (error) => {
          assert.equal(row.phase, "attempted");
          assert.equal(error.identity.operationId, envelope.operationId);
          assert.notEqual(error.kind, "unknown");
          if (refusalFailure) throw new Error("RAM refusal persistence unknown");
          row.phase = "refused";
        },
        refusedExact: async (error, fingerprint) => {
          assert.equal(row.phase, "attempted");
          assert.equal(error.identity.operationId, envelope.operationId);
          assert.equal(
            api.outboxOriginalFingerprint(await this.read(envelope.operationId)),
            fingerprint,
          );
          if (refusalFailure) throw new Error("RAM refusal persistence unknown");
          row.phase = "refused";
          if (state.refusalWait !== undefined) await state.refusalWait;
        },
        notSent: async () => {
          assert.equal(row.phase, "saved");
          row.phase = "refused";
        },
        confirmed: async () => assert.fail("No test submission receives a commit receipt"),
      };
    }
    async read(operationId) {
      const row = this.rows.get(operationId);
      return row
        ? {
            envelope: row.envelope,
            attempt: row.attempt,
            status: row.phase === "refused" ? "refused" : "unknown",
            recordedPhase: row.phase,
          }
        : null;
    }
    async confirmExact(operationId, receipt, fingerprint) {
      const row = await this.read(operationId);
      assert.equal(api.outboxOriginalFingerprint(row), fingerprint);
      api.verifyOutboxReceipt(row.envelope, row.attempt, receipt);
      this.rows.delete(operationId);
    }
    async close() {}
  }
  const protocol = {
    queuedInputBodySchema: api.queuedInputBodySchema,
    queuedInputSnapshotSchema: api.queuedInputSnapshotSchema,
    sessionActivityIdentitySchema: api.sessionActivityIdentitySchema,
    sessionClaimInputControlParamsSchema: api.sessionClaimInputControlParamsSchema,
    sessionQueueUploadRecoveryResponseSchema: api.sessionQueueUploadRecoveryResponseSchema,
  };
  const entry = await loader.sourceGraph(
    [["TuiQueueSubmissions", "cli/tui/queue-submissions"]],
    new Map([
      [
        "@codant/api/sqlite-outbox",
        {
          SqliteOutbox: RamOutbox,
          SqliteOutboxRuntimeError: class extends Error {},
          attemptFor: api.attemptFor,
          verifyOutboxReceipt: api.verifyOutboxReceipt,
          outboxOriginalFingerprint: api.outboxOriginalFingerprint,
          checkOutboxOriginal: api.checkOutboxOriginal,
        },
      ],
      ["@codant/api/session-queue-protocol", protocol],
      [
        "@codant/api/session-queue-client",
        { SessionQueueClientError: api.SessionQueueClientError },
      ],
    ]),
    {
      setTimeout: (_callback, delay) => {
        assert.equal(delay, 30_000);
        return 1;
      },
      clearTimeout: () => {},
    },
  );
  const outbox = new RamOutbox(),
    queue = new entry.TuiQueueSubmissions(outbox);
  const state = {
    kind: "not_sent",
    evidence: "opened",
    mismatch: undefined,
    closeFails: true,
    outcome: "sealed",
    responseMismatch: false,
    removeRecorded: false,
    recoverWait: undefined,
    refusalWait: undefined,
  };
  const sent = [],
    closed = [],
    feedback = [],
    accepted = [],
    receipts = new Map();
  const pair = {
    client: {
      supported: true,
      interactive: true,
      async claim() {},
      async list() {
        return { queueVersion: 0 };
      },
      async recoverUpload(input) {
        const command = input.target.command;
        closed.push(command.operationId);
        if (state.recoverWait !== undefined) await state.recoverWait;
        if (state.closeFails) throw new Error("RAM close receipt lost");
        const original = outbox.rows.get(command.operationId);
        assert.equal(input.instanceId, original.envelope.instanceId);
        assert.deepEqual(
          JSON.parse(JSON.stringify(input.target)),
          JSON.parse(JSON.stringify(original.attempt.target)),
        );
        assert.equal(input.bytes, original.attempt.contentBytes);
        assert.equal(input.sha256, original.attempt.contentSha256);
        const base = {
          version: 1,
          ...input,
          ...(state.responseMismatch ? { sha256: "0".repeat(64) } : {}),
        };
        if (state.outcome === "sealed") return { ...base, status: "sealed" };
        const e = original.envelope,
          a = original.attempt;
        const receipt = {
          operationId: e.operationId,
          queueVersion: 1,
          input: {
            sessionId: e.sessionId,
            inputId: e.inputId,
            submissionId: e.submissionId,
            revision: e.revision,
            mode: e.mode,
            source: "cli",
            delivery: "queued",
            taskOutcome: "none",
            physicalState: "none",
            adoption: "none",
            permissionCeiling: a.permissionCeiling,
            contentSha256: a.contentSha256,
            contentBytes: a.contentBytes,
            textBytes: Buffer.byteLength(e.body.text),
            imageCount: 0,
            fileCount: 0,
            preview: e.body.text,
            createdAt: 1,
            updatedAt: 1,
          },
        };
        receipts.set(command.operationId, receipt);
        if (state.removeRecorded) outbox.rows.delete(command.operationId);
        return { ...base, status: "recorded", receipt };
      },
      async get({ sessionId, operationId }) {
        return {
          view: "operation",
          sessionId,
          operationId,
          result: { status: "recorded", receipt: receipts.get(operationId) },
        };
      },
    },
    body: {
      async send(target, body) {
        assert.equal(target.kind, "submit");
        const command = target.command,
          bytes = Buffer.from(JSON.stringify(body));
        const upload = {
          state: state.evidence,
          sessionId: command.sessionId,
          inputId: command.inputId,
          operationId: command.operationId,
          submissionId: command.submissionId,
          transferId: command.operationId,
          ...(state.evidence === "opened"
            ? {
                offset: 0,
                bytes: bytes.length,
                sha256: createHash("sha256").update(bytes).digest("hex"),
              }
            : {}),
        };
        if (state.mismatch === "operationId") upload.operationId = "wrong-operation";
        if (state.mismatch === "bytes") upload.bytes += 1;
        if (state.mismatch === "sha256") upload.sha256 = "0".repeat(64);
        sent.push(command.operationId);
        throw new api.SessionQueueClientError(
          state.kind,
          command,
          new Error("RAM failure"),
          upload,
        );
      },
    },
  };
  const client = { connected: true, instanceId: "original-daemon", inputQueue: pair };
  const owner = {
    client,
    pair,
    sessionId: "original-session",
    permissionMode: "confirm",
    current: () => true,
  };
  const recovery = {
    pair,
    sessionId: owner.sessionId,
    instanceId: client.instanceId,
    permissionMode: "confirm",
    current: () => true,
  };
  const send = async () => {
    await queue.submit(
      owner,
      { text: "original input" },
      (value) => feedback.push(value),
      () => accepted.push(true),
    );
    return queue.list().at(-1);
  };
  try {
    const first = await send();
    assert.equal(first.phase, "unconfirmed");
    assert.equal(first.pendingUploadClose, true);
    assert.equal(outbox.rows.get(first.operationId).phase, "attempted");
    assert.equal(closed.length, 0, "No automatic close after append failure");
    await assert.rejects(queue.releaseUpload(first.operationId, recovery), /close receipt lost/);
    assert.equal(outbox.rows.get(first.operationId).phase, "attempted");
    assert.equal(queue.original(first.operationId).text, "original input");
    assert.throws(() => queue.restore(first.operationId, recovery, () => {}));
    state.closeFails = false;
    await queue.releaseUpload(first.operationId, recovery);
    assert.equal(outbox.rows.get(first.operationId).phase, "refused");
    let restored;
    queue.restore(first.operationId, recovery, (body) => {
      restored = body;
    });
    assert.equal(restored.text, "original input");
    assert.deepEqual(closed, [first.operationId, first.operationId]);

    state.kind = "unknown";
    const unknown = await send();
    assert.equal(unknown.phase, "unconfirmed");
    await assert.rejects(queue.releaseUpload(unknown.operationId, recovery));
    assert.equal(closed.length, 2, "Unknown commit never closes even with an open ACK");

    state.kind = "rejected";
    const rejected = await send();
    await queue.releaseUpload(rejected.operationId, recovery);
    queue.restore(rejected.operationId, recovery, () => {});
    assert.equal(
      closed.at(-1),
      rejected.operationId,
      "Proven rejection still closes the original upload",
    );

    state.kind = "not_sent";
    for (const mismatch of ["operationId", "bytes", "sha256", "open-unknown"]) {
      state.mismatch = mismatch;
      state.evidence = mismatch === "open-unknown" ? "unknown" : "opened";
      const uncertain = await send(),
        count = closed.length;
      assert.equal(uncertain.phase, "unconfirmed");
      assert.equal(outbox.rows.get(uncertain.operationId).phase, "attempted");
      await assert.rejects(queue.releaseUpload(uncertain.operationId, recovery));
      assert.throws(() => queue.restore(uncertain.operationId, recovery, () => {}));
      assert.equal(queue.original(uncertain.operationId).text, "original input");
      assert.equal(
        closed.length,
        count,
        "Unverified original upload is not closed or assumed closed",
      );
    }
    state.mismatch = undefined;
    state.evidence = "not_opened";
    const notOpened = await send();
    assert.equal(notOpened.phase, "refused");
    assert.equal(outbox.rows.get(notOpened.operationId).phase, "refused");
    const countBefore = closed.length;
    await queue.releaseUpload(notOpened.operationId, recovery);
    queue.restore(notOpened.operationId, recovery, () => {});
    assert.equal(closed.length, countBefore);

    state.evidence = "opened";
    state.outcome = "recorded";
    const alreadyRecorded = await send();
    const feedbackBefore = feedback.length,
      acceptedBefore = accepted.length;
    await assert.rejects(
      queue.releaseUpload(alreadyRecorded.operationId, recovery),
      /已有后台受理回执/,
    );
    assert.equal(feedback.length, feedbackBefore, "Original editor feedback is not replayed");
    assert.equal(accepted.length, acceptedBefore, "Original accepted callback is not replayed");
    assert.equal(outbox.rows.get(alreadyRecorded.operationId).phase, "attempted");
    assert.equal(queue.list().at(-1).pendingUploadClose, undefined);
    assert.equal(queue.hasOriginals(), true);
    assert.throws(() => queue.restore(alreadyRecorded.operationId, recovery, () => {}));
    await queue.check(client, owner.sessionId, alreadyRecorded.operationId, () => true);
    assert.equal(outbox.rows.has(alreadyRecorded.operationId), false);
    assert.equal(queue.hasOriginals(), false);

    state.removeRecorded = true;
    const removedRecorded = await send();
    await assert.rejects(
      queue.releaseUpload(removedRecorded.operationId, recovery),
      /已有后台受理回执/,
    );
    assert.equal(outbox.rows.has(removedRecorded.operationId), false);
    assert.equal(queue.hasOriginals(), true);
    await queue.check(client, owner.sessionId, removedRecorded.operationId, () => true);
    assert.equal(queue.hasOriginals(), false);
    state.removeRecorded = false;

    state.outcome = "sealed";
    const unsupported = await send();
    const recoverUpload = pair.client.recoverUpload;
    delete pair.client.recoverUpload;
    await assert.rejects(queue.releaseUpload(unsupported.operationId, recovery), /不支持安全核对/);
    assert.equal(outbox.rows.get(unsupported.operationId).phase, "attempted");
    pair.client.recoverUpload = recoverUpload;

    const switching = await send();
    let resumeRecovery;
    state.recoverWait = new Promise((resolve) => {
      resumeRecovery = resolve;
    });
    const priorCalls = closed.length;
    const pending = queue.releaseUpload(switching.operationId, recovery);
    for (let i = 0; i < 100 && closed.length === priorCalls; i++) await Promise.resolve();
    assert.equal(closed.length, priorCalls + 1);
    assert.equal(queue.releaseUpload(switching.operationId, recovery), pending);
    recovery.current = () => false;
    resumeRecovery();
    await assert.rejects(pending, /现场已变化/);
    recovery.current = () => true;
    state.recoverWait = undefined;
    assert.equal(outbox.rows.get(switching.operationId).phase, "attempted");
    assert.equal(queue.original(switching.operationId).text, "original input");
    assert.equal(
      queue.list().find((item) => item.operationId === switching.operationId).localSaved,
      false,
    );

    const retiredAfterCommit = await send();
    let finishRefusal;
    state.refusalWait = new Promise((resolve) => {
      finishRefusal = resolve;
    });
    const delayedWrite = queue.releaseUpload(retiredAfterCommit.operationId, recovery);
    for (
      let i = 0;
      i < 100 && outbox.rows.get(retiredAfterCommit.operationId).phase !== "refused";
      i++
    )
      await Promise.resolve();
    assert.equal(outbox.rows.get(retiredAfterCommit.operationId).phase, "refused");
    outbox.rows.delete(retiredAfterCommit.operationId);
    recovery.current = () => false;
    finishRefusal();
    await assert.rejects(delayedWrite, /现场已变化/);
    recovery.current = () => true;
    state.refusalWait = undefined;
    assert.equal(queue.original(retiredAfterCommit.operationId).text, "original input");
    assert.equal(
      queue.list().find((item) => item.operationId === retiredAfterCommit.operationId).localSaved,
      false,
    );
    assert.equal(queue.hasOriginals(), true);

    state.responseMismatch = true;
    const wrongReceipt = await send();
    await assert.rejects(queue.releaseUpload(wrongReceipt.operationId, recovery), /身份不符/);
    assert.equal(outbox.rows.get(wrongReceipt.operationId).phase, "attempted");
    assert.throws(() => queue.restore(wrongReceipt.operationId, recovery, () => {}));
    state.responseMismatch = false;

    state.evidence = "opened";
    refusalFailure = true;
    const storageUnknown = await send();
    await assert.rejects(
      queue.releaseUpload(storageUnknown.operationId, recovery),
      /persistence unknown/,
    );
    assert.equal(outbox.rows.get(storageUnknown.operationId).phase, "attempted");
    assert.equal(queue.original(storageUnknown.operationId).text, "original input");
    assert.equal(queue.hasOriginals(), true);
    const closedAfterFailedWrite = closed.length;
    await assert.rejects(
      queue.releaseUpload(storageUnknown.operationId, recovery),
      /落盘状态未确认/,
    );
    assert.equal(closed.length, closedAfterFailedWrite);
    assert.equal(sent.length, 15, "Only explicit submissions ran; no resend");
  } finally {
    await queue.close();
  }
});
