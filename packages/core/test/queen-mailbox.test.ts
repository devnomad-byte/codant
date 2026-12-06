import { rm } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { QueenAnt } from "../src/ant/queen.js";
import { Mailbox } from "../src/ant/mailbox.js";
import { AntRegistry } from "../src/ant/registry.js";
import { PheromoneBus, systemClock } from "../src/bus/index.js";
import type { ModelClient } from "../src/model/client.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) =>
        rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(
          () => undefined,
        ),
      ),
  );
});

function mockModel(): ModelClient {
  const bound = {
    alias: "mock",
    provider: "mock",
    wire: "chat-completions" as const,
    baseUrl: "x",
    model: "m",
    apiKey: "k",
    retry: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 128_000,
  };
  return {
    async bind() {
      return bound;
    },
    adapterFor() {
      return {
        wire: "chat-completions" as const,
        async complete() {
          return {
            text: "ok",
            toolCalls: [],
            usage: {},
            finishReason: "stop" as const,
            model: "m",
          };
        },
        async *stream() {
          yield { kind: "finish" as const, reason: "stop" as const };
        },
      };
    },
  } as unknown as ModelClient;
}

function createQueen(): {
  queen: QueenAnt;
  registry: AntRegistry;
  mailbox: Mailbox;
  bus: PheromoneBus;
} {
  const bus = new PheromoneBus(systemClock());
  const registry = new AntRegistry();
  const mailbox = new Mailbox();
  const modelClient = mockModel();
  const task = bus.submit({ title: "queen-test", acceptance: "test" });
  bus.claim(task.id, "queen"); // 蚁后认领任务（deposit 需要租约）
  const queen = new QueenAnt({
    registry,
    bus,
    mailbox,
    modelClient,
    taskId: task.id,
    generation: 1,
  });
  return { queen, registry, mailbox, bus };
}

describe("DDD15 Q1 Mailbox (U14)", () => {
  it("send + drain roundtrip", () => {
    const mailbox = new Mailbox();
    mailbox.send("/queen", "/queen/scout-1", "去做事", "trigger");
    const messages = mailbox.drain("/queen/scout-1");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe("去做事");
    expect(messages[0]?.deliveryMode).toBe("trigger");
  });

  it("hasUnread before drain, empty after drain", () => {
    const mailbox = new Mailbox();
    mailbox.send("/queen", "/queen/scout-2", "msg", "queue");
    expect(mailbox.hasUnread("/queen/scout-2")).toBe(true);
    mailbox.drain("/queen/scout-2");
    expect(mailbox.hasUnread("/queen/scout-2")).toBe(false);
  });

  it("rejects messages > 64KB (§6C-4)", () => {
    const mailbox = new Mailbox();
    const bigContent = "x".repeat(70_000);
    expect(() => mailbox.send("/queen", "/queen/s", bigContent, "queue")).toThrow("64KB");
  });

  it("empty after clear", () => {
    const mailbox = new Mailbox();
    mailbox.send("/queen", "/queen/s", "msg", "queue");
    mailbox.clear("/queen/s");
    expect(mailbox.hasUnread("/queen/s")).toBe(false);
  });
});

describe("DDD15 Q2 QueenAnt (U03/U04/U16/U17)", () => {
  it("spawn creates ant with correct caste and notifies bus (U03)", async () => {
    const { queen } = createQueen();
    const handle = queen.spawn("scout");
    expect(handle.caste).toBe("scout");
    expect(handle.status).toBe("pending-init");
    expect(handle.agentPath).toContain("scout-");
  });

  it("interrupt without a settlement callback requests abort and keeps actual status", async () => {
    const { queen, registry } = createQueen();
    const handle = queen.spawn("worker");
    registry.setStatus(handle.id, "running");

    // 无宿主收尾回调，abort 不等于实际停止。
    const status = await queen.interrupt(handle.id, "urgent");
    expect(status).toBe("running");
    expect(registry.get(handle.id)?.status).toBe("running");
    expect(handle.abortController.signal.aborted).toBe(true);
  });

  it("interruptAll broadcasts to all running ants", async () => {
    const { queen, registry } = createQueen();
    const a = queen.spawn("scout");
    const b = queen.spawn("scout");
    registry.setStatus(a.id, "running");
    registry.setStatus(b.id, "running");

    const count = await queen.interruptAll("gentle");
    expect(count).toBe(2);
    // 未装配执行器和收尾回调，保持真实活动状态。
    const statuses = [registry.get(a.id)?.status, registry.get(b.id)?.status];
    for (const status of statuses) {
      expect(["interrupted", "running"]).toContain(status);
    }
  });

  it("list returns all registered ants (U16)", () => {
    const { queen } = createQueen();
    queen.spawn("scout");
    queen.spawn("worker");
    expect(queen.list()).toHaveLength(2);
  });
});

describe("DDD15 Q4 RPC integration (U19)", () => {
  it("full pipeline: spawn → interrupt → status via Queen methods", async () => {
    const { queen, registry } = createQueen();
    const handle = queen.spawn("worker");
    registry.setStatus(handle.id, "running");

    // 模拟 Esc 中断
    const interrupted = await queen.interrupt(handle.id, "gentle");
    expect(["interrupted", "running"]).toContain(interrupted ?? "");

    // 列举
    const all = queen.list();
    expect(all).toHaveLength(1);
    expect(all[0]?.id).toBe(handle.id);
  });
});
