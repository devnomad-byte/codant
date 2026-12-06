/**
 * DDD19 A 组：append-only 地基——增量追加/独立压缩视图与采用引用/
 * resume 恢复/旧格式与请求配对投影（全注入假模型，零网络零真实模型）。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { HistorySource } from "../src/ant/history-source.js";
import { SessionHistoryReader } from "../src/ant/session-history-reader.js";
import { envelope, loadModelHistory, toModelMessages } from "../src/ant/history-manager.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import { normalizeHistory, projectHistory } from "../src/context/history-view.js";
import { buildRequestView, retainedContextFits } from "../src/context/request-view.js";
import {
  DESKTOP_IMAGE_ASSEMBLY_RECORD,
  desktopImageAssembly,
} from "../src/context/desktop-image-fact.js";
import { modelViewReferenceSchema, modelViewSchema } from "../src/context/model-view-schema.js";
import * as GitInfo from "../src/ant/git-info.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralResult, NeutralStreamEvent, WireAdapter } from "../src/model/types.js";

let dataDir: string;
const roots: string[] = [];
const managers = new Set<SessionManager>();
const readerCloses = new Set<() => Promise<void>>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in history wiring fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));

beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  dataDir = mkdtempSync(join(tmpdir(), "codant-hw-data-"));
  roots.push(dataDir);
  vi.stubEnv("CODANT_DATA_DIR", dataDir);
  vi.stubGlobal("fetch", io.denied);
});

afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const manager of managers) {
    try {
      manager.stop();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const manager of managers) {
    try {
      await manager.drain();
      if (manager.hasActiveWork) throw new Error("Original history manager remains active");
    } catch (error) {
      failures.push(error);
    }
  }
  for (const close of readerCloses) {
    try {
      await close();
      readerCloses.delete(close);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    blockedCleanup = new AggregateError(failures, "Original history fixture owners retained");
    throw blockedCleanup;
  }
  managers.clear();
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

function fakeModelClient(script: NeutralStreamEvent[][], summaryText = "摘要"): ModelClient {
  let call = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(): Promise<NeutralResult> {
      return { text: summaryText, toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
    },
    async *stream(): AsyncIterable<NeutralStreamEvent> {
      const events = script[Math.min(call, script.length - 1)] ?? [];
      call += 1;
      for (const event of events) yield event;
    },
  };
  return {
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    async bind() {
      return {
        alias: "m",
        provider: "mock",
        wire: "openai-chat-completions",
        baseUrl: "http://mock",
        model: "mock-model",
        apiKey: "k",
        retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
        contextWindow: 128_000,
      };
    },
    adapterFor() {
      return adapter;
    },
    async resolveWebSearch() {
      return { mode: "none", reason: "mock" } as const;
    },
    beginForeground: () => ({ attach() {}, release() {} }),
  } as unknown as ModelClient;
}

function newManager(script: NeutralStreamEvent[][], summaryText = "摘要"): SessionManager {
  const manager = new SessionManager({
    bus: new PheromoneBus(systemClock()),
    modelClient: fakeModelClient(script, summaryText),
    getMode: () => "full",
    hooks: new HookEngine(undefined),
  });
  managers.add(manager);
  return manager;
}

function sessionFile(sessionId: string): string {
  return join(dataDir, "sessions", `${sessionId}.jsonl`);
}

async function auditRaw(path: string): Promise<string> {
  const source = await HistorySource.open(path, undefined, undefined, (close) =>
    readerCloses.add(close),
  );
  const close = (): Promise<void> => source.close();
  readerCloses.add(close);
  let failure: unknown;
  try {
    let raw = "";
    for await (const line of source.lines()) {
      raw += line.raw;
      if (Buffer.byteLength(raw) > 256 * 1024) throw new Error("Fixture audit size exceeded");
    }
    return raw;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await close();
      readerCloses.delete(close);
    } catch (error) {
      throw new AggregateError(
        failure === undefined ? [error] : [failure, error],
        "Original audit reader retained",
      );
    }
  }
}

function rowsOf(raw: string): Record<string, unknown>[] {
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const validSummary =
  "## 任务意图\n摘要：继续当前问答。\n## 生效约束\n保留原始历史。\n## 已完成\n已获取前序消息。\n## 未知与风险\n尚未发布。\n## 下一步计划\n继续后续问答。";

function savedView(raw: string, sessionId: string) {
  const references = rowsOf(raw).filter((row) => row.name === "codant_model_view");
  expect(references).toHaveLength(1);
  expect(references[0]?.role).toBe("system");
  const reference = modelViewReferenceSchema.parse(
    Object.fromEntries(
      Object.entries(references[0] ?? {}).filter(([key]) => !["ts", "role", "name"].includes(key)),
    ),
  );
  expect(reference.sessionId).toBe(sessionId);
  expect(reference.version).toBe(2);
  if (reference.version !== 2) throw new Error("Expected current adoption reference");
  const bytes = readFileSync(join(dataDir, "sessions", "views", reference.file));
  expect(bytes.length).toBe(reference.bytes);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(reference.hash);
  const view = modelViewSchema.parse(JSON.parse(bytes.toString("utf8")));
  expect(view.sessionId).toBe(sessionId);
  expect(view.version).toBe(2);
  expect(view.sourceSnapshot).toBe(reference.adoption.sourceSnapshot);
  expect(reference.adoption.checkpoint.trigger).toBe("user-requested");
  const summaries = view.history.filter((item) => item.source === "compaction-summary");
  expect(summaries).toHaveLength(1);
  expect(summaries[0]?.message.content).toContain(validSummary);
  return { reference, view };
}

describe("W-HA1 增量追加（send 后只 append 新行）", () => {
  it("appends trusted desktop image assembly once, exposes it to the cold reader and keeps it out of replay", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "codant-hw-desktop-"));
    roots.push(workspace);
    mkdirSync(join(workspace, ".git"));
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const manager = newManager([
      [
        { kind: "text-delta", text: "Original answer" },
        { kind: "finish", reason: "stop" },
      ],
    ]);
    const session = await manager.start(workspace);
    await manager.send(session.id, "Original question");
    const path = sessionFile(session.id);
    const original = await auditRaw(path);
    const captured = {
      version: 1,
      source: "host-desktop-image",
      phase: "captured",
      actionId: randomUUID(),
      grantId: randomUUID(),
      targetId: randomUUID(),
      taskId: randomUUID(),
      generation: 1,
      toolCallId: "clipboard-call",
      turnId: "original-turn",
      image: {
        version: 1,
        sourceSessionId: session.id,
        file: randomUUID() + ".png",
        mime: "image/png",
        sizeBytes: 1125,
        sha256: "a".repeat(64),
      },
      width: 384,
      height: 144,
      recordedAt: 1,
    } as const;
    const assembly = desktopImageAssembly(captured, "mock-model");
    const active = manager.get(session.id)?.session;
    if (active === undefined) throw new Error("Original live session missing");
    active.history.push(assembly, {
      role: "system",
      content: JSON.stringify({ ...captured, phase: "assembled", model: "spoofed" }),
    });
    expect(normalizeHistory([assembly])).toEqual([]);
    expect(toModelMessages([envelope(assembly, "system")])).toEqual([]);
    expect(projectHistory([assembly], 1).dropped).toBe(0);
    const input = { bound: { contextWindow: 128_000 }, castePrompt: "Original worker" };
    const originalPrompt = { role: "user", content: "Original question" } as const;
    const withAudit = { ...input, history: [originalPrompt, assembly] };
    expect(buildRequestView(withAudit)).toEqual(
      buildRequestView({ ...input, history: [originalPrompt] }),
    );
    expect(retainedContextFits(withAudit)).toBe(true);
    await manager.exit(session.id);

    const saved = await auditRaw(path);
    expect(saved.startsWith(original)).toBe(true);
    const rows = rowsOf(saved.slice(original.length));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      role: "system",
      name: DESKTOP_IMAGE_ASSEMBLY_RECORD,
      toolCallId: captured.toolCallId,
      desktopImageAssembly: {
        ...captured,
        phase: "assembled",
        model: "mock-model",
        recordedAt: expect.any(Number),
      },
    });
    const sessions = join(dataDir, "sessions");
    const reader = await SessionHistoryReader.open(sessions, session.id, "sessions");
    const close = () => reader.close();
    readerCloses.add(close);
    const page = await reader.read(0);
    expect(page.fragments).toContainEqual(
      expect.objectContaining({
        kind: "text",
        field: "content",
        text: "宿主图片已组装入模型请求（384×144）",
      }),
    );
    await close();
    readerCloses.delete(close);
    const reopened = await loadModelHistory(sessions, session.id);
    expect(reopened.items.map((item) => item.message.content)).toEqual([
      "Original question",
      "Original answer",
    ]);
    expect(await auditRaw(path)).toBe(saved);
  });

  it("两轮 send：文件逐轮增长且首行不被改写；system 不落盘", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-hw-ws-"));
    roots.push(ws);
    mkdirSync(join(ws, ".git"));
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const manager = newManager([
      [
        { kind: "text-delta", text: "答一" },
        { kind: "finish", reason: "stop" },
      ],
      [
        { kind: "text-delta", text: "答二" },
        { kind: "finish", reason: "stop" },
      ],
    ]);
    const session = await manager.start(ws);
    const messagesOf = (raw: string): Record<string, unknown>[] => {
      const rows = raw
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const metadata = rows.filter(
        (row) => row.role === "system" && row.name === "codant_session_context",
      );
      expect(metadata).toHaveLength(1);
      expect(metadata[0]).toMatchObject({
        role: "system",
        name: "codant_session_context",
        version: 1,
        workspaceRoot: ws,
      });
      const messages = rows.filter((row) => row !== metadata[0]);
      expect(messages.some((row) => row.role === "system")).toBe(false);
      return messages;
    };
    await manager.send(session.id, "问一");
    const firstRaw = await auditRaw(sessionFile(session.id));
    const afterFirst = messagesOf(firstRaw);
    expect(afterFirst.map((r) => r.role)).toEqual(["user", "assistant"]);
    await manager.send(session.id, "问二");
    const secondRaw = await auditRaw(sessionFile(session.id));
    const afterSecond = messagesOf(secondRaw);
    expect(afterSecond.map((r) => r.role)).toEqual(["user", "assistant", "user", "assistant"]);
    // Include the exact metadata and all original message bytes across segments.
    const firstBytes = Buffer.from(firstRaw);
    expect(Buffer.byteLength(secondRaw)).toBeGreaterThan(firstBytes.length);
    expect(Buffer.from(secondRaw).subarray(0, firstBytes.length).equals(firstBytes)).toBe(true);
    expect(readerCloses.size).toBe(0);
    await manager.exit(session.id);
  });
});

describe("W-HA2 原始审计与独立模型视图（不重写文件）", () => {
  it("compact 后：原始审计全保留+独立模型视图与采用引用", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-hw-ws2-"));
    roots.push(ws);
    mkdirSync(join(ws, ".git"));
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const manager = newManager(
      [
        [
          { kind: "text-delta", text: "回答内容" },
          { kind: "finish", reason: "stop" },
        ],
      ],
      validSummary,
    );
    const session = await manager.start(ws);
    await manager.send(session.id, "问题");
    // G8 零摘要重置对无工具短历史生效——补一轮工具消息确保走 LLM 策略
    session.history.push({
      role: "assistant",
      content: "读一下",
      toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.history.push({ role: "tool", toolCallId: "c1", name: "read_file", content: "内容" });
    await manager.send(session.id, "继续");
    const beforeCompact = Buffer.from(await auditRaw(sessionFile(session.id)));
    const originalMessages = [...session.history];
    const result = await manager.compact(session.id, undefined, { manual: true });
    expect(result.compacted).toBe(true);
    const afterRaw = await auditRaw(sessionFile(session.id));
    expect(Buffer.from(afterRaw).subarray(0, beforeCompact.length).equals(beforeCompact)).toBe(
      true,
    );
    const appended = rowsOf(Buffer.from(afterRaw).subarray(beforeCompact.length).toString());
    expect(appended.map((row) => [row.role, row.name])).toEqual([
      ["system", "codant_compaction_attempt"],
      ["system", "codant_model_view"],
    ]);
    expect(rowsOf(afterRaw).some((row) => row.compacted === true)).toBe(false);
    const { reference, view } = savedView(afterRaw, session.id);
    expect(view.input.messageCount).toBe(originalMessages.length);
    expect(view.input.hash).toBe(
      createHash("sha256").update(JSON.stringify(originalMessages)).digest("hex"),
    );
    const arc = Buffer.from(
      await auditRaw(join(dataDir, "sessions", reference.adoption.sourceSnapshot)),
    );
    expect(arc.equals(beforeCompact)).toBe(true);
    // 压缩后再 send：新消息追加在尾部（视图继续）
    await manager.send(session.id, "继续");
    const continued = await auditRaw(sessionFile(session.id));
    expect(
      Buffer.from(continued).subarray(0, Buffer.byteLength(afterRaw)).equals(Buffer.from(afterRaw)),
    ).toBe(true);
    const tail = rowsOf(Buffer.from(continued).subarray(Buffer.byteLength(afterRaw)).toString());
    expect(tail.map((r) => r.role)).toEqual(["user", "assistant"]);
    await manager.exit(session.id);
  });
});

describe("W-HA3 resume 尾扫视图", () => {
  it("压缩后 resume：恢复独立模型视图与后续消息，继续输入不重放旧史", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-hw-ws3-"));
    roots.push(ws);
    mkdirSync(join(ws, ".git"));
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const manager = newManager(
      [
        [
          { kind: "text-delta", text: "旧回答" },
          { kind: "finish", reason: "stop" },
        ],
      ],
      validSummary,
    );
    const session = await manager.start(ws);
    await manager.send(session.id, "旧问题");
    session.history.push({
      role: "assistant",
      content: "读一下",
      toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.history.push({ role: "tool", toolCallId: "c1", name: "read_file", content: "内容" });
    const originalRaw = Buffer.from(await auditRaw(sessionFile(session.id)));
    const originalMessages = [...session.history];
    expect((await manager.compact(session.id, undefined, { manual: true })).compacted).toBe(true);
    const adoptedRaw = await auditRaw(sessionFile(session.id));
    const { reference, view } = savedView(adoptedRaw, session.id);
    expect(view.input.messageCount).toBe(originalMessages.length);
    const arc = Buffer.from(
      await auditRaw(join(dataDir, "sessions", reference.adoption.sourceSnapshot)),
    );
    expect(arc.subarray(0, originalRaw.length).equals(originalRaw)).toBe(true);
    const acquired = rowsOf(arc.toString()).filter((row) => row.role !== "system");
    expect(acquired).toHaveLength(originalMessages.length);
    expect(acquired.some((row) => row.role === "tool" && row.toolCallId === "c1")).toBe(true);
    await manager.send(session.id, "新问题");
    const expectedHistory = [...session.history];
    await manager.exit(session.id);
    const resumed = await manager.resume(session.id, ws);
    expect(resumed.history).toEqual(expectedHistory);
    // 视图首条=压缩摘要标记（user 角色+[上下文压缩] 前缀）
    const first = resumed.history[0];
    expect(first?.role).toBe("user");
    expect(first?.content).toContain("[上下文压缩]");
    expect(first?.content).toContain("摘要");
    // 压缩点后的新问答在视图内
    const contents = resumed.history.map((m) => (m.role !== "tool" ? m.content : ""));
    expect(contents.some((c) => typeof c === "string" && c.includes("新问题"))).toBe(true);
    expect(resumed.id).toBe(session.id);
    const fileBefore = await auditRaw(sessionFile(resumed.id));
    expect(Buffer.from(fileBefore).subarray(0, originalRaw.length).equals(originalRaw)).toBe(true);
    expect(rowsOf(fileBefore).some((row) => row.compacted === true)).toBe(false);
    // resume 后继续对话：增量追加从视图尾起（不重复落盘旧内容）
    await manager.send(resumed.id, "恢复后问题");
    const fileAfter = await auditRaw(sessionFile(resumed.id));
    expect(
      Buffer.from(fileAfter)
        .subarray(0, Buffer.byteLength(fileBefore))
        .equals(Buffer.from(fileBefore)),
    ).toBe(true);
    const appended = rowsOf(
      Buffer.from(fileAfter).subarray(Buffer.byteLength(fileBefore)).toString(),
    );
    // 恢复后的新 resident 首次落盘会追加精确宿主元数据；它不是重放的旧消息。
    expect(appended).toHaveLength(3);
    expect(appended[0]).toMatchObject({
      role: "system",
      name: "codant_session_context",
      version: 1,
      workspaceRoot: ws,
    });
    expect(Object.keys(appended[0] ?? {}).sort()).toEqual([
      "name",
      "role",
      "ts",
      "version",
      "workspaceRoot",
    ]);
    expect(Number.isSafeInteger(appended[0]?.ts)).toBe(true);
    expect(appended.slice(1).map((row) => row.role)).toEqual(["user", "assistant"]);
    await manager.exit(resumed.id);
  });

  it("无压缩点的旧文件：全量回放（兼容）", async () => {
    const sessionsDirPath = join(dataDir, "sessions");
    mkdirSync(sessionsDirPath, { recursive: true });
    writeFileSync(
      join(sessionsDirPath, "chat-legacy.jsonl"),
      [
        JSON.stringify({ ts: 1, role: "user", content: "旧问" }),
        JSON.stringify({ ts: 2, role: "assistant", content: "旧答" }),
      ].join("\n") + "\n",
    );
    const originalRaw = readFileSync(join(sessionsDirPath, "chat-legacy.jsonl"));
    const manager = newManager([
      [
        { kind: "text-delta", text: "ok" },
        { kind: "finish", reason: "stop" },
      ],
    ]);
    const resumed = await manager.resume("chat-legacy", dataDir);
    expect(resumed.history.map((m) => m.role)).toEqual(["user", "assistant"]);
    await manager.exit(resumed.id);
    expect(
      readFileSync(join(sessionsDirPath, "chat-legacy.jsonl"))
        .subarray(0, originalRaw.length)
        .equals(originalRaw),
    ).toBe(true);
  });

  it("多个压缩点：取最后一个", async () => {
    const sessionsDirPath = join(dataDir, "sessions");
    mkdirSync(sessionsDirPath, { recursive: true });
    writeFileSync(
      join(sessionsDirPath, "chat-multi.jsonl"),
      [
        JSON.stringify({ ts: 1, role: "user", content: "q1" }),
        JSON.stringify({ ts: 2, role: "user", content: "摘要一", compacted: true }),
        JSON.stringify({ ts: 3, role: "user", content: "q2" }),
        JSON.stringify({ ts: 4, role: "assistant", content: "a2" }),
        JSON.stringify({ ts: 5, role: "user", content: "摘要二", compacted: true }),
        JSON.stringify({ ts: 6, role: "user", content: "q3" }),
      ].join("\n") + "\n",
    );
    const originalRaw = readFileSync(join(sessionsDirPath, "chat-multi.jsonl"));
    const manager = newManager([]);
    const resumed = await manager.resume("chat-multi", dataDir);
    const contents = resumed.history.map((m) => (m.role !== "tool" ? m.content : ""));
    expect(contents).toEqual([expect.stringContaining("摘要二"), "q3"]);
    await manager.exit(resumed.id);
    expect(
      readFileSync(join(sessionsDirPath, "chat-multi.jsonl"))
        .subarray(0, originalRaw.length)
        .equals(originalRaw),
    ).toBe(true);
  });

  it("损坏行跳过 + 孤儿 toolCalls 配对修复（占位进视图）", async () => {
    const sessionsDirPath = join(dataDir, "sessions");
    mkdirSync(sessionsDirPath, { recursive: true });
    writeFileSync(
      join(sessionsDirPath, "chat-broken.jsonl"),
      [
        JSON.stringify({ ts: 1, role: "user", content: "q" }),
        "{broken json line",
        JSON.stringify({
          ts: 2,
          role: "assistant",
          content: "调用中",
          toolCalls: [{ callId: "c-1", name: "read_file", arguments: '{"path":"a"}' }],
        }),
        JSON.stringify({ ts: 3, role: "user", content: "q2" }),
      ].join("\n") + "\n",
    );
    const originalRaw = readFileSync(join(sessionsDirPath, "chat-broken.jsonl"));
    const manager = newManager([]);
    const resumed = await manager.resume("chat-broken", dataDir);
    // Only the request projection repairs the pair; raw/restored facts remain acquired facts.
    expect(resumed.history.some((message) => message.role === "tool")).toBe(false);
    expect(
      resumed.history.some(
        (message) =>
          message.role === "assistant" && message.toolCalls?.some((call) => call.callId === "c-1"),
      ),
    ).toBe(true);
    const projected = normalizeHistory(resumed.history).flatMap((batch) => batch.messages);
    const placeholder = projected.find(
      (m) => m.role === "tool" && m.toolCallId === "c-1" && m.content.includes("工具调用未完成"),
    );
    expect(placeholder).toBeDefined();
    expect(resumed.history.some((message) => message.role === "tool")).toBe(false);
    await manager.exit(resumed.id);
    expect(
      readFileSync(join(sessionsDirPath, "chat-broken.jsonl"))
        .subarray(0, originalRaw.length)
        .equals(originalRaw),
    ).toBe(true);
  });
});
