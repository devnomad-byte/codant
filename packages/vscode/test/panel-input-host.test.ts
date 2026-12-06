import { expect, it, vi } from "vitest";
import { createSessionQueueBodyClient } from "@codant/api/session-queue-body-client";
import {
  createSessionQueueClient,
  SessionQueueClientError,
} from "@codant/api/session-queue-client";
import {
  INPUT_QUEUE_REJECTED_CODE,
  INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE,
  queuedInputSnapshotSchema,
} from "@codant/api/session-queue-protocol";
import type { BridgeClient, BridgeInputQueue } from "../src/bridge-client.js";
import { BridgeCallError } from "../src/bridge-rpc-owner.js";
import { PanelHostController } from "../src/panel-host-controller.js";
import type { PanelHostPorts } from "../src/panel-host-controller.js";

function fixture(inputQueue?: BridgeInputQueue) {
  const retire = vi.fn();
  const transport = {
    current: () => true,
    sameOwner: () => true,
    call: vi.fn(),
    listen: () => () => undefined,
    retire,
  };
  const client = {
    connected: true,
    generation: 1,
    dataDirectory: "D:\\fixture-data",
    negotiated: { instanceId: "instance", capabilities: [], supportsAttachment: true },
    inputQueue,
    captureInputViewOwner: () => transport,
    call: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  const ports: PanelHostPorts = {
    trusted: () => true,
    recordPath: () => undefined,
    chooseRecord: async () => undefined,
    saveRecord: async () => undefined,
    chooseWorkspace: async () => undefined,
    chooseImage: async () => undefined,
    chooseFile: async () => undefined,
    openDiffFile: async () => undefined,
    notifyApproval: async () => undefined,
    publish: () => undefined,
  };
  const host = new PanelHostController(ports);
  host.scene.bind(client as unknown as BridgeClient);
  host.scene.selected("A", false, "plan");
  vi.spyOn(host.reads, "catalogEntry").mockReturnValue(true);
  vi.spyOn(host.reads, "drainHistory").mockResolvedValue(undefined);
  vi.spyOn(host.inspect, "drainDiff").mockResolvedValue(undefined);
  vi.spyOn(host.queue, "close").mockResolvedValue(undefined);
  vi.spyOn(host.queue, "open").mockResolvedValue(undefined);
  vi.spyOn(host.queueActions, "publish").mockImplementation(() => undefined);
  vi.spyOn(host.drafts, "remember").mockImplementation(() => undefined);
  vi.spyOn(host.drafts, "selected").mockImplementation(() => undefined);
  vi.spyOn(host.drafts, "stop").mockResolvedValue(undefined);
  const open = vi.spyOn(host.inputViews, "open").mockImplementation(() => undefined);
  const close = vi.spyOn(host.inputViews, "close").mockResolvedValue(undefined);
  return { host, client, retire, open, close, ports };
}

it("keeps the original observation when workspace selection is cancelled", async () => {
  const { host, close, client } = fixture();
  await host.session("new");
  expect(close).not.toHaveBeenCalled();
  expect(client.call).not.toHaveBeenCalled();
  await host.close();
});

it("restores only a confirmed original binding after an attach is not sent", async () => {
  const { host, client, open, retire } = fixture();
  client.call.mockResolvedValueOnce({ sessionId: "A", status: "idle", mode: "plan" });
  await host.session("attach", "A");
  expect(open).toHaveBeenCalledTimes(1);
  client.call.mockRejectedValueOnce(new BridgeCallError("not_sent", new Error("not sent")));
  await expect(host.session("attach", "B")).rejects.toBeInstanceOf(BridgeCallError);
  expect(open).toHaveBeenCalledTimes(2);
  expect(retire).not.toHaveBeenCalled();
  await host.close();
});

it("does not mistake a retained scene ID for a binding on a new connection", async () => {
  const { host, client, open, retire } = fixture();
  client.call.mockRejectedValueOnce(new BridgeCallError("not_sent", new Error("not sent")));
  await expect(host.session("attach", "B")).rejects.toBeInstanceOf(BridgeCallError);
  expect(open).not.toHaveBeenCalled();
  expect(retire).toHaveBeenCalledOnce();
  await host.close();
});

it("retires the old connection when start succeeded but the new attach was not sent", async () => {
  const { host, client, open, retire, ports } = fixture();
  host.scene.workspace("D:\\same", "same");
  host.scene.selected("A", false, "plan");
  client.call.mockResolvedValueOnce({ sessionId: "A", status: "idle", mode: "plan" });
  await host.session("attach", "A");
  vi.spyOn(ports, "chooseWorkspace").mockResolvedValueOnce({ path: "D:\\same", label: "same" });
  client.call.mockResolvedValueOnce({ sessionId: "B" });
  client.call.mockRejectedValueOnce(new BridgeCallError("not_sent", new Error("not sent")));
  await expect(host.session("new")).rejects.toBeInstanceOf(BridgeCallError);
  expect(open).toHaveBeenCalledTimes(1);
  expect(retire).toHaveBeenCalledOnce();
  expect(host.scene.snapshot.sessionResult?.result.sessionId).toBe("B");
  await host.close();
});

it("still closes the captured bridge when another original read fails to close", async () => {
  const { host, client, retire, close } = fixture();
  vi.mocked(host.reads.drainHistory).mockRejectedValueOnce(new Error("history close failed"));
  await expect(host.close()).rejects.toThrow("面板资源关闭未确认");
  expect(close).toHaveBeenCalledOnce();
  expect(client.close).toHaveBeenCalledOnce();
  expect(retire).toHaveBeenCalledOnce();
});

it("explains an unconfirmed predecessor only for the original rejected resume", async () => {
  const input = queuedInputSnapshotSchema.parse({
    sessionId: "A",
    inputId: "00000000-0000-4000-8000-000000000001",
    submissionId: "00000000-0000-4000-8000-000000000002",
    revision: 1,
    mode: "queue",
    source: "ide",
    delivery: "paused",
    taskOutcome: "none",
    physicalState: "none",
    adoption: "none",
    permissionCeiling: "plan",
    contentSha256: "0".repeat(64),
    contentBytes: 1,
    textBytes: 1,
    imageCount: 0,
    fileCount: 0,
    preview: "paused",
    createdAt: 1,
    updatedAt: 1,
  });
  const selection = { inputId: input.inputId, revision: input.revision, queueVersion: 6 };
  const otherOperation = "00000000-0000-4000-8000-000000000003";
  const wrongStage = new SessionQueueClientError(
    "rejected",
    { sessionId: input.sessionId, inputId: input.inputId, operationId: otherOperation },
    new Error("Fixture non-mutation failure"),
    undefined,
    true,
  );
  let outcome: "rejected" | "recorded" | "different-operation" = "rejected";
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (outcome === "recorded")
      return { operationId: params.operationId, queueVersion: 7, input: { ...input, revision: 2 } };
    throw new BridgeCallError("rejected", {
      code: INPUT_QUEUE_REJECTED_CODE,
      message: INPUT_QUEUE_UNCONFIRMED_ORDER_MESSAGE,
      data: {
        version: 1,
        outcome: "not_recorded",
        reason: "conflict",
        method,
        sessionId: params.sessionId,
        inputId: params.inputId,
        operationId: outcome === "rejected" ? params.operationId : otherOperation,
      },
    });
  });
  const queueClient = createSessionQueueClient({
    supportsInputQueue: true,
    interactive: true,
    isCurrent: () => true,
    call,
    getRpcError(error) {
      return error instanceof BridgeCallError && error.kind === "rejected"
        ? (error.cause as { code: number; message: string; data: unknown })
        : undefined;
    },
  });
  const pair = { client: queueClient, body: createSessionQueueBodyClient(queueClient) };
  const { host, client } = fixture(pair);
  vi.mocked(host.queueActions.publish).mockRestore();
  const claim = vi.spyOn(host.queue, "claim").mockResolvedValue(pair);
  const refresh = vi.spyOn(host.queue, "refresh").mockResolvedValue(undefined);
  const run = async (action: "resume" | "move" | "requeue") => {
    const { version, viewId, sceneRevision, sessionId } = host.scene.snapshot;
    await host.receive({
      version,
      command: "queue.manage",
      viewId,
      sceneRevision,
      sessionId,
      ...selection,
      action,
      beforeInputId: null,
    });
    const latest = host.scene.snapshot.queueActions.at(-1);
    expect(latest?.action).toBe(action);
    return latest;
  };
  const originalNotice = "相关队列项的执行结果未确认，原状态已保留。";
  try {
    client.call.mockResolvedValueOnce({ sessionId: "A", status: "idle", mode: "plan" });
    await host.session("attach", "A");
    const show = (mode: "queue" | "interrupt-send") =>
      host.scene.patch({
        inputQueue: {
          phase: "available",
          error: null,
          more: false,
          value: { items: [{ ...input, mode }], queueVersion: 6, activity: null, controlled: true },
        },
      });
    show("queue");
    claim.mockRejectedValueOnce(wrongStage);
    expect(await run("resume")).toMatchObject({ phase: "not_sent", error: originalNotice });
    expect(call).not.toHaveBeenCalled();
    expect(await run("resume")).toMatchObject({
      phase: "not_sent",
      error: "本次未恢复。请查看前面结果未确认的输入。",
    });
    expect(call).toHaveBeenLastCalledWith(
      "session/inputResume",
      expect.objectContaining({ action: "resume", expectedQueueVersion: 6, expectedRevision: 1 }),
      30_000,
    );
    expect(await run("move")).toMatchObject({ phase: "not_sent", error: originalNotice });
    show("interrupt-send");
    expect(await run("requeue")).toMatchObject({ phase: "not_sent", error: originalNotice });
    show("queue");
    outcome = "recorded";
    refresh.mockRejectedValueOnce(wrongStage);
    expect(await run("resume")).toMatchObject({ phase: "recorded", error: null });
    expect(host.failureCause).toBe(wrongStage);
    outcome = "different-operation";
    expect(await run("resume")).toMatchObject({
      phase: "unknown",
      error: "原操作结果未知，仅按原操作ID查回。",
    });
    expect(call).toHaveBeenCalledTimes(5);
  } finally {
    await host.close();
  }
});
