/**
 * DDD16 接入测试：会话驻场蚁=工蚁（chat/TUI 全链）。
 * 证明：SessionManager 创建的是 WorkerAnt；bash 工具调用走
 * L1→权限→L3 沙箱全链（真机 runner）；命令 fixture 仅用 echo
 * （防御全失效也零损失——用户约束）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { SessionManager } from "../src/ant/session.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { resolveWin32RunnerEntry } from "../src/sandbox/win32-runner.js";
import type { BoundModel, NeutralResult, NeutralStreamEvent } from "../src/model/types.js";
import type { ModelClient } from "../src/model/client.js";
import type { WireAdapter } from "../src/model/types.js";

const onWindows = process.platform === "win32";
const runnerReady = resolveWin32RunnerEntry() !== undefined;

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

function fakeModelClient(script: Array<NeutralStreamEvent[]>): ModelClient {
  let call = 0;
  const bound: BoundModel = {
    alias: "test",
    provider: "test",
    wire: "chat-completions",
    baseUrl: "http://127.0.0.1:1",
    model: "test-model",
    apiKey: "test",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 128_000,
  };
  const adapter: WireAdapter = {
    wire: "chat-completions",
    async complete(): Promise<NeutralResult> {
      throw new Error("complete 不应被调用（会话走 stream）");
    },
    async *stream(): AsyncIterable<NeutralStreamEvent> {
      const events = script[Math.min(call, script.length - 1)] ?? [];
      call += 1;
      for (const event of events) {
        yield event;
      }
    },
  };
  return {
    async bind() {
      return bound;
    },
    adapterFor() {
      return adapter;
    },
    beginForeground: () => ({ attach() {}, release() {} }),
  } as unknown as ModelClient;
}

describe.skip("DDD16 接入：会话驻场工蚁", () => {
  it("start() 创建的是 WorkerAnt（全套工具+bash 沙箱链）", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-sw-ws-"));
    cleanup.push(ws);
    const manager = new SessionManager({
      bus: new PheromoneBus(systemClock()),
      modelClient: fakeModelClient([
        [
          { kind: "text-delta", text: "hi" },
          { kind: "finish", reason: "stop" },
        ],
      ]),
      getMode: () => "full",
    });
    const session = await manager.start(ws);
    const entry = manager.get(session.id);
    expect(entry).toBeDefined();
    expect(entry?.scout).toBeInstanceOf(WorkerAnt);
    const reply = await manager.send(session.id, "你好");
    expect(reply).toBe("hi");
    await manager.exit(session.id);
  });

  it.skipIf(!onWindows || !runnerReady)(
    "chat 的 bash 工具走 L3 沙箱（echo，零损失 fixture）",
    async () => {
      const ws = mkdtempSync(join(tmpdir(), "codant-sw-bash-"));
      cleanup.push(ws);
      const manager = new SessionManager({
        bus: new PheromoneBus(systemClock()),
        // 第 1 轮：模型请求 bash echo；第 2 轮：汇总结论
        modelClient: fakeModelClient([
          [
            {
              kind: "tool-call",
              call: {
                callId: "call-1",
                name: "bash",
                arguments: JSON.stringify({ command: "echo codant-chat-sandbox" }),
              },
            },
            { kind: "finish", reason: "tool_calls" },
          ],
          [
            { kind: "text-delta", text: "done" },
            { kind: "finish", reason: "stop" },
          ],
        ]),
        getMode: () => "full",
      });
      const session = await manager.start(ws);
      const reply = await manager.send(session.id, "跑一下 echo");
      expect(reply).toBe("done");
      // bash 工具结果（含沙箱内 echo 输出）已入历史
      const toolMessage = session.history.find((m) => m.role === "tool");
      expect(toolMessage?.content).toContain("codant-chat-sandbox");
      await manager.exit(session.id);
    },
    30_000,
  );

  it("bash 门控：forbidden 命令（网络工具 fixture）被拒且不执行", async () => {
    const ws = mkdtempSync(join(tmpdir(), "codant-sw-deny-"));
    cleanup.push(ws);
    const manager = new SessionManager({
      bus: new PheromoneBus(systemClock()),
      modelClient: fakeModelClient([
        [
          {
            kind: "tool-call",
            call: {
              callId: "call-1",
              name: "bash",
              arguments: JSON.stringify({ command: "curl https://example.com" }),
            },
          },
          { kind: "finish", reason: "tool_calls" },
        ],
        [
          { kind: "text-delta", text: "ok" },
          { kind: "finish", reason: "stop" },
        ],
      ]),
      getMode: () => "full", // 即使 full 模式，L1 forbidden 仍然拦截（严禁层独立于模式）
    });
    const session = await manager.start(ws);
    const reply = await manager.send(session.id, "跑一下");
    expect(reply).toBe("ok");
    const toolMessage = session.history.find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain("安全策略拒绝");
    await manager.exit(session.id);
  });
});
