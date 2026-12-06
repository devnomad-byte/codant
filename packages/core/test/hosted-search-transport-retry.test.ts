import type * as Files from "node:fs";
import type * as FilesAsync from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { adapterForWire } from "../src/model/client.js";
import { ModelFailure } from "../src/model/types.js";
import type {
  BoundModel,
  HostedToolSpec,
  ModelRequest,
  NeutralStreamEvent,
  ToolSpec,
  WireType,
} from "../src/model/types.js";

const external = vi.hoisted(() => ({
  attempts: 0,
  deny(): never {
    external.attempts += 1;
    throw new Error("Unexpected filesystem, process, or network IO in RAM fixture");
  },
}));
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof Files>()),
  openSync: external.deny,
  writeFileSync: external.deny,
  appendFileSync: external.deny,
  mkdirSync: external.deny,
  renameSync: external.deny,
  copyFileSync: external.deny,
  unlinkSync: external.deny,
  rmSync: external.deny,
  rmdirSync: external.deny,
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof FilesAsync>()),
  open: external.deny,
  writeFile: external.deny,
  appendFile: external.deny,
  mkdir: external.deny,
  rename: external.deny,
  copyFile: external.deny,
  unlink: external.deny,
  rm: external.deny,
  rmdir: external.deny,
}));
beforeEach(() => {
  external.attempts = 0;
  vi.stubGlobal("fetch", external.deny);
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(external.attempts).toBe(0);
});

type Mode = "complete" | "stream";
type Failure = "transport" | "http-408" | "http-429" | "http-503";
type RequestKind = "hosted" | "ordinary" | "foreign-hosted";
const wires: readonly WireType[] = [
  "openai-chat-completions",
  "anthropic-messages",
  "openai-responses",
];
const modes: readonly Mode[] = ["complete", "stream"];
const ordinaryTool: ToolSpec = {
  name: "read_file",
  parameters: { type: "object", properties: {}, required: [] },
};

function hosted(wire: WireType): HostedToolSpec {
  if (wire === "openai-chat-completions")
    return { type: "web_search", vendor: "zhipu", settings: { engine: "search_std" } };
  return {
    type: "web_search",
    vendor: wire === "anthropic-messages" ? "anthropic" : "openai",
    settings: {},
  };
}

function foreign(wire: WireType): HostedToolSpec {
  return {
    type: "web_search",
    vendor: wire === "openai-responses" ? "anthropic" : "openai",
    settings: {},
  };
}

function hasHostedTool(body: Record<string, unknown>, wire: WireType): boolean {
  const expected = wire === "anthropic-messages" ? "web_search_20250305" : "web_search";
  const tools = body["tools"];
  return Array.isArray(tools) && tools.some((tool: { type?: unknown }) => tool.type === expected);
}

function sse(events: readonly unknown[]): Response {
  return new Response(
    events
      .map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function success(wire: WireType, mode: Mode): Response {
  if (mode === "complete") {
    if (wire === "openai-chat-completions")
      return Response.json({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    if (wire === "anthropic-messages")
      return Response.json({
        model: "fixture",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    return Response.json({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }
  if (wire === "openai-chat-completions")
    return sse([
      { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } },
      "[DONE]",
    ]);
  if (wire === "anthropic-messages")
    return sse([
      { type: "message_start", message: { usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]);
  return sse([
    { type: "response.output_text.delta", delta: "ok" },
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ]);
}

function failedResponse(failure: Exclude<Failure, "transport">): Response {
  const status = Number(failure.slice(5));
  return new Response("{}", {
    status,
    headers: { "retry-after": "2", "x-request-id": "fixture-request" },
  });
}

async function exercise(wire: WireType, mode: Mode, kind: RequestKind, failure: Failure) {
  const bound: BoundModel = {
    alias: "fixture",
    provider: "fixture",
    wire,
    model: "fixture",
    apiKey: "fixture-key",
    baseUrl: "https://fixture.invalid/v1",
    contextWindow: 128_000,
    retry: { maxRetries: 1, initialDelayMs: 0, maxDelayMs: 0 },
  };
  const owner = new ModelCapacityOwner();
  owner.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { fixture: { base_url: bound.baseUrl } },
      { fixture: { provider: bound.provider } },
    ),
  );
  const reference = {
    owner,
    binding: owner.bind({ kind: "model", name: bound.alias }),
    configRevision: 1,
    context: { purpose: "subtask" as const, taskId: "ram-task", rootTaskId: "ram-root" },
  };
  const bodies: Record<string, unknown>[] = [];
  let physicalSends = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const suffix =
      wire === "anthropic-messages"
        ? "/messages"
        : wire === "openai-responses"
          ? "/responses"
          : "/chat/completions";
    if (String(input) !== bound.baseUrl + suffix || init?.method !== "POST") return external.deny();
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    if (bodies.length === 1) {
      if (failure === "transport") throw new TypeError("RAM transport failure");
      return failedResponse(failure);
    }
    if (bodies.length === 2) return success(wire, mode);
    return external.deny();
  };
  const adapter = adapterForWire(wire, fetchImpl, () => reference);
  const request: ModelRequest = {
    messages: [{ role: "user", content: "safe RAM question" }],
    tools: [
      ordinaryTool,
      ...(kind === "hosted" ? [hosted(wire)] : kind === "foreign-hosted" ? [foreign(wire)] : []),
    ],
    onPhysicalSend: () => {
      physicalSends += 1;
    },
  };
  let value: unknown;
  let error: unknown;
  try {
    if (mode === "complete") value = await adapter.complete(bound, request);
    else {
      const events: NeutralStreamEvent[] = [];
      for await (const event of adapter.stream(bound, request)) events.push(event);
      value = events;
    }
  } catch (cause) {
    error = cause;
  } finally {
    owner.close();
    await owner.drain();
    expect(owner.hasActiveWork).toBe(false);
    expect(owner.snapshot().status).toBe("closed");
  }
  return { value, error, bodies, physicalSends };
}

describe("DDD05 hosted-search transport attempts", () => {
  for (const wire of wires) {
    for (const mode of modes) {
      it.each(["transport", "http-408", "http-429", "http-503"] as const)(
        `${wire} ${mode} preserves %s and never resends a hosted request`,
        async (failure) => {
          const result = await exercise(wire, mode, "hosted", failure);
          expect(result.physicalSends).toBe(1);
          expect(result.bodies).toHaveLength(1);
          const body = result.bodies[0];
          if (body === undefined) throw new Error("Expected the original request body");
          expect(hasHostedTool(body, wire)).toBe(true);
          expect(result.error).toBeInstanceOf(ModelFailure);
          const error = result.error as ModelFailure;
          expect(error.code).toBe(
            failure === "transport"
              ? "TRANSPORT"
              : failure === "http-408"
                ? "TIMEOUT"
                : failure === "http-429"
                  ? "RATE_LIMIT"
                  : "SERVER",
          );
          if (failure !== "transport") {
            expect(error.status).toBe(Number(failure.slice(5)));
            expect(error.retryAfterMs).toBe(2000);
            expect(error.requestId).toBe("fixture-request");
          }
          if (failure === "http-429") expect(error.reason).toBe("rate-limit");
          if (failure === "http-503") expect(error.reason).toBe("overloaded");
          expect(error.message).toContain("未确认");
          expect(error.message).toMatch(/(?:不|未)自动重试/u);
        },
      );

      it.each(["ordinary", "foreign-hosted"] as const)(
        `${wire} ${mode} still retries an actual %s request`,
        async (kind) => {
          const result = await exercise(wire, mode, kind, "transport");
          expect(result.error).toBeUndefined();
          expect(result.physicalSends).toBe(2);
          expect(result.bodies).toHaveLength(2);
          for (const body of result.bodies) expect(hasHostedTool(body, wire)).toBe(false);
          if (mode === "complete") expect(result.value).toMatchObject({ finishReason: "stop" });
          else
            expect(result.value).toContainEqual(
              expect.objectContaining({ kind: "finish", reason: "stop" }),
            );
        },
      );
    }
  }
});
