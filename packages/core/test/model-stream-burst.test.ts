import { expect, it } from "vitest";

import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEvent } from "../src/ant/events.js";
import { McpOutputGuard } from "../src/ant/mcp-output-guard.js";
import { collectStream } from "../src/ant/model-stream.js";
import { createMcpProjection } from "../src/mcp/redaction.js";
import type { NeutralMessage, NeutralStreamEvent } from "../src/model/types.js";

it("lets a healthy event sink drain during a burst without changing frames or text", async () => {
  const received: SessionEvent[] = [];
  const skipped: number[] = [];
  let pendingBytes = 0;
  let scheduled = false;
  const emitter = new TurnEmitter("fixture", "turn", {
    emit: (event) => {
      if (pendingBytes > 16 * 1024) {
        skipped.push(event.seq);
        return;
      }
      received.push(event);
      pendingBytes += Buffer.byteLength(JSON.stringify(event)) + 80;
      if (!scheduled) {
        scheduled = true;
        setImmediate(() => {
          pendingBytes = 0;
          scheduled = false;
        });
      }
    },
  });
  const reasoning = "推理🙂".repeat(20);
  const text = "工具前正文🙂";
  async function* stream(): AsyncGenerator<NeutralStreamEvent> {
    for (let i = 0; i < 180; i++) yield { kind: "reasoning-delta", text: reasoning };
    for (let i = 0; i < 20; i++) yield { kind: "text-delta", text };
    yield { kind: "finish", reason: "stop" };
  }
  const result = await collectStream(stream(), emitter, "fixture");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(skipped).toEqual([]);
  expect(received).toHaveLength(200);
  expect(received.map((event) => event.seq)).toEqual(received.map((_, index) => index + 1));
  expect(
    received
      .filter((event) => event.type === "model/reasoning-delta")
      .map((event) => event.delta)
      .join(""),
  ).toBe(reasoning.repeat(180));
  expect(
    received
      .filter((event) => event.type === "model/text-delta")
      .map((event) => event.delta)
      .join(""),
  ).toBe(text.repeat(20));
  expect(result.text).toBe(text.repeat(20));
  expect(result.reasoning).toBe(reasoning.repeat(180));
});

it("records an acquired tool call before yielding to cancellation", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const history: NeutralMessage[] = [];
  let received = 0;
  const emitter = new TurnEmitter("fixture", "turn", {
    emit: () => {
      received += 1;
      if (received === 1) setImmediate(() => controller.abort(new Error("fixture cancelled")));
    },
  });
  async function* stream(): AsyncGenerator<NeutralStreamEvent> {
    for (let i = 0; i < 16; i++) yield { kind: "text-delta", text: "a" };
    yield { kind: "tool-call", call: { callId: "call-1", name: "read_file", arguments: "{}" } };
    yield { kind: "finish", reason: "tool_use" };
  }
  await expect(
    collectStream(
      stream(),
      emitter,
      "fixture",
      history,
      (call) => calls.push(call.callId),
      undefined,
      undefined,
      { signal: controller.signal },
    ),
  ).rejects.toThrow("fixture cancelled");
  expect(calls).toEqual(["call-1"]);
  expect(
    history.some(
      (item) =>
        item.role === "tool" && item.toolCallId === "call-1" && item.content.includes("未执行"),
    ),
  ).toBe(true);
});

it("retains an already completed no-tool result at the final batch boundary", async () => {
  const controller = new AbortController();
  let received = 0;
  const emitter = new TurnEmitter("fixture", "turn", {
    emit: () => {
      received += 1;
      if (received === 1) setImmediate(() => controller.abort(new Error("fixture later cancel")));
    },
  });
  async function* stream(): AsyncGenerator<NeutralStreamEvent> {
    for (let i = 0; i < 16; i++) yield { kind: "text-delta", text: "a" };
    yield { kind: "finish", reason: "stop" };
  }
  const result = await collectStream(
    stream(),
    emitter,
    "fixture",
    undefined,
    undefined,
    undefined,
    undefined,
    { signal: controller.signal },
  );
  expect(result.text).toBe("a".repeat(16));
  expect(controller.signal.aborted).toBe(false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(controller.signal.aborted).toBe(true);
});

it("rechecks a newly activated MCP projection before the next buffered fragment", async () => {
  const secret = "fixture_dynamic_secret_5721";
  const guard = new McpOutputGuard([createMcpProjection(["fixture_existing_secret_8472"])]);
  const received: string[] = [];
  let activated = false;
  const emitter = new TurnEmitter("fixture", "turn", {
    emit: (event) => {
      received.push(event.delta ?? "");
      if (received.length === 1)
        setImmediate(() => {
          guard.include([createMcpProjection([secret])]);
          activated = true;
        });
    },
  });
  async function* stream(): AsyncGenerator<NeutralStreamEvent> {
    yield { kind: "text-delta", text: "a".repeat(10_000) + secret };
    yield { kind: "tool-call", call: { callId: "call-guard", name: "read_file", arguments: "{}" } };
    yield { kind: "finish", reason: "tool_use" };
  }
  await expect(
    collectStream(stream(), emitter, "fixture", undefined, undefined, { guard }),
  ).rejects.toThrow();
  expect(activated).toBe(true);
  expect(received.length).toBeGreaterThan(0);
  expect(received.join("")).not.toContain(secret);
});

it("retains a checked protected final reply before a later cancellation", async () => {
  const controller = new AbortController();
  const guard = new McpOutputGuard([createMcpProjection(["fixture_existing_secret_8472"])]);
  let fragments = 0;
  const emitter = new TurnEmitter("fixture", "turn", {
    emit: () => {
      fragments += 1;
      if (fragments === 1) setImmediate(() => controller.abort(new Error("fixture later cancel")));
    },
  });
  const text = "安全回复🙂".repeat(1200);
  async function* stream(): AsyncGenerator<NeutralStreamEvent> {
    yield { kind: "text-delta", text };
    yield { kind: "finish", reason: "stop" };
  }
  const result = await collectStream(
    stream(),
    emitter,
    "fixture",
    undefined,
    undefined,
    { guard, signal: controller.signal },
    undefined,
    { signal: controller.signal },
  );
  expect(result.text).toBe(text);
  expect(fragments).toBeGreaterThan(1);
  expect(controller.signal.aborted).toBe(false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(controller.signal.aborted).toBe(true);
});

it.each(["cancel", "retire"] as const)(
  "honors %s while yielding between emitted stream fragments",
  async (kind) => {
    const controller = new AbortController();
    let current = true;
    const received: SessionEvent[] = [];
    const emitter = new TurnEmitter("fixture", "turn", {
      emit: (event) => {
        received.push(event);
        if (received.length === 1)
          setImmediate(() => {
            if (kind === "cancel") controller.abort(new Error("fixture cancelled"));
            else current = false;
          });
      },
    });
    async function* stream(): AsyncGenerator<NeutralStreamEvent> {
      for (let i = 0; i < 100; i++) yield { kind: "text-delta", text: "片段" };
      yield { kind: "finish", reason: "stop" };
    }
    await expect(
      collectStream(stream(), emitter, "fixture", undefined, undefined, undefined, undefined, {
        signal: controller.signal,
        assertCurrent: () => {
          if (!current) throw new Error("fixture owner retired");
        },
      }),
    ).rejects.toThrow(kind === "cancel" ? "fixture cancelled" : "fixture owner retired");
    expect(received.length).toBeGreaterThan(0);
    expect(received.length).toBeLessThan(100);
  },
);
