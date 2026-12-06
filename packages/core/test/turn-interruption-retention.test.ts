import { describe, expect, it } from "vitest";

import { buildRetainedTail64K } from "../src/ant/compact-enhanced.js";
import { envelope } from "../src/ant/history-manager.js";
import { estimateMessage } from "../src/context/estimate.js";
import { buildRequestView } from "../src/context/request-view.js";
import { createTurnInterruption, readTurnInterruption } from "../src/context/turn-interruption.js";
import type { NeutralMessage } from "../src/model/types.js";

const fact = {
  sessionId: "session-fixture",
  taskId: "task-fixture",
  generation: 1,
  agentId: "worker-fixture",
  caste: "worker" as const,
};

describe("interrupted turn retention", () => {
  it("retains the original marker and latest input in the compact tail within budget", () => {
    const marker = createTurnInterruption(fact);
    const latest: NeutralMessage = { role: "user", content: "Do the new task" };
    const history = [
      envelope({ role: "system", content: "ordinary system prompt" }, "system"),
      envelope({ role: "user", content: "An older task" }, "user"),
      envelope(marker, "system"),
      envelope(latest, "user"),
    ];
    const budget = estimateMessage(marker) + estimateMessage(latest);
    const retained = buildRetainedTail64K(history, budget);

    expect(retained.map((item) => item.message)).toEqual([marker, latest]);
    const first = retained[0];
    if (first === undefined) throw new Error("Retained interruption missing");
    expect(readTurnInterruption(first.message)).toEqual(fact);
    expect(() => buildRetainedTail64K(history, budget - 1)).toThrow(/中断事实/);
  });

  it("preserves the trusted interruption before the latest user even when older history is too large", () => {
    const marker = createTurnInterruption(fact);
    const lookalike: NeutralMessage = { ...marker };
    const latest: NeutralMessage = { role: "user", content: "Do the new task" };
    const view = buildRequestView({
      bound: { contextWindow: 32_768, maxOutputTokens: 1_024 },
      castePrompt: "Work within the current permissions.",
      history: [
        { role: "user", content: "The interrupted task" },
        lookalike,
        marker,
        { role: "assistant", content: "x".repeat(100_000) },
        latest,
      ],
    });

    expect(readTurnInterruption(lookalike)).toBeUndefined();
    expect(view.request.messages).toContain(marker);
    expect(view.request.messages).not.toContain(lookalike);
    expect(view.request.messages.indexOf(marker)).toBeLessThan(
      view.request.messages.indexOf(latest),
    );
  });
});
