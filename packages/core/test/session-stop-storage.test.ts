/** Original stop/storage scenarios, with real Worker/history/close owners and bounded RAM ports. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BusStorageError } from "../src/bus/command-draft.js";
import { estimateMessage } from "../src/context/estimate.js";
import { buildCompactRequest } from "../src/context/compact-request.js";
import {
  antMailRecord,
  hasAntMailData,
  projectAntMailData,
  readAntMail,
  readAntMailProjection,
} from "../src/context/ant-mail-context.js";
import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { AntRegistry } from "../src/ant/registry.js";
import { SessionCompaction } from "../src/ant/session-compaction.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import { loadModelHistory } from "../src/ant/history-manager.js";
import { Mailbox } from "../src/ant/mailbox.js";
import { stageMailboxDelivery } from "../src/ant/worker-message.js";
import { HistorySource, readHistoryExact } from "../src/ant/history-source.js";
import * as CompactSession from "../src/ant/compact-session.js";
import * as GitInfo from "../src/ant/git-info.js";
import type { SessionManagerDeps } from "../src/ant/session-types.js";
import type { SessionEvent } from "../src/ant/events.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type { ModelClient } from "../src/model/client.js";
import type { BoundModel, NeutralResult, WireAdapter } from "../src/model/types.js";

const owners = new Set<{ manager: SessionManager; registry: AntRegistry }>();
const operations = new Set<Promise<unknown>>();
const gates = new Set<() => void>();
const readerCloses = new Set<() => Promise<void>>();
const intervals = new Map<NodeJS.Timeout, () => void>();
const faults = new Set<() => void>();
let blockedCleanup: AggregateError | undefined;
const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in Session storage fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: external.denied,
  spawnSync: external.denied,
  exec: external.denied,
  execSync: external.denied,
  execFile: external.denied,
  execFileSync: external.denied,
  fork: external.denied,
}));

beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (
    owners.size ||
    operations.size ||
    gates.size ||
    readerCloses.size ||
    intervals.size ||
    faults.size
  )
    throw new Error("Original Session storage owners retained");
  external.denied.mockClear();
  const set = globalThis.setInterval,
    clear = globalThis.clearInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation((callback, delay, ...args) => {
    if (args.length) throw new Error("Unexpected interval arguments in bounded fixture");
    const handle = set(callback, delay);
    intervals.set(handle, () => callback());
    return handle;
  });
  vi.spyOn(globalThis, "clearInterval").mockImplementation((handle) => {
    clear(handle);
    if (typeof handle === "object" && handle !== null) intervals.delete(handle);
  });
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const { manager } of owners) {
    try {
      manager.stop();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const disable of faults) disable();
  for (const release of gates) release();
  await Promise.allSettled([...operations]);
  for (const { manager, registry } of owners) {
    try {
      await own(manager.drain());
      if (manager.hasActiveWork || manager.activeTurns || registry.list().length)
        throw new Error("Original Session manager/registry remains active");
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const close of readerCloses) {
    try {
      await own(close());
      readerCloses.delete(close);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (intervals.size) failures.push(new Error("Original interval handle not cleared by its owner"));
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original Session storage resources retained");
    throw blockedCleanup;
  }
  owners.clear();
  operations.clear();
  gates.clear();
  faults.clear();
  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // Keep every new fixture and audit byte; no timer wipe, forced close or directory removal.
});
function own<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}
function setup(
  options: Pick<SessionManagerDeps, "onFatal" | "compactionHooks" | "mailbox"> & {
    contextWindow?: number;
    onEvent?: (event: SessionEvent) => void;
  } = {},
) {
  const data = mkdtempSync(join(tmpdir(), "codant-stop-storage-data-"));
  const ws = mkdtempSync(join(tmpdir(), "codant-stop-storage-ws-"));
  mkdirSync(join(ws, ".git"));
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubGlobal("fetch", external.denied);
  vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
  const events: SessionEvent[] = [];
  const complete = vi.fn(async (): Promise<NeutralResult> => ({
    text: "## 任务意图\n安全问答\n## 生效约束\n无工具\n## 已完成\n无\n## 未知与风险\n无\n## 下一步计划\n继续问答",
    toolCalls: [],
    usage: {},
    finishReason: "stop",
    model: "fixture",
  }));
  const stream = vi.fn<WireAdapter["stream"]>(async function* () {
    yield { kind: "text-delta", text: "done" };
    yield { kind: "finish", reason: "stop" };
  });
  const adapter: WireAdapter = { wire: "openai-chat-completions", complete, stream };
  const model = {
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    readTarget: async () => ({ contextWindow: options.contextWindow ?? 128_000 }),
    bind: async () => ({
      alias: "m",
      provider: "fixture",
      wire: "openai-chat-completions",
      baseUrl: "http://fixture.invalid",
      model: "fixture",
      apiKey: "fixture",
      contextWindow: options.contextWindow ?? 128_000,
      retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    }),
    scopeBound: (bound: BoundModel) => bound,
    adapterFor: () => adapter,
    resolveWebSearch: async () => ({ mode: "none", reason: "fixture" }) as const,
    beginForeground: () => ({ attach() {}, release() {} }),
  } as unknown as ModelClient;
  const bus = new PheromoneBus(systemClock()),
    registry = new AntRegistry();
  const manager = new SessionManager({
    bus,
    registry,
    modelClient: model,
    hooks: new HookEngine(undefined),
    compactionHooks: options.compactionHooks ?? [],
    ...(options.mailbox === undefined ? {} : { mailbox: options.mailbox }),
    ...(options.onFatal === undefined ? {} : { onFatal: options.onFatal }),
    createSink: () => ({
      emit: (event) => {
        events.push(event);
        options.onEvent?.(event);
      },
    }),
  });
  owners.add({ manager, registry });
  return { manager, bus, registry, ws, data, stream, complete, events };
}
async function historyBytes(data: string, id: string): Promise<Buffer> {
  const reader = await own(
    HistorySource.open(join(data, "sessions", id + ".jsonl"), undefined, undefined, (close) =>
      readerCloses.add(close),
    ),
  );
  const close = () => reader.close();
  readerCloses.add(close);
  try {
    const size = Number((await own(reader.stat({ bigint: true }))).size);
    if (!Number.isSafeInteger(size) || size <= 0 || size > 512 * 1024)
      throw new Error("Original history outside fixture bound");
    return await own(readHistoryExact(reader, 0, size));
  } finally {
    await own(close());
    readerCloses.delete(close);
  }
}

function preservesCause(observed: unknown, original: Error): boolean {
  const pending = [observed],
    seen = new Set<unknown>();
  while (pending.length) {
    const current = pending.pop();
    if (current === original) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    if (seen.size > 32) throw new Error("Cause graph exceeds fixture bound");
    if (current instanceof Error && current.cause !== undefined) pending.push(current.cause);
    if (current instanceof AggregateError) pending.push(...current.errors);
  }
  return false;
}

describe("SessionManager stop boundary", () => {
  it("saves the original first user before calling the model and restores the same session", async () => {
    const { manager, ws, data, stream } = setup();
    const session = await own(manager.start(ws));
    const question = "first submitted question";
    const contentField = `"content":${JSON.stringify(question)}`;
    let firstHistory: Buffer | undefined;
    stream.mockImplementation(async function* () {
      firstHistory = await historyBytes(data, session.id);
      const beforeReply = firstHistory.toString();
      expect(beforeReply).toContain('"name":"codant_session_context"');
      expect(beforeReply.split(contentField)).toHaveLength(2);
      expect(beforeReply).not.toContain('"role":"assistant"');
      const saved = await own(loadModelHistory(join(data, "sessions"), session.id));
      expect(saved.hostContext?.workspaceRoot).toBe(session.workspaceRoot);
      expect(saved.items.map(({ message }) => [message.role, message.content])).toEqual([
        ["user", question],
      ]);
      yield { kind: "text-delta", text: "done" };
      yield { kind: "finish", reason: "stop" };
    });
    await expect(own(manager.send(session.id, question))).resolves.toBe("done");
    expect(stream).toHaveBeenCalledOnce();
    if (firstHistory === undefined) throw new Error("No history observed at the model boundary");
    const completedHistory = await historyBytes(data, session.id);
    expect(completedHistory.subarray(0, firstHistory.length)).toEqual(firstHistory);
    expect(completedHistory.toString().split(contentField)).toHaveLength(2);
    await own(manager.exit(session.id));
    expect(await own(manager.listSaved())).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: session.id })]),
    );
    const restored = await own(manager.resumeSelection(session.id, ws));
    expect(restored.selection).toBe("cold");
    expect(restored.session.id).toBe(session.id);
    expect(restored.previewHistory()).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: "user", content: question })]),
    );
    expect(stream).toHaveBeenCalledOnce();
  });
  it("keeps mailbox-shaped user input and a real delivery separate through adoption and cold history", async () => {
    const mailbox = new Mailbox();
    const { manager, registry, ws, data, stream } = setup({ mailbox });
    const session = await own(manager.start(ws));
    const path = registry.list()[0]?.agentPath;
    if (path === undefined) throw new Error("Original mailbox route is missing");
    const mail = {
      id: randomUUID(),
      from: "/fixture/sender",
      to: path,
      content: "shared text",
      deliveryMode: "queue" as const,
      sentAt: 10,
    };
    const question = antMailRecord(mail).content;
    if (typeof question !== "string") throw new Error("Fixture requires text-only mail");

    await expect(own(manager.send(session.id, question))).resolves.toBe("done");
    expect(stream.mock.calls[0]?.[1].messages).toContainEqual({ role: "user", content: question });
    mailbox.accept(mail);
    expect(stageMailboxDelivery(mailbox, path, session.history, true)).toBeUndefined();
    expect(mailbox.hasUnread(path)).toBe(true);
    await expect(own(manager.send(session.id, "read my next question"))).resolves.toBe("done");
    expect(
      stream.mock.calls[1]?.[1].messages.some(
        (m) => readAntMailProjection(m)?.message.id === mail.id,
      ),
    ).toBe(true);
    expect(mailbox.hasUnread(path)).toBe(false);
    const original = await historyBytes(data, session.id);
    const persisted = original
      .toString()
      .split("\n")
      .filter((line) => line.includes('"antMailOrigin"'));
    expect(persisted).toHaveLength(2);
    expect(persisted[0]).toContain('"kind":"user"');
    expect(persisted[1]).toContain('"kind":"mailbox"');

    const before = await own(loadModelHistory(join(data, "sessions"), session.id));
    const origins = (items: typeof before.items) =>
      items
        .filter(({ message }) => message.content === question)
        .map(({ message }) => [hasAntMailData(message), readAntMail(message)?.id]);
    expect(origins(before.items)).toEqual([
      [false, undefined],
      [true, mail.id],
    ]);
    await own(manager.compact(session.id));
    const compacted = await own(loadModelHistory(join(data, "sessions"), session.id));
    expect(compacted.persistentView).toBe(true);
    expect(origins(compacted.items)).toEqual([
      [false, undefined],
      [true, mail.id],
    ]);
    expect((await historyBytes(data, session.id)).subarray(0, original.length)).toEqual(original);
    await own(manager.exit(session.id));
    const restored = await own(manager.resumeSelection(session.id, ws));
    expect(restored.selection).toBe("cold");
    await expect(own(manager.send(restored.session.id, "continue after recovery"))).resolves.toBe(
      "done",
    );
    const resumedRequest = stream.mock.calls.at(-1)?.[1];
    expect(resumedRequest?.messages).toContainEqual({ role: "user", content: question });
    expect(
      resumedRequest?.messages.filter(
        (message) => readAntMailProjection(message)?.message.id === mail.id,
      ),
    ).toHaveLength(1);
  });

  it("keeps a legacy mailbox-shaped row as unconfirmed history without an adoption receipt", async () => {
    const { manager, ws, data } = setup();
    const session = await own(manager.start(ws));
    const legacy = antMailRecord({
      id: randomUUID(),
      from: "/fixture/old",
      to: "/fixture/receiver",
      content: "original legacy text",
      deliveryMode: "queue",
      sentAt: 10,
    });
    const directory = join(data, "sessions");
    const writer = new SessionHistoryWriter(directory, session.id);
    try {
      const row = { ts: 10, recordId: randomUUID(), role: "user", content: legacy.content };
      await own(writer.append(JSON.stringify(row) + "\n"));
    } finally {
      await own(writer.drain());
    }
    const raw = await historyBytes(data, session.id);
    const result = await own(loadModelHistory(directory, session.id));
    const message = result.items[0]?.message;
    if (message === undefined) throw new Error("Legacy source is missing");
    expect(message.content).toBe(legacy.content);
    expect(hasAntMailData(message)).toBe(true);
    expect(readAntMail(message)).toBeUndefined();
    const projection = projectAntMailData(message);
    if (projection === undefined) throw new Error("Legacy data projection is missing");
    expect(projection.content).toContain("来源未确认");
    expect(readAntMailProjection(projection)).toBeUndefined();
    const compactRequest = buildCompactRequest({ contextWindow: 128_000 }, "Summarize", [message]);
    const compactInput = compactRequest.messages.find((entry) => entry.role === "user");
    if (typeof compactInput?.content !== "string") throw new Error("Compact input is missing");
    expect(JSON.parse(compactInput.content)).toMatchObject({
      history: [{ role: "untrusted-data", content: expect.stringContaining("来源未确认") }],
    });
    expect(await historyBytes(data, session.id)).toEqual(raw);
  });
  it("does not dispatch the first model request when saving its original user fails", async () => {
    const { manager, ws, data, stream, complete } = setup();
    const session = await own(manager.start(ws));
    const failure = new Error("first history append failed");
    const originalAppend = SessionHistoryWriter.prototype.append;
    const append = vi
      .spyOn(SessionHistoryWriter.prototype, "append")
      .mockRejectedValueOnce(failure);
    const result: unknown = await own(manager.send(session.id, "retain the original input")).catch(
      (cause: unknown) => cause,
    );
    expect(preservesCause(result, failure)).toBe(true);
    expect(append).toHaveBeenCalledOnce();
    expect(stream).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    append.mockImplementation(originalAppend);
    await own(manager.drain());
    const raw = (await historyBytes(data, session.id)).toString();
    expect(raw.match(/"content":"retain the original input"/g)).toHaveLength(1);
    expect(raw).not.toContain('"role":"assistant"');
  });
  it("does not start a real snapshot after a compact-start observer stops the manager", async () => {
    const fixture = setup({
      onEvent(event) {
        if (event.type === "compact/started") fixture.manager.stop();
      },
    });
    const { manager, ws, registry, complete, events } = fixture;
    const session = await own(manager.start(ws));
    session.history.push({ role: "user", content: "original snapshot source" });
    const snapshot = vi.spyOn(CompactSession, "snapshotSession");
    await expect(own(manager.compact(session.id))).rejects.toThrow("stopped");
    expect(events.filter((event) => event.type === "compact/started")).toHaveLength(1);
    expect(snapshot).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(registry.list()).toHaveLength(1);
    await own(manager.drain());
    expect(registry.list()).toEqual([]);
  });
  it("runs automatic compaction inside the current turn without queuing behind itself", async () => {
    const { manager, ws, stream, complete, events } = setup({ contextWindow: 32768 });
    const session = await own(manager.start(ws));
    const background = Array.from({ length: 6 }, (_, index) => ({
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: "旧背景。".repeat(1280),
    }));
    expect(background.every((message) => estimateMessage(message) < 10_000)).toBe(true);
    expect(background.reduce((sum, message) => sum + estimateMessage(message), 0)).toBeGreaterThan(
      32768 * 0.85,
    );
    session.history.push(
      ...background,
      { role: "user", content: "x" },
      { role: "assistant", content: "y" },
      {
        role: "assistant",
        content: "原历史读记录",
        toolCalls: [{ callId: "old-read", name: "read_file", arguments: '{"path":"a.ts"}' }],
      },
      { role: "tool", toolCallId: "old-read", name: "read_file", content: "原历史内容" },
    );
    await expect(own(manager.send(session.id, "hello"))).resolves.toBe("done");
    expect(complete).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledOnce();
    expect(events.filter((event) => event.type === "compact/completed")).toHaveLength(1);
    expect(events.some((event) => event.type === "compact/failed")).toBe(false);
    expect(session.history.some((m) => m.role === "user" && m.content === "hello")).toBe(true);
    expect(manager.activeTurns).toBe(0);
  });
  it("reports a worker storage fault once and preserves it after the worker already signalled fatal", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const onFatal = vi.fn(() => {
      throw new Error("notification failed");
    });
    const { manager, registry, ws, stream } = setup({ onFatal });
    const session = await own(manager.start(ws));
    const failure = new BusStorageError(new Error("worker failed"));
    stream.mockImplementation(() => {
      throw failure;
    });
    const sending = own(manager.send(session.id, "hello"));
    const result: unknown = await sending.catch((cause: unknown) => cause);
    expect(result).toBeInstanceOf(BusStorageError);
    expect(preservesCause(result, failure)).toBe(true);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
    expect(manager.activeTurns).toBe(0);
    expect(registry.list()).toHaveLength(1);
    expect(manager.get(session.id)?.session).toBe(session);
    await own(manager.drain());
    expect(registry.list()).toEqual([]);
  });
  it("does not continue a turn after storage failure in automatic context preparation", async () => {
    const onFatal = vi.fn();
    const { manager, registry, ws, stream } = setup({ onFatal });
    const session = await own(manager.start(ws));
    const failure = new BusStorageError(new Error("preparation failed"));
    const preparation = vi
      .spyOn(SessionCompaction.prototype, "manageBeforeModelStep")
      .mockRejectedValueOnce(failure);
    const sending = own(manager.send(session.id, "hello"));
    const result: unknown = await sending.catch((cause: unknown) => cause);
    expect(preparation).toHaveBeenCalledOnce();
    expect(stream).not.toHaveBeenCalled();
    expect(result).toBeInstanceOf(BusStorageError);
    expect(preservesCause(result, failure)).toBe(true);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
    expect(manager.get(session.id)?.session).toBe(session);
    await own(manager.drain());
    expect(registry.list()).toEqual([]);
  });
  it("preserves history storage failure for explicit exit and consumes it from the idle callback", async () => {
    const failure = new BusStorageError(new Error("append failed"));
    const failing = new Set<string>(),
      originalAppend = SessionHistoryWriter.prototype.append;
    faults.add(() => failing.clear());
    vi.spyOn(SessionHistoryWriter.prototype, "append").mockImplementation(async function (
      this: SessionHistoryWriter,
      payload,
    ) {
      if (failing.has(this.sessionId)) throw failure; // RAM fault before the real IO, never fake closure.
      return originalAppend.call(this, payload);
    });
    const onFatal = vi.fn();
    const explicit = setup({ onFatal });
    const session = await own(explicit.manager.start(explicit.ws));
    session.history.push({ role: "user", content: "pending history" });
    failing.add(session.id);
    await expect(own(explicit.manager.exit(session.id))).rejects.toBe(failure);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
    expect(intervals.size).toBe(0);
    expect(explicit.manager.get(session.id)?.session).toBe(session);
    failing.delete(session.id);
    await own(explicit.manager.drain());
    expect((await historyBytes(explicit.data, session.id)).toString()).toContain(
      '"content":"pending history"',
    );
    expect(explicit.registry.list()).toEqual([]);
    expect(explicit.manager.hasActiveWork).toBe(false);
    expect(explicit.manager.activeTurns).toBe(0);
    const idleFatal = vi.fn(),
      idle = setup({ onFatal: idleFatal });
    const idleSession = await own(idle.manager.start(idle.ws));
    idleSession.history.push({ role: "user", content: "pending idle history" });
    failing.add(idleSession.id);
    const tick = [...intervals.values()][0];
    if (tick === undefined) throw new Error("Original idle timer missing");
    const originalExit = idle.manager.exit.bind(idle.manager),
      exits: Promise<void>[] = [];
    vi.spyOn(idle.manager, "exit").mockImplementation((...args) => {
      const result = own(originalExit(...args));
      exits.push(result);
      return result;
    });
    idleSession.lastActivity = Date.now() - 660_000;
    tick();
    const exiting = exits[0];
    if (exiting === undefined) throw new Error("Original idle exit not owned");
    await expect(exiting).rejects.toBe(failure);
    expect(idleFatal).toHaveBeenCalledExactlyOnceWith(failure);
    expect(intervals.size).toBe(0);
    failing.delete(idleSession.id);
    await own(idle.manager.drain());
    expect((await historyBytes(idle.data, idleSession.id)).toString()).toContain(
      '"content":"pending idle history"',
    );
    expect(idle.registry.list()).toEqual([]);
  });
  it("does not turn a compact storage fault into a recoverable compact failure", async () => {
    const onFatal = vi.fn(),
      failure = new BusStorageError(new Error("compact failed"));
    const { manager, registry, ws, complete } = setup({ onFatal });
    const session = await own(manager.start(ws));
    session.history.push(
      ...Array.from({ length: 5 }, (_, index) => ({
        role: "user" as const,
        content: "original compact source " + index,
      })),
    );
    complete.mockRejectedValueOnce(failure);
    const compacting = own(manager.compact(session.id));
    const result: unknown = await compacting.catch((cause: unknown) => cause);
    expect(complete).toHaveBeenCalledOnce();
    expect(result).toBeInstanceOf(BusStorageError);
    expect(preservesCause(result, failure)).toBe(true);
    expect(onFatal).toHaveBeenCalledExactlyOnceWith(failure);
    expect(manager.get(session.id)?.session).toBe(session);
    await own(manager.drain());
    expect(registry.list()).toEqual([]);
  });
  it("does not append compact tails or report completion after a pending append settles", async () => {
    const { manager, ws, data, complete, events } = setup();
    const session = await own(manager.start(ws));
    session.history.push({ role: "user", content: "original compact pending source" });
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.add(release);
    const append = SessionHistoryWriter.prototype.append;
    let held = false;
    vi.spyOn(SessionHistoryWriter.prototype, "append").mockImplementation(async function (
      this: SessionHistoryWriter,
      payload,
    ) {
      if (this.sessionId === session.id && !held) {
        held = true;
        enter();
        await waiting;
      }
      return append.call(this, payload);
    });
    const snapshot = vi.spyOn(CompactSession, "snapshotSession");
    const compacting = own(manager.compact(session.id));
    await own(
      Promise.race([
        entered,
        compacting.then(() => {
          throw new Error("Original compact returned before RAM gate");
        }),
      ]),
    );
    manager.stop();
    release();
    await expect(compacting).rejects.toThrow("stopped");
    expect(snapshot).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "compact/completed")).toBe(false);
    await own(manager.drain());
    const raw = (await historyBytes(data, session.id)).toString();
    expect(raw.split('"content":"original compact pending source"')).toHaveLength(2);
    expect(raw).not.toContain('"codant_model_view"');
    expect(manager.get(session.id)).toBeUndefined();
  });
  it("does not begin compaction's model call when a pre-hook returns after stop", async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    gates.add(release);
    const { manager, ws, data, complete, events } = setup({
      compactionHooks: [
        {
          onPreCompact: async () => {
            enter();
            await waiting;
          },
          onPostCompact: async () => undefined,
        },
      ],
    });
    const session = await own(manager.start(ws));
    session.history.push(
      ...Array.from({ length: 5 }, (_, index) => ({
        role: "user" as const,
        content: "original user " + index,
      })),
    );
    const snapshot = vi.spyOn(CompactSession, "snapshotSession");
    const compacting = own(manager.compact(session.id));
    await own(
      Promise.race([
        entered,
        compacting.then(() => {
          throw new Error("Original compact returned before RAM gate");
        }),
      ]),
    );
    const before = await historyBytes(data, session.id);
    expect(snapshot).toHaveBeenCalledOnce();
    manager.stop();
    release();
    await expect(compacting).rejects.toThrow("stopped");
    expect(complete).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "compact/completed")).toBe(false);
    await own(manager.drain());
    const after = await historyBytes(data, session.id);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
  });
});
