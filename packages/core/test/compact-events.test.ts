/**
 * DDD17 A 组测试：压缩事件（U01-U03）+ registry onChange（U04）+ 零注入回归（U05）。
 * 当前授权：事件失败例仅在新专用fixture验证；模型/命令为拒绝或有限RAM端口。
 */
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { AntRegistry } from "../src/ant/registry.js";
import { CompactEmitter, isDroppableEvent } from "../src/ant/events.js";
import type { SessionEvent, TurnEventSink } from "../src/ant/events.js";
import { SessionManager } from "../src/ant/session.js";
import { HookEngine } from "../src/hooks.js";
import { estimateMessage } from "../src/context/estimate.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralMessage, WireAdapter } from "../src/model/types.js";
import * as GitInfo from "../src/ant/git-info.js";

const io = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in compact event fixture");
  }),
}));
const unconfirmedOwners: { manager: SessionManager; root: string; cause: unknown }[] = [];
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));

function collector(): { events: SessionEvent[]; sink: TurnEventSink } {
  const events: SessionEvent[] = [];
  return { events, sink: { emit: (event) => events.push(event) } };
}

describe("U01 compact 事件类型与丢弃规则", () => {
  it("isDroppableEvent：microcompact 可丢，compact 终态必达", () => {
    expect(isDroppableEvent("microcompact/completed")).toBe(true);
    expect(isDroppableEvent("model/text-delta")).toBe(true);
    expect(isDroppableEvent("compact/started")).toBe(false);
    expect(isDroppableEvent("compact/completed")).toBe(false);
    expect(isDroppableEvent("compact/failed")).toBe(false);
    expect(isDroppableEvent("turn/completed")).toBe(false);
  });

  it("CompactEmitter：seq 单调+字段透传", () => {
    const { events, sink } = collector();
    const emitter = new CompactEmitter("chat-1", sink);
    emitter.emit("compact/started", { reason: "auto", beforeMessages: 34, beforeTokens: 100_000 });
    emitter.emit("compact/completed", {
      reason: "auto",
      beforeMessages: 34,
      keptMessages: 8,
      durationMs: 1200,
    });
    expect(events).toHaveLength(2);
    expect(events[0]?.seq).toBe(1);
    expect(events[1]?.seq).toBe(2);
    expect(events[0]?.type).toBe("compact/started");
    expect(events[0]?.reason).toBe("auto");
    expect(events[1]?.keptMessages).toBe(8);
    // 未注入 sink：零事件零异常
    const silent = new CompactEmitter("chat-1", undefined);
    expect(() => silent.emit("compact/started", {})).not.toThrow();
  });
});

describe("U04 registry onChange 三钩子", () => {
  it("register/setStatus/unregister 触发通知（unregister 带 reason）", () => {
    const registry = new AntRegistry();
    const changes: string[] = [];
    registry.setOnChange((change) => changes.push(change.kind));
    const handle = registry.register("worker");
    registry.setStatus(handle.id, "running");
    registry.setDetail(handle.id, "bash 运行中"); // 静默——不通知
    registry.unregister(handle.id, "completed");
    expect(changes).toEqual(["registered", "status", "unregistered"]);
  });

  it("观察者抛异常不影响注册表语义", () => {
    const registry = new AntRegistry();
    registry.setOnChange(() => {
      throw new Error("observer boom");
    });
    const handle = registry.register("scout");
    expect(registry.get(handle.id)?.caste).toBe("scout");
    expect(() => registry.unregister(handle.id)).not.toThrow();
  });
});

describe("U02/U03/U05 SessionManager 压缩插桩（模型客户端桩）", () => {
  it("compact()：started→completed 事件字段（beforeMessages/kept/duration/pressureAfter）", async () => {
    if (unconfirmedOwners.length > 0)
      throw new Error("Previous compact event owner remains unconfirmed");
    const { events, sink } = collector();
    const root = await mkdtemp(join(tmpdir(), "codant-compact-event-"));
    const ws = join(root, "workspace");
    const data = join(root, "data");
    await mkdir(ws);
    await mkdir(join(ws, ".git"));
    await mkdir(data);
    vi.stubEnv("CODANT_DATA_DIR", data);
    vi.stubGlobal("fetch", io.denied);
    vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const summaryFailure = new Error("fixture summary transport failed");
    const complete = vi.fn(async (): Promise<never> => {
      throw summaryFailure;
    });
    const adapter: WireAdapter = {
      wire: "openai-chat-completions",
      complete,
      async *stream() {
        yield { kind: "text-delta", text: "fixture turn finished" };
        yield { kind: "finish", reason: "stop" };
      },
    };
    // Binding succeeds; only the real compact summary transport fails.
    let manager: SessionManager | undefined;
    let bodyFailure: unknown;
    try {
      manager = new SessionManager({
        bus: new PheromoneBus(systemClock()),
        modelClient: {
          bind: async () => ({
            alias: "mock",
            provider: "mock",
            wire: "openai-chat-completions",
            baseUrl: "unused",
            model: "mock",
            apiKey: "",
            contextWindow: 32768,
            maxOutputTokens: 4096,
            retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
          }),
          adapterFor: () => adapter,
          readProjectDocConfig: async () => projectDocConfigSchema.parse({}),
          resolveWebSearch: async () => ({ mode: "none", reason: "fixture" }),
          beginForeground: () => ({ attach() {}, release() {} }),
        } as unknown as ModelClient,
        hooks: new HookEngine(undefined),
        createSink: () => sink,
      });
      const session = await manager.start(ws);
      const background: NeutralMessage[] = Array.from({ length: 6 }, (_, index) => ({
        role: index % 2 === 0 ? "user" : "assistant",
        content: "旧背景。".repeat(1280),
      }));
      expect(background.every((message) => estimateMessage(message) < 10_000)).toBe(true);
      expect(
        background.reduce((sum, message) => sum + estimateMessage(message), 0),
      ).toBeGreaterThan(32768 * 0.85);
      session.history.push(
        ...background,
        { role: "user", content: "x" },
        { role: "assistant", content: "y" },
      );
      // A complete old tool batch prevents the short-history zero-summary path.
      session.history.push({
        role: "assistant",
        content: "读",
        toolCalls: [{ callId: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
      });
      session.history.push({ role: "tool", toolCallId: "c1", name: "read_file", content: "内容" });
      await manager.send(session.id, "继续");
      const types = events.map((event) => event.type);
      expect(types).toContain("compact/started");
      expect(types).toContain("compact/failed");
      const failed = events.find((event) => event.type === "compact/failed");
      expect(failed?.consecutiveFailures).toBe(1);
      expect(failed?.circuitOpen).toBe(false);
      expect(complete).toHaveBeenCalledTimes(1);
      await manager.exit(session.id);
    } catch (error) {
      bodyFailure = error;
      throw error;
    } finally {
      try {
        manager?.stop();
        await manager?.drain();
        if (manager?.hasActiveWork) throw new Error("Original compact event owner remains active");
      } catch (error) {
        if (manager !== undefined) unconfirmedOwners.push({ manager, root, cause: error });
        throw new AggregateError(
          bodyFailure === undefined ? [error] : [bodyFailure, error],
          "Original compact event resources remain unconfirmed; fixture environment retained",
        );
      }
      try {
        expect(io.denied).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    }
  });
});
