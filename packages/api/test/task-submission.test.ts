import { readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BusError } from "@codant/core/bus";
import { ConfigError, ModelFailure } from "@codant/core/model";

import "./fixtures/offline.js";
import { acceptConnection } from "../src/connection.js";
import type { ScoutRuntimeLike, TaskExecutor } from "../src/connection.js";
import { MAX_FRAME_BYTES } from "../src/framing.js";
import { taskListResponseSchema } from "../src/protocol.js";
import { createTestSwarm } from "./fixtures/swarm.mjs";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const receipt = { taskId: "accepted-task", rootTaskId: "accepted-root" };
const sockets: Duplex[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await flush();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(submit?: TaskExecutor["submit"], withScout = true) {
  const frames: { id?: string; result?: unknown; error?: { code: number; message: string } }[] = [];
  let heldWrite: (() => void) | undefined;
  let hold = false;
  const socket = new Duplex({
    allowHalfOpen: true,
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      frames.push(JSON.parse(chunk.toString("utf8")));
      if (hold) heldWrite = callback;
      else callback();
    },
  });
  sockets.push(socket);
  const scout: ScoutRuntimeLike = {
    sessions: {
      start: async () => ({ id: "session" }),
      send: async () => "offline",
      refresh: () => true,
      exit: async () => undefined,
      resume: async () => ({ id: "session", history: [] }),
      listSaved: async () => [],
      compact: async () => ({ compacted: false }),
    },
    runHunt: vi.fn(),
    memory: undefined,
  };
  const fixture = createTestSwarm();
  const base = { bus: fixture.bus, modelClient: fixture.modelClient, runtime: fixture.runtime };
  const busSubmit = vi.spyOn(base.bus, "submit");
  const cancel = vi.spyOn(base.bus, "cancel");
  const swarm = {
    ...base,
    ...(submit !== undefined ? { taskExecutor: { submit } } : {}),
    ...(withScout ? { scoutRuntime: scout } : {}),
  };
  acceptConnection(socket as Socket, "daemon", swarm);
  const request = (method: string, params: unknown = {}, id = "rpc") => {
    socket.push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
  };
  request("daemon/initialize", { protocolVersion: "0.1" }, "init");
  return {
    socket,
    frames,
    request,
    bus: base.bus,
    busSubmit,
    cancel,
    scout,
    hold: () => {
      hold = true;
    },
    release: () => {
      hold = false;
      heldWrite?.();
    },
  };
}

describe("task list response budget", () => {
  it("pages complete UTF-8 task cards without skipping or duplicating any card", async () => {
    const conn = setup();
    const evidence = "甲".repeat(8_000);
    for (let index = 0; index < 5; index++) {
      const task = conn.bus.submit({ title: `Task ${index}` });
      conn.bus.appendEvidence(task.id, evidence);
    }
    const original = conn.bus.taskList().data;
    const originalSeq = conn.bus.lastSeq();
    expect(Buffer.byteLength(JSON.stringify(original), "utf8")).toBeGreaterThan(MAX_FRAME_BYTES);
    const returned: typeof original = [];
    let cursor: string | undefined;
    for (const size of [2, 2, 1]) {
      const id = `list-"${returned.length}-页`;
      conn.request("task/list", { limit: returned.length === 2 ? 2 : 5, cursor }, id);
      await flush();
      const frame = conn.frames.find((value) => value.id === id);
      expect(frame).toBeDefined();
      expect(Buffer.byteLength(JSON.stringify(frame) + "\n", "utf8")).toBeLessThanOrEqual(
        MAX_FRAME_BYTES,
      );
      const page = taskListResponseSchema.parse(frame?.result);
      expect(page.data).toHaveLength(size);
      returned.push(...page.data);
      cursor = page.nextCursor;
      expect(cursor).toBe(returned.length < original.length ? returned.at(-1)?.id : undefined);
    }
    expect(returned).toEqual(original);
    expect(conn.bus.lastSeq()).toBe(originalSeq);
    expect(conn.socket.destroyed).toBe(false);
  });

  it("answers an oversized single task card and keeps the connection usable", async () => {
    const conn = setup();
    const task = conn.bus.submit({ title: "题".repeat(16_000) });
    conn.bus.appendEvidence(task.id, "甲".repeat(8_000));
    const original = conn.bus.taskList().data;
    expect(Buffer.byteLength(JSON.stringify(original), "utf8")).toBeGreaterThan(MAX_FRAME_BYTES);
    conn.request("task/list", { limit: 1 }, "oversized");
    await flush();
    expect(conn.frames).toContainEqual({
      jsonrpc: "2.0",
      id: "oversized",
      error: {
        code: -32603,
        message: expect.stringContaining("codant task history"),
      },
    });
    conn.request("daemon/ping", {}, "ping");
    await flush();
    expect(conn.frames).toContainEqual({
      jsonrpc: "2.0",
      id: "ping",
      result: { instanceId: "daemon" },
    });
    expect(conn.bus.taskList().data).toEqual(original);
  });
});

describe("task submission refusal and asynchronous receipt (DDD04 C1a)", () => {
  it.each([
    {},
    { title: "", real: true },
    { title: "task", real: "true" },
    { title: "task", real: true, unknown: true },
    { title: "task" },
    { title: "task", real: false },
    { title: "task", mockScenario: "simple" },
    { title: "task", real: true, mockScenario: "simple" },
    { title: "task", real: true, mockScenario: "nonsense" },
  ])("rejects invalid or retired simulated requests without mutation: %j", async (params) => {
    const submit = vi.fn(async () => receipt);
    const conn = setup(submit);
    conn.request("task/submit", params);
    await flush();
    expect(conn.frames.at(-1)).toMatchObject({ error: { code: -32602 } });
    expect(submit).not.toHaveBeenCalled();
    expect(conn.busSubmit).not.toHaveBeenCalled();
    expect(conn.scout.runHunt).not.toHaveBeenCalled();
    expect(conn.bus.taskList().data).toEqual([]);
    expect(conn.bus.lastSeq()).toBe(0);
  });

  it.each([false, true])("refuses a missing executor even with scout=%s", async (withScout) => {
    const conn = setup(undefined, withScout);
    conn.request("task/submit", { title: "", real: true }, "invalid");
    conn.request("task/submit", { title: "task", real: true });
    await flush();
    expect(conn.frames).toContainEqual(
      expect.objectContaining({ id: "invalid", error: expect.objectContaining({ code: -32602 }) }),
    );
    expect(conn.frames.at(-1)).toMatchObject({ error: { code: -32012 } });
    expect(conn.frames.at(-1)?.error?.message).toMatch(
      /unavailable.*durab.*fenc.*verif.*dispatch.*approval.*lifecycle/i,
    );
    expect(conn.busSubmit).not.toHaveBeenCalled();
    expect(conn.scout.runHunt).not.toHaveBeenCalled();
    expect(conn.bus.taskList().data).toEqual([]);
    expect(conn.bus.lastSeq()).toBe(0);
  });

  it.each([{ title: " task " }, { title: " task ", acceptance: "", cwd: "literal/fixture" }])(
    "forwards exact input and keeps parsing while a receipt is pending: %j",
    async (input) => {
      const accepted = Promise.withResolvers<typeof receipt>();
      const submit = vi.fn(() => accepted.promise);
      const conn = setup(submit);
      conn.socket.push(
        Buffer.from(
          [
            { jsonrpc: "2.0", id: "task", method: "task/submit", params: { ...input, real: true } },
            { jsonrpc: "2.0", id: "ping", method: "daemon/ping", params: {} },
            { jsonrpc: "2.0", id: "list", method: "task/list", params: {} },
          ]
            .map((frame) => JSON.stringify(frame))
            .join("\n") + "\n",
        ),
      );
      await flush();
      expect(submit).toHaveBeenCalledExactlyOnceWith(input);
      expect(conn.frames.some((frame) => frame.id === "task")).toBe(false);
      expect(conn.frames).toContainEqual({
        jsonrpc: "2.0",
        id: "ping",
        result: { instanceId: "daemon" },
      });
      expect(conn.frames).toContainEqual({ jsonrpc: "2.0", id: "list", result: { data: [] } });
      accepted.resolve(receipt);
      await flush();
      expect(conn.frames.at(-1)).toEqual({ jsonrpc: "2.0", id: "task", result: receipt });
      expect(conn.busSubmit).not.toHaveBeenCalled();
      expect(conn.scout.runHunt).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "drains a deferred submit at EOF, rejected=%s, including its write callback",
    async (rejected) => {
      const accepted = Promise.withResolvers<typeof receipt>();
      const submit = vi.fn(() => accepted.promise);
      const conn = setup(submit);
      await flush();
      conn.hold();
      conn.request("task/submit", { title: "task", real: true });
      conn.socket.push(null);
      await flush();
      expect(submit).toHaveBeenCalledOnce();
      expect(conn.socket.writableEnded).toBe(false);
      if (rejected) accepted.reject(new BusError("depositLimit", "offline limit"));
      else accepted.resolve(receipt);
      await flush();
      expect(conn.frames.at(-1)).toMatchObject(
        rejected ? { error: { code: -32011 } } : { result: receipt },
      );
      expect(conn.socket.writableEnded).toBe(false);
      conn.release();
      await flush();
      expect(conn.socket.writableFinished).toBe(true);
      expect(conn.cancel).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["deadline", false],
    ["deadline", true],
    ["disconnect", false],
    ["disconnect", true],
  ] as const)(
    "does not cancel pending submit after %s or write its late receipt, rejected=%s",
    async (kind, rejected) => {
      const accepted = Promise.withResolvers<typeof receipt>();
      let finished = false;
      const conn = setup(async () => {
        try {
          return await accepted.promise;
        } finally {
          finished = true;
        }
      });
      conn.request("task/submit", { title: "task", real: true });
      await flush();
      if (kind === "deadline") {
        conn.socket.push(null);
        await flush();
        await vi.advanceTimersByTimeAsync(30_000);
      } else conn.socket.destroy();
      await flush();
      expect(conn.socket.destroyed).toBe(true);
      const before = conn.frames.length;
      if (rejected) accepted.reject(new Error("offline late failure"));
      else accepted.resolve(receipt);
      await flush();
      expect(finished).toBe(true);
      expect(conn.frames).toHaveLength(before);
      expect(conn.cancel).not.toHaveBeenCalled();
    },
  );

  it.each([
    [new BusError("staleLease", "offline lease"), -32010],
    [new ConfigError("offline config"), -32022],
    [new ModelFailure("AUTH", "offline auth"), -32021],
    [new ModelFailure("TRANSPORT", "offline transport"), -32020],
    [new Error("offline internal"), -32603],
  ] as const)("contains synchronous and asynchronous executor errors: %s", async (error, code) => {
    for (const asynchronous of [false, true]) {
      const submit = vi.fn(() => {
        if (asynchronous) return Promise.reject(error);
        throw error;
      });
      const conn = setup(submit);
      conn.request("task/submit", { title: "task", real: true });
      await flush();
      expect(submit).toHaveBeenCalledOnce();
      expect(conn.frames.at(-1)).toMatchObject({ id: "rpc", error: { code } });
      expect(conn.busSubmit).not.toHaveBeenCalled();
      expect(conn.scout.runHunt).not.toHaveBeenCalled();
      expect(conn.bus.taskList().data).toEqual([]);
      expect(conn.bus.lastSeq()).toBe(0);
    }
  });

  it("statically retires default mock assembly while preserving sweep unref and cleanup", async () => {
    const source = await readFile(new URL("../src/daemon.ts", import.meta.url), "utf8");
    const assembly = await readFile(new URL("../src/default-swarm.ts", import.meta.url), "utf8");
    const owner = await readFile(new URL("../src/default-swarm-owner.ts", import.meta.url), "utf8");
    const closeStart = owner.indexOf("  close(): Promise<void> {");
    expect(closeStart).toBeGreaterThanOrEqual(0);
    const close = owner.slice(closeStart);
    expect(source + assembly).not.toMatch(/MockRuntime|runtime\.tick/);
    expect(assembly).toMatch(/taskExecutor:\s*new ScoutTaskExecutor\(/);
    expect(assembly).toMatch(
      /const timer = setInterval\([\s\S]*?bus\.sweep\(\)[\s\S]*?100\);\s*owner\.timer = timer;\s*timer\.unref\(\)/,
    );
    expect(assembly).toMatch(/close:\s*\(\)\s*=>\s*owner\.close\(\)/);
    expect(close.match(/clearInterval\(this\.timer\)/g)).toHaveLength(1);
    expect(close.match(/clearInterval\(this\.sweepTimer\)/g)).toHaveLength(1);
  });
});
