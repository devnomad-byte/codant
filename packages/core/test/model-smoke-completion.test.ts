import { capacityAdapter } from "./model-capacity-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { classifyResponse } from "../src/model/http.js";
import { runSmoke } from "../src/model/smoke.js";
import type { BoundModel } from "../src/model/types.js";

const bound: BoundModel = {
  alias: "fixture",
  provider: "fixture",
  wire: "openai-chat-completions",
  model: "fixture",
  baseUrl: "https://fixture.invalid",
  apiKey: "",
  contextWindow: 128_000,
  streamIdleTimeoutMs: 300_000,
  retry: { maxRetries: 1, initialDelayMs: 1, maxDelayMs: 1 },
};
const delta = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n';
const terminal = 'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const plain = {
  model: "fixture",
  choices: [{ finish_reason: "stop", message: { content: "OK" } }],
};
function adapter(stream: () => Response) {
  return capacityAdapter("openai-chat-completions", async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      tools?: unknown;
      response_format?: unknown;
      messages?: { role?: string }[];
    };
    if (body.stream) return stream();
    const continuation = body.messages?.some((message) => message.role === "tool") ?? false;
    return Response.json({
      model: "fixture",
      choices: [
        {
          finish_reason: body.tools && !continuation ? "tool_calls" : "stop",
          message:
            body.tools && !continuation
              ? {
                  tool_calls: [
                    { id: "c1", function: { name: "echo", arguments: '{"text":"hi"}' } },
                  ],
                }
              : { content: continuation ? "hi" : body.response_format ? '{"ok":true}' : "OK" },
        },
      ],
    });
  });
}
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("DDD05 smoke and HTTP retry truth", () => {
  it.each(["error", "EOF"])("streaming smoke fails after text then %s", async (ending) => {
    const report = await runSmoke(
      bound,
      adapter(
        () =>
          new Response(
            delta + (ending === "error" ? 'data: {"error":{"message":"fixture failure"}}\n\n' : ""),
          ),
      ),
    );
    expect(report.checks.find((check) => check.check === "streaming")?.status).toBe("fail");
  });

  it("smoke waits for terminal body cleanup before passing", async () => {
    let entered!: () => void, release!: () => void;
    const cleaning = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(delta + terminal));
      },
      async cancel() {
        entered();
        await gate;
      },
    });
    let settled = false;
    const checking = runSmoke(
      bound,
      adapter(() => new Response(body)),
    ).then((report) => {
      settled = true;
      return report;
    });
    await cleaning;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const premature = settled;
    release();
    const report = await checking;
    expect(premature).toBe(false);
    expect(report.checks.find((check) => check.check === "streaming")?.status).toBe("pass");
    expect(body.locked).toBe(false);
  });

  it("first delta does not disable the owned smoke deadline", async () => {
    vi.useFakeTimers();
    let controller!: ReadableStreamDefaultController<Uint8Array>,
      cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
        controller.enqueue(new TextEncoder().encode(delta));
      },
      cancel() {
        cancelled = true;
      },
    });
    const checking = runSmoke(
      bound,
      adapter(() => new Response(body)),
    );
    await vi.advanceTimersByTimeAsync(30_001);
    if (!cancelled) controller.close();
    await vi.advanceTimersByTimeAsync(0);
    const report = await checking;
    expect(report.checks.find((check) => check.check === "streaming")?.status).toBe("timeout");
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  });

  it("408 carries attribution and Retry-After and actually retries", async () => {
    expect(
      await classifyResponse(
        new Response("timeout", {
          status: 408,
          headers: { "x-request-id": "fixture-id", "retry-after": "2" },
        }),
      ),
    ).toMatchObject({ code: "TIMEOUT", status: 408, requestId: "fixture-id", retryAfterMs: 2000 });
    let calls = 0;
    const client = capacityAdapter("openai-chat-completions", async () =>
      ++calls === 1
        ? new Response("timeout", { status: 408, headers: { "retry-after": "0" } })
        : Response.json(plain),
    );
    expect(
      await client.complete(bound, { messages: [{ role: "user", content: "fixture" }] }),
    ).toMatchObject({ text: "OK", finishReason: "stop" });
    expect(calls).toBe(2);
  });
});
