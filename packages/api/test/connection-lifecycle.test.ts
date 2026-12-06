import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import type { MemoryStore } from "@codant/core/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "./fixtures/offline.js";
import { acceptConnection } from "../src/connection.js";
import type { ScoutRuntimeLike } from "../src/connection.js";
import { createTestSwarm } from "./fixtures/swarm.mjs";
import { SessionEventRouter } from "../src/session-events.js";
import { taskCancelResponseSchema } from "../src/protocol.js";
import type { SwarmDeps } from "../src/connection-types.js";
import { TaskQuery } from "../src/task-query.js";
import { TaskQuerySource } from "../src/task-query-source.js";
import { HuntArtifactInventory } from "../src/hunt-artifact-inventory.js";
import type { HuntInventoryPage, HuntManifestBytePage } from "../src/hunt-artifact-inventory.js";
import type { SessionFileSuggestionsResponse } from "../src/file-suggestion-protocol.js";
import type { SessionWorkspaceDiffResponse } from "../src/workspace-diff-protocol.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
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

function setup(
  send: ScoutRuntimeLike["sessions"]["send"] = async () => "reply",
  protocolVersion = "0.1",
  source: Pick<SwarmDeps, "taskQueries" | "sessionEvents" | "artifactInventory"> = {},
) {
  const frames: { id?: string; result?: unknown; error?: { code: number } }[] = [];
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
      send,
      refresh: () => true,
      exit: async () => undefined,
      resume: async () => ({ id: "session", history: [] }),
      listSaved: async () => [],
      compact: async () => ({ compacted: false }),
    },
    runHunt: vi.fn(),
    memory: undefined,
    settlePendingApprovals: vi.fn(),
  };
  const swarm = { ...createTestSwarm(), scoutRuntime: scout, ...source };
  acceptConnection(socket as Socket, "daemon", swarm);
  const request = (method: string, params: unknown = {}, id = "rpc") => {
    socket.push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
  };
  request("daemon/initialize", { protocolVersion }, "init");
  return {
    socket,
    scout,
    swarm,
    frames,
    request,
    hold: () => {
      hold = true;
    },
    release: () => {
      hold = false;
      heldWrite?.();
    },
  };
}

describe("RPC connection EOF drain (DDD03 WIKI045)", () => {
  it.each([true, false])(
    "projects accepted cancellation without internal convergence=%s",
    async (converged) => {
      const conn = setup();
      conn.scout.cancelHunt = async () => ({ ok: true, converged });
      conn.request("task/cancel", { taskId: "fixture-task" });
      await flush();
      expect(conn.frames.at(-1)).toEqual({ jsonrpc: "2.0", id: "rpc", result: { ok: true } });
      expect(taskCancelResponseSchema.safeParse(conn.frames.at(-1)?.result).success).toBe(true);
    },
  );

  it("reports cancellation that was not accepted as an existing RPC error", async () => {
    const conn = setup();
    conn.scout.cancelHunt = async () => ({ ok: false, converged: false });
    conn.request("task/cancel", { taskId: "fixture-task" });
    await flush();
    expect(conn.frames.at(-1)).toMatchObject({ id: "rpc", error: { code: -32000 } });
    expect(conn.frames.at(-1)?.result).toBeUndefined();
  });

  it("waits for an accepted asynchronous reply before ending the write side", async () => {
    const reply = Promise.withResolvers<string>();
    const conn = setup(() => reply.promise);
    conn.request("session/send", { sessionId: "session", text: "safe mock" });
    conn.socket.push(null);
    await flush();
    expect(conn.socket.writableEnded).toBe(false);
    reply.resolve("late reply");
    await flush();
    expect(conn.frames.at(-1)).toMatchObject({ id: "rpc", result: { reply: "late reply" } });
    expect(conn.socket.writableFinished).toBe(true);
    expect(conn.scout.settlePendingApprovals).not.toHaveBeenCalled();
  });

  it.each(["eof", "close", "deadline"] as const)(
    "preserves finite query ownership at %s",
    async (end) => {
      const unavailable = () => {
        throw new Error("Unrelated query source must not run");
      };
      const queries = new TaskQuery(
        new TaskQuerySource({ scheduler: unavailable, live: unavailable }),
      );
      vi.spyOn(queries, "planSupported", "get").mockReturnValue(true);
      const events = new SessionEventRouter();
      const bound = vi.spyOn(events, "bindTask");
      const unbound = vi.spyOn(events, "unbind");
      const conn = setup(undefined, "0.13", { taskQueries: queries, sessionEvents: events });
      const taskId = conn.swarm.bus.submit({ title: "fixture plan" }).id;
      const result = {
        status: "found",
        taskId,
        rootTaskId: taskId,
        source: "task-store-journal",
        version: 1,
        throughSeq: 1,
        fingerprint: "a".repeat(64),
        rawBytes: 0,
        state: "none",
      } as const;
      const read = Promise.withResolvers<Awaited<ReturnType<TaskQuery["plan"]>>>();
      let signal: AbortSignal | undefined;
      const plan = vi.spyOn(queries, "plan").mockImplementation((_input, _id, originalSignal) => {
        signal = originalSignal;
        return read.promise;
      });
      let held = false;
      try {
        conn.request("task/observe", { taskId }, "observing");
        conn.request("task/plan", { taskId }, "finite");
        await flush();
        expect(conn.frames.find(({ id }) => id === "init")?.result).toMatchObject({
          protocolVersion: "0.13",
        });
        expect(conn.frames.find(({ id }) => id === "observing")?.result).toMatchObject({
          taskId,
          status: "observing",
        });
        expect(plan).toHaveBeenCalledTimes(1);
        expect(signal).toBeDefined();
        const writer = bound.mock.calls[0]?.[1];
        expect(writer?.alive).toBe(true);

        if (end === "close") conn.socket.destroy();
        else conn.socket.push(null);
        await flush();
        expect(unbound).toHaveBeenCalledWith(writer);
        expect(writer?.alive).toBe(false);

        if (end === "eof") {
          expect(signal?.aborted).toBe(false);
          expect(conn.socket.writableEnded).toBe(false);
          conn.hold();
          held = true;
          read.resolve(result);
          await flush();
          expect(conn.frames.filter(({ id }) => id === "finite")).toEqual([
            { jsonrpc: "2.0", id: "finite", result },
          ]);
          expect(conn.socket.writableEnded).toBe(false);
          conn.release();
          held = false;
          await flush();
          expect(conn.socket.writableFinished).toBe(true);
        } else {
          if (end === "deadline") {
            await vi.advanceTimersByTimeAsync(29_999);
            expect(signal?.aborted).toBe(false);
            expect(conn.socket.destroyed).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            await flush();
          }
          expect(conn.socket.destroyed).toBe(true);
          expect(signal?.aborted).toBe(true);
          read.resolve(result);
          await flush();
          expect(conn.frames.filter(({ id }) => id === "finite")).toEqual([]);
        }
      } finally {
        if (held) conn.release();
        read.resolve(result);
        await flush();
      }
    },
  );

  it.each([
    ["artifactList", "eof"],
    ["artifactRead", "eof"],
    ["artifactRead", "close"],
  ] as const)("settles retained artifact %s at %s", async (method, ending) => {
    const unexpectedSource = () => {
      throw new Error("Artifact fixture must not access the original inventory or scheduler");
    };
    const inventory = new HuntArtifactInventory(
      new TaskQuerySource({ scheduler: unexpectedSource, live: unexpectedSource }),
      "unused-artifact-fixture",
      unexpectedSource,
    );
    const taskId = "3b8b9e1b-a94a-4e4c-b9b5-b85a2b0f5ada";
    const entryId = "a".repeat(64);
    const listing: HuntInventoryPage = {
      source: "retained-hunt-artifact-inventory",
      version: 1,
      namespaceSHA256: entryId,
      prefix: { source: "task-store-journal", version: 1, throughSeq: 1, fingerprint: entryId },
      data: [],
      complete: true,
    };
    const path = "fixture/manifest.jsonl";
    const original = Buffer.from('{"kind":"fixture"}\n');
    const stat = {
      dev: "1",
      ino: "1",
      mode: "1",
      uid: "1",
      nlink: "1",
      size: String(original.length),
      mtimeNs: "1",
      ctimeNs: "1",
    };
    const page: HuntManifestBytePage = {
      source: "original-retained-manifest-bytes",
      version: 1,
      entryId,
      path,
      manifest: {
        path,
        bytes: original.length,
        sha256: createHash("sha256").update(original).digest("hex"),
        version: stat,
      },
      chunks: [{ offset: 0, bytes: original.length, base64: original.toString("base64") }],
      complete: true,
    };
    const gate = Promise.withResolvers<undefined>();
    let originalSignal: AbortSignal | undefined;
    const list = vi.spyOn(inventory, "list").mockImplementation(async (_input, signal) => {
      originalSignal = signal;
      await gate.promise;
      return listing;
    });
    const read = vi.spyOn(inventory, "read").mockImplementation(async (_input, signal) => {
      originalSignal = signal;
      await gate.promise;
      return page;
    });
    const conn = setup(undefined, "0.12", { artifactInventory: inventory });
    const params = method === "artifactList" ? { taskId } : { entryId };
    let held = false;
    try {
      conn.request("task/" + method, params, "artifact");
      await flush();
      expect(conn.frames.find(({ id }) => id === "init")?.result).toMatchObject({
        protocolVersion: "0.12",
      });
      expect(originalSignal).toBeDefined();
      if (method === "artifactList") {
        expect(list).toHaveBeenCalledExactlyOnceWith({ taskId, limit: 1 }, originalSignal);
        expect(read).not.toHaveBeenCalled();
      } else {
        expect(read).toHaveBeenCalledExactlyOnceWith({ entryId }, originalSignal);
        expect(list).not.toHaveBeenCalled();
      }
      if (ending === "close") conn.socket.destroy();
      else conn.socket.push(null);
      await flush();

      if (ending === "close") {
        expect(originalSignal?.aborted).toBe(true);
        gate.resolve(undefined);
        await flush();
        expect(conn.frames.filter(({ id }) => id === "artifact")).toEqual([]);
      } else {
        expect(originalSignal?.aborted).toBe(false);
        expect(conn.socket.writableEnded).toBe(false);
        conn.hold();
        held = true;
        gate.resolve(undefined);
        await flush();
        expect(conn.frames.filter(({ id }) => id === "artifact")).toEqual([
          {
            jsonrpc: "2.0",
            id: "artifact",
            result:
              method === "artifactList"
                ? { ...listing, metadata: "bounded-inventory-projection" }
                : page,
          },
        ]);
        expect(conn.socket.writableEnded).toBe(false);
        conn.release();
        held = false;
        await flush();
        expect(conn.socket.writableFinished).toBe(true);
      }
    } finally {
      gate.resolve(undefined);
      if (held) conn.release();
      await flush();
    }
  });

  it.each([
    ["fileSuggestions", "eof"],
    ["workspaceDiff", "eof"],
    ["workspaceDiff", "close"],
  ] as const)("settles a workspace query %s at %s", async (method, ending) => {
    const sessionId = "session";
    const queryId = "3b8b9e1b-a94a-4e4c-b9b5-b85a2b0f5ada";
    const suggested: SessionFileSuggestionsResponse = {
      sessionId,
      queryId,
      revision: 1,
      items: [{ path: "fixture.txt", kind: "file" }],
      complete: true,
      reasons: [],
      visitedEntries: 1,
      accountedPathBytes: 11,
      scanMilliseconds: 1,
      excludedDirectoryNames: [],
      excludesHostDataRoots: true,
    };
    const counts = { records: 0, compared: 0, equal: 0, changed: 0, partial: 0 };
    const diff: SessionWorkspaceDiffResponse = {
      kind: "page",
      sessionId,
      queryId,
      version: "a94244dc-13e3-4110-b56a-002f23a09b41",
      capturedAt: 1,
      summary: {
        kind: "raw-bytes",
        complete: true,
        inventoryComplete: true,
        sourceVersionsConfirmed: true,
        head: { kind: "unborn" },
        reasons: [],
        counts: { paths: 0, ...counts },
        views: { staged: counts, worktree: counts, untracked: counts },
        provenance: {
          stageGraphSHA256: "a".repeat(64),
          sourceRecordCount: 0,
          sourceRecordSHA256: "b".repeat(64),
        },
      },
      chunks: [],
    };
    const gate = Promise.withResolvers<undefined>();
    let owner: Readonly<{ signal: AbortSignal }> | undefined;
    const readSuggestions = vi.fn<NonNullable<ScoutRuntimeLike["sessions"]["fileSuggestions"]>>(
      async (_session, _query, selected) => {
        owner = selected;
        await gate.promise;
        return suggested;
      },
    );
    const readDiff = vi.fn<NonNullable<ScoutRuntimeLike["sessions"]["workspaceDiff"]>>(
      async (_session, _query, selected) => {
        owner = selected;
        await gate.promise;
        return diff;
      },
    );
    const releaseFileSuggestions = vi.fn(async () => {});
    const releaseWorkspaceDiff = vi.fn(async () => {});
    const conn = setup(undefined, "0.13");
    Object.assign(conn.scout.sessions, {
      fileSuggestions: readSuggestions,
      releaseFileSuggestions,
      workspaceDiffSupported: true,
      workspaceDiff: readDiff,
      releaseWorkspaceDiff,
    });
    const suggestions = method === "fileSuggestions";
    const release = suggestions ? releaseFileSuggestions : releaseWorkspaceDiff;
    const read = suggestions ? readSuggestions : readDiff;
    try {
      conn.request("session/start", { cwd: "fixture-only" }, "select");
      await flush();
      expect(conn.frames.find(({ id }) => id === "select")?.result).toMatchObject({ sessionId });
      const query = suggestions ? { query: "fixture", revision: 1 } : { kind: "open" };
      conn.request("session/" + method, { sessionId, ...query }, "workspace-page");
      await flush();
      expect(owner).toBeDefined();
      expect(read).toHaveBeenCalledExactlyOnceWith(sessionId, query, owner);
      if (ending === "close") conn.socket.destroy();
      else conn.socket.push(null);
      await flush();

      expect(owner?.signal.aborted).toBe(ending === "close");
      if (ending === "eof") {
        expect(release).not.toHaveBeenCalled();
        expect(conn.socket.writableEnded).toBe(false);
      }
      gate.resolve(undefined);
      await flush();
      expect(conn.frames.filter(({ id }) => id === "workspace-page")).toEqual(
        ending === "close"
          ? []
          : [{ jsonrpc: "2.0", id: "workspace-page", result: suggestions ? suggested : diff }],
      );
      expect(conn.socket.closed).toBe(true);
      expect(release).toHaveBeenCalledExactlyOnceWith(sessionId, owner);
    } finally {
      gate.resolve(undefined);
      await flush();
    }
  });

  it("drains a failed asynchronous request as an existing JSON-RPC error", async () => {
    const reply = Promise.withResolvers<string>();
    const conn = setup(() => reply.promise);
    conn.request("session/send", { sessionId: "session", text: "safe mock" });
    conn.socket.push(null);
    reply.reject(new Error("offline failure"));
    await flush();
    expect(conn.frames.at(-1)).toMatchObject({ id: "rpc", error: { code: -32603 } });
    expect(conn.socket.writableFinished).toBe(true);
  });

  it("waits for the actual final write callback, not merely socket.write returning", async () => {
    const conn = setup();
    await flush();
    conn.hold();
    conn.request("daemon/ping");
    conn.socket.push(null);
    await flush();
    expect(conn.socket.writableEnded).toBe(false);
    conn.release();
    await flush();
    expect(conn.socket.writableFinished).toBe(true);
  });

  it("contains session exit rejection and still drains its error response", async () => {
    const conn = setup();
    conn.scout.sessions.exit = async () => {
      throw new Error("offline exit failure");
    };
    conn.request("session/exit", { sessionId: "session" });
    conn.socket.push(null);
    await flush();
    expect(conn.frames.at(-1)).toMatchObject({ id: "rpc", error: { code: -32603 } });
    expect(conn.socket.writableFinished).toBe(true);
  });

  it("keeps resumed structured user content as a text preview without changing the response shape", async () => {
    const conn = setup(undefined, "0.4");
    conn.scout.sessions.resume = async () => ({
      id: "session",
      history: [
        { role: "user", content: [{ type: "text", text: "caption" }] },
        { role: "assistant", content: "answer" },
      ],
    });
    conn.request("session/resume", { sessionId: "session", cwd: process.cwd() });
    await flush();
    expect(conn.frames.at(-1)).toMatchObject({
      result: {
        preview: [
          { role: "user", text: "caption" },
          { role: "assistant", text: "answer" },
        ],
      },
    });
  });

  it("bounds EOF drain without cancelling the runtime and ignores late replies", async () => {
    const reply = Promise.withResolvers<string>();
    const conn = setup(() => reply.promise);
    conn.request("session/send", { sessionId: "session", text: "safe mock" });
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(conn.socket.destroyed).toBe(false);
    conn.socket.push(null);
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(conn.socket.destroyed).toBe(true);
    const before = conn.frames.length;
    reply.resolve("still completed");
    await flush();
    expect(conn.frames).toHaveLength(before);
    expect(conn.scout.settlePendingApprovals).not.toHaveBeenCalled();
  });

  it("bounds a write callback that never completes after EOF", async () => {
    const conn = setup();
    await flush();
    conn.hold();
    conn.request("daemon/ping");
    conn.socket.push(null);
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(conn.socket.destroyed).toBe(true);
    conn.release();
    await flush();
  });

  it.each(["deadline", "disconnect"])(
    "does not rebind a late session start after %s cleanup",
    async (kind) => {
      const conn = setup();
      const started = Promise.withResolvers<{ id: string }>();
      conn.scout.sessions.start = () => started.promise;
      const router = new SessionEventRouter();
      const bind = vi.spyOn(router, "bind");
      const unbind = vi.spyOn(router, "unbind");
      Object.assign(conn.swarm, { sessionEvents: router });
      conn.request("session/start", { cwd: "fixture-only" });
      await flush();
      if (kind === "deadline") {
        conn.socket.push(null);
        await flush();
        await vi.advanceTimersByTimeAsync(30_000);
      } else conn.socket.destroy();
      await flush();
      expect(unbind).toHaveBeenCalledOnce();
      started.resolve({ id: "late-session" });
      await flush();
      expect(bind).not.toHaveBeenCalled();
    },
  );

  it("does not wait for an infinite event subscription or cancel an accepted background task", async () => {
    const conn = setup();
    const cancel = vi.spyOn(conn.swarm.bus, "cancel");
    const submit = vi.spyOn(conn.swarm.taskExecutor, "submit");
    conn.request("bus/subscribe");
    conn.request("task/submit", { title: "offline interface substitute", real: true }, "task");
    conn.socket.push(null);
    for (let i = 0; i < 4; i++) await flush();
    expect(submit).toHaveBeenCalledExactlyOnceWith({ title: "offline interface substitute" });
    expect(conn.scout.runHunt).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(conn.frames).toContainEqual(
      expect.objectContaining({
        id: "task",
        result: expect.objectContaining({ taskId: expect.any(String) }),
      }),
    );
    expect(conn.socket.writableFinished).toBe(true);
  });

  it("validates memory params before reporting an unavailable runtime", async () => {
    const conn = setup();
    conn.request("memory/save", { text: "" }, "invalid");
    conn.request("memory/save", { text: "valid" }, "missing");
    await flush();
    expect(conn.frames).toContainEqual(
      expect.objectContaining({ id: "invalid", error: expect.objectContaining({ code: -32602 }) }),
    );
    expect(conn.frames).toContainEqual(
      expect.objectContaining({ id: "missing", error: expect.objectContaining({ code: -32601 }) }),
    );
  });

  it("preserves manual memory metadata and unscoped listing without real storage", async () => {
    const conn = setup();
    const save = vi.fn(async (card: { title: string }) => ({ id: "card", title: card.title }));
    const list = vi.fn(async () => []);
    Object.assign(conn.scout, { memory: { save, list } as unknown as MemoryStore });
    conn.request("memory/save", { text: "heading\nbody" }, "save");
    conn.request("memory/list", {}, "list");
    await flush();
    expect(save).toHaveBeenCalledWith({
      scope: "user",
      type: "feedback",
      title: "heading",
      content: "heading\nbody",
      importance: 8,
      manual: true,
    });
    expect(list).toHaveBeenCalledWith(undefined);
    expect(conn.frames).toContainEqual({
      jsonrpc: "2.0",
      id: "list",
      result: { cards: [], currentScope: "user" },
    });
  });

  it("preserves null, forget and settings responses when memory RPCs are extracted", async () => {
    const conn = setup();
    const store = {
      show: vi.fn(async () => undefined),
      forget: vi.fn(async () => false),
      writeEnabled: true,
      readEnabled: true,
      async setEnabled(write?: boolean, read?: boolean) {
        this.writeEnabled = write ?? this.writeEnabled;
        this.readEnabled = read ?? this.readEnabled;
      },
    };
    Object.assign(conn.scout, { memory: store as unknown as MemoryStore });
    conn.request("memory/show", { id: "missing" }, "show");
    conn.request("memory/forget", { id: "missing" }, "forget");
    conn.request("memory/set", { write: false }, "set");
    conn.request("memory/unknown", {}, "unknown");
    conn.socket.push(null);
    await flush();
    expect(conn.frames).toContainEqual({ jsonrpc: "2.0", id: "show", result: null });
    expect(conn.frames).toContainEqual({ jsonrpc: "2.0", id: "forget", result: { ok: false } });
    expect(conn.frames).toContainEqual({
      jsonrpc: "2.0",
      id: "set",
      result: { write: false, read: true },
    });
    expect(conn.frames).toContainEqual(
      expect.objectContaining({ id: "unknown", error: expect.objectContaining({ code: -32601 }) }),
    );
    expect(conn.socket.writableFinished).toBe(true);
  });
});
