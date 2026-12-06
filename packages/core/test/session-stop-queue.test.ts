/** Original stop/queue scenarios, with real Worker/history/close owners and bounded RAM ports. */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { SessionResumeWorkspaceError } from "../src/ant/session-resume-error.js";
import { SessionStart } from "../src/ant/session-start.js";
import { AntRegistry } from "../src/ant/registry.js";
import { SessionCompaction } from "../src/ant/session-compaction.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import {
  HistorySource,
  historyLogicalInfo,
  historySegmentPath,
  historySegmentsDirectory,
  readHistoryExact,
} from "../src/ant/history-source.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import * as CompactSession from "../src/ant/compact-session.js";
import * as GitInfo from "../src/ant/git-info.js";
import type { SessionManagerDeps } from "../src/ant/session-types.js";
import type { SessionEvent } from "../src/ant/events.js";
import type { DesktopTurnFactory } from "../src/desktop/turn.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type { ModelClient, ModelTargetIdentity } from "../src/model/client.js";
import type { NeutralResult, NeutralStreamEvent, WireAdapter } from "../src/model/types.js";

const owners = new Set<{ manager: SessionManager; registry: AntRegistry }>();
const operations = new Set<Promise<unknown>>();
const gates = new Set<() => void>();
const readerCloses = new Set<() => Promise<void>>();
const intervals = new Map<NodeJS.Timeout, () => void>();
const faults = new Set<() => void>();
let blockedCleanup: AggregateError | undefined;
const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in Session queue fixture");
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
    throw new Error("Original Session queue owners retained");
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
    blockedCleanup = new AggregateError(failures, "Original Session queue resources retained");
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
function gate() {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  gates.add(release);
  return { entered, waiting, enter, release };
}
async function entered(g: ReturnType<typeof gate>, original: Promise<unknown>): Promise<void> {
  await own(
    Promise.race([
      g.entered,
      original.then(() => {
        throw new Error("Original operation returned before selected RAM port");
      }),
    ]),
  );
}
function setup(
  compactionHooks: SessionManagerDeps["compactionHooks"] = [],
  hooks = new HookEngine(undefined),
) {
  const fixtureRoot = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  const data = mkdtempSync(join(fixtureRoot, "codant-stop-queue-data-"));
  const ws = mkdtempSync(join(fixtureRoot, "codant-stop-queue-ws-"));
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
  const target: ModelTargetIdentity = {
    version: 1,
    configSource: join(data, "config.toml"),
    alias: "m",
    provider: "fixture",
    wire: "openai-chat-completions",
    baseUrl: "http://fixture.invalid",
    model: "fixture",
    capabilities: [],
    contextWindow: 128_000,
    contextBudget: { source: "configured", serviceVerified: false },
    fingerprint: "a".repeat(64),
  };
  const model = {
    readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
    readTarget: async () => target,
    bind: async () => ({
      alias: "m",
      provider: "fixture",
      wire: "openai-chat-completions",
      baseUrl: "http://fixture.invalid",
      model: "fixture",
      apiKey: "fixture",
      contextWindow: 128_000,
      retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    }),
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
    hooks,
    compactionHooks,
    createSink: () => ({ emit: (event) => events.push(event) }),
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

async function ageHistory(data: string, id: string, time: number): Promise<void> {
  const path = join(data, "sessions", `${id}.jsonl`);
  const reader = await own(
    HistorySource.open(path, undefined, undefined, (close) => readerCloses.add(close)),
  );
  const close = () => reader.close();
  readerCloses.add(close);
  const parts = new Set([path, join(historySegmentsDirectory(path), "index.jsonl")]);
  try {
    for await (const segment of reader.segments()) parts.add(historySegmentPath(path, segment));
  } finally {
    await own(close());
    readerCloses.delete(close);
  }
  // This real writer produced both an index and at least one data segment.
  expect(parts.size).toBeGreaterThanOrEqual(3);
  for (const part of parts) utimesSync(part, new Date(time), new Date(time));
  for (const part of parts) expect(Math.abs(statSync(part).mtimeMs - time)).toBeLessThan(2_000);
  const logical = await own(
    historyLogicalInfo(path, undefined, (release) => readerCloses.add(release)),
  );
  expect(Math.abs(Number(logical.mtimeNs / 1_000_000n) - time)).toBeLessThan(2_000);
}

describe("SessionManager stop boundary", () => {
  it("binds desktop tools to the accepted owner of an ordinary queued message", async () => {
    const { manager, ws, stream } = setup();
    const session = await own(manager.start(ws, "plan"));
    const submissionId = randomUUID();
    const finish = vi.fn(async () => {});
    const assertSettled = vi.fn();
    const unexpected = () => {
      throw new Error("No host action is expected in this fixture");
    };
    const desktop = vi.fn<DesktopTurnFactory>((context) => {
      context.assertCurrent();
      return {
        status: unexpected,
        execute: unexpected,
        finish,
        stop: vi.fn(),
        drain: async () => {},
        assertSettled,
      };
    });
    const node = manager.admitSubmission(session.id, submissionId, async () => ({
      text: "Review the authorized clipboard capability",
      options: { submissionId, desktop },
    }));
    const done = own(node.done);
    const outcome = await own(node.result);
    await done;

    expect(outcome.status).toBe("completed");
    if (outcome.status !== "completed") throw new Error("Missing accepted task receipt");
    expect(desktop).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionId: session.id,
        submissionId,
        taskId: outcome.receipt.taskId,
      }),
    );
    expect(stream.mock.calls[0]?.[1].tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "computer_status" }),
        expect.objectContaining({ name: "computer_action" }),
      ]),
    );
    expect(finish).toHaveBeenCalled();
    expect(assertSettled).toHaveBeenCalled();
  });

  it("persists the actual workspace when a new session uses a directory alias", async () => {
    const { manager, ws, data } = setup();
    const alias = join(data, "workspace-alias");
    symlinkSync(ws, alias, process.platform === "win32" ? "junction" : "dir");
    const canonical = await realpath(ws);
    const session = await own(manager.start(alias, "confirm"));
    expect(session.workspaceRoot).toBe(alias);
    await expect(own(manager.send(session.id, "From the original workspace"))).resolves.toBe(
      "done",
    );
    await own(manager.exit(session.id));
    const raw = await historyBytes(data, session.id);
    expect(raw.toString()).toContain(
      '"name":"codant_session_context","version":1,"workspaceRoot":' +
        JSON.stringify(alias) +
        ',"resumeWorkspaceRoot":' +
        JSON.stringify(canonical),
    );
    const resumed = await own(manager.resumeSelection(session.id, alias, "plan"));
    expect(resumed.selection).toBe("cold");
    expect(resumed.session.workspaceRoot).toBe(canonical);
    expect(manager.getPermissionMode(session.id)).toBe("plan");
    expect(await historyBytes(data, session.id)).toEqual(raw);
    await expect(own(manager.send(session.id, "Continue in the workspace"))).resolves.toBe("done");
    const appended = await historyBytes(data, session.id);
    expect(appended.subarray(0, raw.length)).toEqual(raw);
    const newRecords = appended.subarray(raw.length).toString();
    expect(newRecords).toContain("Continue in the workspace");
    expect(newRecords).not.toContain("codant_session_context");
  });

  it.each([
    "same",
    "different",
    "redirected",
    "legacy",
    "unsupported",
    "damaged",
    "bad-proof",
  ] as const)(
    "checks the recorded cold workspace before starting the session (%s)",
    async (scenario) => {
      const { manager, ws, data, stream, complete } = setup();
      const start = vi.spyOn(SessionStart.prototype, "start");
      const original =
        scenario === "different"
          ? join(dirname(data), "X\u202e-Y")
          : scenario === "redirected"
            ? join(data, "saved-project")
            : ws + sep;
      if (scenario === "redirected")
        symlinkSync(ws, original, process.platform === "win32" ? "junction" : "dir");
      const context = {
        role: "system",
        name: "codant_session_context",
        version: scenario === "unsupported" ? 9 : 1,
        workspaceRoot: original,
        ...(scenario === "bad-proof" ? { resumeWorkspaceRoot: "relative" } : {}),
      };
      const row =
        scenario === "legacy"
          ? ""
          : scenario === "damaged"
            ? '{"role":"system","name":"codant_session_context","workspaceRoot":\n'
            : JSON.stringify(context) + "\n";
      const raw = Buffer.from(row + '{"role":"user","content":"Original question"}\n');
      const dir = join(data, "sessions");
      const id = "cold-workspace";
      mkdirSync(dir);
      writeFileSync(join(dir, id + ".jsonl"), raw, { flag: "wx" });
      if (scenario === "same" || scenario === "legacy") {
        const operation =
          scenario === "legacy"
            ? manager.resume(undefined, ws, "auto")
            : manager.resume(id, ws, "plan");
        const resumed = await own(operation);
        expect(resumed.id).toBe(id);
        expect(resumed.history).toContainEqual({ role: "user", content: "Original question" });
        expect(manager.getPermissionMode(id)).toBe(scenario === "legacy" ? "auto" : "plan");
        expect(start).toHaveBeenCalledOnce();
      } else {
        const attempt = own(
          manager.resumeSelection(id, scenario === "redirected" ? original : ws, "full"),
        );
        await expect(attempt).rejects.toBeInstanceOf(SessionResumeWorkspaceError);
        await expect(attempt).rejects.toThrow(
          scenario === "different"
            ? /原工作目录.*X\\u202e-Y.*\/sessions/u
            : scenario === "redirected"
              ? /原工作目录.*saved-project.*\/sessions/u
              : /原工作目录记录损坏或版本不受支持/u,
        );
        expect(start).not.toHaveBeenCalled();
        expect(manager.get(id)).toBeUndefined();
      }
      expect(await historyBytes(data, id)).toEqual(raw);
      expect(stream).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
    },
  );

  it("keeps the completed live answer in preview while its history append is pending", async () => {
    const { manager, ws, data, stream, events } = setup();
    const session = await own(manager.start(ws));
    await expect(own(manager.send(session.id, "OLD_QUESTION"))).resolves.toBe("done");
    const originalHistory = await historyBytes(data, session.id);

    stream.mockImplementationOnce(async function* (): AsyncIterable<NeutralStreamEvent> {
      yield { kind: "text-delta", text: "CURRENT_ANSWER" };
      yield { kind: "finish", reason: "stop" };
    });
    const hold = gate();
    const append = SessionHistoryWriter.prototype.append;
    let held = false;
    vi.spyOn(SessionHistoryWriter.prototype, "append").mockImplementation(async function (
      this: SessionHistoryWriter,
      payload,
    ) {
      if (this.sessionId === session.id && payload.includes("CURRENT_ANSWER") && !held) {
        held = true;
        hold.enter();
        await hold.waiting;
      }
      return append.call(this, payload);
    });
    const sending = own(manager.send(session.id, "CURRENT_QUESTION"));
    try {
      await entered(hold, sending);
      expect(
        events.filter(
          (event) => event.type === "turn/completed" && event.reply === "CURRENT_ANSWER",
        ),
      ).toHaveLength(1);
      expect(await historyBytes(data, session.id)).toEqual(originalHistory);
      const originalView = [...session.history];
      const selected = await own(manager.resumeSelection(session.id, ws));
      expect(selected.selection).toBe("live");
      expect(selected.session).toBe(session);
      expect(
        selected
          .previewHistory()
          .filter((message) => message.role === "user" || message.role === "assistant")
          .map((message) => ({ role: message.role, content: message.content })),
      ).toEqual([
        { role: "user", content: "OLD_QUESTION" },
        { role: "assistant", content: "done" },
        { role: "user", content: "CURRENT_QUESTION" },
        { role: "assistant", content: "CURRENT_ANSWER" },
      ]);
      selected.assertCurrent();
      expect(session.history).toEqual(originalView);
      expect(await historyBytes(data, session.id)).toEqual(originalHistory);
      expect(stream).toHaveBeenCalledTimes(2);
    } finally {
      hold.release();
      await sending.catch(() => undefined);
    }
    await expect(sending).resolves.toBe("CURRENT_ANSWER");
    const saved = await historyBytes(data, session.id);
    expect(saved.subarray(0, originalHistory.length).equals(originalHistory)).toBe(true);
    expect(saved.toString().split("CURRENT_ANSWER")).toHaveLength(2);
    expect(stream).toHaveBeenCalledTimes(2);
  });

  it("keeps a failed cold selection from outranking a concurrently active session", async () => {
    const { manager, ws, data, stream } = setup();
    const saved = await own(manager.start(ws));
    await expect(own(manager.send(saved.id, "saved conversation"))).resolves.toBe("done");
    await own(manager.exit(saved.id));
    const newer = await own(manager.start(ws));
    await expect(own(manager.send(newer.id, "a newer real conversation"))).resolves.toBe("done");
    await own(manager.exit(newer.id));
    const savedPath = join(data, "sessions", `${saved.id}.jsonl`);
    const newerPath = join(data, "sessions", `${newer.id}.jsonl`);
    const oldTime = Date.now() - 2 * 24 * 60 * 60 * 1_000;
    const newerTime = oldTime + 24 * 60 * 60 * 1_000;
    await ageHistory(data, saved.id, oldTime);
    await ageHistory(data, newer.id, newerTime);
    const originalHistory = await historyBytes(data, saved.id);

    const coldHold = gate();
    const start = SessionStart.prototype.start;
    vi.spyOn(SessionStart.prototype, "start").mockImplementation(async function (
      this: SessionStart,
      ...args
    ) {
      const session = await start.call(this, ...args);
      if (args[1] === saved.id) {
        coldHold.enter();
        await coldHold.waiting;
      }
      return session;
    });
    const restoring = own(manager.resumeSelection(saved.id, ws));
    try {
      await entered(coldHold, restoring);
      const restored = manager.get(saved.id)?.session;
      if (restored === undefined)
        throw new Error("Cold restore did not publish its original entry");
      // Even the newer B history is older than A's newly created resident timestamp.
      expect(restored.lastActivity).toBeGreaterThan(newerTime + 60 * 60 * 1_000);
      const coldIdle = [...intervals.values()][0];
      if (coldIdle === undefined) throw new Error("Cold resident's idle callback missing");

      // A blank new session changes the snapshot but is ineligible for recent selection.
      const blank = await own(manager.start(ws));
      expect(blank.history).toEqual([]);
      coldHold.release();
      await expect(restoring).rejects.toThrow("活动会话集合已变化");
      const oldLogical = await own(
        historyLogicalInfo(savedPath, undefined, (release) => readerCloses.add(release)),
      );
      const newerLogical = await own(
        historyLogicalInfo(newerPath, undefined, (release) => readerCloses.add(release)),
      );
      expect(Math.abs(Number(oldLogical.mtimeNs / 1_000_000n) - oldTime)).toBeLessThan(2_000);
      expect(Math.abs(Number(newerLogical.mtimeNs / 1_000_000n) - newerTime)).toBeLessThan(2_000);
      const retry = await own(manager.resumeSelection(undefined, ws));
      expect(retry.selection).toBe("cold");
      expect(retry.session.id).toBe(newer.id);
      expect(manager.get(saved.id)?.session).toBe(restored);
      expect(await historyBytes(data, saved.id)).toEqual(originalHistory);

      await vi.waitFor(() => expect(manager.activeTurns).toBe(0));
      const exit = vi.spyOn(manager, "exit");
      coldIdle();
      expect(exit).not.toHaveBeenCalled();
      expect(manager.get(saved.id)?.session).toBe(restored);

      // An actual input on the restored session advances its selection position.
      const modelHold = gate();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
      stream.mockImplementationOnce(async function* (): AsyncIterable<NeutralStreamEvent> {
        modelHold.enter();
        await modelHold.waiting;
        yield { kind: "text-delta", text: "resumed" };
        yield { kind: "finish", reason: "stop" };
      });
      const sending = own(manager.send(saved.id, "new input on the restored conversation"));
      try {
        await entered(modelHold, sending);
        const selected = await own(manager.resumeSelection(undefined, ws));
        expect(selected.selection).toBe("live");
        expect(selected.session).toBe(restored);
      } finally {
        modelHold.release();
      }
      await expect(sending).resolves.toBe("resumed");
    } finally {
      coldHold.release();
    }
  });

  it("keeps the accepted manual compact mode when the session is raised before its hook", async () => {
    const hooks = new HookEngine({ pre_compact: "fixture" }, { log: () => undefined });
    const execute = vi.spyOn(WorkerToolExecution.prototype, "executeOwnedHook").mockResolvedValue({
      code: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
      outcome: "succeeded",
    });
    try {
      const { manager, bus, ws } = setup([], hooks);
      const session = await own(manager.start(ws));
      session.history.push({ role: "user", content: "compact the mode fixture" });
      manager.setPermissionMode(session.id, "confirm");
      const compacting = own(manager.compact(session.id, undefined, { manual: true }));
      // Admission is synchronous and the queue pump starts in a later microtask.
      manager.setPermissionMode(session.id, "full");
      await expect(compacting).resolves.toMatchObject({ compacted: true });
      expect(manager.getPermissionMode(session.id)).toBe("full");
      expect(execute).toHaveBeenCalledOnce();
      const [owner, entry, payload, taskId, generation, mode] = execute.mock.calls[0] ?? [];
      expect(entry?.command).toEqual("fixture");
      expect(payload?.hook_event_name).toBe("pre_compact");
      expect(payload?.trigger).toBe("user-requested");
      expect(mode).toBe("confirm");
      expect(taskId).toBeDefined();
      expect(generation).toBeDefined();
      if (taskId === undefined) throw new Error("Original compact task was not captured");
      expect(owner?.getExecution?.()?.taskId).toBe(taskId);
      expect(bus.taskGet(taskId).task.title).toContain("上下文压缩");
    } finally {
      hooks.close();
      await hooks.drain();
    }
  });

  it.each(["turn", "append", "compact"])(
    "keeps the actual %s and queued tail until settlement",
    async (kind) => {
      const hold = gate();
      const { manager, registry, ws, data, stream, complete, events } = setup(
        kind === "compact"
          ? [
              {
                onPreCompact: async () => {
                  hold.enter();
                  await hold.waiting;
                },
                onPostCompact: async () => undefined,
              },
            ]
          : [],
      );
      const session = await own(manager.start(ws));
      session.history.push({ role: "user", content: "original pending history" });
      if (kind === "turn")
        stream.mockImplementation(async function* (): AsyncIterable<NeutralStreamEvent> {
          hold.enter();
          await hold.waiting;
          yield { kind: "text-delta", text: "late" };
          yield { kind: "finish", reason: "stop" };
        });
      if (kind === "append") {
        const append = SessionHistoryWriter.prototype.append;
        let held = false;
        vi.spyOn(SessionHistoryWriter.prototype, "append").mockImplementation(async function (
          this: SessionHistoryWriter,
          payload,
        ) {
          if (this.sessionId === session.id && !held) {
            held = true;
            hold.enter();
            await hold.waiting;
          }
          return append.call(this, payload);
        });
      }
      const active = own<unknown>(
        kind === "compact" ? manager.compact(session.id) : manager.send(session.id, "wait"),
      );
      await entered(hold, active);
      const before = kind === "append" ? undefined : await historyBytes(data, session.id);
      const queued = own(manager.refresh(session.id));
      let settled = false;
      const drained = own(
        manager.drain().then(() => {
          settled = true;
        }),
      );
      await expect(queued).rejects.toThrow("stopped");
      expect(settled).toBe(false);
      expect(manager.activeTurns).toBe(1);
      expect(registry.list()).toHaveLength(1);
      hold.release();
      await expect(active).rejects.toThrow("stopped");
      await drained;
      expect(manager.activeTurns).toBe(0);
      expect(registry.list()).toEqual([]);
      expect(events.some((event) => event.type === "compact/completed")).toBe(false);
      expect(complete).not.toHaveBeenCalled();
      const after = await historyBytes(data, session.id);
      if (before !== undefined) expect(after.subarray(0, before.length).equals(before)).toBe(true);
      expect(after.toString().split('"content":"original pending history"')).toHaveLength(2);
      if (kind !== "turn") expect(stream).not.toHaveBeenCalled();
    },
  );
  it("holds the queue through history append and delays compact and refresh mutations", async () => {
    const { manager, ws, data, stream, events } = setup();
    const session = await own(manager.start(ws));
    session.history.push({ role: "user", content: "persist me" });
    const hold = gate(),
      original = SessionHistoryWriter.prototype.append;
    let held = false;
    vi.spyOn(SessionHistoryWriter.prototype, "append").mockImplementation(async function (
      this: SessionHistoryWriter,
      payload,
    ) {
      if (this.sessionId === session.id && !held) {
        held = true;
        hold.enter();
        await hold.waiting;
      }
      return original.call(this, payload);
    });
    const snapshot = vi.spyOn(CompactSession, "snapshotSession");
    const sending = own(manager.send(session.id, "first"));
    await entered(hold, sending);
    const compacting = own(manager.compact(session.id)),
      refreshing = own(manager.refresh(session.id));
    expect(manager.activeTurns).toBe(3);
    expect(snapshot).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "compact/started")).toBe(false);
    expect(
      session.history.some((m) => m.role === "system" && m.content.includes("用户要求重新侦查")),
    ).toBe(false);
    hold.release();
    await expect(sending).resolves.toBe("done");
    await expect(compacting).resolves.toMatchObject({ compacted: true });
    await expect(refreshing).resolves.toBe(true);
    expect(snapshot).toHaveBeenCalledOnce();
    expect(session.history.at(-1)).toMatchObject({ role: "system" });
    expect(session.history.at(-1)?.content).toContain("用户要求重新侦查");
    const raw = await historyBytes(data, session.id);
    expect(raw.toString()).toContain('"content":"persist me"');
    expect(raw.toString()).toContain('"codant_model_view"');
    expect(manager.activeTurns).toBe(0);
  });
  it("does not let one session block another or expire while its operation is accepted", async () => {
    const { manager, bus, registry, ws, stream } = setup();
    const first = await own(manager.start(ws)),
      second = await own(manager.start(ws));
    const idle = [...intervals.values()][0];
    if (idle === undefined) throw new Error("Original idle callback missing");
    const hold = gate(),
      release = vi.spyOn(bus, "release");
    let call = 0;
    stream.mockImplementation(async function* (): AsyncIterable<NeutralStreamEvent> {
      const thisCall = ++call;
      if (thisCall === 1) {
        hold.enter();
        await hold.waiting;
      }
      yield { kind: "text-delta", text: thisCall === 1 ? "slow" : "fast" };
      yield { kind: "finish", reason: "stop" };
    });
    const slow = own(manager.send(first.id, "slow"));
    await entered(hold, slow);
    await expect(own(manager.send(second.id, "fast"))).resolves.toBe("fast");
    const releasesBefore = release.mock.calls.length;
    first.lastActivity = Date.now() - 660_000;
    idle();
    expect(manager.get(first.id)?.session).toBe(first);
    expect(registry.list()).toHaveLength(2);
    expect(release.mock.calls).toHaveLength(releasesBefore);
    expect(manager.activeTurns).toBe(1);
    hold.release();
    await slow;
    expect(manager.activeTurns).toBe(0);
  });
  it("does not launch a worker after a pending pre-turn operation completes", async () => {
    const { manager, ws, stream } = setup();
    const session = await own(manager.start(ws));
    const hold = gate(),
      original = SessionCompaction.prototype.manageBeforeModelStep;
    vi.spyOn(SessionCompaction.prototype, "manageBeforeModelStep").mockImplementation(
      async function (this: SessionCompaction, ...args) {
        hold.enter();
        await hold.waiting;
        return original.apply(this, args);
      },
    );
    const sending = own(manager.send(session.id, "late"));
    await entered(hold, sending);
    manager.stop();
    hold.release();
    await expect(sending).rejects.toThrow("stopped");
    // The real Worker was allocated by start; no model dispatch follows stopped preparation.
    expect(stream).not.toHaveBeenCalled();
    expect(manager.activeTurns).toBe(0);
  });
  it("clears idle callbacks and makes exit after stop inert", async () => {
    const { manager, bus, registry, ws, stream, complete } = setup();
    const session = await own(manager.start(ws)),
      release = vi.spyOn(bus, "release");
    expect(intervals.size).toBe(1);
    manager.stop();
    expect(intervals.size).toBe(0);
    expect(registry.list()).toHaveLength(1);
    await expect(own(manager.exit(session.id))).rejects.toThrow("原资源释放尚未确认");
    expect(release).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    await own(manager.drain());
    await expect(own(manager.exit(session.id))).resolves.toBeUndefined();
    expect(registry.list()).toEqual([]);
    expect(intervals.size).toBe(0);
  });
  it("clears all owned state and attempts every unregister even if the first fails", async () => {
    const { manager, registry, ws } = setup();
    await own(manager.start(ws));
    await own(manager.start(ws));
    const handles = registry.list(),
      original = registry.unregister.bind(registry);
    const failure = new Error("observer failed");
    let enabled = true;
    faults.add(() => {
      enabled = false;
    });
    const unregister = vi.spyOn(registry, "unregister").mockImplementation((id, reason) => {
      if (enabled && id === handles[0]?.id) throw failure;
      original(id, reason);
    });
    expect(() => manager.stop()).not.toThrow();
    expect(handles.every((h) => h.abortController.signal.aborted)).toBe(true);
    await expect(own(manager.drain())).rejects.toMatchObject({ errors: [failure] });
    expect(unregister.mock.calls.map(([id]) => id)).toEqual(handles.map((h) => h.id));
    expect(registry.get(handles[0]?.id ?? "")).toBe(handles[0]);
    expect(registry.get(handles[1]?.id ?? "")).toBeUndefined();
    expect(manager.list()).toHaveLength(2);
    expect(intervals.size).toBe(0);
    enabled = false;
    await own(manager.drain());
    expect(manager.list()).toEqual([]);
    expect(registry.list()).toEqual([]);
  });
  it("settles a pending idle append quietly without another append or lease release", async () => {
    const { manager, bus, ws, data, stream, events } = setup();
    const session = await own(manager.start(ws));
    session.history.push({ role: "user", content: "first" }, { role: "user", content: "second" });
    const idle = [...intervals.values()][0];
    if (idle === undefined) throw new Error("Original idle callback missing");
    const hold = gate(),
      original = SessionHistoryWriter.prototype.append;
    const payloads: string[] = [];
    let held = false;
    vi.spyOn(SessionHistoryWriter.prototype, "append").mockImplementation(async function (
      this: SessionHistoryWriter,
      payload,
    ) {
      if (this.sessionId === session.id) {
        payloads.push(payload);
        if (!held) {
          held = true;
          hold.enter();
          await hold.waiting;
        }
      }
      return original.call(this, payload);
    });
    const originalExit = manager.exit.bind(manager),
      exits: Promise<void>[] = [];
    vi.spyOn(manager, "exit").mockImplementation((...args) => {
      const result = own(originalExit(...args));
      exits.push(result);
      return result;
    });
    const release = vi.spyOn(bus, "release");
    session.lastActivity = Date.now() - 660_000;
    idle();
    const exiting = exits[0];
    if (exiting === undefined) throw new Error("Original idle exit not owned");
    await entered(hold, exiting);
    manager.stop();
    hold.release();
    await expect(exiting).rejects.toThrow("stopped");
    await own(manager.drain());
    expect(payloads.filter((p) => p.includes('"content":"first"'))).toHaveLength(1);
    expect(payloads.filter((p) => p.includes('"content":"second"'))).toHaveLength(1);
    expect(release).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "compact/completed" || e.type === "turn/completed")).toBe(
      false,
    );
    const raw = (await historyBytes(data, session.id)).toString();
    expect(raw).toContain('"content":"first"');
    expect(raw).toContain('"content":"second"');
    expect(intervals.size).toBe(0);
  });
});
