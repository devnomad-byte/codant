/**
 * DDD20 A 组：中断链——信号贯通（工具循环中止/marker 入史/turn-interrupted 事件）
 * 与 SessionManager.interrupt（假模型+真 registry，零网络）。
 */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { AntRegistry } from "../src/ant/registry.js";
import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEvent, TurnEventSink } from "../src/ant/events.js";
import { collectStream } from "../src/ant/scout.js";
import { TurnInterrupted } from "../src/ant/interrupt.js";
import { HookEngine } from "../src/hooks.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import { readTurnInterruption } from "../src/context/turn-interruption.js";
import * as GitInfo from "../src/ant/git-info.js";
import type { ModelClient } from "../src/model/client.js";
import type {
  NeutralMessage,
  NeutralResult,
  NeutralStreamEvent,
  WireAdapter,
} from "../src/model/types.js";

const managers = new Set<SessionManager>();
const operations = new Set<Promise<unknown>>();
const modelStops = new Set<() => void>();
let blockedCleanup: AggregateError | undefined;
const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in interrupt fixture");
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
  if (managers.size || operations.size || modelStops.size)
    throw new Error("Original interrupt owners retained");
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-iv-data-")));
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
  // Close only the original fixture-owned RAM transport, never a real request.
  for (const stop of modelStops) {
    try {
      stop();
    } catch (error) {
      failures.push(error);
    }
  }
  await Promise.allSettled(operations);
  for (const manager of managers) {
    try {
      await manager.drain();
      if (manager.hasActiveWork) throw new Error("Original interrupt manager remains active");
    } catch (error) {
      failures.push(error);
    }
  }
  if (modelStops.size) failures.push(new Error("Original RAM model stream has not returned"));
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original interrupt owners retained");
    throw blockedCleanup;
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
});

function own<T>(operation: Promise<T>): Promise<T> {
  operations.add(operation);
  void operation.catch(() => undefined);
  return operation;
}

function scriptModel(script: NeutralStreamEvent[][]): ModelClient {
  let call = 0;
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(): Promise<NeutralResult> {
      return { text: "ok", toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
    },
    async *stream(): AsyncIterable<NeutralStreamEvent> {
      const events = script[Math.min(call, script.length - 1)] ?? [];
      call += 1;
      for (const event of events) {
        // 模拟真实流：信号中止即停止产出（fetch abort 语义）
        yield event;
      }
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

describe("W-I1 collectStream 信号中断", () => {
  it("流中途 abort → 抛出（worker catch 转 interrupted 终态）", async () => {
    const events: SessionEvent[] = [];
    const sink: TurnEventSink = { emit: (event) => events.push(event) };
    const emitter = new TurnEmitter("s1", "t1", sink);
    const controller = new AbortController();
    async function* stream(): AsyncIterable<NeutralStreamEvent> {
      yield { kind: "text-delta", text: "部分" };
      controller.abort();
      // 真实适配器在 fetch abort 后以 ModelFailure 终止；此处以中断错误模拟
      throw new TurnInterrupted("worker-test");
    }
    await expect(collectStream(stream(), emitter, "m")).rejects.toThrow(TurnInterrupted);
    expect(events.some((e) => e.type === "model/text-delta")).toBe(true);
  });
});

describe("W-I2 SessionManager.interrupt（原轮次取消与恢复）", () => {
  it("busy 轮中断：turn/interrupted 事件 + marker 入史 + 回复可继续", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-iv-ws-"));
    mkdirSync(join(ws, ".git"));
    const registry = new AntRegistry();
    let entered!: () => void;
    const modelEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let firstSignal: AbortSignal | undefined;
    let call = 0;
    const received: NeutralMessage[][] = [];
    const adapter: WireAdapter = {
      wire: "openai-chat-completions",
      async complete(): Promise<NeutralResult> {
        return { text: "ok", toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
      },
      async *stream(_bound, request): AsyncIterable<NeutralStreamEvent> {
        call += 1;
        received.push([...request.messages]);
        if (call === 1) {
          const signal = request.signal;
          if (signal === undefined) throw new Error("Original model request signal missing");
          firstSignal = signal;
          let reject!: (reason: unknown) => void;
          const waiting = new Promise<void>((_resolve, rejectWait) => {
            reject = rejectWait;
          });
          void waiting.catch(() => undefined);
          const stop = (): void => reject(new TurnInterrupted("fixture-transport"));
          modelStops.add(stop);
          signal.addEventListener("abort", stop, { once: true });
          if (signal.aborted) stop();
          try {
            yield { kind: "text-delta", text: "开始" };
            entered(); // The signal listener is installed and the partial text was consumed.
            await waiting;
          } finally {
            signal.removeEventListener("abort", stop);
            modelStops.delete(stop);
          }
          return;
        }
        yield { kind: "text-delta", text: "后续" };
        yield { kind: "finish", reason: "stop" };
      },
    };
    const modelClient = {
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

    const events: SessionEvent[] = [];
    const manager = new SessionManager({
      bus: new PheromoneBus(systemClock()),
      modelClient,
      getMode: () => "full",
      hooks: new HookEngine(undefined),
      registry,
      createSink: () => ({ emit: (event) => events.push(event) }),
    });
    managers.add(manager);
    const session = await own(manager.start(ws));
    expect(manager.retainedContextOf(session.id)).toBeDefined();

    // 第一轮发起后中断
    const sendPromise = own(manager.send(session.id, "干活"));
    await Promise.race([
      modelEntered,
      sendPromise.then(() => {
        throw new Error("Turn returned before model entry");
      }),
    ]);
    const interruptResult = await own(manager.interrupt(session.id));
    expect(interruptResult.ok).toBe(true);
    if (firstSignal === undefined) throw new Error("Original model request signal missing");
    expect(firstSignal.aborted).toBe(true);
    await expect(sendPromise).rejects.toBe(firstSignal.reason);
    expect(modelStops.size).toBe(0);
    // 一等终态事件（≠turn/failed）
    expect(events.some((e) => e.type === "turn/interrupted")).toBe(true);
    expect(events.some((e) => e.type === "turn/failed")).toBe(false);
    // marker 入史（下轮模型可见）
    expect(session.history.some((m) => m.role === "system" && m.content.includes("中断标记"))).toBe(
      true,
    );
    const originalMarker = session.history.find((message) => readTurnInterruption(message));
    if (originalMarker === undefined) throw new Error("Original interruption identity missing");
    const originalFact = readTurnInterruption(originalMarker);
    // 会话仍可继续（下一轮正常）
    const reply2 = await own(manager.send(session.id, "继续"));
    expect(reply2).toContain("后续");
    await own(manager.exit(session.id));

    // A new manager must recover the same recorded fact, not a text lookalike.
    const restarted = new SessionManager({
      bus: new PheromoneBus(systemClock()),
      modelClient,
      getMode: () => "full",
      hooks: new HookEngine(undefined),
      registry: new AntRegistry(),
    });
    managers.add(restarted);
    const restored = await own(restarted.resume(session.id, ws));
    const markers = restored.history.filter((message) => readTurnInterruption(message));
    expect(markers).toHaveLength(1);
    const restoredMarker = markers[0];
    if (restoredMarker === undefined) throw new Error("Restored interruption identity missing");
    expect(readTurnInterruption(restoredMarker)).toEqual(originalFact);
    expect(await own(restarted.send(session.id, "新的指令"))).toContain("后续");
    const latestRequest = received.at(-1);
    if (latestRequest === undefined) throw new Error("Restored request missing");
    expect(latestRequest.some((message) => readTurnInterruption(message))).toBe(true);
    await own(restarted.exit(session.id));
  });

  it("空闲会话（registry 可选）→ 明确拒绝而非抛错", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-iv-ws-"));
    mkdirSync(join(ws, ".git"));
    const manager = new SessionManager({
      bus: new PheromoneBus(systemClock()),
      modelClient: scriptModel([[{ kind: "finish", reason: "stop" }]]),
      getMode: () => "full",
      hooks: new HookEngine(undefined),
    });
    managers.add(manager);
    const session = await own(manager.start(ws));
    const result = await own(manager.interrupt(session.id));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("当前没有进行中的轮次");
    await own(manager.exit(session.id));
  });
});
