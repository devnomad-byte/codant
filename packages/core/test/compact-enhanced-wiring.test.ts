/**
 * DDD19 B 组：executeCompact 生产路径——retained 注入+64K 尾保、checkpoint/trace 落库、
 * /context 计数后端化、失败不追加不计数（全注入假模型，零真实模型）。
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as Files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { SessionCompaction } from "../src/ant/session-compaction.js";
import type { SessionEvent, TurnEventSink } from "../src/ant/events.js";
import { RETAINED_MESSAGE_BUDGET } from "../src/ant/compact-enhanced.js";
import type { CompactHook } from "../src/ant/compact-enhanced.js";
import {
  envelopesOf,
  estimateHistoryTokens,
  loadModelHistory,
} from "../src/ant/history-manager.js";
import { HistorySource } from "../src/ant/history-source.js";
import * as GitInfo from "../src/ant/git-info.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import { estimateMessage } from "../src/context/estimate.js";
import { modelViewReferenceSchema, modelViewSchema } from "../src/context/model-view-schema.js";
import { CompactionAudit, runMigrations } from "../src/memory/jobs.js";
import type { ModelClient, ModelTargetIdentity } from "../src/model/client.js";
import type {
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  WireAdapter,
} from "../src/model/types.js";
import * as SandboxExecution from "../src/sandbox/execute.js";
import { SandboxRuntime } from "../src/sandbox/sandbox-runtime.js";
import type { SandboxRuntimeExecution } from "../src/sandbox/sandbox-runtime.js";

let dataDir: string;
const managers = new Set<SessionManager>();
const databases = new Set<DatabaseSync>();
const auditOwners = new Set<CompactionAudit>();
const hookOwners = new Set<HookEngine>();
const audits = new Map<SessionManager, { audit: CompactionAudit; db: DatabaseSync }>();
const readerCloses = new Set<() => Promise<void>>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in compact audit fixture");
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
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof Files>()),
}));

beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  dataDir = mkdtempSync(join(tmpdir(), "codant-cw-data-"));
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
  for (const manager of managers) {
    try {
      await manager.drain();
      if (manager.hasActiveWork) throw new Error("Original compact audit manager remains active");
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
  for (const engine of hookOwners) {
    try {
      engine.close();
      await engine.drain();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0) {
    for (const audit of auditOwners) {
      try {
        audit.close();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 0) {
    for (const db of databases) {
      try {
        db.close();
        if (db.isOpen) throw new Error("Original compact audit database remains open");
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) {
    blockedCleanup = new AggregateError(failures, "Original compact audit owners retained");
    throw blockedCleanup; // No DB close or environment restoration without original owner confirmation.
  }
  managers.clear();
  audits.clear();
  auditOwners.clear();
  hookOwners.clear();
  databases.clear();
  try {
    expect(io.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // Every new directory, raw history and model view is retained as fixture evidence.
});

interface ModelFixture {
  contextWindow?: number;
  complete?: WireAdapter["complete"];
  stream?: WireAdapter["stream"];
  scopeBound?: ModelClient["scopeBound"];
}

function summaryResult(summary: string): NeutralResult {
  return {
    text: `## 任务意图\n${summary}\n## 生效约束\n无\n## 已完成\n无\n## 未知与风险\n无\n## 下一步计划\n无`,
    toolCalls: [],
    usage: {},
    finishReason: "stop",
    model: "m",
  };
}

function fakeModelClient(summary: string, fail = false, options: ModelFixture = {}): ModelClient {
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    complete:
      options.complete ??
      (async (): Promise<NeutralResult> => {
        if (fail) throw new Error("摘要失败");
        return summaryResult(summary);
      }),
    stream:
      options.stream ??
      async function* (): AsyncIterable<NeutralStreamEvent> {
        yield { kind: "finish", reason: "stop" };
      },
  };
  const contextWindow = options.contextWindow ?? 128_000;
  const target: ModelTargetIdentity = {
    version: 1,
    configSource: join(dataDir, "config.toml"),
    alias: "m",
    provider: "mock",
    wire: "openai-chat-completions",
    baseUrl: "http://mock",
    model: "mock-model",
    capabilities: [],
    contextWindow,
    contextBudget: { source: "configured", serviceVerified: false },
    fingerprint: "a".repeat(64),
  };
  return {
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    ...(Object.keys(options).length === 0 ? {} : { readTarget: async () => target }),
    ...(options.scopeBound === undefined ? {} : { scopeBound: options.scopeBound }),
    async bind() {
      return {
        alias: "m",
        provider: "mock",
        wire: "openai-chat-completions",
        baseUrl: "http://mock",
        model: "mock-model",
        apiKey: "k",
        retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
        contextWindow,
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

function newManager(
  summary: string,
  opts: {
    fail?: boolean;
    compactionHooks?: readonly CompactHook[];
    model?: ModelFixture;
    hooks?: HookEngine;
    onCompacted?: () => void;
    eventSink?: TurnEventSink;
  } = {},
): SessionManager {
  const db = new DatabaseSync(join(dataDir, "memory.db"));
  databases.add(db); // Register the original connection before migrations or construction can fail.
  runMigrations(db);
  const audit = new CompactionAudit(db);
  auditOwners.add(audit);
  const eventSink = opts.eventSink;
  const manager = new SessionManager({
    bus: new PheromoneBus(systemClock()),
    modelClient: fakeModelClient(summary, opts.fail, opts.model),
    getMode: () => "full",
    hooks: opts.hooks ?? new HookEngine(undefined),
    compactionAudit: audit,
    ...(eventSink === undefined ? {} : { createSink: () => eventSink }),
    ...(opts.onCompacted === undefined ? {} : { onCompacted: opts.onCompacted }),
    ...(opts.compactionHooks === undefined ? {} : { compactionHooks: opts.compactionHooks }),
  });
  managers.add(manager);
  if (opts.hooks !== undefined) hookOwners.add(opts.hooks);
  audits.set(manager, { audit, db });
  return manager;
}

function workspace(): string {
  const path = mkdtempSync(join(tmpdir(), "codant-cw-ws-"));
  mkdirSync(join(path, ".git"));
  return path;
}

async function fileText(sessionId: string, file = `${sessionId}.jsonl`): Promise<string> {
  const source = await HistorySource.open(
    join(dataDir, "sessions", file),
    undefined,
    undefined,
    (close) => readerCloses.add(close),
  );
  const close = (): Promise<void> => source.close();
  readerCloses.add(close);
  let failure: unknown;
  try {
    let raw = "";
    for await (const line of source.lines()) {
      raw += line.raw;
      if (Buffer.byteLength(raw) > 256 * 1024)
        throw new Error("Compact audit fixture size exceeded");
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
        "Original compact audit reader retained",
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

async function savedView(sessionId: string, expectedReferences = 1) {
  const raw = await fileText(sessionId);
  const rows = rowsOf(raw);
  const references = rows.filter((row) => row.name === "codant_model_view");
  expect(references).toHaveLength(expectedReferences);
  const parsed = references.map((row) => {
    expect(row.role).toBe("system");
    const reference = modelViewReferenceSchema.parse(
      Object.fromEntries(
        Object.entries(row).filter(([key]) => !["ts", "role", "name"].includes(key)),
      ),
    );
    expect(reference.sessionId).toBe(sessionId);
    expect(reference.version).toBe(2);
    if (reference.version !== 2) throw new Error("Expected current compact adoption reference");
    return reference;
  });
  const reference = parsed.at(-1);
  if (reference === undefined) throw new Error("Original compact adoption reference missing");
  const bytes = readFileSync(join(dataDir, "sessions", "views", reference.file));
  expect(bytes.length).toBe(reference.bytes);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(reference.hash);
  const view = modelViewSchema.parse(JSON.parse(bytes.toString("utf8")));
  expect(view.version).toBe(2);
  expect(view.sessionId).toBe(sessionId);
  expect(view.sourceSnapshot).toBe(reference.adoption.sourceSnapshot);
  const arc = await fileText(sessionId, reference.adoption.sourceSnapshot);
  expect(Buffer.byteLength(arc)).toBeGreaterThan(0);
  expect(Buffer.from(raw).subarray(0, Buffer.byteLength(arc)).equals(Buffer.from(arc))).toBe(true);
  expect(rows.some((row) => row.compacted === true)).toBe(false);
  // Strictly verified adoption metadata contains diagnostic previews, never replayable messages.
  const acquiredRows = rows.filter((row) => !references.includes(row));
  for (const row of acquiredRows) {
    if (row.content === undefined) continue; // Context/attempt metadata has no message content.
    expect(typeof row.content).toBe("string");
    expect(row.content).not.toContain("[上下文压缩]");
  }
  return { raw, view, arc, acquiredRows, reference };
}

function auditCount(manager: SessionManager, sessionId: string, expected: number): void {
  const owned = audits.get(manager);
  if (owned === undefined) throw new Error("Original SQL audit owner missing");
  expect(manager.contextBreakdown(sessionId)?.compactCount).toBe(expected);
  expect(owned.audit.count(sessionId)).toBe(expected);
  expect(
    owned.db
      .prepare("SELECT COUNT(*) AS count FROM compaction_checkpoints WHERE session_id=?")
      .get(sessionId),
  ).toMatchObject({ count: expected });
}

const reminderPrefix = "[压缩后的近期文件提示]";

function recentReminders(history: readonly NeutralMessage[]) {
  return history.filter(
    (message) => message.role === "system" && message.content.startsWith(reminderPrefix),
  );
}

function ownedWorkspaceFile(workspaceRoot: string, name: string, content: string): string {
  const path = join(workspaceRoot, name);
  writeFileSync(path, content, { flag: "wx" });
  return path;
}

function fixtureReadHooks() {
  vi.spyOn(SandboxRuntime.prototype, "prepare").mockImplementation(async () => {
    // No native runner is started. The real HookAction still owns its prepare/dispatch/close port.
    return { confirmed: true, stop() {}, async drain() {} } as SandboxRuntimeExecution;
  });
  return vi.spyOn(SandboxExecution, "executeSandboxed").mockImplementation(async (input) => {
    const hook = input.hookInput;
    if (hook === undefined) throw new Error("Unexpected non-hook sandbox call");
    const payload = JSON.parse(hook.stdin) as Record<string, string>;
    expect(payload["tool_name"]).toBe("read_file");
    input.beforeSpawn?.();
    const path = (JSON.parse(payload["tool_input"] ?? "{}") as { path?: string }).path;
    const rejected = hook.event === "pre_tool_use" && path === "denied.txt";
    return {
      stdout: hook.event === "post_tool_use" ? "fixture post hook text" : "",
      stderr: rejected ? "fixture hook denial" : "",
      output: "",
      isError: rejected,
      denied: false,
      timedOut: false,
      assemblyFailure: false,
      exitCode: rejected ? 2 : 0,
      outcome: rejected ? "failed" : "succeeded",
    };
  });
}

it("WIKI-048 rechecks recent file authority and preserves bounded reminders across compaction", async () => {
  const ws = workspace();
  const allowed = ownedWorkspaceFile(ws, "一.txt", "仅本轮可读的中文正文");
  const old = ownedWorkspaceFile(ws, "old.txt", "不应读取的第六个观察");
  const denied = ownedWorkspaceFile(ws, "denied.txt", "不应读取的拒绝正文");
  const budget = ownedWorkspaceFile(ws, "budget.txt", "中".repeat(4_980));
  const gone = join(ws, "gone.txt");
  const outside = join(dataDir, "outside.txt"); // A sibling in this test's private TEMP, not user data.
  writeFileSync(outside, "不应读取的工作区外正文", { flag: "wx" });
  const open = vi.spyOn(Files, "open");
  const opened = () =>
    open.mock.calls
      .map(([path]) => (typeof path === "string" ? resolve(path) : undefined))
      .filter((path) => [allowed, old, denied, budget, gone, outside].includes(path ?? ""));
  const hookCalls = fixtureReadHooks();
  const hooks = new HookEngine({
    pre_tool_use: [{ command: "echo compact-read-fixture", matcher: "^read_file$" }],
    post_tool_use: [{ command: "echo compact-read-fixture", matcher: "^read_file$" }],
  });
  let request = 0;
  const requests: (readonly NeutralMessage[])[] = [];
  const manager = newManager("近期文件的完整摘要", {
    hooks,
    model: {
      stream: async function* (_bound, input) {
        requests.push(input.messages);
        if (++request === 1) {
          yield {
            kind: "tool-call",
            call: { callId: "fixture-read", name: "read_file", arguments: '{"path":"一.txt"}' },
          };
          yield { kind: "finish", reason: "tool_use" };
        } else {
          yield { kind: "text-delta", text: "fixture answer" };
          yield { kind: "finish", reason: "stop" };
        }
      },
    },
  });
  const session = await manager.start(ws);
  await expect(manager.send(session.id, "读取当前授权文件")).resolves.toBe("fixture answer");
  const entry = manager.get(session.id);
  if (entry === undefined) throw new Error("Missing original session owner");
  const state = entry.scout.readFileState;
  const observed = state.getEntry(allowed);
  expect(observed?.version).toBeDefined();
  if (observed === undefined)
    throw new Error("The actual read did not establish a file observation");
  expect(opened()).toEqual([allowed]);
  expect(hookCalls.mock.calls.map(([input]) => input.hookInput?.event)).toEqual([
    "pre_tool_use",
    "post_tool_use",
  ]);
  expect(session.history).toContainEqual(
    expect.objectContaining({
      role: "tool",
      name: "read_file",
      content: expect.stringContaining("仅本轮可读的中文正文"),
    }),
  );
  for (const path of [old, denied, outside, budget, gone]) state.record(path, 1);
  state.record(allowed, observed.mtimeMs, observed.version);
  expect(state.recent().map(({ path }) => path)).toEqual([allowed, gone, budget, outside, denied]);

  await expect(manager.compact(session.id, undefined, { manual: true })).resolves.toMatchObject({
    compacted: true,
  });
  const reminders = recentReminders(session.history);
  expect(reminders).toHaveLength(5);
  expect(reminders.map((message) => message.content)).toEqual([
    expect.stringMatching(/一\.txt[\s\S]*仅本轮可读的中文正文[\s\S]*fixture post hook text/u),
    expect.stringMatching(/gone\.txt[\s\S]*文件不存在或不可读/u),
    expect.stringMatching(/budget\.txt[\s\S]*含路径及包装的读取结果超过提醒预算/u),
    expect.stringMatching(/outside\.txt[\s\S]*观察路径无效或越出当前工作区/u),
    expect.stringMatching(/denied\.txt[\s\S]*工具已被 hook 阻断/u),
  ]);
  const tokens = reminders.map(estimateMessage);
  expect(tokens.every((count) => count <= 5_000)).toBe(true);
  expect(tokens.reduce((total, count) => total + count, 0)).toBeLessThanOrEqual(50_000);
  expect(opened()).toEqual([allowed, allowed, budget]);
  expect(recentReminders(entry.retainedContext.toInjectionMessages())).toEqual([]);
  const adopted = await savedView(session.id);
  expect(
    adopted.view.history
      .filter(({ message }) => recentReminders([message]).length > 0)
      .map(({ source, message }) => ({ source, message })),
  ).toEqual(reminders.map((message) => ({ source: "system", message })));
  const audit = audits.get(manager);
  if (audit === undefined) throw new Error("Missing original audit owner");
  expect(
    audit.db
      .prepare("SELECT compacted_tokens, compacted_messages FROM compaction_checkpoints")
      .get(),
  ).toMatchObject({
    compacted_tokens: estimateHistoryTokens(envelopesOf(session.history)),
    compacted_messages: session.history.length,
  });
  auditCount(manager, session.id, 1);
  const loaded = await loadModelHistory(join(dataDir, "sessions"), session.id);
  expect(loaded.persistentView).toBe(true);
  expect(recentReminders(loaded.items.map(({ message }) => message))).toEqual(reminders);

  const projectReads = opened();
  await expect(manager.send(session.id, "接着回顾，不重新读文件")).resolves.toBe("fixture answer");
  expect(opened()).toEqual(projectReads);
  expect(recentReminders(session.history)).toEqual(reminders);
  expect(recentReminders(requests.at(-1) ?? [])).toContainEqual(
    expect.objectContaining({
      role: "system",
      content: expect.stringContaining("仅本轮可读的中文正文"),
    }),
  );
  await manager.exit(session.id);
  expect(manager.get(session.id)).toBeUndefined();
  const restored = await manager.resume(session.id, ws);
  expect(restored.id).toBe(session.id);
  expect(opened()).toEqual(projectReads);
  expect(recentReminders(restored.history)).toEqual([]);
  auditCount(manager, session.id, 1);
});

function hasCause(error: unknown, expected: Error): boolean {
  return (
    error === expected ||
    (error instanceof Error && hasCause(error.cause, expected)) ||
    (error instanceof AggregateError && error.errors.some((cause) => hasCause(cause, expected)))
  );
}

function hold() {
  const entered = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();
  return { entered, released };
}

it("WIKI-048 preserves recent read errors and live close owners before the next model", async () => {
  const ws = workspace();
  const a = ownedWorkspaceFile(ws, "a.txt", "有限 A 正文");
  const b = ownedWorkspaceFile(ws, "b.txt", "有限 B 正文");
  const aRead = new Error("original A read");
  const aClose = new Error("original A close");
  const bRead = new Error("original B read");
  const bClose = new Error("original B close");
  const summaryA = hold();
  const summaryB = hold();
  const closingA = hold();
  const closingB = hold();
  const globalDrain = hold();
  const steps = [summaryA, summaryB];
  const complete = vi.fn<WireAdapter["complete"]>(async () => {
    const step = steps.shift();
    if (step === undefined) throw new Error("Unexpected additional compact model request");
    step.entered.resolve(undefined);
    await step.released.promise;
    return summaryResult("固定的阶段摘要");
  });
  const stream = vi.fn<WireAdapter["stream"]>(async function* (_bound, input) {
    const warnings = input.messages
      .filter((message) => message.role === "system" && message.content.includes("压缩未完成"))
      .map((message) => message.content);
    throw new Error(`Ordinary model stream must not start: ${warnings.join(", ")}`);
  });
  const adopted = vi.fn();
  const hookCalls = fixtureReadHooks();
  const scopeBound: ModelClient["scopeBound"] = (bound) => bound;
  const manager = newManager("摘要", {
    hooks: new HookEngine({
      post_tool_use: [{ command: "echo compact-read-fixture", matcher: "^read_file$" }],
    }),
    model: { complete, stream, contextWindow: 32_768, scopeBound },
    onCompacted: adopted,
  });
  const firstSession = await manager.start(ws);
  const secondSession = await manager.start(ws);
  const probeSession = await manager.start(ws);
  for (let round = 0; round < 24; round++) {
    firstSession.history.push(
      { role: "user", content: `原任务的第 ${round} 个现场记录` },
      { role: "assistant", content: "既有现场".repeat(350) },
    );
  }
  expect(estimateHistoryTokens(envelopesOf(firstSession.history))).toBeGreaterThan(29_000);
  secondSession.history.push({ role: "user", content: "第二原任务" });
  const firstEntry = manager.get(firstSession.id);
  const secondEntry = manager.get(secondSession.id);
  if (firstEntry === undefined || secondEntry === undefined)
    throw new Error("Original session owners missing");
  firstEntry.scout.readFileState.record(a, 1);
  secondEntry.scout.readFileState.record(b, 1);

  let retiring = false;
  let cancelCause: unknown;
  const opens: string[] = [];
  const openHandles = new Set<Files.FileHandle>();
  const closes = new Map([
    [a, 0],
    [b, 0],
  ]);
  const nativeOpen = Files.open;
  vi.spyOn(Files, "open").mockImplementation(async (...args) => {
    const path = typeof args[0] === "string" ? resolve(args[0]) : undefined;
    if (path !== a && path !== b) return nativeOpen(...args);
    expect(args[1]).toBe("r");
    opens.push(path);
    const file = await nativeOpen(...args);
    openHandles.add(file);
    return new Proxy(file, {
      get(handle, property) {
        if (property === "read") {
          return async () => {
            throw path === a ? aRead : bRead;
          };
        }
        if (property === "close") {
          return async () => {
            const attempt = (closes.get(path) ?? 0) + 1;
            closes.set(path, attempt);
            if (!retiring && path === a && attempt === 1) throw aClose;
            if (!retiring && path === a && attempt === 2) {
              closingA.entered.resolve(undefined);
              await closingA.released.promise;
              throw aClose;
            }
            if (!retiring && path === b && attempt === 1) {
              const execution = secondEntry.execution;
              if (execution === undefined) throw new Error("Original compact execution missing");
              expect((await manager.interrupt(secondSession.id)).ok).toBe(true);
              cancelCause = execution.signal.reason;
              throw bClose;
            }
            if (!retiring && path === b && attempt === 2) {
              closingB.entered.resolve(undefined);
              await closingB.released.promise;
              throw bClose;
            }
            await handle.close();
            openHandles.delete(handle);
          };
        }
        const value: unknown = Reflect.get(handle, property, handle);
        return typeof value === "function" ? value.bind(handle) : value;
      },
    });
  });
  const operations: Promise<unknown>[] = [];
  function own<T>(operation: Promise<T>): Promise<PromiseSettledResult<T>> {
    const observed = operation.then<PromiseSettledResult<T>, PromiseSettledResult<T>>(
      (value) => ({ status: "fulfilled", value }),
      (reason) => ({ status: "rejected", reason }),
    );
    operations.push(observed);
    return observed;
  }
  async function waitFor(step: ReturnType<typeof hold>, running: Promise<unknown>) {
    await Promise.race([
      step.entered.promise,
      running.then((result) => {
        const cause =
          typeof result === "object" && result !== null && "reason" in result
            ? result.reason
            : undefined;
        throw new Error("Operation ended before entering its owned gate", { cause });
      }),
    ]);
  }
  async function failed(
    operation: Promise<PromiseSettledResult<unknown>>,
    read: Error,
    close: Error,
  ): Promise<unknown> {
    const result = await operation;
    if (result.status !== "rejected") throw new Error("Expected failed original compaction");
    expect(hasCause(result.reason, read)).toBe(true);
    expect(hasCause(result.reason, close)).toBe(true);
    return result.reason;
  }

  try {
    const first = own(manager.send(firstSession.id, "自动压缩前确认近期文件"));
    await waitFor(summaryA, first);
    const second = own(manager.compact(secondSession.id, undefined, { manual: true }));
    await waitFor(summaryB, second);

    summaryA.released.resolve(undefined);
    await failed(first, aRead, aClose);
    await closingA.entered.promise;
    expect(closes.get(a)).toBe(2);
    expect(cancelCause).toBeUndefined();
    expect(openHandles.size).toBe(1);
    expect(hookCalls).not.toHaveBeenCalled();

    let followupSettled = false;
    const followup = own(manager.send(firstSession.id, "原关闭未确认，不得发同会话后续请求"));
    void followup.then(() => {
      followupSettled = true;
    });
    // C uses the common model gate while A's automatic physical retry already holds its close.
    const drain = SessionCompaction.prototype.drain;
    vi.spyOn(SessionCompaction.prototype, "drain").mockImplementation(function (
      this: SessionCompaction,
      ...args
    ) {
      const pending = drain.apply(this, args);
      globalDrain.entered.resolve(undefined);
      return pending;
    });
    const probe = own(manager.send(probeSession.id, "独立会话仍须确认原文件关闭"));
    let probeSettled = false;
    void probe.then(() => {
      probeSettled = true;
    });
    await waitFor(globalDrain, probe);
    expect(followupSettled).toBe(false);
    summaryB.released.resolve(undefined);
    await failed(second, bRead, bClose);
    await closingB.entered.promise;
    expect(cancelCause).toBeDefined();
    expect(closes.get(b)).toBe(2);
    expect(openHandles.size).toBe(2);
    closingA.released.resolve(undefined);
    await setImmediate();
    expect(probeSettled).toBe(false);
    expect(closes.get(b)).toBe(2);
    closingB.released.resolve(undefined);
    const probeFailure = await failed(probe, bRead, bClose);
    expect(hasCause(probeFailure, aRead)).toBe(true);
    expect(hasCause(probeFailure, aClose)).toBe(true);
    // B joined the live traversal while C awaited A. C did not start duplicate closes.
    expect([...closes.values()]).toEqual([2, 2]);
    expect(openHandles.size).toBe(2);
    expect(opens).toEqual([a, b]);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(stream).not.toHaveBeenCalled();
    expect(hookCalls).not.toHaveBeenCalled();
    expect(adopted).not.toHaveBeenCalled();
    expect(followupSettled).toBe(false);
    for (const session of [firstSession, secondSession]) {
      expect(
        rowsOf(await fileText(session.id)).some((row) => row.name === "codant_model_view"),
      ).toBe(false);
      auditCount(manager, session.id, 0);
    }
    const views = await Files.readdir(join(dataDir, "sessions", "views")).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    expect(views).toEqual([]);

    // Explicit exit confirms only B. A remains retained for the original global shutdown.
    await manager.exit(secondSession.id);
    expect(manager.get(secondSession.id)).toBeUndefined();
    expect([...closes.values()]).toEqual([2, 3]);
    expect(openHandles.size).toBe(1);
    expect(followupSettled).toBe(false);
    await manager.drain();
    expect((await followup).status).toBe("rejected");
    expect([...closes.values()]).toEqual([3, 3]);
    expect(openHandles.size).toBe(0);
    expect(opens).toEqual([a, b]);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(stream).not.toHaveBeenCalled();
    expect(hookCalls).not.toHaveBeenCalled();
    expect(adopted).not.toHaveBeenCalled();
  } finally {
    retiring = true;
    summaryA.released.resolve(undefined);
    summaryB.released.resolve(undefined);
    closingA.released.resolve(undefined);
    closingB.released.resolve(undefined);
    try {
      manager.stop();
    } finally {
      await Promise.allSettled(operations);
    }
  }
});

it("DDD19 releases the original FIFO only after its automatic read close confirmation", async () => {
  const ws = workspace();
  const filePath = ownedWorkspaceFile(ws, "recent.txt", "本轮专用文件");
  const readFailure = new Error("original failed read");
  const closeFailure = new Error("original unconfirmed close");
  const summary = hold();
  const originalClose = hold();
  const complete = vi.fn<WireAdapter["complete"]>(async () => {
    summary.entered.resolve(undefined);
    await summary.released.promise;
    return summaryResult("本轮确定摘要");
  });
  const stream = vi.fn<WireAdapter["stream"]>(async function* () {
    yield { kind: "text-delta", text: "fixture queued answer" };
    yield { kind: "finish", reason: "stop" };
  });
  const manager = newManager("摘要", {
    model: { complete, stream, scopeBound: (bound) => bound },
  });
  const session = await manager.start(ws);
  session.history.push({ role: "user", content: "压缩前的原始历史" });
  const entry = manager.get(session.id);
  if (entry === undefined) throw new Error("Original SessionEntry missing");
  const current = statSync(filePath, { bigint: true });
  entry.scout.readFileState.record(filePath, Math.floor(Number(current.mtimeNs) / 1e6));

  const nativeOpen = Files.open;
  const handles = new Set<Files.FileHandle>();
  let opens = 0;
  let closeAttempts = 0;
  vi.spyOn(Files, "open").mockImplementation(async (...args) => {
    const file = await nativeOpen(...args);
    if (typeof args[0] !== "string" || resolve(args[0]) !== filePath) return file;
    expect(args[1]).toBe("r");
    opens++;
    handles.add(file);
    return new Proxy(file, {
      get(handle, key) {
        if (key === "read")
          return async () => {
            throw readFailure;
          };
        if (key === "close")
          return async () => {
            closeAttempts++;
            if (closeAttempts === 1) throw closeFailure;
            if (closeAttempts === 2) {
              originalClose.entered.resolve(undefined);
              await originalClose.released.promise;
            }
            await handle.close();
            handles.delete(handle);
          };
        const value: unknown = Reflect.get(handle, key, handle);
        return typeof value === "function" ? value.bind(handle) : value;
      },
    });
  });

  const pending: Promise<unknown>[] = [];
  let deliveredError: unknown;
  try {
    const first = manager.compact(session.id, undefined, { manual: true });
    const firstResult = first.then(
      () => ({ failed: false as const }),
      (error: unknown) => {
        deliveredError = error;
        return { failed: true as const, error };
      },
    );
    pending.push(firstResult);
    await Promise.race([
      summary.entered.promise,
      firstResult.then((result) => {
        throw new Error("Original compact ended before summary", {
          cause: result.failed ? result.error : undefined,
        });
      }),
    ]);
    const nextPrompt = "只执行这一条已排队输入";
    const next = manager.send(session.id, nextPrompt);
    pending.push(next);
    void next.catch(() => undefined);
    expect(stream).not.toHaveBeenCalled();

    summary.released.resolve(undefined);
    await Promise.race([
      originalClose.entered.promise,
      next.then(() => {
        throw new Error("Queue escaped before original close");
      }),
    ]);
    await setImmediate();
    expect(hasCause(deliveredError, readFailure)).toBe(true);
    expect(hasCause(deliveredError, closeFailure)).toBe(true);
    expect(stream).not.toHaveBeenCalled();
    expect(opens).toBe(1);
    expect(closeAttempts).toBe(2);
    expect(handles.size).toBe(1);

    originalClose.released.resolve(undefined);
    await expect(next).resolves.toBe("fixture queued answer");
    const outcome = await firstResult;
    expect(outcome.failed && outcome.error).toBe(deliveredError);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(stream).toHaveBeenCalledTimes(1);
    const request = stream.mock.calls[0]?.[1];
    expect(
      request?.messages.filter(({ role, content }) => role === "user" && content === nextPrompt),
    ).toHaveLength(1);
    expect(await fileText(session.id)).toContain("压缩前的原始历史");
    auditCount(manager, session.id, 0);
    expect(opens).toBe(1);
    expect(closeAttempts).toBe(2);
    expect(handles.size).toBe(0);
    await manager.drain();
  } finally {
    summary.released.resolve(undefined);
    originalClose.released.resolve(undefined);
    try {
      manager.stop();
    } finally {
      await Promise.allSettled(pending);
    }
  }
});

describe("W-HB1 压缩生产链（executeCompact 上岗）", () => {
  it("runs full compact pipeline with hooks and retained injection", async () => {
    const preCalls: Parameters<CompactHook["onPreCompact"]>[0][] = [];
    const postCalls: Parameters<CompactHook["onPostCompact"]>[0][] = [];
    const manager = newManager("完整摘要", {
      compactionHooks: [
        {
          async onPreCompact(input) {
            const raw = await fileText(input.sessionId);
            expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(256 * 1024);
            preCalls.push(input);
          },
          async onPostCompact(input) {
            const adopted = manager.get(input.sessionId)?.session;
            expect(adopted?.history[0]?.content).toContain("[上下文压缩]");
            auditCount(manager, input.sessionId, 1);
            postCalls.push(input);
          },
        },
      ],
    });
    const session = await manager.start(workspace());
    for (let round = 0; round < 33; round += 1) {
      session.history.push(
        { role: "user", content: `第 ${round} 轮：帮我处理任务 ${round} 的详细需求描述` },
        {
          role: "assistant",
          content: `开始处理 ${round}`,
          toolCalls: [
            {
              callId: `c${round}`,
              name: "read_file",
              arguments: JSON.stringify({ path: `src/file${round}.ts` }),
            },
          ],
        },
        { role: "tool", toolCallId: `c${round}`, name: "read_file", content: "x".repeat(6000) },
        { role: "assistant", content: `第 ${round} 轮完成，结果是...` },
      );
    }
    const original = [...session.history],
      originalBytes = JSON.stringify(original);
    expect(estimateHistoryTokens(envelopesOf(original))).toBeGreaterThan(RETAINED_MESSAGE_BUDGET);
    const retained = manager.retainedContextOf(session.id);
    if (retained === undefined) throw new Error("Original retained owner missing");
    retained.recordApproval("edit_file", "src/app.ts", session.id);
    const result = await manager.compact(session.id);
    expect(result).toEqual({ compacted: true });
    expect(preCalls).toHaveLength(1);
    expect(preCalls[0]).toMatchObject({
      trigger: "context-limit",
      phase: "pre-turn",
      messageCount: original.length,
    });
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]?.originalTokens).toBeGreaterThan(postCalls[0]?.compactedTokens ?? Infinity);
    const saved = await savedView(session.id);
    expect(saved.view.history[0]?.source).toBe("compaction-summary");
    expect(saved.view.history[0]?.message.content).toContain("完整摘要");
    expect(saved.view.history[1]?.source).toBe("retained-injection");
    expect(saved.view.history[1]?.message.content).toContain("edit_file");
    expect(saved.view.history.at(-1)?.message.role).toBe("assistant");
    expect(session.history.at(-1)).toBe(original.at(-1));
    expect(saved.view.history.map((item) => item.message)).toEqual(session.history);
    const captured = rowsOf(saved.arc).filter((row) => row.role !== "system");
    expect(captured).toHaveLength(original.length);
    captured.forEach((row, index) => expect(row).toMatchObject(original[index] ?? {}));
    expect(JSON.stringify(original)).toBe(originalBytes);
    auditCount(manager, session.id, 1);
    await manager.exit(session.id);
  });

  it("成功压缩：checkpoint 落库+计数=1；retained 注入进内存视图但不落盘", async () => {
    const ws = workspace();
    const manager = newManager("五段摘要内容");
    const session = await manager.start(ws);
    // Fixture retains paired tool facts; every compact now enters the summary strategy.
    session.history.push({
      role: "assistant",
      content: "读一下",
      toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.history.push({ role: "tool", toolCallId: "c1", name: "read_file", content: "内容" });
    session.history.push({
      role: "assistant",
      content: "读一下",
      toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.history.push({ role: "tool", toolCallId: "c1", name: "read_file", content: "内容" });
    session.history.push({ role: "assistant", content: "答" });
    const original = [...session.history];
    const result = await manager.compact(session.id, undefined, { manual: true });
    expect(result.compacted).toBe(true);
    // 视图首条=摘要标记（executeCompact 的 summaryEnvelope）
    expect(session.history[0]?.content).toContain("[上下文压缩]");
    // retained 注入存在（空实例=无注入行；先放一条审批记录再压缩验证注入）
    // checkpoint 落库：contextBreakdown 计数=1（后端事实源）
    auditCount(manager, session.id, 1);
    const saved = await savedView(session.id);
    const captured = rowsOf(saved.arc).filter((row) => row.role !== "system");
    expect(captured).toHaveLength(original.length);
    captured.forEach((row, index) => expect(row).toMatchObject(original[index] ?? {}));
    expect(saved.view.history.map((item) => item.message)).toEqual(session.history);
    expect(saved.view.history.filter((item) => item.source === "compaction-summary")).toHaveLength(
      1,
    );
    await manager.exit(session.id);
  });

  it("审批记录 → retained 注入进新历史（system 角色，不落盘）", async () => {
    const ws = workspace();
    const manager = newManager("摘要二");
    const session = await manager.start(ws);
    session.history.push({
      role: "assistant",
      content: "读一下",
      toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.history.push({ role: "tool", toolCallId: "c1", name: "read_file", content: "内容" });
    // 模拟审批证据（C 组生产入口=daemon 审批包装；此处经只读访问器直接注入验证压缩链）
    manager.retainedContextOf(session.id)?.add({
      kind: "approval-grant",
      content: "用户已批准 write_file → a.txt（本会话有效）",
      acceptedAt: Date.now(),
      sourceSessionId: session.id,
    });
    await manager.compact(session.id, undefined, { manual: true });
    // 注入进内存视图（system 消息，模型可见）
    const injected = session.history.find(
      (m) => m.role === "system" && m.content.includes("宿主保留的已验证事实"),
    );
    expect(injected?.content).toContain("write_file");
    // 不重放为原消息；合法V2诊断预览仍完整保留。
    const saved = await savedView(session.id);
    for (const row of saved.acquiredRows) {
      if (row.content !== undefined) expect(row.content).not.toContain("宿主保留的已验证事实");
    }
    expect(saved.view.history.map((item) => item.message)).toEqual(session.history);
    expect(
      saved.view.history.some(
        (item) =>
          item.source === "retained-injection" &&
          item.message.role === "system" &&
          item.message.content === injected?.content,
      ),
    ).toBe(true);
    auditCount(manager, session.id, 1);
    await manager.exit(session.id);
  });

  it("失败压缩：断路器计数+1；文件无 compacted 行；audit 计数不加（成功才计）", async () => {
    const ws = workspace();
    const manager = newManager("不该出现", { fail: true });
    const session = await manager.start(ws);
    session.history.push({
      role: "assistant",
      content: "读一下",
      toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.history.push({ role: "tool", toolCallId: "c1", name: "read_file", content: "内容" });
    const original = [...session.history];
    await expect(manager.compact(session.id, undefined, { manual: true })).rejects.toThrow(
      "摘要失败",
    );
    const text = await fileText(session.id);
    expect(text).not.toContain('"compacted":true');
    expect(rowsOf(text).some((row) => row.name === "codant_model_view")).toBe(false);
    expect(session.history).toEqual(original);
    auditCount(manager, session.id, 0);
    await manager.exit(session.id);
  });

  it("二次成功压缩：计数累计（多次 checkpoint）", async () => {
    const ws = workspace();
    const manager = newManager("摘要A");
    const session = await manager.start(ws);
    session.history.push({
      role: "assistant",
      content: "读一下",
      toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    });
    session.history.push({ role: "tool", toolCallId: "c1", name: "read_file", content: "内容" });
    await manager.compact(session.id, undefined, { manual: true });
    auditCount(manager, session.id, 1);
    const first = await savedView(session.id);
    session.history.push({ role: "user", content: "问二" });
    await manager.compact(session.id, undefined, { manual: true });
    auditCount(manager, session.id, 2);
    const second = await savedView(session.id, 2);
    expect(
      Buffer.from(second.raw)
        .subarray(0, Buffer.byteLength(first.raw))
        .equals(Buffer.from(first.raw)),
    ).toBe(true);
    expect(second.view.history.map((item) => item.message)).toEqual(session.history);
    await manager.exit(session.id);
  });

  it("adopts a fresh view when new approval evidence reaches capacity", async () => {
    const events: SessionEvent[] = [];
    const manager = newManager("保留近期许可的摘要", {
      model: { contextWindow: 128_000 },
      eventSink: { emit: (event) => events.push(event) },
    });
    const session = await manager.start(workspace());
    const retained = manager.retainedContextOf(session.id);
    if (retained === undefined) throw new Error("Original retained owner missing");
    for (let index = 1; index <= 8; index++) {
      retained.recordApproval("read_file", `fixture/read-${index}.txt`, session.id);
    }
    session.history.push({ role: "user", content: "核对八份测试材料。" });
    expect(await manager.compact(session.id, undefined, { manual: true })).toEqual({
      compacted: true,
    });
    const first = await savedView(session.id);
    const firstViewPath = join(dataDir, "sessions", "views", first.reference.file);
    const firstBytes = readFileSync(firstViewPath);
    const firstEvidence = first.view.history.filter((item) => item.source === "retained-injection");
    expect(firstEvidence).toHaveLength(8);

    retained.recordApproval("read_file", "fixture/read-9.txt", session.id);
    session.history.push({ role: "user", content: "继续核对第九份测试材料。" });
    const result = await manager.compact(session.id);
    expect(result).toMatchObject({
      compacted: true,
      warning: expect.stringContaining("省略了 1 条较早的宿主证据"),
    });
    expect(events.findLast(({ type }) => type === "compact/completed")).toMatchObject({
      reason: "auto",
      error: result.warning,
    });
    const second = await savedView(session.id, 2);
    const secondEvidence = second.view.history.filter(
      (item) => item.source === "retained-injection",
    );
    expect(secondEvidence).toHaveLength(8);
    expect(secondEvidence.slice(0, 7)).toEqual(firstEvidence.slice(1));
    expect(secondEvidence.at(-1)?.message.content).toContain("fixture/read-9.txt");
    expect(secondEvidence.at(-1)?.message.content).toContain("不新增权限");
    expect(readFileSync(firstViewPath)).toEqual(firstBytes);
    expect(await fileText(session.id, first.reference.adoption.sourceSnapshot)).toBe(first.arc);
    expect(second.raw.startsWith(first.raw)).toBe(true);
    auditCount(manager, session.id, 2);
    await manager.exit(session.id);
  });
});
