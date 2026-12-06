/** RAM only: real compact/retained/normalization/estimates; summary and hooks are fixed ports. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildPostCompactReminders,
  buildRetainedTail64K,
  executeCompact,
} from "../src/ant/compact-enhanced.js";
import type { CompactHook, CompactStrategy } from "../src/ant/compact-enhanced.js";
import { envelope, estimateHistoryTokens } from "../src/ant/history-manager.js";
import { RetainedContext } from "../src/ant/retained-context.js";
import { estimateMessage, withinItemLimit } from "../src/context/estimate.js";
import { normalizeHistory } from "../src/context/history-view.js";
import { ConfigError } from "../src/model/types.js";

const external = vi.hoisted(() => ({
  denied: vi.fn(() => {
    throw new Error("External IO/model/network forbidden in compact RAM fixture");
  }),
}));
vi.mock("node:fs/promises", () => ({
  mkdir: external.denied,
  rename: external.denied,
  writeFile: external.denied,
  appendFile: external.denied,
  readFile: external.denied,
  open: external.denied,
  stat: external.denied,
  lstat: external.denied,
  realpath: external.denied,
  readdir: external.denied,
  opendir: external.denied,
  readlink: external.denied,
  unlink: external.denied,
  rm: external.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: external.denied,
  spawnSync: external.denied,
  exec: external.denied,
  execSync: external.denied,
  execFile: external.denied,
  fork: external.denied,
}));

const historyBudget = 7168;
const contextWindow = 32 * 1024;
const summary = "任务：继续安全问答。已完成四轮说明；保留用户约束、原工具结果与未知事项。";
function history() {
  const old = Array.from({ length: 4 }, (_, index) => [
    envelope({ role: "user", content: `早期第${index}轮\n` + "p".repeat(21_000) }, "user"),
    envelope({ role: "assistant", content: `第${index}轮说明完成` }, "assistant"),
  ]).flat();
  const latest = envelope(
    { role: "user", content: "当前用户原始完整任务与中文约束\n" + "L".repeat(21_000) },
    "user",
  );
  const call = envelope(
    {
      role: "assistant",
      content: "两项读取结果",
      toolCalls: [
        { callId: "read-a", name: "read_file", arguments: '{"path":"RAM/a.txt"}' },
        { callId: "read-b", name: "read_file", arguments: '{"path":"RAM/b.txt"}' },
      ],
    },
    "assistant",
  );
  const results = [
    envelope(
      { role: "tool", toolCallId: "read-a", name: "read_file", content: "a".repeat(3000) },
      "tool",
    ),
    envelope(
      { role: "tool", toolCallId: "read-b", name: "read_file", content: "b".repeat(1800) },
      "tool",
    ),
  ];
  return { original: Object.freeze([...old, latest, call, ...results]), latest, call, results };
}
function deps(retainedContext: RetainedContext, text = summary) {
  const compact = vi.fn<CompactStrategy["compact"]>(async () => ({ summary: text }));
  const pre = vi.fn<CompactHook["onPreCompact"]>(async () => undefined);
  return {
    compact,
    pre,
    value: {
      strategy: { name: "fixed-RAM-summary", compact },
      retainedContext,
      hooks: [{ onPreCompact: pre, onPostCompact: async () => undefined }],
      assertCurrent: () => undefined,
    },
  };
}
beforeEach(() => vi.stubGlobal("fetch", external.denied));
afterEach(() => {
  expect(external.denied).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  external.denied.mockClear();
});

describe("WIKI127 current request compaction budget", () => {
  it("reduces a 32K history to 7168 history tokens while preserving the original latest task and complete tool batch", async () => {
    const raw = history();
    const originalObjects = [...raw.original],
      before = JSON.stringify(raw.original);
    const retained = new RetainedContext();
    retained.recordApproval("read_file", "RAM/a.txt", "ram-session");
    const evidence = retained.toInjectionMessages()[0];
    const fixed = deps(retained);
    expect(estimateHistoryTokens(raw.original)).toBeGreaterThan(contextWindow * 0.85);
    expect(raw.original.every((item) => withinItemLimit(item.message))).toBe(true);
    const outcome = await executeCompact(fixed.value, {
      sessionId: "ram-session",
      history: raw.original,
      trigger: "context-limit",
      phase: "pre-turn",
      historyBudget,
    });
    expect(fixed.compact).toHaveBeenCalledOnce();
    expect(fixed.compact.mock.calls[0]?.[0]).toBe(raw.original);
    expect(fixed.pre).toHaveBeenCalledOnce();
    expect(outcome.protectedUserTokens).toBe(estimateMessage(raw.latest.message));
    expect(outcome.compactedTokens - outcome.protectedUserTokens).toBeLessThanOrEqual(
      historyBudget,
    );
    expect(outcome.compactedTokens).toBeLessThan(outcome.originalTokens);
    expect(outcome.newHistory).toContain(raw.latest);
    expect(outcome.newHistory).toContain(raw.call);
    for (const result of raw.results) expect(outcome.newHistory).toContain(result);
    expect(
      outcome.newHistory.some(
        (item) =>
          item.source === "retained-injection" &&
          item.message.role === "system" &&
          item.message.content === evidence?.content,
      ),
    ).toBe(true);
    const batches = normalizeHistory(outcome.newHistory.map((item) => item.message));
    expect(batches.every((batch) => batch.repaired === 0)).toBe(true);
    const tools = batches.find((batch) => batch.messages.includes(raw.call.message));
    expect(tools?.messages).toEqual([raw.call.message, ...raw.results.map((item) => item.message)]);
    const remaining = historyBudget - (outcome.compactedTokens - outcome.protectedUserTokens);
    const files = ["RAM/a.ts", "RAM/b.ts", "RAM/c.ts"].map((path) => ({ path, tokens: 0 }));
    const reminders = buildPostCompactReminders(
      files,
      new Map(files.map((file) => [file.path, "f".repeat(10_000)])),
      new Map(),
      remaining,
    );
    const reminderTokens = reminders.reduce(
      (total, message) => total + estimateMessage(message),
      0,
    );
    expect(reminderTokens).toBeLessThanOrEqual(remaining);
    expect(
      outcome.compactedTokens - outcome.protectedUserTokens + reminderTokens,
    ).toBeLessThanOrEqual(historyBudget);
    expect(JSON.stringify(raw.original)).toBe(before);
    raw.original.forEach((item, index) => expect(item).toBe(originalObjects[index]));
  });

  it("refuses summary/evidence that cannot fit without changing raw history and admits file reminders only within remaining tokens", async () => {
    const raw = history(),
      before = JSON.stringify(raw.original);
    for (const kind of ["summary", "evidence"] as const) {
      const retained = new RetainedContext();
      if (kind === "evidence") {
        for (const letter of ["r", "e"])
          retained.add({
            kind: "user-directive",
            content: letter.repeat(11_000),
            acceptedAt: 0,
            sourceSessionId: "ram-session",
          });
        const injection = retained.toInjectionMessages("per-fact");
        expect(injection).toHaveLength(2);
        expect(
          injection.reduce((total, message) => total + estimateMessage(message), 0),
        ).toBeGreaterThan(historyBudget);
        expect(injection.every((message) => estimateMessage(message) < 10_000)).toBe(true);
      }
      const retainedBefore = JSON.stringify(retained.facts);
      const fixed = deps(retained, kind === "summary" ? "s".repeat(24_000) : summary);
      await expect(
        executeCompact(fixed.value, {
          sessionId: "ram-session",
          history: raw.original,
          trigger: "context-limit",
          phase: "pre-turn",
          historyBudget,
        }),
      ).rejects.toBeInstanceOf(ConfigError);
      expect(fixed.compact).toHaveBeenCalledOnce();
      expect(JSON.stringify(raw.original)).toBe(before);
      expect(JSON.stringify(retained.facts)).toBe(retainedBefore);
    }
    expect(() =>
      buildRetainedTail64K(raw.original, estimateMessage(raw.latest.message) - 1),
    ).toThrow(ConfigError);
    expect(JSON.stringify(raw.original)).toBe(before);
    const files = ["RAM/one.ts", "RAM/two.ts"].map((path) => ({ path, tokens: 0 }));
    const contents = new Map(files.map((file) => [file.path, "x".repeat(1800)]));
    const complete = buildPostCompactReminders(files, contents);
    const first = complete[0];
    if (first === undefined) throw new Error("Original full file reminder missing");
    const remaining = estimateMessage(first);
    const limited = buildPostCompactReminders(files, contents, new Map(), remaining);
    expect(limited).toEqual([first]);
    expect(
      limited.reduce((total, message) => total + estimateMessage(message), 0),
    ).toBeLessThanOrEqual(remaining);
    expect(buildPostCompactReminders(files, contents, new Map(), 0)).toEqual([]);
  });

  it("omits earlier legacy evidence intact when fresh evidence exceeds the UTF-8 cap", async () => {
    const previous = ["a", "b", "c"].map((letter) =>
      envelope({ role: "system", content: letter + "中".repeat(7_250) }, "retained-injection"),
    );
    const original = [...previous];
    const retained = new RetainedContext();
    retained.recordApproval("read_file", "fixture/" + "新".repeat(200), "ram-session");
    const fixed = deps(retained);
    const result = await executeCompact(fixed.value, {
      sessionId: "ram-session",
      history: original,
      trigger: "context-limit",
      phase: "pre-turn",
    });
    expect(result.omittedRetainedEvidence).toBe(1);
    const evidence = result.newHistory.filter((item) => item.source === "retained-injection");
    expect(evidence).toHaveLength(3);
    expect(evidence[0]).toBe(previous[1]);
    expect(evidence[1]).toBe(previous[2]);
    expect(evidence[2]?.message.content).toContain("fixture/");
    expect(original).toEqual(previous);
  });
});
