import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { ApprovalRequest } from "@codant/core/ant";
import type * as Memory from "@codant/core/memory";
import type * as Model from "@codant/core/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runBridge } from "../src/bridge.js";
import { startDaemon } from "../src/daemon.js";

// Exercise the real daemon's notifier registration, but no real storage,
// configuration discovery, MCP connection, model call or tool execution.
const wire = vi.hoisted(() => ({
  notify: undefined as ((request: ApprovalRequest) => void) | undefined,
  pending: new Map<string, (decision: string) => void>(),
  forbidden: vi.fn(() => {
    throw new Error("Offline approval fixture forbids external execution");
  }),
}));
vi.mock("@codant/core/memory", async (original) => ({
  ...(await original<typeof Memory>()),
  MemoryStore: class {
    root = "unused-memory-root";
    restoreSettings() {}
  },
  CompactionAudit: { open: () => ({ count: () => 0 }) },
  JobQueue: { open: () => ({ enqueue() {}, claim: () => null }) },
}));
vi.mock("@codant/core/model", async (original) => ({
  ...(await original<typeof Model>()),
  loadUserConfig: vi.fn(async () => undefined),
  discoverIntoConfig: vi.fn(async () => undefined),
  ModelClient: class {
    list = wire.forbidden;
    bind = wire.forbidden;
  },
}));
vi.mock("@codant/core/mcp", () => ({
  McpManager: class {
    connect = wire.forbidden;
    close() {}
    status() {
      return [];
    }
  },
}));
vi.mock("../src/scout.js", () => ({
  ScoutRuntime: class {
    sessions = {
      start: async () => ({ id: "session" }),
      sweepExpired: async () => 0,
      setMcpManager() {},
      send: async (_sessionId: string, approvalId: string) =>
        new Promise<string>((resolve) => {
          wire.pending.set(approvalId, resolve);
          wire.notify?.({
            approvalId,
            tool: "offline_mock",
            path: "fixture-only",
            preview: "No tool is executed",
          });
        }),
    };
    setApprovalNotifier(notify: (request: ApprovalRequest) => void) {
      wire.notify = notify;
    }
    resolveApproval(approvalId: string, decision: string) {
      const resolve = wire.pending.get(approvalId);
      if (resolve === undefined) return false;
      wire.pending.delete(approvalId);
      resolve(decision);
      return true;
    }
    delegateBridge() {
      return undefined;
    }
    async sweepMemories() {}
  },
}));

interface Frame {
  id?: string;
  method?: string;
  result?: { reply?: string; ok?: boolean };
}
let root: string;
const cleanup: (() => Promise<unknown>)[] = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "codant-approval-transport-"));
  wire.pending.clear();
  wire.notify = undefined;
  wire.forbidden.mockClear();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(async () => {
  for (const resolve of wire.pending.values()) resolve("abort");
  wire.pending.clear();
  for (const close of cleanup.splice(0).reverse()) await close();
  await rm(root, { recursive: true, force: true });
  expect(wire.forbidden).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

async function proxy() {
  const input = new PassThrough();
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  const result = runBridge({ stdin: input, stdout: output, dataDirectory: root });
  cleanup.push(async () => {
    input.destroy();
    await result;
    output.destroy();
  });
  const frames = (): Frame[] =>
    Buffer.concat(chunks)
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Frame);
  const request = (id: string, method: string, params: unknown) =>
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  request("init", "daemon/initialize", { protocolVersion: "0.1" });
  await expect
    .poll(() => frames().some((frame) => frame.id === "init"), { timeout: 4000 })
    .toBe(true);
  return { input, result, frames, request };
}

describe("shared stdio approval outlet (DDD03 WIKI046)", () => {
  it.each(["approved", "denied"])(
    "delivers a notification and explicit %s decision through the shared daemon",
    async (decision) => {
      const daemon = await startDaemon({ dataDirectory: root });
      cleanup.push(() => daemon.close());
      const client = await proxy();
      client.request("send", "session/send", { sessionId: "session", text: "approval" });
      await expect
        .poll(() => client.frames().some((frame) => frame.method === "approval/request"))
        .toBe(true);
      client.request("decision", "approval/respond", { approvalId: "approval", decision });
      await expect
        .poll(() => client.frames().find((frame) => frame.id === "send")?.result?.reply)
        .toBe(decision);
      expect(client.frames().find((frame) => frame.id === "decision")?.result).toEqual({
        ok: true,
      });
      client.input.end();
      expect(await client.result).toBe(0);
    },
  );

  it("does not treat a disconnected proxy as an approval; another client can deny", async () => {
    const daemon = await startDaemon({ dataDirectory: root });
    cleanup.push(() => daemon.close());
    const first = await proxy();
    first.request("send", "session/send", { sessionId: "session", text: "pending" });
    await expect.poll(() => wire.pending.has("pending")).toBe(true);
    first.input.destroy();
    expect(await first.result).toBe(1);
    expect(wire.pending.has("pending")).toBe(true);
    const second = await proxy();
    second.request("decision", "approval/respond", { approvalId: "pending", decision: "denied" });
    await expect
      .poll(() => second.frames().find((frame) => frame.id === "decision")?.result?.ok)
      .toBe(true);
    expect(wire.pending.has("pending")).toBe(false);
    second.input.end();
    expect(await second.result).toBe(0);
  });
});
