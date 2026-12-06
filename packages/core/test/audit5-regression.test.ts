/** 第五轮审查修复回归：①图片经 session.send→worker→模型消息（数组进 stream/complete）；②git 上下文行进 system；③exec images 到模型消息。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { ReadFileState } from "../src/ant/scout.js";
import { runExec } from "../src/exec/run.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import * as GitInfo from "../src/ant/git-info.js";
import type { ModelClient } from "../src/model/client.js";
import type { NeutralMessage, NeutralResult, WireAdapter } from "../src/model/types.js";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // 平台句柄
    }
  }
});

function captureModel(): ModelClient & { requests: NeutralMessage[][] } {
  const requests: NeutralMessage[][] = [];
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(_bound, request): Promise<NeutralResult> {
      requests.push(request.messages);
      return { text: "ok", toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
    },
    async *stream(_bound, request) {
      requests.push(request.messages);
      yield { kind: "text-delta", text: "ok" };
      yield { kind: "finish", reason: "stop" };
    },
  };
  return {
    requests,
    async readProjectDocConfig() {
      return projectDocConfigSchema.parse({});
    },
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
  } as unknown as ModelClient & { requests: NeutralMessage[][] };
}

const IMG = { mime: "image/png" as const, dataB64: "aGVsbG8=" };

describe("W-A6 修复①图片到模型", () => {
  let dataDir: string;
  const managers = new Set<SessionManager>();
  let gitSpy: { mockRestore(): void } | undefined;
  let blockedCleanup: AggregateError | undefined;
  beforeEach(() => {
    if (blockedCleanup !== undefined) throw blockedCleanup;
    dataDir = mkdtempSync(join(tmpdir(), "codant-a5-"));
    vi.stubEnv("CODANT_DATA_DIR", dataDir);
  });
  afterEach(async () => {
    const failures: unknown[] = [];
    for (const manager of managers) {
      try {
        manager.stop();
      } catch (cause) {
        failures.push(cause);
      }
    }
    const outcomes = await Promise.allSettled([...managers].map((manager) => manager.drain()));
    for (const outcome of outcomes)
      if (outcome.status === "rejected") failures.push(outcome.reason);
    if ([...managers].some((manager) => manager.hasActiveWork)) {
      blockedCleanup = new AggregateError(failures, "原图片测试会话未收束，保留owner与环境");
      throw blockedCleanup;
    }
    managers.clear();
    gitSpy?.mockRestore();
    gitSpy = undefined;
    vi.unstubAllEnvs();
    if (failures.length > 0) throw new AggregateError(failures, "图片测试原关闭失败");
  });

  it("session.send 带 images：模型请求中 user 消息 content 含图片数组", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-a5-ws-"));
    gitSpy = vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
    const model = captureModel();
    const manager = new SessionManager({
      bus: new PheromoneBus(systemClock()),
      modelClient: model,
      getMode: () => "full",
    });
    managers.add(manager);
    const session = await manager.start(ws);
    // Existing tiny PNG pixels, with this fixture's IDAT CRC corrected.
    const image = {
      ...IMG,
      dataB64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    };
    await manager.send(session.id, "这是什么", { images: [image] });
    const request = model.requests[0] ?? [];
    // 关键断言：user 消息 content 是数组且含 image part（修复前只有占位文本字符串）
    const userMsg = request.find((m) => m.role === "user");
    expect(Array.isArray(userMsg?.content)).toBe(true);
    if (Array.isArray(userMsg?.content)) {
      const parts = userMsg?.content as { type: string; text?: string }[];
      expect(parts.some((p) => p.type === "image")).toBe(true);
      expect(parts.some((p) => p.type === "text" && (p.text ?? "").includes("这是什么"))).toBe(
        true,
      );
    }
    await manager.exit(session.id);
  });
});

describe("W-A7 修复②git 上下文行", () => {
  it("git 仓内：system 尾有 [git] 分支行；非 git 仓：无 git 行", async () => {
    const gitWs = mkdtempSync(join(tmpdir(), "codant-a5-git-"));
    roots.push(gitWs);
    execFileSync("git", ["init", "-b", "main"], { cwd: gitWs });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: gitWs });
    execFileSync("git", ["config", "user.name", "t"], { cwd: gitWs });
    writeFileSync(join(gitWs, "f.txt"), "x");
    execFileSync("git", ["add", "."], { cwd: gitWs });
    execFileSync("git", ["commit", "-m", "c1"], { cwd: gitWs });

    const model = captureModel();
    const bus = new PheromoneBus(systemClock());
    const { WorkerAnt } = await import("../src/ant/worker.js");
    const worker = new WorkerAnt({
      bus,
      modelClient: model,
      workspaceRoot: gitWs,
      getMode: () => "full",
      readFileState: new ReadFileState(),
    });
    const card = bus.submit({ title: "干活", acceptance: "done" });
    bus.claim(card.id, worker.id);
    await worker.runTask(card.id, true);
    const request = model.requests[0] ?? [];
    expect(request.some((m) => m.role === "system" && m.content.includes("[git] 分支 main"))).toBe(
      true,
    );

    // 非 git 仓
    const plainWs = mkdtempSync(join(tmpdir(), "codant-a5-ng-"));
    roots.push(plainWs);
    const model2 = captureModel();
    const bus2 = new PheromoneBus(systemClock());
    const worker2 = new WorkerAnt({
      bus: bus2,
      modelClient: model2,
      workspaceRoot: plainWs,
      getMode: () => "full",
      readFileState: new ReadFileState(),
    });
    const card2 = bus2.submit({ title: "t", acceptance: "a" });
    bus2.claim(card2.id, worker2.id);
    await worker2.runTask(card2.id, true);
    const request2 = model2.requests[0] ?? [];
    expect(request2.some((m) => m.content.includes("[git]"))).toBe(false);
  }, 20_000);
});

describe("W-A8 修复③exec images 到模型", () => {
  it("runExec images：模型请求 user 消息含图片数组", async () => {
    const dataDir2 = mkdtempSync(join(tmpdir(), "codant-a5-e-"));
    roots.push(dataDir2);
    process.env.CODANT_DATA_DIR = dataDir2;
    const ws = mkdtempSync(join(tmpdir(), "codant-a5-ews-"));
    roots.push(ws);
    const model = captureModel();
    const result = await runExec(
      { modelClient: model },
      {
        prompt: "看图",
        images: [IMG],
        mode: "full",
        ephemeral: true,
        workspaceRoot: ws,
      },
    );
    expect(result.exitCode).toBe(0);
    const request = model.requests[0] ?? [];
    const userMsg = request.find((m) => m.role === "user");
    expect(Array.isArray(userMsg?.content)).toBe(true);
    if (Array.isArray(userMsg?.content)) {
      const parts = userMsg?.content as { type: string }[];
      expect(parts.some((p) => p.type === "image")).toBe(true);
    }
    delete process.env.CODANT_DATA_DIR;
  });
});
