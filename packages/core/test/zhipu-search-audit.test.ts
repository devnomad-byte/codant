import { expect, it } from "vitest";
import { appendModelStep, recordFailedModelStep } from "../src/ant/model-step.js";
import { recordOf } from "../src/ant/history-record.js";
import { withheldZhipuSearchObservation } from "../src/ant/zhipu-search-audit.js";
import { McpOutputFailure, McpOutputGuard } from "../src/ant/mcp-output-guard.js";
import { createMcpProjection } from "../src/mcp/redaction.js";
import { modelViewSchema } from "../src/context/model-view-schema.js";
import type { NeutralMessage, NeutralResult } from "../src/model/types.js";
import type { ZhipuSearchObservation } from "../src/model/zhipu-search-observation.js";

const observation: ZhipuSearchObservation = {
  version: 1,
  state: "observed",
  responseComplete: true,
  batches: [
    {
      kind: "array",
      entries: [
        {
          kind: "source",
          fields: { refer: "ref_1", link: "https://example.invalid/one", title: "来源" },
          issues: [],
        },
      ],
      omittedEntries: 0,
    },
  ],
  omittedBatches: 0,
};

it("keeps zhipu sources in the raw record without changing the strict legacy model view", () => {
  const history: NeutralMessage[] = [];
  appendModelStep({ text: "答复", toolCalls: [], zhipuSearchObservation: observation }, history);
  const assistant = history[0];
  if (assistant?.role !== "assistant") throw new Error("missing assistant");
  const raw = recordOf(assistant, "assistant", { id: "row-1", createdAt: 1 });
  expect(raw.zhipuSearchObservation).toEqual(observation);
  expect(assistant.content).toBe("答复");
  expect(JSON.stringify(assistant)).not.toContain("example.invalid");
  expect(
    modelViewSchema.safeParse({
      version: 2,
      kind: "codant-model-view",
      sessionId: "session-1",
      createdAt: 1,
      sourceSnapshot: "session-1.arc-1.jsonl",
      input: { algorithm: "sha256-json-v1", hash: "a".repeat(64), messageCount: 1 },
      history: [{ id: "row-1", createdAt: 1, source: "assistant", message: assistant }],
    }).success,
  ).toBe(true);
});

it("keeps incomplete zhipu source facts but withholds protected values", () => {
  const withheld = withheldZhipuSearchObservation(observation);
  expect(withheld).toEqual({
    version: 1,
    state: "observed",
    responseComplete: false,
    batches: [],
    omittedBatches: 1,
  });
  const history: NeutralMessage[] = [];
  recordFailedModelStep(
    { text: "", toolCalls: [], zhipuSearchObservation: withheld },
    history,
    "中断",
  );
  const failure = history[0];
  if (failure?.role !== "system") throw new Error("missing failure");
  expect(history).toHaveLength(1);
  expect(recordOf(failure, "system", { id: "row-2", createdAt: 1 }).zhipuSearchObservation).toEqual(
    withheld,
  );
});

it("omits sensitive or unsafe zhipu source fields before writing history", () => {
  const history: NeutralMessage[] = [];
  appendModelStep(
    {
      text: "答复",
      toolCalls: [],
      zhipuSearchObservation: {
        ...observation,
        batches: [
          {
            kind: "array",
            entries: [
              {
                kind: "source",
                fields: {
                  refer: "ref_1",
                  link: "https://example.invalid/?token=fixture_secret_123",
                  title: "链接 https://example.invalid/#access_token=fixture_secret_456",
                  content: "fixture_unlabelled_source_content",
                  icon: "javascript:fixture_secret_789",
                },
                issues: [],
              },
            ],
            omittedEntries: 0,
          },
        ],
      },
    },
    history,
  );
  const assistant = history[0];
  if (assistant?.role !== "assistant") throw new Error("missing assistant");
  const raw = recordOf(assistant, "assistant", { id: "row-private", createdAt: 1 });
  const saved = raw.zhipuSearchObservation?.batches[0]?.entries[0];
  expect(saved?.fields).toEqual({ refer: "ref_1" });
  expect(saved?.issues).toEqual([
    { field: "link", reason: "privacy" },
    { field: "title", reason: "privacy" },
    { field: "content", reason: "privacy" },
    { field: "icon", reason: "privacy" },
  ]);
  expect(JSON.stringify(raw)).not.toContain("fixture_secret");
  expect(JSON.stringify(raw)).not.toContain("fixture_unlabelled_source_content");
});

it("preserves a bounded long zhipu source link without weakening its privacy checks", () => {
  const link = `https://example.invalid/${"a".repeat(9_000)}`;
  const history: NeutralMessage[] = [];
  appendModelStep(
    {
      text: "答复",
      toolCalls: [],
      zhipuSearchObservation: {
        ...observation,
        batches: [
          {
            kind: "array",
            entries: [
              { kind: "source", fields: { refer: "ref_1", link }, issues: [] },
              { kind: "source", fields: { link: `${link}?token=fixture_secret` }, issues: [] },
            ],
            omittedEntries: 0,
          },
        ],
      },
    },
    history,
  );
  const assistant = history[0];
  if (assistant?.role !== "assistant") throw new Error("missing assistant");
  const entries = recordOf(assistant, "assistant", { id: "row-long", createdAt: 1 })
    .zhipuSearchObservation?.batches[0]?.entries;
  expect(entries?.[0]?.fields.link).toBe(link);
  expect(entries?.[1]?.fields.link).toBeUndefined();
  expect(entries?.[1]?.issues).toContainEqual({ field: "link", reason: "privacy" });
});

it("withholds encoded nested credentials in source URLs and titles", () => {
  const hidden = encodeURIComponent(
    encodeURIComponent("https://other.invalid/#access_token=fixture_secret_nested"),
  );
  const history: NeutralMessage[] = [];
  appendModelStep(
    {
      text: "答复",
      toolCalls: [],
      zhipuSearchObservation: {
        ...observation,
        batches: [
          {
            kind: "array",
            entries: [
              {
                kind: "source",
                fields: {
                  refer: "ref_1",
                  link: `https://example.invalid/?next=${hidden}`,
                  title: `来源 https://example.invalid/?next=${hidden}`,
                  media: "https://example.invalid/?query=hello%20world",
                },
                issues: [],
              },
              {
                kind: "source",
                fields: {
                  link: "https://example.invalid/?next=signature%3Dfixture_sig_123",
                  title: "https://example.invalid/?next=x-amz-credential%253Dfixture_cred_123",
                },
                issues: [],
              },
            ],
            omittedEntries: 0,
          },
        ],
      },
    },
    history,
  );
  const assistant = history[0];
  if (assistant?.role !== "assistant") throw new Error("missing assistant");
  const raw = recordOf(assistant, "assistant", { id: "row-nested", createdAt: 1 });
  const saved = raw.zhipuSearchObservation?.batches[0]?.entries[0];
  expect(saved?.fields).toEqual({
    refer: "ref_1",
    media: "https://example.invalid/?query=hello%20world",
  });
  expect(saved?.issues).toContainEqual({ field: "link", reason: "privacy" });
  expect(saved?.issues).toContainEqual({ field: "title", reason: "privacy" });
  expect(JSON.stringify(raw)).not.toContain("fixture_secret_nested");
  const signed = raw.zhipuSearchObservation?.batches[0]?.entries[1];
  expect(signed?.fields).toEqual({});
  expect(signed?.issues).toContainEqual({ field: "link", reason: "privacy" });
  expect(signed?.issues).toContainEqual({ field: "title", reason: "privacy" });
  expect(JSON.stringify(raw)).not.toContain("fixture_sig_123");
  expect(JSON.stringify(raw)).not.toContain("fixture_cred_123");
});

it("bounds the zhipu audit projection after privacy markings expand", () => {
  const sensitive = {
    kind: "source" as const,
    fields: {
      refer: "token=x",
      link: "token=x",
      title: "token=x",
      media: "token=x",
      publish_date: "token=x",
      icon: "token=x",
    },
    issues: [],
  };
  const large = { kind: "source" as const, fields: { title: "a".repeat(14_000) }, issues: [] };
  const source: ZhipuSearchObservation = {
    ...observation,
    batches: [
      ...Array.from({ length: 7 }, () => ({
        kind: "array" as const,
        entries: Array.from({ length: 50 }, () => sensitive),
        omittedEntries: 0,
      })),
      { kind: "array", entries: Array.from({ length: 8 }, () => large), omittedEntries: 0 },
    ],
  };
  const history: NeutralMessage[] = [];
  appendModelStep({ text: "答复", toolCalls: [], zhipuSearchObservation: source }, history);
  const assistant = history[0];
  if (assistant?.role !== "assistant") throw new Error("missing assistant");
  const saved = recordOf(assistant, "assistant", {
    id: "row-large",
    createdAt: 1,
  }).zhipuSearchObservation;
  expect(saved?.batches.reduce((count, batch) => count + batch.omittedEntries, 0)).toBeGreaterThan(
    0,
  );
  expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThan(256 * 1024);
  expect(JSON.stringify(saved)).not.toContain("token=x");
});

it("checks zhipu source fields with the existing MCP output guard", () => {
  const guard = new McpOutputGuard([createMcpProjection(["fixture_mcp_secret_9472"])]);
  const result: NeutralResult = {
    text: "答复",
    toolCalls: [],
    usage: {},
    finishReason: "stop",
    model: "fixture",
    zhipuSearchObservation: {
      ...observation,
      batches: [
        {
          kind: "array",
          entries: [
            {
              kind: "source",
              fields: { link: "https://example.invalid/fixture_mcp_secret_9472" },
              issues: [],
            },
          ],
          omittedEntries: 0,
        },
      ],
    },
  };
  expect(() => guard.assertSafe(result)).toThrow(McpOutputFailure);
});
