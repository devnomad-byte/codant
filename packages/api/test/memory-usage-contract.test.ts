import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryStore } from "@codant/core/memory";

import { JobQueue, runMigrations } from "../../core/src/memory/jobs.js";
import { queryMemoryUsage } from "../../core/src/memory/usage-query.js";
import { handleMemoryRequest } from "../src/memory-rpc.js";
import { createMemoryUsageClient } from "../src/memory-usage-client.js";
import { memoryUsageResponseSchema } from "../src/memory-usage-protocol.js";
import type { MemoryUsageParams, MemoryUsageResponse } from "../src/memory-usage-protocol.js";
import {
  ConnectionProtocol,
  initializeMemoryUsageResponseSchema,
  initializeV5ResponseSchema,
} from "../src/protocol-initialization.js";

// Native SQLite is strictly :memory:. The MemoryStore port only redirects its
// synchronous usage query to that database; no Store/daemon/socket is opened.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function negotiate(modern: boolean) {
  const frames: unknown[] = [];
  const protocol = new ConnectionProtocol({
    instanceId: "ram-usage-daemon",
    available: () => ({
      runtime: true,
      history: true,
      shutdown: true,
      submission: true,
      queries: true,
      inputQueue: true,
      permissionCeiling: true,
      memoryUsage: true,
    }),
    connectApprovals: () => {},
    onInitialized: () => {},
    send: (frame) => {
      frames.push(frame);
      return true;
    },
    fail: (_id, code, message) => {
      throw Object.assign(new Error(message), { code });
    },
    failOperation: (_id, error) => {
      throw error;
    },
  });
  protocol.initialize(
    "initialize",
    modern
      ? {
          protocolVersion: "0.14",
          requestPermissionCeiling: true,
          requestMemoryUsage: true,
          nonInteractive: true,
        }
      : { protocolVersion: "0.5" },
  );
  const response = frames[0] as { result: unknown };
  const receipt = (modern ? initializeMemoryUsageResponseSchema : initializeV5ResponseSchema).parse(
    response.result,
  );
  expect((receipt.capabilities as readonly string[]).includes("memory/usage")).toBe(modern);
  expect(protocol.memoryUsageEnabled).toBe(modern);
  return protocol;
}

describe("WIKI011 memory usage read contract", () => {
  it("pins the real ledger window across pages and negotiates strict read-only clients without fabricating zero usage", async () => {
    vi.stubGlobal("fetch", () => {
      throw new Error("Network is forbidden in the RAM usage contract fixture");
    });
    const db = new DatabaseSync(":memory:", { allowExtension: false });
    const jobs = new JobQueue(db);
    try {
      runMigrations(db);
      const modern = negotiate(true),
        legacy = negotiate(false);
      let reads = 0;
      const store = {
        usage: (params: MemoryUsageParams) => {
          reads++;
          return queryMemoryUsage(db, params);
        },
      } as unknown as MemoryStore;
      const frames: unknown[] = [];
      const rpc = async (
        protocol: ConnectionProtocol,
        method: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        let result: unknown;
        const id = `usage-${frames.length}`;
        await handleMemoryRequest(
          method,
          params,
          store,
          (value) => {
            result = value;
            const frame = { jsonrpc: "2.0", id, result: value };
            expect(Buffer.byteLength(JSON.stringify(frame) + "\n")).toBeLessThanOrEqual(48 * 1024);
            frames.push(frame);
          },
          (code, message) => {
            throw Object.assign(new Error(message), { code });
          },
          undefined,
          {
            id,
            protocolVersion: protocol.version,
            memoryUsageEnabled: protocol.memoryUsageEnabled,
          },
        );
        return result;
      };
      let current = true;
      const client = createMemoryUsageClient({
        call: (method, params) => rpc(modern, method, params),
        supported: () => modern.memoryUsageEnabled,
        isCurrent: () => current,
      });
      expect(await client.usage()).toEqual({ coverage: "since-enabled", highwater: 0, data: [] });
      const startRun = (key: string) => {
        jobs.enqueue("memory-phase1", key);
        const job = jobs.claim("memory-phase1");
        if (job === null) throw new Error("Expected a new RAM job claim");
        return jobs.usageRun(job, () => {});
      };
      const begin = (run: ReturnType<typeof startRun>, model = "fixture") =>
        run.request("extract", {}).begin({
          attempt: 1,
          provider: "fixture",
          model,
          wire: "openai-chat-completions",
          inputEstimate: 10,
          outputLimit: 20,
        });
      const run = startRun("private-original-session.jsonl");
      begin(run).settle(12, 5, { prompt_tokens: 12, completion_tokens: 5 });
      begin(run).unknown("http-failed");
      const unsettled = startRun("private-unconfirmed-session.jsonl");
      const pending = begin(unsettled, "sk-secret-fixture-never-a-real-key");

      const first = await client.usage({ limit: 1 });
      expect(first.highwater).toBe(3);
      expect(first.nextCursor).toBeTypeOf("string");
      const later = startRun("new-after-page-window.jsonl");
      begin(later).unknown("transport-failed");
      const entries = [...first.data];
      let page: MemoryUsageResponse = first;
      while (page.nextCursor !== undefined) {
        page = await client.usage({ cursor: page.nextCursor, limit: 1 });
        expect(page.highwater).toBe(3);
        entries.push(...page.data);
      }
      expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
      expect(entries.map((entry) => entry.state)).toEqual(["actual", "unknown", "unconfirmed"]);
      expect(entries[0]?.tokens).toMatchObject({ inputTokens: 12, outputTokens: 5 });
      for (const entry of entries.slice(1)) {
        expect(entry.tokens).toMatchObject({
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          reasoningTokens: null,
        });
      }
      expect(entries[2]?.model).toBe("omitted");
      expect(JSON.stringify(entries)).not.toMatch(
        /private-|\.jsonl|sk-secret|ownership_token|job_key/u,
      );
      pending.unknown("recovered-unconfirmed");
      const replay = await client.usage({ cursor: first.nextCursor, limit: 20 });
      expect(replay.highwater).toBe(3);
      expect(replay.data.map((entry) => entry.seq)).toEqual([2, 3]);
      expect(replay.data.at(-1)?.state).toBe("unknown");
      expect((await client.usage()).highwater).toBe(4);

      const filtered = await client.usage({ runId: run.runId, limit: 1 });
      expect(filtered.nextCursor).toBeTypeOf("string");
      await expect(client.usage({ cursor: filtered.nextCursor })).rejects.toThrow();
      await expect(
        client.usage({ runId: later.runId, cursor: filtered.nextCursor }),
      ).rejects.toThrow();
      expect(
        (await client.usage({ runId: run.runId, cursor: filtered.nextCursor })).data.map(
          (entry) => entry.seq,
        ),
      ).toEqual([2]);
      const beforeLegacy = reads;
      await expect(rpc(legacy, "memory/usage", {})).rejects.toMatchObject({ code: -32601 });
      const oldCall = vi.fn(async () => {
        throw new Error("Unsupported legacy client must not send an RPC");
      });
      await expect(
        createMemoryUsageClient({
          call: oldCall,
          supported: () => false,
          isCurrent: () => true,
        }).usage(),
      ).rejects.toThrow();
      expect(oldCall).not.toHaveBeenCalled();
      expect(reads).toBe(beforeLegacy);
      expect(memoryUsageResponseSchema.safeParse({ ...first, totalTokens: 0 }).success).toBe(false);
      const malformed = vi.fn(async () => null);
      await expect(
        createMemoryUsageClient({
          call: malformed,
          supported: () => true,
          isCurrent: () => true,
        }).usage(),
      ).rejects.toThrow();
      expect(malformed).toHaveBeenCalledTimes(1);
      const stale = createMemoryUsageClient({
        call: async (method, params) => {
          const value = await rpc(modern, method, params);
          current = false;
          return value;
        },
        supported: () => true,
        isCurrent: () => current,
      });
      await expect(stale.usage()).rejects.toThrow();
    } finally {
      jobs.close();
      if (db.isOpen) db.close();
    }
  });
});
