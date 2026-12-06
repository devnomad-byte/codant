/** Real compact request/validation; only snapshot and model transport are RAM ports. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCompact } from "../src/ant/compact-session.js";
import type { CompactionAttempt } from "../src/context/compaction-attempt-schema.js";
import type { ModelClient } from "../src/model/client.js";
import type {
  ModelRequest,
  NeutralMessage,
  NeutralResult,
  WireAdapter,
} from "../src/model/types.js";

const io = vi.hoisted(() => ({
  denied: vi.fn(() => {
    throw new Error("External IO forbidden in compact output RAM fixture");
  }),
}));
vi.mock("node:fs/promises", () => ({
  mkdir: io.denied,
  rename: io.denied,
  writeFile: io.denied,
  appendFile: io.denied,
  readFile: io.denied,
  open: io.denied,
  stat: io.denied,
  lstat: io.denied,
  realpath: io.denied,
  readdir: io.denied,
  opendir: io.denied,
  readlink: io.denied,
  unlink: io.denied,
  rm: io.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  fork: io.denied,
}));

const summary =
  "## 任务意图\n继续当前工作。\n## 生效约束\n保留原历史。\n## 已完成\n已完成说明。\n## 未知与风险\n尚未发布。\n## 下一步计划\n继续验证。";
const history: readonly NeutralMessage[] = Object.freeze([
  { role: "user", content: "Complete the current work while preserving history." },
  { role: "assistant", content: "The first step is complete." },
  { role: "user", content: "Continue from this exact task anchor." },
]);
function fixture(outputLimit: number, respond: (request: ModelRequest) => NeutralResult) {
  const attempts: CompactionAttempt[] = [];
  const bound = {
    alias: "ram/summary",
    provider: "ram",
    model: "summary",
    contextWindow: 32768,
    maxOutputTokens: outputLimit,
    wire: "openai-chat-completions" as const,
  };
  const complete = vi.fn<WireAdapter["complete"]>(async (actualBound, request) => {
    expect(actualBound).toBe(bound);
    return respond(request);
  });
  const snapshot = vi.fn(async () => {});
  // Only the bind/transport ports are replaced; the request builder and acceptance gate run.
  const modelClient = {
    bind: async () => bound,
    adapterFor: () => ({ complete }),
  } as unknown as ModelClient;
  return {
    complete,
    snapshot,
    attempts,
    deps: {
      modelClient,
      snapshot,
      onAttempt: async (fact: CompactionAttempt) => {
        attempts.push(fact);
      },
    },
  };
}
beforeEach(() => vi.stubGlobal("fetch", io.denied));
afterEach(() => {
  expect(io.denied).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  io.denied.mockClear();
});

describe("WIKI127 configured compact output budget", () => {
  it("lets the configured reasoning allowance finish a complete summary on the first attempt", async () => {
    const original = JSON.stringify(history);
    const f = fixture(4096, (request) => {
      const finished = (request.maxOutputTokens ?? 0) >= 4096;
      return {
        text: finished ? summary : "",
        toolCalls: [],
        usage: { inputTokens: 200, outputTokens: finished ? 3000 : 2048 },
        finishReason: finished ? "stop" : "length",
        model: "summary",
      };
    });
    const result = await runCompact(f.deps, history);
    expect(result.summary).toBe(summary);
    expect(result.keptTail.at(-1)).toBe(history.at(-1));
    expect(f.complete).toHaveBeenCalledOnce();
    expect(f.attempts).toHaveLength(1);
    expect(f.attempts[0]).toMatchObject({ finishReason: "stop", usage: { outputTokens: 3000 } });
    expect(f.snapshot).toHaveBeenCalledOnce();
    expect(JSON.stringify(history)).toBe(original);
  });

  it("respects a smaller configured allowance and rejects length even with all five sections", async () => {
    const f = fixture(1024, () => ({
      text: summary,
      toolCalls: [],
      usage: { inputTokens: 200, outputTokens: 1024 },
      finishReason: "length",
      model: "summary",
    }));
    await expect(runCompact(f.deps, history)).rejects.toThrow("已达重试上限");
    expect(f.complete).toHaveBeenCalledTimes(3);
    for (const [, request] of f.complete.mock.calls) expect(request.maxOutputTokens).toBe(1024);
    expect(f.attempts.map((fact) => fact.finishReason)).toEqual(["length", "length", "length"]);
    expect(f.snapshot).toHaveBeenCalledOnce();
  });
});
