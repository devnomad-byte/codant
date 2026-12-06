import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { SessionQueueClientError } from "@codant/api/session-queue-client";
import {
  queuedInputBodySchema,
  queueUploadTargetSchema,
  sessionQueueUploadRecoveryParamsSchema,
} from "@codant/api/session-queue-protocol";
import type {
  QueuedInputBody,
  QueuedInputSnapshot,
  QueueUploadTarget,
} from "@codant/api/session-queue-protocol";
import type { BridgeClient } from "../src/bridge-client.js";
import { PanelDraftController } from "../src/panel-draft-controller.js";
import { PanelScene } from "../src/panel-scene.js";

type Proof = ReturnType<typeof sessionQueueUploadRecoveryParamsSchema.parse>;
// Both queue and upload recovery are RAM substitutes; these cases do not run a daemon or file IO.
async function fixture(
  failureKind: "not_sent" | "rejected" = "not_sent",
  uploadState: "opened" | "unknown" = "opened",
) {
  const originalBody = { text: "原编辑内容", permissionCeiling: "plan" as const };
  const input = {
    sessionId: "session",
    inputId: "00000000-0000-4000-8000-000000000001",
    revision: 1,
    mode: "queue",
    delivery: "queued",
    adoption: "none",
    permissionCeiling: "plan",
  } as unknown as QueuedInputSnapshot;
  let proof: Proof | undefined;
  let recoverImpl: (value: Proof) => Promise<unknown> = async (value) => ({
    ...value,
    version: 1,
    status: "sealed",
  });
  const pair = {
    body: {
      read: vi.fn(async () => originalBody),
      send: vi.fn(async (rawTarget: QueueUploadTarget, rawBody: QueuedInputBody) => {
        const target = queueUploadTargetSchema.parse(rawTarget);
        if (target.kind !== "edit") throw new Error("Unexpected test target");
        const bytes = Buffer.from(JSON.stringify(queuedInputBodySchema.parse(rawBody)), "utf8");
        proof = sessionQueueUploadRecoveryParamsSchema.parse({
          instanceId: "instance-a",
          target,
          bytes: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
        const identity = {
          sessionId: target.sessionId,
          inputId: target.inputId,
          operationId: target.operationId,
          submissionId: target.submissionId,
          transferId: target.operationId,
        };
        const upload =
          uploadState === "opened"
            ? {
                ...identity,
                state: "opened" as const,
                offset: 0,
                bytes: proof.bytes,
                sha256: proof.sha256,
              }
            : { ...identity, state: "unknown" as const };
        throw new SessionQueueClientError(
          failureKind,
          {
            sessionId: target.sessionId,
            inputId: target.inputId,
            operationId: target.operationId,
          },
          new Error("RAM upload failure"),
          upload,
        );
      }),
    },
    client: {
      claim: vi.fn(async () => undefined),
      recoverUpload: vi.fn((value: Proof) => recoverImpl(value)),
      get: vi.fn(),
      uploadClose: vi.fn(),
    },
  };
  const client = {
    connected: true,
    generation: 1,
    dataDirectory: "root-a",
    negotiated: { instanceId: "instance-a", capabilities: [] },
    inputQueue: pair,
  };
  const scene = new PanelScene(() => undefined);
  const drafts = new PanelDraftController(scene);
  scene.bind(client as unknown as BridgeClient);
  scene.selected("session", false, "plan");
  drafts.selected();
  const initial = scene.snapshot.draft;
  await drafts.composeQueue(input, 1, true, initial.submissionId, initial.revision);
  const editing = scene.snapshot.draft;
  await drafts.editQueue({
    command: "queue.editSave",
    submissionId: editing.submissionId,
    revision: editing.revision,
  });
  return {
    scene,
    drafts,
    pair,
    client,
    proof: () => {
      if (proof === undefined) throw new Error("Missing RAM proof");
      return proof;
    },
    recover: () => {
      const draft = scene.snapshot.draft;
      return drafts.editQueue({
        command: "queue.editRelease",
        submissionId: draft.submissionId,
        revision: draft.revision,
      });
    },
    setRecovery: (next: typeof recoverImpl) => {
      recoverImpl = next;
    },
  };
}

it.each(["opened", "unknown"] as const)(
  "freezes canonical bytes and seals a matching %s upload",
  async (uploadState) => {
    const { scene, drafts, pair, proof, recover } = await fixture("not_sent", uploadState);
    const before = scene.snapshot.draft;
    expect(before.editing?.phase).toBe("close_unknown");
    await expect(
      drafts.editQueue({
        command: "queue.editCancel",
        submissionId: before.submissionId,
        revision: before.revision,
      }),
    ).rejects.toThrow();
    await recover();
    expect(pair.client.recoverUpload).toHaveBeenCalledWith(proof());
    expect(pair.client.uploadClose).not.toHaveBeenCalled();
    expect(pair.body.send).toHaveBeenCalledTimes(1);
    expect(scene.snapshot.draft.editing?.phase).toBe("editing");
    expect(scene.snapshot.draft.editing?.operationId).toBeNull();
    expect(scene.snapshot.notice).toContain("不会自动重发");
    await drafts.stop();
  },
);

it("accepts a fully matching recorded receipt without resending the edit", async () => {
  const { scene, drafts, pair, recover, setRecovery } = await fixture();
  setRecovery(async (value) => {
    if (value.target.kind !== "edit") throw new Error("Expected edit");
    const input = {
      sessionId: value.target.sessionId,
      inputId: value.target.inputId,
      submissionId: value.target.submissionId,
      revision: value.target.expectedRevision + 1,
      mode: "queue",
      source: "ide",
      delivery: "queued",
      taskOutcome: "none",
      physicalState: "none",
      adoption: "none",
      permissionCeiling: "plan",
      contentSha256: value.sha256,
      contentBytes: value.bytes,
      textBytes: 1,
      imageCount: 0,
      fileCount: 0,
      preview: "原编辑内容",
      createdAt: 1,
      updatedAt: 1,
    };
    return {
      ...value,
      version: 1,
      status: "recorded",
      receipt: { operationId: value.target.operationId, queueVersion: 1, input },
    };
  });
  await recover();
  expect(scene.snapshot.draft.editing).toBeUndefined();
  expect(scene.snapshot.notice).toContain("原编辑已记录");
  expect(pair.body.send).toHaveBeenCalledTimes(1);
  expect(pair.client.uploadClose).not.toHaveBeenCalled();
  await drafts.stop();
});

it("keeps the original operation unknown on a mismatched recovery receipt", async () => {
  const { scene, drafts, pair, proof, recover, setRecovery } = await fixture();
  const before = scene.snapshot.draft;
  setRecovery(async (value) => ({
    ...value,
    version: 1,
    status: "sealed",
    sha256: "0".repeat(64),
  }));
  await recover();
  expect(scene.snapshot.draft.editing?.phase).toBe("close_unknown");
  const original = proof();
  if (original.target.kind !== "edit") throw new Error("Expected original edit");
  expect(scene.snapshot.draft.editing?.operationId).toBe(original.target.operationId);
  expect(scene.snapshot.draft.text).toBe(before.text);
  expect(pair.body.send).toHaveBeenCalledTimes(1);
  expect(pair.client.uploadClose).not.toHaveBeenCalled();
  await drafts.stop();
});

it("allows explicit recovery for a rejected commit with the same opened upload", async () => {
  const { scene, drafts, pair, proof, recover } = await fixture("rejected");
  expect(scene.snapshot.draft.editing?.phase).toBe("close_unknown");
  await recover();
  expect(pair.client.recoverUpload).toHaveBeenCalledWith(proof());
  expect(pair.client.uploadClose).not.toHaveBeenCalled();
  expect(scene.snapshot.draft.editing?.operationId).toBeNull();
  await drafts.stop();
});

it.each(["permission", "mode", "target"] as const)(
  "rejects a recorded receipt whose original %s differs",
  async (mismatch) => {
    const { scene, drafts, pair, recover, setRecovery } = await fixture();
    setRecovery(async (value) => {
      if (value.target.kind !== "edit") throw new Error("Expected edit");
      const input = {
        sessionId: value.target.sessionId,
        inputId: value.target.inputId,
        submissionId: value.target.submissionId,
        revision: value.target.expectedRevision + 1,
        mode: mismatch === "mode" ? "steer" : "queue",
        ...(mismatch === "target"
          ? { target: { sessionId: "session", taskId: "other", agentId: "agent", generation: 1 } }
          : {}),
        source: "ide",
        delivery: "queued",
        taskOutcome: "none",
        physicalState: "none",
        adoption: "none",
        permissionCeiling: mismatch === "permission" ? "full" : "plan",
        contentSha256: value.sha256,
        contentBytes: value.bytes,
        textBytes: 1,
        imageCount: 0,
        fileCount: 0,
        preview: "原编辑内容",
        createdAt: 1,
        updatedAt: 1,
      };
      return {
        ...value,
        version: 1,
        status: "recorded",
        receipt: { operationId: value.target.operationId, queueVersion: 1, input },
      };
    });
    await recover();
    expect(scene.snapshot.draft.editing?.phase).toBe("close_unknown");
    expect(scene.snapshot.draft.editing?.operationId).not.toBeNull();
    expect(scene.snapshot.draft.error).toContain("关闭 VS Code 可能丢失");
    expect(pair.client.uploadClose).not.toHaveBeenCalled();
    await drafts.stop();
  },
);

it("retains a proven unsent original draft when claim completes after an instance change", async () => {
  const { scene, drafts, pair, recover } = await fixture();
  await recover();
  let finishClaim: (() => void) | undefined;
  pair.client.claim.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishClaim = resolve;
      }),
  );
  const original = scene.snapshot.draft;
  const pending = drafts.editQueue({
    command: "queue.editSave",
    submissionId: original.submissionId,
    revision: original.revision,
  });
  await vi.waitFor(() => expect(pair.client.claim).toHaveBeenCalledTimes(3));
  const replacement = {
    connected: true,
    generation: 1,
    dataDirectory: "root-a",
    negotiated: { instanceId: "instance-b", capabilities: [] },
    inputQueue: undefined,
  };
  drafts.remember();
  scene.bind(replacement as unknown as BridgeClient);
  scene.selected("session", false, "plan", false, true);
  drafts.selected();
  if (finishClaim === undefined) throw new Error("Missing claim completion");
  finishClaim();
  await pending;
  expect(scene.snapshot.draft.editing?.phase).toBe("editing");
  expect(scene.snapshot.draft.editing?.operationId).toBeNull();
  expect(scene.snapshot.draft.error).toContain("确认未发送");
  expect(pair.body.send).toHaveBeenCalledTimes(1);
  await drafts.stop();
});

it("does not unlock a sealed reply that arrives after the instance changed", async () => {
  const { scene, drafts, pair, proof, recover, setRecovery } = await fixture();
  let resolve: ((result: unknown) => void) | undefined;
  setRecovery(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const running = recover();
  await vi.waitFor(() => expect(pair.client.recoverUpload).toHaveBeenCalledOnce());
  const replacement = {
    connected: true,
    generation: 1,
    dataDirectory: "root-a",
    negotiated: { instanceId: "instance-b", capabilities: [] },
    inputQueue: undefined,
  };
  drafts.remember();
  scene.bind(replacement as unknown as BridgeClient);
  scene.selected("session", false, "plan", false, true);
  drafts.selected();
  if (resolve === undefined) throw new Error("Missing recovery completion");
  resolve({ ...proof(), version: 1, status: "sealed" });
  await running;
  expect(scene.snapshot.draft.editing?.phase).toBe("close_unknown");
  expect(scene.snapshot.draft.editing?.operationId).not.toBeNull();
  expect(pair.body.send).toHaveBeenCalledTimes(1);
  await drafts.stop();
});
