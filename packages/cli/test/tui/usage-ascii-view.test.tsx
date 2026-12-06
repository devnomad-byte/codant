import { PassThrough } from "node:stream";
import { sessionUsageResponseSchema } from "@codant/api/session-usage-protocol";
import { Text, render, renderToString } from "ink";
import { expect, it, vi } from "vitest";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import type { TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { useDaemonUsage } from "../../src/tui/daemon-usage.js";
import { formatUsageSnapshot } from "../../src/tui/usage-display.js";
import { StandardTarget } from "./streams.js";

function usageFixture() {
  const known = (value: number) => ({ known: value, unknownRequests: 0 });
  const totals = {
    requests: 1,
    settledRequests: 1,
    unknownRequests: 0,
    unconfirmedRequests: 0,
    input: known(4109),
    output: known(4),
    cacheRead: known(0),
    cacheWrite: { known: 0, unknownRequests: 1 },
    reasoning: known(1),
  };
  const sessionId = "会话\\u1234";
  const reason = "上下文 😀\n\x1b";
  const fingerprint = "a".repeat(64);
  const usage = sessionUsageResponseSchema.parse({
    status: "available",
    version: 1,
    source: "original-session-usage",
    sessionId,
    observedAt: 1,
    prefix: { source: "task-store-journal", version: 1, throughSeq: 12, fingerprint },
    observation: { afterSeq: 0, completeFromSessionStart: true },
    coverage: {
      status: "partial",
      originalRoots: 1,
      missingBudgetRoots: 1,
      storeRootsWithoutSessionProvenance: 0,
      legacyBudgetRoots: 0,
      incompleteCompactionAttempts: 0,
      unclassifiedRawRows: 0,
    },
    latest: {
      ticketId: "03a06510-f42d-4e82-82f9-27f3c615ca0d",
      taskId: "task",
      rootTaskId: "task",
      purpose: "task",
      provider: "fixture",
      model: "模型",
      wire: "openai-chat-completions",
      request: "model",
      start: { journalSeq: 9, factIndex: 0, recordedAt: 1 },
      state: "settled",
      reason: null,
      inputEstimate: 0,
      reservedInput: 0,
      reservedOutput: 0,
      opaqueReserved: 0,
      tokens: {
        source: "provider-raw-usage",
        inputSemantics: "inclusive",
        inputTokens: 4109,
        outputTokens: 4,
        uncachedInputTokens: 4109,
        cacheReadTokens: 0,
        cacheWriteTokens: null,
        reasoningTokens: 1,
      },
    },
    session: totals,
    observed: totals,
    budget: {
      source: "historical-local-root-pools",
      initializedRoots: 0,
      uninitializedRoots: 0,
      limit: null,
      confirmedTokens: null,
      availableTokens: null,
      historicalUnsettledReserved: null,
      unknownReserved: null,
      admissionClosedRoots: 0,
    },
    account: { source: "unavailable", quota: null, cost: null, currency: null },
    compaction: {
      source: "session-raw-compaction-attempts",
      bytes: 0,
      sha256: null,
      attempts: 0,
      linkedAttempts: 0,
      unlinkedAttempts: 0,
      partialLinks: 0,
      unclassifiedRows: 0,
      unavailable: null,
      latest: null,
    },
    context: {
      source: "actual-session-context",
      scene: fingerprint,
      observedAt: 1,
      taskId: "task",
      generation: 1,
      messageCount: 2,
      usedTokens: 720,
      contextWindow: 1000,
      ratio: 0.72,
      basis: "estimate",
      compactCount: 0,
      reason,
    },
    data: [],
    offset: 0,
    endOffset: 0,
    totalRequests: 1,
  });
  if (usage.status !== "available") throw new Error("Expected a usage snapshot");
  return { usage, sessionId, reason };
}

it("renders the original ticket, unknown amounts and retained context as ASCII", () => {
  const { usage, sessionId, reason } = usageFixture();
  const ascii = formatUsageSnapshot(usage, true, true, true);
  const frame = renderToString(<Text>{ascii}</Text>, { columns: 128 });
  expect(frame).toMatch(/^[ -~\n]+$/u);
  const lines = frame.split("\n");
  const encodedSession = lines[0]?.split(" | session ")[1];
  const encodedReason = lines.find((line) => line.startsWith('"\\u4e0a'));
  expect(JSON.parse(encodedSession ?? "null")).toBe(sessionId);
  expect(JSON.parse(encodedReason ?? "null")).toBe(reason);
  expect(
    lines.filter((line) =>
      /^(Retained usage snapshot|Input 4109|Uncached input|Observation starts|Coverage:|Used 720|Account quota)/u.test(
        line,
      ),
    ),
  ).toMatchInlineSnapshot(`
    [
      "Retained usage snapshot | session "\\u4f1a\\u8bdd\\\\u1234"",
      "Input 4109 (includes cache) | Output 4",
      "Uncached input 4109 | Cache read 0 | Cache write unknown | Reasoning 1",
      "Input 4109 | Output 4",
      "Input 4109 | Output 4",
      "Observation starts after journal seq 12. This page includes facts since the session began.",
      "Coverage: partial | session roots 1",
      "Used 720 / window 1000 [#######---] 72%",
      "Account quota, cost and currency: unknown. The budget above is local.",
    ]
  `);
  const unicode = formatUsageSnapshot(usage, true, true);
  expect(unicode).toContain("保留的旧用量快照");
  expect(unicode).toContain("[███████···] 72%");
});

it("keeps the same ASCII snapshot when the daemon disconnects or the next read fails", async () => {
  const { usage, sessionId } = usageFixture();
  const events: string[] = [];
  const read = vi.fn().mockResolvedValueOnce(usage).mockRejectedValueOnce(new Error("查询失败 😀"));
  const client = { connected: true, usage: { supported: true, read } };
  const owner = {};
  let showUsage: (() => Promise<void>) | undefined;
  function UsageHarness() {
    showUsage = useDaemonUsage({
      ascii: true,
      clientRef: { current: client as unknown as TuiDaemonClient },
      sessionIdRef: { current: sessionId },
      sessionChangeRef: { current: undefined },
      onEventRef: {
        current: (event: TuiDaemonEvent) => {
          if (event.kind === "system") events.push(event.text);
        },
      },
      sessionOwner: () => ({ owner, isCurrent: () => true }),
    });
    return null;
  }

  const input = new PassThrough();
  const output = new StandardTarget(80, 24);
  const errors = new StandardTarget(80, 24);
  const closed = [input, output, errors].map(
    (stream) => new Promise<void>((resolve) => stream.once("close", resolve)),
  );
  const app = render(<UsageHarness />, {
    stdin: input as unknown as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const exited = app.waitUntilExit();
  try {
    await vi.waitFor(() => expect(showUsage).toBeTypeOf("function"));
    if (!showUsage) throw new Error("The usage hook was not rendered");
    await showUsage();
    client.connected = false;
    await showUsage();
    expect(read).toHaveBeenCalledTimes(1);
    client.connected = true;
    await showUsage();
    expect(read).toHaveBeenNthCalledWith(2, { sessionId, limit: 16, observedAfterSeq: 12 });
    expect(events).toHaveLength(3);
    const [original, disconnected, failed] = events;
    expect(original).toContain("Usage snapshot");
    expect(disconnected).toContain("Daemon disconnected. Current usage is unconfirmed.");
    expect(failed).toContain(
      'Current usage is unconfirmed: "\\u67e5\\u8be2\\u5931\\u8d25 \\ud83d\\ude00"',
    );
    const retainedBody = original
      ?.split("\n")
      .slice(1)
      .map((line) => (line === "Current context" ? "Context at retained snapshot" : line));
    for (const retained of [disconnected, failed]) {
      expect(retained).toMatch(/^[ -~\n]+$/u);
      expect(retained).toContain("Retained usage snapshot");
      expect(retained?.split("\n").slice(2)).toEqual(retainedBody);
    }
  } finally {
    app.unmount();
    await exited;
    input.destroy();
    output.end();
    errors.end();
    await Promise.all(closed);
  }
});
