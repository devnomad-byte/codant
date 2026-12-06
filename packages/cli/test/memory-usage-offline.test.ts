import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import type * as Net from "node:net";
import type { MemoryUsageResponse } from "@codant/api/memory-usage-protocol";

const ports = vi.hoisted(() => ({
  probe: vi.fn<() => Promise<"ready" | "absent" | "unavailable">>(),
  ensure: vi.fn<() => Promise<"existing" | "spawned" | "failed">>(),
  online: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  offline: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  unexpected: vi.fn((): never => {
    throw new Error("Unexpected external I/O in memory usage CLI fixture");
  }),
}));

// These tests exercise the real CLI routing and rendering, with all daemon,
// file, and network operations represented by explicit in-memory ports.
vi.mock("../src/daemon-spawn.js", () => ({
  probeDaemonEndpoint: ports.probe,
  ensureDaemon: ports.ensure,
}));
vi.mock("@codant/api/client", () => ({
  daemonPaths: () => ({ endpoint: "RAM-MEMORY-USAGE-ENDPOINT" }),
  requestMemory: ports.unexpected,
  requestMemoryUsage: ports.online,
  requestOfflineMemoryUsage: ports.offline,
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: ports.unexpected,
  spawnSync: ports.unexpected,
  exec: ports.unexpected,
  execSync: ports.unexpected,
  execFile: ports.unexpected,
  execFileSync: ports.unexpected,
  fork: ports.unexpected,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  connect: ports.unexpected,
  createConnection: ports.unexpected,
  createServer: ports.unexpected,
}));

import { runMemoryCommand } from "../src/memory.js";
import { memoryUsageText, parseMemoryUsageArgs } from "../src/memory-usage.js";

const runId = "330c1aaa-79a8-4ebb-8a38-cd335fc4e8a3";
const page: MemoryUsageResponse = {
  coverage: "since-enabled",
  highwater: 2,
  data: [
    {
      version: 1,
      seq: 1,
      ticketId: "2539fa93-d63f-4d32-b634-6b06d8a27316",
      jobId: `sha256-v1:${"a".repeat(64)}`,
      runId,
      requestId: "670fdbd5-d932-46a4-8fe8-4b724bd55358",
      phase: "extract",
      sourceKind: "memory-phase1",
      attempt: 1,
      provider: "fixture",
      model: "fixture",
      wire: "openai-chat-completions",
      startedAt: 1,
      finishedAt: 2,
      estimate: { inputTokens: 10, outputLimit: 16 },
      state: "actual",
      tokens: {
        source: "provider-raw-usage",
        inputSemantics: "inclusive",
        inputTokens: 10,
        outputTokens: 16,
        uncachedInputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
    },
  ],
  nextCursor: "opaque-next-page",
};

let output: string;

beforeEach(() => {
  ports.probe.mockReset().mockResolvedValue("unavailable");
  ports.ensure.mockReset().mockResolvedValue("failed");
  ports.online.mockReset().mockImplementation(ports.unexpected);
  ports.offline.mockReset().mockImplementation(ports.unexpected);
  ports.unexpected.mockClear();
  vi.stubGlobal("fetch", ports.unexpected);
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encodingOrCallback, callback) => {
    output += String(chunk);
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    done?.();
    return true;
  });
});

afterEach(() => {
  try {
    expect(ports.unexpected).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("renders ASCII usage with the same accounting fields and reusable cursor", () => {
  const params = { runId, limit: 1 };
  const value: MemoryUsageResponse = {
    ...page,
    data: page.data.map((row) => ({
      ...row,
      model: "模型\u001b",
      state: "unconfirmed",
      reason: "recovered-unconfirmed",
    })),
  };
  const text = memoryUsageText(value, params, true, undefined, true);
  expect(text).toContain("unconfirmed=settlement unconfirmed");
  expect(text).toContain("model=fixture/\\u6a21\\u578b\\u001b");
  expect(text).toContain("reasoning=unknown");
  expect(text).toContain("estimated input before sending=10 output limit=16");
  expect(text).toContain("reason=recovered-unconfirmed");
  expect(text).toContain(`/memory usage --cursor opaque-next-page --run ${runId} --limit 1`);
  expect(text).not.toMatch(/[^\x20-\x7e\n]/u);
  expect(() => parseMemoryUsageArgs(["--limit", "21"], true)).toThrow(
    "Limit must be from 1 to 20.",
  );
  expect(memoryUsageText(page, params)).toContain("后台记忆独立用量");
});

describe("memory usage diagnostics without implicit daemon startup", () => {
  it("uses existing RPC when ready, and a local snapshot only when definitely absent", async () => {
    ports.probe.mockResolvedValueOnce("ready").mockResolvedValueOnce("absent");
    ports.online.mockResolvedValueOnce(page);
    ports.offline.mockResolvedValueOnce(page);
    await runMemoryCommand(["usage", "--run", runId, "--limit", "1"]);
    expect(ports.online).toHaveBeenCalledExactlyOnceWith({ runId, limit: 1 });
    expect(ports.offline).not.toHaveBeenCalled();
    await runMemoryCommand(["usage", "--run", runId, "--limit", "1"]);
    expect(ports.offline).toHaveBeenCalledExactlyOnceWith({ runId, limit: 1 });
    expect(ports.ensure).not.toHaveBeenCalled();
    expect(output).toContain("actual");
  });

  it("does not turn an unavailable endpoint or an online RPC failure into offline success", async () => {
    await expect(runMemoryCommand(["usage"])).rejects.toThrow();
    expect(ports.ensure).not.toHaveBeenCalled();
    expect(ports.offline).not.toHaveBeenCalled();
    expect(ports.online).not.toHaveBeenCalled();

    const original = new Error("RAM negotiated RPC failed");
    ports.probe.mockResolvedValueOnce("ready");
    ports.online.mockRejectedValueOnce(original);
    await expect(runMemoryCommand(["usage"])).rejects.toBe(original);
    expect(ports.offline).not.toHaveBeenCalled();
    expect(ports.ensure).not.toHaveBeenCalled();
  });

  it.each(["offline", "online"] as const)(
    "preserves --%s and the filter in the next-page command",
    async (mode) => {
      if (mode === "offline") ports.offline.mockResolvedValueOnce(page);
      else {
        ports.ensure.mockResolvedValueOnce("spawned");
        ports.online.mockResolvedValueOnce(page);
      }
      await runMemoryCommand(["usage", `--${mode}`, "--run", runId, "--limit", "1"]);
      if (mode === "offline") {
        expect(ports.offline).toHaveBeenCalledExactlyOnceWith({ runId, limit: 1 });
        expect(ports.probe).not.toHaveBeenCalled();
        expect(ports.ensure).not.toHaveBeenCalled();
        expect(ports.online).not.toHaveBeenCalled();
      } else {
        expect(ports.ensure).toHaveBeenCalledOnce();
        expect(ports.online).toHaveBeenCalledExactlyOnceWith({ runId, limit: 1 });
        expect(ports.offline).not.toHaveBeenCalled();
      }
      const next = output.split("\n").find((line) => line.includes("下一页："));
      expect(next).toContain("opaque-next-page");
      expect(next).toContain(`--run ${runId}`);
      expect(next).toContain("--limit 1");
      expect(next).toContain(`--${mode}`);
    },
  );

  it("rejects conflicting modes before I/O and keeps the shared TUI parser online-only", async () => {
    await expect(runMemoryCommand(["usage", "--offline", "--online"])).rejects.toThrow();
    expect(ports.probe).not.toHaveBeenCalled();
    expect(ports.ensure).not.toHaveBeenCalled();
    expect(ports.online).not.toHaveBeenCalled();
    expect(ports.offline).not.toHaveBeenCalled();
    expect(parseMemoryUsageArgs(["--run", runId])).toEqual({ runId });
    expect(() => parseMemoryUsageArgs(["--offline"])).toThrow();
  });
});
