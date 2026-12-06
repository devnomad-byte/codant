import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import type { ModelViewFiles } from "../src/ant/model-view.js";
import { memoryArcWorkspace, readMemorySession } from "../src/memory/session-source.js";
import { readMemoryTask } from "../src/memory/task-source.js";
import {
  eligibleMemoryRecords,
  isCandidate,
  recordsToTranscript,
} from "../src/memory/pipeline-candidates.js";
import { memoryEvidenceSchema } from "../src/context/memory-evidence-schema.js";
import { estimateText } from "../src/context/estimate.js";
import { consolidationEvidence } from "../src/memory/consolidation-evidence.js";

const ram = vi.hoisted(() => ({
  lines: [] as string[],
  task: Buffer.alloc(0),
  opened: 0,
  closed: 0,
}));
vi.mock("../src/ant/history-source.js", () => ({
  HistorySource: {
    async open() {
      ram.opened += 1;
      return {
        async *lines() {
          for (const raw of ram.lines) yield { raw };
        },
        async close() {
          ram.closed += 1;
        },
      };
    },
  },
}));
vi.mock("../src/ant/session-history-source.js", () => ({
  historySourceInfo: async () => ({ size: ram.task.length }),
  assertHistorySource: () => undefined,
  readHistoryBytes: async (_file: unknown, offset: number, length: number) =>
    ram.task.subarray(offset, offset + length),
}));

const root = resolve("D:/codant-memory-evidence-fixture/workspace");
const files = {} as ModelViewFiles;
const host = { role: "system", name: "codant_session_context", version: 1, workspaceRoot: root };
const user = { role: "user", content: "请记住这个项目的实际文件约定。" };
const lines = (rows: readonly unknown[]): string[] => rows.map((row) => JSON.stringify(row) + "\n");
const evidence = (records: Parameters<typeof recordsToTranscript>[0], budget = 12_000) =>
  memoryEvidenceSchema.parse(JSON.parse(recordsToTranscript(records, budget)));

beforeEach(() => {
  ram.lines = [];
  ram.task = Buffer.alloc(0);
  ram.opened = 0;
  ram.closed = 0;
});

it("keeps zhipu source observations out of session and Task automatic memory", async () => {
  const source = {
    version: 1,
    state: "observed",
    responseComplete: true,
    batches: [
      {
        kind: "array",
        entries: [
          {
            kind: "source",
            fields: { refer: "ref_1", link: "https://example.invalid/private-source" },
            issues: [],
          },
        ],
        omittedEntries: 0,
      },
    ],
    omittedBatches: 0,
  };
  ram.lines = lines([
    host,
    user,
    { role: "assistant", content: "结果", zhipuSearchObservation: source },
    ...Array.from({ length: 140 }, (_, index) => ({ role: "assistant", content: `尾${index}` })),
  ]);
  const session = await readMemorySession(resolve(root, "zhipu.jsonl"), undefined, files);
  expect(eligibleMemoryRecords(session.records)).toBe(false);
  expect(JSON.stringify(session.records)).not.toContain("private-source");
  ram.lines = lines([
    host,
    user,
    { role: "system", content: "本轮未完成", zhipuSearchObservation: source },
    ...Array.from({ length: 140 }, (_, index) => ({ role: "assistant", content: `尾${index}` })),
  ]);
  expect(
    eligibleMemoryRecords(
      (await readMemorySession(resolve(root, "zhipu.jsonl"), undefined, files)).records,
    ),
  ).toBe(false);

  const capture = {
    version: 1 as const,
    taskId: "task",
    rootTaskId: "task",
    agentId: "agent",
    generation: 1,
    workspaceRoot: root,
    status: "completed" as const,
    title: "真实任务",
  };
  const messages = [user, { role: "assistant", content: "结果" }];
  const rows = messages.map((message, index) => ({
    ...capture,
    source: "worker-task-history",
    recordId: `row-${index}`,
    ...message,
    ...(index === 1 ? { zhipuSearchObservation: source } : {}),
    envelope: { id: `row-${index}`, source: "original", message },
    message,
  }));
  ram.task = Buffer.from(lines(rows).join(""));
  const task = await readMemoryTask(root, capture, files);
  expect(task.eligible).toBe(false);
  expect(JSON.stringify(task.records)).not.toContain("private-source");
  const marker = { role: "system", content: "联网请求可能已发送" };
  const answer = { role: "assistant", content: "结果" };
  const plainAnswer = {
    ...capture,
    source: "worker-task-history",
    recordId: "row-answer",
    ...answer,
    envelope: { id: "row-answer", source: "assistant", message: answer },
    message: answer,
  };
  ram.task = Buffer.from(lines([rows[0], plainAnswer]).join(""));
  expect((await readMemoryTask(root, capture, files)).eligible).toBe(true);
  ram.task = Buffer.from(
    lines([
      rows[0],
      {
        ...capture,
        source: "worker-task-history",
        recordId: "row-marker",
        ...marker,
        envelope: { id: "row-marker", source: "system", message: marker },
        message: marker,
        observation: { kind: "hosted-search-dispatch-unconfirmed" },
      },
      plainAnswer,
    ]).join(""),
  );
  expect((await readMemoryTask(root, capture, files)).eligible).toBe(false);
  ram.task = Buffer.from(
    lines([
      rows[0],
      {
        ...capture,
        source: "worker-task-history",
        recordId: "row-marker",
        ...marker,
        envelope: { id: "row-marker", source: "system", message: marker },
        message: marker,
        zhipuSearchObservation: source,
      },
      plainAnswer,
    ]).join(""),
  );
  expect((await readMemoryTask(root, capture, files)).eligible).toBe(false);
  ram.task = Buffer.from(
    lines([
      rows[0],
      { ...plainAnswer, observation: { kind: "model-partial", hostedDispatchUnconfirmed: true } },
    ]).join(""),
  );
  expect((await readMemoryTask(root, capture, files)).eligible).toBe(false);
  ram.task = Buffer.from(lines([rows[0], { ...rows[1], zhipuSearchObservation: null }]).join(""));
  await expect(readMemoryTask(root, capture, files)).rejects.toThrow("Task搜索来源记录无效");
  ram.lines = lines([
    host,
    user,
    { role: "assistant", content: "结果", zhipuSearchObservation: null },
  ]);
  await expect(readMemorySession(resolve(root, "zhipu.jsonl"), undefined, files)).rejects.toThrow(
    "会话搜索来源记录无效",
  );
  ram.lines = lines([
    host,
    user,
    { role: "system", content: "失败", zhipuSearchObservation: null },
  ]);
  await expect(readMemorySession(resolve(root, "zhipu.jsonl"), undefined, files)).rejects.toThrow(
    "会话搜索来源记录无效",
  );
  expect(ram.opened).toBe(ram.closed);
});

it("retains native source eligibility across session and arc preview trimming", async () => {
  const native = {
    version: 1,
    wire: "openai-responses",
    source: { provider: "fixture", endpoint: "https://example.invalid/search", model: "fixture" },
    blocks: [{ type: "web_search_call", value: "private-native-block" }],
    replayable: false,
  };
  const firstUser = { ...user, name: "web_search" };
  ram.lines = lines([
    host,
    firstUser,
    { role: "assistant", content: "结果", nativeSearch: native },
    ...Array.from({ length: 140 }, (_, index) => ({ role: "assistant", content: `尾${index}` })),
  ]);
  const originalHash = createHash("sha256").update(ram.lines.join("")).digest("hex");
  for (const path of [resolve(root, "native.jsonl"), resolve(root, "native.arc-1.jsonl")]) {
    const source = await readMemorySession(path, undefined, files);
    expect(source.watermark).toBe(`sha256-v1:${originalHash}`);
    expect(source.records[0]?.content).toBe(firstUser.content);
    expect(source.records.some((record) => record.externalSource === true)).toBe(true);
    expect(eligibleMemoryRecords(source.records)).toBe(false);
    expect(JSON.stringify(source.records)).not.toContain("private-native-block");
    if (path.includes(".arc-")) expect(memoryArcWorkspace(source, root)).toBe(root);
  }
  expect(createHash("sha256").update(ram.lines.join("")).digest("hex")).toBe(originalHash);
  expect(ram.opened).toBe(ram.closed);
});

it("keeps the original compacted-first arc boundary after retaining a native source", async () => {
  ram.lines = lines([
    host,
    {
      role: "assistant",
      content: "来源未知",
      compacted: true,
      nativeSearch: {
        version: 1,
        wire: "anthropic-messages",
        source: { provider: "unknown", endpoint: "https://invalid.invalid/", model: "unknown" },
        blocks: [{ type: "codant_private_tool_closed_v1" }],
        replayable: false,
      },
    },
    user,
    ...Array.from({ length: 140 }, (_, index) => ({ role: "assistant", content: `尾${index}` })),
  ]);
  const source = await readMemorySession(resolve(root, "native.arc-1.jsonl"), undefined, files);
  expect(source.records[0]?.compacted).toBe(true);
  expect(eligibleMemoryRecords(source.records)).toBe(false);
  expect(() => memoryArcWorkspace(source, root)).toThrow("压缩来源包含未知模型视图");
  expect(ram.opened).toBe(ram.closed);
});

it("rejects malformed native source metadata and preserves ordinary legacy eligibility", async () => {
  for (const nativeSearch of [null, "private-native-block", {}, { version: 1 }]) {
    ram.lines = lines([host, user, { role: "assistant", content: "结果", nativeSearch }]);
    await expect(
      readMemorySession(resolve(root, "native.jsonl"), undefined, files),
    ).rejects.toThrow("会话原生来源记录无效，未登记已处理");
  }
  const nested = "[".repeat(15_000) + "0" + "]".repeat(15_000);
  const tooDeep =
    '{"role":"assistant","content":"结果","nativeSearch":' +
    '{"version":1,"wire":"openai-responses",' +
    '"source":{"provider":"fixture","endpoint":"https://example.invalid/","model":"fixture"},' +
    '"blocks":[{"type":"web_search_call","nested":' +
    nested +
    '}],"replayable":false}}\n';
  ram.lines = [...lines([host, user]), tooDeep];
  await expect(readMemorySession(resolve(root, "native.jsonl"), undefined, files)).rejects.toThrow(
    "会话原生来源记录无效，未登记已处理",
  );
  ram.lines = lines([host, user, { role: "assistant", content: "仅本地结果", searchCalls: [] }]);
  const legacy = await readMemorySession(resolve(root, "legacy.jsonl"), undefined, files);
  expect(eligibleMemoryRecords(legacy.records)).toBe(true);
  expect(ram.opened).toBe(ram.closed);
});

it("pairs original same-name calls and reversed results without exposing IDs or arguments", async () => {
  const assistant = {
    role: "assistant",
    content: "读取两次文件。",
    toolCalls: [
      { callId: "private-call-one", name: "read_file", arguments: '{"path":"private-name.txt"}' },
      {
        callId: "private-call-two",
        name: "read_file",
        arguments: '{"path":"codant-path-v1:ImZvbw=="}',
      },
    ],
  };
  ram.lines = lines([
    host,
    user,
    assistant,
    { role: "tool", name: "read_file", toolCallId: "private-call-two", content: "第二次结果" },
    { role: "tool", name: "read_file", toolCallId: "private-call-one", content: "第一次结果" },
  ]);
  const expectedHash = createHash("sha256").update(ram.lines.join("")).digest("hex");
  for (const path of [resolve(root, "session.jsonl"), resolve(root, "session.arc-1.jsonl")]) {
    const source = await readMemorySession(path, undefined, files);
    if (path.includes(".arc-")) expect(memoryArcWorkspace(source, root)).toBe(root);
    expect(source.watermark).toBe(`sha256-v1:${expectedHash}`);
    const result = evidence(source.records);
    const calls = result.records.find((record) => record.role === "assistant")?.toolCalls;
    const results = result.records.filter((record) => record.role === "tool");
    expect(calls?.[0]?.pairing).toEqual(results[1]?.toolResult);
    expect(calls?.[1]?.pairing).toEqual(results[0]?.toolResult);
    expect(calls?.[0]?.pairing.status).toBe("paired");
    expect(calls?.[0]?.pairing).not.toEqual(calls?.[1]?.pairing);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("private-call");
    expect(serialized).not.toContain("private-name.txt");
    expect(serialized).not.toContain("codant-path-v1:");
    expect(result.toolArguments).toBe("omitted");
  }
  expect(ram.opened).toBe(ram.closed);
  expect(
    isCandidate({
      title: "临时引用",
      type: "project",
      importance: 5,
      content: "[[memory-call:2:0]]",
    }),
  ).toBe(false);
});

it("keeps missing, duplicate, separated, and budget-omitted counterparts uncertain", async () => {
  const manyCalls = Array.from({ length: 32 }, (_, index) => ({
    callId: `unique-${index}`,
    name: "read_file",
  }));
  ram.lines = lines([
    host,
    user,
    { role: "assistant", content: "重复结果", toolCalls: [{ callId: "dup", name: "read_file" }] },
    { role: "tool", name: "read_file", toolCallId: "dup", content: "一" },
    { role: "tool", name: "read_file", toolCallId: "dup", content: "二" },
    {
      role: "assistant",
      content: "跨边界",
      toolCalls: [{ callId: "boundary", name: "read_file" }],
    },
    { role: "system", content: "不进入视图但仍是批次边界" },
    { role: "tool", name: "read_file", toolCallId: "boundary", content: "三" },
    { role: "assistant", content: "旧记录", toolCalls: [{ name: "read_file" }] },
    { role: "tool", name: "read_file", content: "四" },
    {
      role: "assistant",
      content: "重复调用ID",
      toolCalls: [
        { callId: "duplicate-call", name: "read_file" },
        { callId: "duplicate-call", name: "read_file" },
      ],
    },
    { role: "tool", name: "read_file", toolCallId: "duplicate-call", content: "五" },
    {
      role: "assistant",
      content: "超长ID",
      toolCalls: [{ callId: "z".repeat(256) + "A", name: "read_file" }],
    },
    { role: "tool", name: "read_file", toolCallId: "z".repeat(256) + "B", content: "六" },
    { role: "assistant", content: "长结果", toolCalls: manyCalls },
    { role: "tool", name: "read_file", toolCallId: "unique-0", content: "长".repeat(2500) },
  ]);
  const source = await readMemorySession(resolve(root, "legacy.jsonl"), undefined, files);
  const all = evidence(source.records);
  const unknown = all.records.filter((record) => record.role === "tool").slice(0, 6);
  expect(unknown.every((record) => record.toolResult?.status === "unknown")).toBe(true);
  expect(all.records.at(-1)).toMatchObject({
    contentTruncated: true,
    toolResult: { status: "paired" },
  });
  const limited = evidence(source.records, 800);
  const last = limited.records.find((record) => record.contentPreview.startsWith("长"));
  expect(last?.toolResult).toEqual({ status: "counterpart_omitted" });
  expect(JSON.stringify(limited).length).toBeLessThanOrEqual(800);
  const compacted = consolidationEvidence(recordsToTranscript(source.records));
  expect(compacted).toBeDefined();
  if (compacted === undefined) throw new Error("Expected bounded consolidation evidence");
  const stageTwo = memoryEvidenceSchema.parse(JSON.parse(compacted));
  expect(estimateText(compacted)).toBeLessThanOrEqual(900);
  expect(stageTwo.omittedRecords).toBeGreaterThan(0);
  expect(stageTwo.records.at(-1)?.toolResult).toEqual({ status: "counterpart_omitted" });
  expect(ram.opened).toBe(ram.closed);
});

it("retains verified Task pairings while preserving its strict source gate", async () => {
  const capture = {
    version: 1 as const,
    taskId: "task",
    rootTaskId: "task",
    agentId: "agent",
    generation: 1,
    workspaceRoot: root,
    status: "completed" as const,
    title: "真实任务",
  };
  const messages = [
    user,
    {
      role: "assistant",
      content: "读取文件",
      toolCalls: [
        { callId: "task-private-id", name: "read_file", arguments: '{"secret":"hidden"}' },
        { callId: "task-private-id-two", name: "unknown-private-tool" },
      ],
    },
    { role: "tool", name: "read_file", toolCallId: "task-private-id", content: "读取结果" },
    {
      role: "tool",
      name: "unknown-private-tool",
      toolCallId: "task-private-id-two",
      content: "完成",
    },
  ];
  const rows = messages.map((message, index) => ({
    ...capture,
    source: "worker-task-history",
    recordId: `row-${index}`,
    ...message,
    envelope: { id: `row-${index}`, source: "original", message },
    message,
  }));
  ram.task = Buffer.from(lines(rows).join(""));
  const result = await readMemoryTask(root, capture, files);
  expect(result.eligible).toBe(true);
  expect(result.source.watermark).toBe(
    `sha256-v1:${createHash("sha256").update(ram.task).digest("hex")}`,
  );
  const view = evidence(result.records);
  expect(view.records[1]?.toolCalls?.[0]?.pairing).toEqual(view.records[2]?.toolResult);
  expect(view.records[2]?.toolResult?.status).toBe("paired");
  expect(view.records[1]?.toolCalls?.[1]).toMatchObject({ name: "[其他工具]" });
  expect(view.records[1]?.toolCalls?.[1]?.pairing).toEqual(view.records[3]?.toolResult);
  expect(view.records[3]?.name).toBe("[其他工具]");
  expect(JSON.stringify(view)).not.toMatch(/task-private-id|secret|hidden|unknown-private-tool/u);

  const invalidTool = { role: "tool", name: "read_file", toolCallId: "other", content: "读取结果" };
  const mismatch = {
    ...rows[2],
    ...invalidTool,
    envelope: { id: "row-2", source: "original", message: invalidTool },
    message: invalidTool,
  };
  ram.task = Buffer.from(lines([rows[0], rows[1], mismatch, rows[3]]).join(""));
  await expect(readMemoryTask(root, capture, files)).rejects.toThrow("Task工具结果缺原调用来源");
  expect(ram.opened).toBe(ram.closed);
});
