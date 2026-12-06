import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  SqliteOutbox,
  outboxOriginalFingerprint,
  type ClientOutboxEnvelope,
  type ClientOutboxReceipt,
  type ClientOutboxTarget,
} from "../dist/sqlite-outbox.js";
import { queuedInputBodySchema } from "../dist/session-queue-protocol.js";
import { SessionQueueClientError } from "../dist/session-queue-client.js";

// Fresh, bounded fixtures are retained; there is no cleanup, daemon, model or network.
function fixture(): string {
  const parent = realpathSync(resolve(tmpdir()));
  const configured = process.env.CODANT_OUTBOX_TEST_ROOT;
  const key = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);
  if (configured !== undefined && key(parent) !== key(realpathSync(resolve(configured))))
    throw new Error("TEMP/TMP/TMPDIR must match CODANT_OUTBOX_TEST_ROOT");
  const root = mkdtempSync(join(parent, "codant-sqlite-outbox-"));
  const actual = realpathSync(root);
  if (
    key(actual) !== key(root) ||
    key(dirname(actual)) !== key(parent) ||
    !basename(actual).startsWith("codant-sqlite-outbox-")
  )
    throw new Error("Unexpected outbox fixture path");
  return actual;
}

function envelope(): ClientOutboxEnvelope {
  return {
    version: 1,
    sessionId: "fixture-session",
    instanceId: randomUUID(),
    operationId: randomUUID(),
    inputId: randomUUID(),
    submissionId: randomUUID(),
    revision: 1,
    body: {
      text: "虚构的草稿",
      intent: "message",
      images: [{ mime: "image/png", dataB64: "iVBORw==" }],
      files: [{ path: "docs/示例.txt" }],
      permissionCeiling: "confirm",
    },
    mode: "queue",
    createdAt: 100,
  };
}
function target(value: ClientOutboxEnvelope): ClientOutboxTarget {
  return {
    kind: "submit",
    command: {
      sessionId: value.sessionId,
      inputId: value.inputId,
      operationId: value.operationId,
      submissionId: value.submissionId,
      expectedQueueVersion: 0,
      revision: 1,
      mode: "queue",
    },
  };
}
function receipt(value: ClientOutboxEnvelope): ClientOutboxReceipt {
  const bytes = Buffer.from(JSON.stringify(queuedInputBodySchema.parse(value.body)));
  return {
    operationId: value.operationId,
    queueVersion: 1,
    input: {
      sessionId: value.sessionId,
      inputId: value.inputId,
      submissionId: value.submissionId,
      revision: 1,
      mode: "queue",
      source: "cli",
      delivery: "queued",
      taskOutcome: "none",
      physicalState: "none",
      adoption: "none",
      permissionCeiling: "confirm",
      contentSha256: createHash("sha256").update(bytes).digest("hex"),
      contentBytes: bytes.length,
      textBytes: Buffer.byteLength(value.body.text),
      imageCount: 1,
      fileCount: 1,
      preview: value.body.text,
      createdAt: 100,
      updatedAt: 101,
    },
  };
}

describe("SQLite outbox worker", () => {
  it("records a sealed refusal only for the exact original attempted row", async () => {
    const root = fixture(),
      first = new SqliteOutbox(root),
      second = new SqliteOutbox(root);
    const original = envelope();
    try {
      const pending = first.create(original);
      await pending.ready;
      await pending.attempted(target(original), original.body);
      const saved = await first.read(original.operationId);
      if (saved === null) throw new Error("Original attempted row missing");
      const fingerprint = outboxOriginalFingerprint(saved);
      const reordered: ClientOutboxEnvelope = {
        version: original.version,
        inputId: original.inputId,
        operationId: original.operationId,
        submissionId: original.submissionId,
        sessionId: original.sessionId,
        instanceId: original.instanceId,
        revision: original.revision,
        body: Object.fromEntries(
          Object.entries(original.body).reverse(),
        ) as ClientOutboxEnvelope["body"],
        mode: original.mode,
        createdAt: original.createdAt,
      };
      expect(outboxOriginalFingerprint({ ...saved, envelope: reordered })).toBe(fingerprint);
      const attempt = saved.attempt;
      if (attempt === undefined || attempt.target.kind !== "submit")
        throw new Error("Original submission attempt missing");
      const reorderedCommand = Object.fromEntries(
        Object.entries(attempt.target.command).reverse(),
      ) as typeof attempt.target.command;
      const reorderedAttempt = Object.fromEntries(
        Object.entries({
          ...attempt,
          target: { command: reorderedCommand, kind: "submit" },
        }).reverse(),
      ) as typeof attempt;
      expect(outboxOriginalFingerprint({ ...saved, attempt: reorderedAttempt })).toBe(fingerprint);
      expect(
        outboxOriginalFingerprint({
          ...saved,
          attempt: { ...attempt, contentSha256: "0".repeat(64) },
        }),
      ).not.toBe(fingerprint);
      expect(
        outboxOriginalFingerprint({
          ...saved,
          attempt: {
            ...attempt,
            target: {
              ...attempt.target,
              command: { ...attempt.target.command, expectedQueueVersion: 42 },
            },
          },
        }),
      ).not.toBe(fingerprint);
      expect(
        outboxOriginalFingerprint({
          ...saved,
          envelope: { ...reordered, body: { ...reordered.body, text: "另一段正文" } },
        }),
      ).not.toBe(fingerprint);
      expect(
        outboxOriginalFingerprint({
          ...saved,
          envelope: { ...reordered, body: { ...reordered.body, permissionCeiling: "plan" } },
        }),
      ).not.toBe(fingerprint);
      expect(
        outboxOriginalFingerprint({
          ...saved,
          envelope: {
            ...reordered,
            body: { ...reordered.body, images: [{ mime: "image/png", dataB64: "iVBORwAB" }] },
          },
        }),
      ).not.toBe(fingerprint);
      const files = [{ path: "a.txt" }, { path: "b.txt" }];
      const fileOrder: ClientOutboxEnvelope = {
        ...reordered,
        body: { ...reordered.body, files },
      };
      expect(outboxOriginalFingerprint({ ...saved, envelope: fileOrder })).not.toBe(
        outboxOriginalFingerprint({
          ...saved,
          envelope: { ...fileOrder, body: { ...fileOrder.body, files: [...files].reverse() } },
        }),
      );
      expect(
        outboxOriginalFingerprint({
          ...saved,
          envelope: {
            ...reordered,
            mode: "steer",
            target: {
              sessionId: original.sessionId,
              taskId: "task",
              agentId: "agent",
              generation: 1,
            },
          },
        }),
      ).not.toBe(fingerprint);
      const error = new SessionQueueClientError(
        "not_sent",
        {
          sessionId: original.sessionId,
          inputId: original.inputId,
          operationId: original.operationId,
        },
        null,
      );
      await expect(pending.refusedExact(error, "0".repeat(64))).rejects.toMatchObject({
        kind: "conflict",
      });
      expect(await first.read(original.operationId)).toMatchObject({ status: "unknown" });
      await second.confirmExact(original.operationId, receipt(original), fingerprint);
      const replacement = { ...original, body: { ...original.body, text: "另一份原稿" } };
      const replacementDraft = second.create(replacement);
      await replacementDraft.ready;
      await replacementDraft.attempted(target(replacement), replacement.body);
      await expect(pending.refusedExact(error, fingerprint)).rejects.toMatchObject({
        kind: "conflict",
      });
      expect(await first.read(original.operationId)).toMatchObject({
        status: "unknown",
        envelope: replacement,
      });
      const exact = await second.read(original.operationId);
      if (exact === null) throw new Error("Replacement attempted row missing");
      await replacementDraft.refusedExact(error, outboxOriginalFingerprint(exact));
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
    const reopened = new SqliteOutbox(root);
    try {
      expect(await reopened.read(original.operationId)).toMatchObject({
        status: "refused",
        recordedPhase: "refused",
        refusal: "not_sent",
        envelope: { ...original, body: { ...original.body, text: "另一份原稿" } },
      });
    } finally {
      await reopened.close();
    }
  });

  it("recovers the original after close without sending", async () => {
    const root = fixture(),
      original = envelope(),
      first = new SqliteOutbox(root);
    try {
      await first.create(original).ready;
    } finally {
      await first.close();
    }
    const recovered = new SqliteOutbox(root);
    try {
      expect(await recovered.list(original.sessionId)).toMatchObject([
        {
          operationId: original.operationId,
          recordedPhase: "saved",
          status: "unknown",
          imageCount: 1,
          fileCount: 1,
        },
      ]);
      expect(await recovered.read(original.operationId)).toMatchObject({
        recordedPhase: "saved",
        status: "unknown",
        envelope: original,
      });
    } finally {
      await recovered.close();
    }
  }, 30_000);

  it("after restart retires an attempted draft only for its matching receipt", async () => {
    const root = fixture(),
      original = envelope(),
      first = new SqliteOutbox(root);
    try {
      const draft = first.create(original);
      await draft.ready;
      await draft.attempted(target(original), original.body);
    } finally {
      await first.close();
    }
    const recovered = new SqliteOutbox(root);
    try {
      expect(await recovered.read(original.operationId)).toMatchObject({
        recordedPhase: "attempted",
        status: "unknown",
        envelope: original,
      });
      const correct = receipt(original);
      await expect(
        recovered.confirm(original.operationId, {
          ...correct,
          input: { ...correct.input, contentSha256: "0".repeat(64) },
        }),
      ).rejects.toThrow();
      expect(await recovered.read(original.operationId)).toMatchObject({ status: "unknown" });
      await recovered.confirm(original.operationId, correct);
      expect(await recovered.read(original.operationId)).toBeNull();
    } finally {
      await recovered.close();
    }
  }, 30_000);

  it("atomically admits at most 32 drafts across two clients", async () => {
    const root = fixture(),
      first = new SqliteOutbox(root),
      second = new SqliteOutbox(root);
    try {
      for (let index = 0; index < 31; index += 1) await first.create(envelope()).ready;
      const left = first.create(envelope()),
        right = second.create(envelope());
      const outcomes = await Promise.allSettled([left.ready, right.ready]);
      expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(outcomes.filter((result) => result.status === "rejected")).toHaveLength(1);
      const failed = outcomes.find((result) => result.status === "rejected");
      expect(failed).toMatchObject({ reason: { kind: "capacity" } });
      expect(await first.list()).toHaveLength(32);
    } finally {
      const closed = await Promise.allSettled([first.close(), second.close()]);
      // A known capacity rejection does not make a confirmed worker close fail.
      expect(closed.every((item) => item.status === "fulfilled")).toBe(true);
    }
  }, 60_000);

  it("discards only a user-selected refused draft", async () => {
    const root = fixture(),
      outbox = new SqliteOutbox(root);
    const saved = envelope(),
      attempted = envelope(),
      refused = envelope(),
      rejectedInput = envelope();
    try {
      await outbox.create(saved).ready;
      const pending = outbox.create(attempted);
      await pending.ready;
      await pending.attempted(target(attempted), attempted.body);
      const rejected = outbox.create(refused);
      await rejected.ready;
      await rejected.notSent();
      const actualRejection = outbox.create(rejectedInput);
      await actualRejection.ready;
      await actualRejection.attempted(target(rejectedInput), rejectedInput.body);
      const identity = {
        sessionId: rejectedInput.sessionId,
        inputId: rejectedInput.inputId,
        operationId: rejectedInput.operationId,
      };
      await expect(actualRejection.refused(new Error("unknown"))).rejects.toMatchObject({
        kind: "conflict",
      });
      await expect(
        actualRejection.refused(new SessionQueueClientError("unknown", identity, null)),
      ).rejects.toMatchObject({ kind: "conflict" });
      await expect(
        actualRejection.refused(
          new SessionQueueClientError("rejected", { ...identity, inputId: randomUUID() }, null),
        ),
      ).rejects.toMatchObject({ kind: "conflict" });
      expect(await outbox.read(rejectedInput.operationId)).toMatchObject({ status: "unknown" });
      await actualRejection.refused(new SessionQueueClientError("rejected", identity, null));

      await expect(outbox.discardRefused(saved.operationId)).rejects.toMatchObject({
        kind: "conflict",
      });
      await expect(outbox.discardRefused(attempted.operationId)).rejects.toMatchObject({
        kind: "conflict",
      });
      expect(await outbox.read(refused.operationId)).toMatchObject({ status: "refused" });
      await outbox.discardRefused(refused.operationId);
      await outbox.discardRefused(rejectedInput.operationId);
      expect(await outbox.read(refused.operationId)).toBeNull();
      expect(await outbox.read(rejectedInput.operationId)).toBeNull();
      expect(await outbox.read(saved.operationId)).toMatchObject({
        status: "unknown",
        envelope: saved,
      });
      expect(await outbox.read(attempted.operationId)).toMatchObject({
        status: "unknown",
        envelope: attempted,
      });
    } finally {
      await outbox.close();
    }
  }, 30_000);
});
