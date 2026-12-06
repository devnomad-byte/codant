/**
 * DDD19 C 组：RetainedContext 接线——审批通过记录/拒绝不记/会话隔离/压缩重注入在场
 * （SessionManager 审批包装层；全注入，零网络零真实模型）。
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import type { ExecutionControl } from "../src/bus/execution-state.js";
import { SessionManager } from "../src/ant/session.js";
import { HistorySource } from "../src/ant/history-source.js";
import * as GitInfo from "../src/ant/git-info.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import { modelViewReferenceSchema, modelViewSchema } from "../src/context/model-view-schema.js";
import type { ApprovalDecision, ApprovalRequest } from "../src/ant/worker.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralResult, NeutralStreamEvent, WireAdapter } from "../src/model/types.js";

let dataDir: string;
const managers = new Set<SessionManager>();
const operations = new Set<Promise<unknown>>();
const readerCloses = new Set<() => Promise<void>>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in retained wiring fixture");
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
  if (managers.size !== 0 || operations.size !== 0 || readerCloses.size !== 0)
    throw new Error("Original retained fixture owners remain; refusing another data root");
  dataDir = mkdtempSync(join(tmpdir(), "codant-rw-data-"));
  vi.stubEnv("CODANT_DATA_DIR", dataDir);
  vi.stubGlobal("fetch", io.denied);
  vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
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
  await Promise.allSettled(operations); // Original accepted send/start/exit/compact operations only.
  for (const manager of managers) {
    try {
      await manager.drain();
      if (manager.hasActiveWork) throw new Error("Original retained manager remains active");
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
    blockedCleanup = new AggregateError(failures, "Original retained fixture owners retained");
    throw blockedCleanup; // Keep original owners/causes and environment; refuse another fixture root.
  }
  managers.clear();
  operations.clear();
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // Preserve all new workspace/data directories and original histories as fixture evidence.
});

function own<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.catch(() => undefined); // Caller still awaits the same original result/cause.
  return operation;
}

function workspace(withSource = false): string {
  const path = mkdtempSync(join(tmpdir(), "codant-rw-ws-"));
  mkdirSync(join(path, ".git"));
  if (withSource) mkdirSync(join(path, "src"));
  return path;
}

async function rawHistory(path: string): Promise<string> {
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
      if (Buffer.byteLength(raw) > 256 * 1024)
        throw new Error("Retained fixture audit size exceeded");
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
        "Original retained audit reader retained",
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

function fakeModelClient(script: NeutralStreamEvent[][]): ModelClient {
  let call = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(): Promise<NeutralResult> {
      return {
        text: "## 任务意图\n摘要\n## 生效约束\n无\n## 已完成\n无\n## 未知与风险\n无\n## 下一步计划\n无",
        toolCalls: [],
        usage: {},
        finishReason: "stop",
        model: "m",
      };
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

function newManager(decisions: ApprovalDecision[]): {
  manager: SessionManager;
  requests: ApprovalRequest[];
} {
  return newManagerWithScript(decisions, [
    [
      { kind: "text-delta", text: "ok" },
      { kind: "finish", reason: "stop" },
    ],
  ]);
}

function newManagerWithScript(
  decisions: ApprovalDecision[],
  script: NeutralStreamEvent[][],
): {
  manager: SessionManager;
  requests: ApprovalRequest[];
  bus: PheromoneBus;
  ownerId: string;
  approvalSnapshots: Map<string, ExecutionControl>;
} {
  const requests: ApprovalRequest[] = [];
  const approvalSnapshots = new Map<string, ExecutionControl>();
  const bus = new PheromoneBus(systemClock());
  const ownerId = randomUUID();
  let call = 0;
  const manager = new SessionManager({
    bus,
    modelClient: fakeModelClient(script),
    getMode: () => "confirm",
    hooks: new HookEngine(undefined),
    approvalHandler: async (request) => {
      requests.push(request);
      const decision = decisions[Math.min(call, decisions.length - 1)] ?? "denied";
      call += 1;
      const execution = request.execution;
      if (execution === undefined) throw new Error("Original approval execution identity missing");
      const identity = {
        actionId: execution.actionId,
        agentId: execution.agentId,
        generation: execution.generation,
        fingerprint: execution.fingerprint,
        approvalId: request.approvalId,
        ownerId,
      };
      bus.requestApproval(execution.taskId, identity);
      bus.decideApproval(execution.taskId, { ...identity, decision });
      const observed = bus.executionControl(execution.taskId);
      if (observed === undefined || observed.approval === undefined)
        throw new Error("Original decided approval snapshot missing");
      approvalSnapshots.set(request.approvalId, structuredClone(observed));
      return decision;
    },
  });
  managers.add(manager);
  return { manager, requests, bus, ownerId, approvalSnapshots };
}

function writeScript(): NeutralStreamEvent[][] {
  return [
    [
      {
        kind: "tool-call",
        call: {
          callId: "call-1",
          name: "write_file",
          arguments: JSON.stringify({ path: "src/a.ts", content: "x" }),
        },
      },
      { kind: "finish", reason: "tool_use" },
    ],
    [
      { kind: "text-delta", text: "完成" },
      { kind: "finish", reason: "stop" },
    ],
  ];
}

describe("W-HC1 审批记录接线", () => {
  it("approved 经真实审批链记录证据；denied 不记", async () => {
    const ws = workspace(true);
    // 真实链：worker 工具轮请求 write_file（confirm=ask）→ SessionManager 包装的
    // approvalHandler → decision=approved → retainedContext.recordApproval
    const { manager, requests, bus, ownerId, approvalSnapshots } = newManagerWithScript(
      ["approved"],
      writeScript(),
    );
    const session = await own(manager.start(ws));
    await own(manager.send(session.id, "写一下 src/a.ts"));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tool).toBe("write_file");
    const request = requests[0],
      execution = request?.execution;
    if (request === undefined || execution === undefined)
      throw new Error("Original approved request missing");
    const control = bus.executionControl(execution.taskId);
    const approved = approvalSnapshots.get(request.approvalId);
    if (approved === undefined) throw new Error("Original approved host snapshot missing");
    expect(approved.approval).toMatchObject({
      state: "decided",
      decision: "approved",
      source: "interactive",
      actionId: execution.actionId,
      agentId: execution.agentId,
      generation: execution.generation,
      fingerprint: execution.fingerprint,
      approvalId: request.approvalId,
      ownerId,
    });
    expect(control?.approval).toBeUndefined(); // Original successful settlement consumes this approval.
    expect(control?.receipt).toMatchObject({
      outcome: "succeeded",
      actionId: execution.actionId,
      agentId: execution.agentId,
      generation: execution.generation,
      fingerprint: execution.fingerprint,
    });
    const retained = manager.retainedContextOf(session.id);
    expect(
      retained?.facts.some((f) => f.kind === "approval-grant" && f.content.includes("src/a.ts")),
    ).toBe(true);
    const written = session.history.find(
      (message) => message.role === "tool" && message.name === "write_file",
    );
    expect(written?.content).toContain("已写入 " + join(ws, "src", "a.ts") + "（1 字符）");
    expect(written?.content).toContain("文件状态已更新");
    expect(written?.content).not.toMatch(/(?:无需|不要)(?:重读|读取|重复读取|重新读取)/u);
    expect(readFileSync(join(ws, "src", "a.ts"), "utf8")).toBe("x");
    await own(manager.exit(session.id));

    // 独立工作区/会话实际请求 denied，不能复用上次已写入的目标或授权。
    const deniedWs = workspace(true);
    const {
      manager: denied,
      requests: deniedRequests,
      bus: deniedBus,
      ownerId: deniedOwnerId,
    } = newManagerWithScript(["denied"], writeScript());
    const deniedSession = await own(denied.start(deniedWs));
    await own(denied.send(deniedSession.id, "写一下 src/a.ts"));
    expect(deniedRequests).toHaveLength(1);
    expect(deniedRequests[0]?.tool).toBe("write_file");
    const deniedRequest = deniedRequests[0],
      deniedExecution = deniedRequest?.execution;
    if (deniedRequest === undefined || deniedExecution === undefined)
      throw new Error("Original denied request missing");
    const deniedControl = deniedBus.executionControl(deniedExecution.taskId);
    expect(deniedControl?.approval).toMatchObject({
      state: "decided",
      decision: "denied",
      source: "interactive",
      actionId: deniedExecution.actionId,
      agentId: deniedExecution.agentId,
      generation: deniedExecution.generation,
      fingerprint: deniedExecution.fingerprint,
      approvalId: deniedRequest.approvalId,
      ownerId: deniedOwnerId,
    });
    expect(deniedControl?.receipt).toBeUndefined();
    const refusal = deniedSession.history.find(
      (message) => message.role === "tool" && message.name === "write_file",
    );
    expect(refusal?.content).toContain("操作被用户拒绝（Denied）");
    expect(
      denied
        .retainedContextOf(deniedSession.id)
        ?.facts.filter((fact) => fact.kind === "approval-grant"),
    ).toEqual([]);
    expect(existsSync(join(deniedWs, "src", "a.ts"))).toBe(false);
    await own(denied.exit(deniedSession.id));
  });

  it("会话隔离：两个会话各自实例，互不可见", async () => {
    const ws = workspace();
    const { manager } = newManager(["approved"]);
    const s1 = await own(manager.start(ws));
    const s2 = await own(manager.start(ws));
    const r1 = manager.retainedContextOf(s1.id);
    const r2 = manager.retainedContextOf(s2.id);
    expect(r1).toBeDefined();
    expect(r2).toBeDefined();
    expect(r1).not.toBe(r2);
    r1?.add({
      kind: "user-directive",
      content: "s1 的指令",
      acceptedAt: Date.now(),
      sourceSessionId: s1.id,
    });
    expect(r1?.size).toBe(1);
    expect(r2?.size).toBe(0);
    await own(manager.exit(s1.id));
    await own(manager.exit(s2.id));
  });

  it("压缩重注入：retained 证据出现在压缩后的模型视图（不落盘）", async () => {
    const ws = workspace();
    const { manager } = newManager(["approved"]);
    const session = await own(manager.start(ws));
    session.history.push({ role: "user", content: "问" });
    session.history.push({
      role: "assistant",
      content: "读",
      toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.history.push({ role: "tool", toolCallId: "c1", name: "read_file", content: "内容" });
    manager.retainedContextOf(session.id)?.add({
      kind: "approval-grant",
      content: "用户已批准 edit_file → b.ts（本会话有效）",
      acceptedAt: Date.now(),
      sourceSessionId: session.id,
    });
    const original = [...session.history];
    const result = await own(manager.compact(session.id, undefined, { manual: true }));
    expect(result.compacted).toBe(true);
    const injected = session.history.find(
      (m) => m.role === "system" && m.content.includes("宿主保留的已验证事实"),
    );
    expect(injected?.content).toContain("edit_file");
    const raw = await rawHistory(join(dataDir, "sessions", `${session.id}.jsonl`));
    const rows = rowsOf(raw);
    const references = rows.filter((row) => row.name === "codant_model_view");
    expect(references).toHaveLength(1);
    const row = references[0];
    expect(row?.role).toBe("system");
    const reference = modelViewReferenceSchema.parse(
      Object.fromEntries(
        Object.entries(row ?? {}).filter(([key]) => !["ts", "role", "name"].includes(key)),
      ),
    );
    expect(reference.sessionId).toBe(session.id);
    expect(reference.version).toBe(2);
    if (reference.version !== 2) throw new Error("Expected current retained model-view reference");
    const bytes = readFileSync(join(dataDir, "sessions", "views", reference.file));
    expect(bytes.length).toBe(reference.bytes);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(reference.hash);
    const view = modelViewSchema.parse(JSON.parse(bytes.toString("utf8")));
    expect(view.sessionId).toBe(session.id);
    expect(view.version).toBe(2);
    expect(view.sourceSnapshot).toBe(reference.adoption.sourceSnapshot);
    expect(view.history.map((item) => item.message)).toEqual(session.history);
    expect(
      view.history.some(
        (item) =>
          item.source === "retained-injection" &&
          item.message.role === "system" &&
          item.message.content === injected?.content,
      ),
    ).toBe(true);
    const arc = await rawHistory(join(dataDir, "sessions", reference.adoption.sourceSnapshot));
    expect(Buffer.byteLength(arc)).toBeGreaterThan(0);
    expect(Buffer.from(raw).subarray(0, Buffer.byteLength(arc)).equals(Buffer.from(arc))).toBe(
      true,
    );
    const acquired = rowsOf(arc).filter((entry) => entry.role !== "system");
    expect(acquired).toHaveLength(original.length);
    acquired.forEach((entry, index) => expect(entry).toMatchObject(original[index] ?? {}));
    // Only the strictly verified adoption row is metadata; retain its diagnostic preview unchanged.
    for (const message of rows.filter((entry) => !references.includes(entry))) {
      if (message.content === undefined) continue;
      expect(message.content).not.toContain("宿主保留的已验证事实");
      expect(message.content).not.toContain("[上下文压缩]");
    }
    await own(manager.exit(session.id));
  });
});
