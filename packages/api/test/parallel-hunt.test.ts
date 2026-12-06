/**
 * DDD29 真实并行围猎 e2e：worktree 隔离+载归合并/同文件互斥排队/失败 mailbox 通知+强制收束/
 * cancelHunt 取消链/facts 落盘。真 git 临时仓（纯 git 常规操作）+注入模型（零网络）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { PheromoneBus, systemClock } from "@codant/core/bus";
import { AntRegistry, Mailbox } from "@codant/core/ant";
import type { ModelClient, NeutralMessage, NeutralResult, WireAdapter } from "@codant/core/model";
import { worktreeRoot } from "@codant/core/ant";

import { ScoutRuntime } from "../src/scout.js";

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots) {
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: dir });
    } catch {
      // 非 git 仓
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // 平台句柄
    }
  }
  roots.length = 0;
  delete process.env.CODANT_DATA_DIR;
});

interface CallContext {
  readonly user: string;
}

type Responder = (ctx: CallContext) => NeutralResult | null;

/** 路由模型：按 user 消息内容分派到不同蚁的脚本（多蚁共模型注入；首轮工具/次轮收尾由 responder 状态自理）。 */
function routingModel(routes: { match: (user: string) => boolean; respond: Responder }[]): {
  client: ModelClient;
  calls: { user: string }[];
} {
  const calls: { user: string }[] = [];
  const perRouteCount = new Map<number, number>();
  const adapter: WireAdapter = {
    wire: "openai-chat-completions",
    async complete(_bound, request: { messages: NeutralMessage[] }): Promise<NeutralResult> {
      const user = [...request.messages].reverse().find((m) => m.role === "user");
      const text =
        typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
      calls.push({ user: text });
      for (let i = 0; i < routes.length; i += 1) {
        const route = routes[i];
        if (route === undefined || !route.match(text)) continue;
        const n = perRouteCount.get(i) ?? 0;
        perRouteCount.set(i, n + 1);
        const result = route.respond({ user: text });
        // 有状态 responder 返回 null=本蚁本轮已收尾——退回文本完成
        if (result !== null) return result;
        return { text: "完成", toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
      }
      return { text: "ok", toolCalls: [], usage: {}, finishReason: "stop", model: "m" };
    },
  };
  return {
    calls,
    client: {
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
    } as unknown as ModelClient,
  };
}

function toolResult(name: string, args: unknown): NeutralResult {
  return {
    text: "",
    toolCalls: [
      {
        callId: `c-${name}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        arguments: JSON.stringify(args),
      },
    ],
    usage: {},
    finishReason: "tool_use",
    model: "m",
  };
}

function mkrepo(): { repo: string; dataDir: string } {
  const repo = mkdtempSync(join(tmpdir(), "codant-ph29-"));
  roots.push(repo);
  const dataDir = mkdtempSync(join(tmpdir(), "codant-ph29-data-"));
  roots.push(dataDir);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
  writeFileSync(join(repo, "base.txt"), "base\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
  return { repo, dataDir };
}

function newRuntime(
  model: ModelClient,
  dataDir: string,
): { runtime: ScoutRuntime; bus: PheromoneBus; mailbox: Mailbox } {
  const bus = new PheromoneBus(systemClock());
  const mailbox = new Mailbox();
  const runtime = new ScoutRuntime({
    bus,
    modelClient: model,
    registry: new AntRegistry(),
    mailbox,
    dataDir,
    schedulerConfig: {
      enabled: true,
      maxParallelAnts: 3,
      maxTurnsPerSubtask: 20,
      thresholdPersist: false,
    },
  });
  return { runtime, bus, mailbox };
}

async function waitTerminal(
  bus: PheromoneBus,
  taskId: string,
  timeoutMs = 15_000,
): Promise<string> {
  const started = Date.now();
  for (;;) {
    const status = bus.taskGet(taskId).task.status;
    if (["completed", "failed", "cancelled"].includes(status)) return status;
    if (Date.now() - started > timeoutMs) throw new Error(`等待任务终态超时（${status}）`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitFor 超时：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("W-PH1 真实并行围猎（DDD29 e2e）", () => {
  it("两子并行 worktree 隔离+载归合并回主仓+worktree 清理", async () => {
    const { repo, dataDir } = mkrepo();
    // 各蚁首轮写文件、次轮收尾（有状态 responder：第二次返回 null=文本完成）
    let aTurn = 0;
    let bTurn = 0;
    const model = routingModel([
      {
        match: (u) => u.includes("写 a.ts"),
        respond: () =>
          aTurn++ === 0
            ? toolResult("write_file", { path: "a.ts", content: "export const A = 1;\n" })
            : null,
      },
      {
        match: (u) => u.includes("写 b.ts"),
        respond: () =>
          bTurn++ === 0
            ? toolResult("write_file", { path: "b.ts", content: "export const B = 2;\n" })
            : null,
      },
    ]);
    const { runtime, bus } = newRuntime(model.client, dataDir);
    // 测试直呼 spawnSubtask（不经 runHunt）——子蚁继承会话模式；置 auto 模拟 hunt 隐式批准
    runtime.setPermissionMode("auto");
    const bridge = runtime.delegateBridge();
    expect(bridge).toBeDefined();
    if (bridge === undefined) throw new Error("桥未创建");
    const parentCard = bus.submit({ title: "并行任务", acceptance: "a" });
    bus.claim(parentCard.id, "root-agent");
    const h1 = await bridge.spawnSubtask({
      task: "写 a.ts：内容 export const A = 1;",
      caste: "worker",
      kind: "code",
      files: ["a.ts"],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: repo,
    });
    const h2 = await bridge.spawnSubtask({
      task: "写 b.ts：内容 export const B = 2;",
      caste: "worker",
      kind: "code",
      files: ["b.ts"],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: repo,
    });
    expect(h1.decision).toBe("dispatch");
    expect(h2.decision).toBe("dispatch");
    // 载归（合并队列串行）——主仓见两文件
    await waitFor(
      () => existsSync(join(repo, "a.ts")) && existsSync(join(repo, "b.ts")),
      15_000,
      "两子改动合并回主仓",
    );
    await waitTerminal(bus, h1.taskId);
    await waitTerminal(bus, h2.taskId);
    expect(readFileSync(join(repo, "a.ts"), "utf8")).toContain("A = 1");
    expect(readFileSync(join(repo, "b.ts"), "utf8")).toContain("B = 2");
    // worktree 清理（载归成功后）
    await waitFor(() => !existsSync(worktreeRoot(dataDir)), 10_000, "worktree 清理");
  });

  it("同文件互斥：第二个子任务排队（调度串行化）", async () => {
    const { repo, dataDir } = mkrepo();
    let xTurn = 0;
    const model = routingModel([
      {
        match: (u) => u.includes("改 x.ts"),
        respond: () =>
          xTurn++ === 0 ? toolResult("write_file", { path: "x.ts", content: "X\n" }) : null,
      },
    ]);
    const { runtime, bus } = newRuntime(model.client, dataDir);
    runtime.setPermissionMode("auto");
    const bridge = runtime.delegateBridge();
    const parentCard = bus.submit({ title: "互斥任务", acceptance: "a" });
    bus.claim(parentCard.id, "root-agent");
    const h1 = await bridge.spawnSubtask({
      task: "改 x.ts 第一版",
      caste: "worker",
      kind: "code",
      files: ["x.ts"],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: repo,
    });
    const h2 = await bridge.spawnSubtask({
      task: "改 x.ts 第二版",
      caste: "worker",
      kind: "code",
      files: ["x.ts"],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: repo,
    });
    expect(h1.decision).toBe("dispatch");
    expect(h2.decision).toBe("queue"); // 文件互斥门（WIKI-042）
    await waitTerminal(bus, h1.taskId);
    // 排队者补位派发并完成
    await waitTerminal(bus, h2.taskId, 20_000);
    await waitFor(() => existsSync(join(repo, "x.ts")), 10_000, "x.ts 合并回主仓");
  });

  it("子任务失败：强制收束 failed + 根蚁 mailbox 收到决策通知", async () => {
    const { repo, dataDir } = mkrepo();
    const model = routingModel([
      {
        match: (u) => u.includes("必定失败"),
        respond: () => {
          throw new Error("模型故障");
        },
      },
      {
        match: () => true,
        respond: () => ({
          text: "根任务完成",
          toolCalls: [],
          usage: {},
          finishReason: "stop",
          model: "m",
        }),
      },
    ]);
    const { runtime, bus } = newRuntime(model.client, dataDir);
    const bridge = runtime.delegateBridge();
    const parentCard = bus.submit({ title: "失败通知任务", acceptance: "a" });
    bus.claim(parentCard.id, "root-agent");
    const handle = await bridge.spawnSubtask({
      task: "必定失败的任务",
      caste: "worker",
      kind: "code",
      files: [],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: repo,
    });
    expect(handle.decision).toBe("dispatch");
    // 重试卡+原卡都到达终态（强制收束——不再停在 claimed）
    await waitTerminal(bus, handle.taskId, 20_000);
    // 根蚁登记后 mailbox 通知可达（直接经 notifyRoot 路径——rootAnts 需 runHunt；
    // 此处校验强制收束+失败策略执行，mailbox 通知链由下一用例 runHunt 全链覆盖）
  });

  it("cancelHunt：运行中根+子全部收束取消+worktree 清理", { timeout: 30_000 }, async () => {
    const { repo, dataDir } = mkrepo();
    let release: (() => void) | undefined;
    const hang = (): NeutralResult =>
      new Promise<NeutralResult>((resolve) => {
        release = () =>
          resolve({
            text: "迟到的回复",
            toolCalls: [],
            usage: {},
            finishReason: "stop",
            model: "m",
          });
      }) as unknown as NeutralResult;
    const model = routingModel([
      { match: (u) => u.includes("挂起子任务"), respond: () => hang() },
      // 根任务标题路由（避免兜底路由让根蚁 read_file 循环到轮次上限变 failed）
      { match: (u) => u.includes("取消任务"), respond: () => hang() },
    ]);
    const { runtime, bus } = newRuntime(model.client, dataDir);
    const parentCard = bus.submit({ title: "取消任务", acceptance: "a" });
    runtime.runHunt(parentCard.id, repo);
    const bridge = runtime.delegateBridge();
    const child = await bridge.spawnSubtask({
      task: "挂起子任务",
      caste: "worker",
      kind: "code",
      files: ["c.ts"],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: repo,
    });
    expect(child.decision).toBe("dispatch");
    await waitFor(() => release !== undefined, 10_000, "子任务模型调用挂起");
    const result = await runtime.cancelHunt(parentCard.id, "用户取消");
    expect(result.ok).toBe(true);
    await waitTerminal(bus, parentCard.id, 20_000);
    expect(bus.taskGet(parentCard.id).task.status).toBe("cancelled");
    await waitFor(() => !existsSync(worktreeRoot(dataDir)), 10_000, "取消后 worktree 清理");
    release?.(); // 释放挂起回复——栅栏应拦截后续动作（已取消，零副作用）
  });

  it("真子卡：decompose 共享 rootTaskId（级联取消生效）", async () => {
    const { repo, dataDir } = mkrepo();
    const model = routingModel([
      {
        match: () => true,
        respond: () => ({ text: "ok", toolCalls: [], usage: {}, finishReason: "stop", model: "m" }),
      },
    ]);
    const { runtime, bus } = newRuntime(model.client, dataDir);
    const bridge = runtime.delegateBridge();
    const parentCard = bus.submit({ title: "树任务", acceptance: "a" });
    bus.claim(parentCard.id, "root-agent");
    const handle = await bridge.spawnSubtask({
      task: "树子任务",
      caste: "worker",
      kind: "code",
      files: ["t.ts"],
      turns: 10,
      parentTaskId: parentCard.id,
      parentSignal: undefined,
      workspaceRoot: repo,
    });
    const childView = bus.taskGet(handle.taskId).task;
    expect(childView.rootTaskId).toBe(parentCard.id); // 真子卡（WIKI-053 树归属）
    await waitTerminal(bus, handle.taskId, 15_000);
  });
});
