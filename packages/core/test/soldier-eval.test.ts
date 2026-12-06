import { describe, expect, it, vi } from "vitest";
import { filterReviewForWorker, reviewDiff } from "../src/ant/soldier.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralResult, WireAdapter } from "../src/model/types.js";

const finding = { severity: "critical", file: "a.ts", line: 1, description: "Unsafe change" };
const card = { title: "Review this change", acceptance: "Preserve behavior" };
function fixture(text: string) {
  const result: NeutralResult = {
    text,
    toolCalls: [],
    usage: {},
    finishReason: "stop",
    model: "fixture",
  };
  const complete = vi.fn<WireAdapter["complete"]>(async () => result);
  const client = {
    bind: vi.fn(async () => ({})),
    adapterFor: () => ({ complete }),
  } as unknown as ModelClient;
  return { client, complete };
}

describe("Soldier fixed-model evaluation: invalid review never passes", () => {
  it.each([
    "通过",
    "",
    "null",
    "[]",
    '```json\n{"verdict":"pass","findings":[]}\n```',
    JSON.stringify({ verdict: "approved", findings: [] }),
    JSON.stringify({ verdict: "pass", findings: [], unexpected: true }),
    JSON.stringify({ verdict: "pass", findings: [finding] }),
    ...[
      { ...finding, severity: "low" },
      { ...finding, file: "" },
      { ...finding, description: " " },
      { ...finding, line: 0 },
      { ...finding, line: 1.5 },
      { ...finding, line: Number.MAX_SAFE_INTEGER + 1 },
      { ...finding, extra: true },
      { ...finding, suggestion: 1 },
    ].map((value) => JSON.stringify({ verdict: "fail", findings: [value] })),
  ])("rejects malformed or contradictory response %#", async (text) => {
    const { client } = fixture(text);
    await expect(reviewDiff(client, card, "+ change")).rejects.toMatchObject({
      cause: expect.any(Error),
    });
  });

  it.each([
    { verdict: "pass", findings: [] },
    {
      verdict: "warn",
      findings: [{ ...finding, severity: "minor", suggestion: "Consider clarity" }],
    },
    { verdict: "fail", findings: [finding] },
  ])(
    "preserves a valid $verdict report and uses only the clean task/diff context",
    async (report) => {
      const { client, complete } = fixture(JSON.stringify(report));
      expect(await reviewDiff(client, card, "+ change")).toEqual(report);
      const request = complete.mock.calls[0]?.[1];
      expect(request).toMatchObject({
        tools: [],
        messages: [
          { role: "system", content: expect.stringContaining("JSON") },
          { role: "user", content: expect.stringContaining("+ change") },
        ],
      });
      expect(JSON.stringify(request)).not.toContain("没有问题就输出");
    },
  );

  it.each(["warn", "fail"] as const)("does not display empty %s as a pass", (verdict) => {
    const report = filterReviewForWorker({ verdict, findings: [] });
    expect(report.shouldShow).toBe(true);
    expect(report.message).toContain(verdict);
    expect(report.message).not.toContain("通过");
  });

  it("preserves the original model failure", async () => {
    const { client, complete } = fixture("unused");
    const error = new Error("model unavailable");
    complete.mockRejectedValueOnce(error);
    await expect(reviewDiff(client, card, "+ change")).rejects.toBe(error);
  });
});
