import { capacityAdapter as adapterForWire } from "./model-capacity-fixture.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  loadUserConfig,
  ModelClient,
  runSmoke,
  setDefaultModel,
  writeAuthProvider,
} from "../src/model/index.js";
import type { BoundModel } from "../src/model/index.js";

const servers: Server[] = [];
const clients = new Set<ModelClient>();
const localFetch = globalThis.fetch;
const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in model bind fixture");
      failures.push(cause);
      throw cause;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
let retained: AggregateError | undefined;

afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const client of clients) {
    try {
      client.close();
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const result of await Promise.allSettled([...clients].map((client) => client.drain())))
    if (result.status === "rejected") failures.push(result.reason);
  for (const client of clients) {
    try {
      expect(client.hasActiveWork).toBe(false);
      expect(client.capacitySnapshot().status).toBe("closed");
    } catch (cause) {
      failures.push(cause);
    }
  }
  for (const server of servers) {
    try {
      await new Promise<void>((resolve, reject) =>
        server.close((cause) => (cause ? reject(cause) : resolve())),
      );
      expect(server.listening).toBe(false);
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...external.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original model bind owners retained", {
      cause: failures[0],
    });
    throw retained;
  }
  clients.clear();
  servers.length = 0;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function startServer(
  handler: (
    request: {
      url: string | undefined;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    },
    respond: (status: number, body: string, headers?: Record<string, string>) => void,
    chunks: (frames: string[]) => void,
  ) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      const respond = (status: number, text: string, headers: Record<string, string> = {}) => {
        response.writeHead(status, { "content-type": "application/json", ...headers });
        response.end(text);
      };
      const chunks = (frames: string[]) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const frame of frames) response.write(frame);
        response.end();
      };
      handler({ url: request.url, headers: request.headers, body }, respond, chunks);
    });
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function bound(
  baseUrl: string,
  wire: "openai-chat-completions" | "anthropic-messages" | "openai-responses",
): BoundModel {
  return {
    alias: "test",
    provider: "test",
    wire,
    baseUrl,
    model: "test-model",
    apiKey: "sk-test",
    retry: { maxRetries: 2, initialDelayMs: 10, maxDelayMs: 50 },
    contextWindow: 128_000,
  };
}

async function workspace(): Promise<{ config: string; auth: string }> {
  const root = await mkdtemp(join(tmpdir(), "codant-wire-"));
  const config = join(root, "config.toml"),
    auth = join(root, "auth.toml");
  await mkdir(join(root, "data"), { mode: 0o700 });
  vi.stubEnv("CODANT_DATA_DIR", join(root, "data"));
  vi.stubEnv("CODANT_CONFIG_FILE", config);
  vi.stubEnv("CODANT_AUTH_FILE", auth);
  return { config, auth };
}

describe("M04 chat-completions adapter dialects", () => {
  it("assembles streamed text, tool calls by index, and choices[0].usage (kimi dialect)", async () => {
    const base = await startServer((_request, _respond, chunks) => {
      chunks([
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "echo", arguments: '{"te' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'xt":"hi"}' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "OK" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls", usage: { prompt_tokens: 3, completion_tokens: 4 } }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    });
    const events = [];
    for await (const event of adapterForWire("openai-chat-completions").stream(
      bound(base, "openai-chat-completions"),
      { messages: [{ role: "user", content: "hi" }] },
    )) {
      events.push(event);
    }
    expect(events.filter((event) => event.kind === "text-delta")).toHaveLength(1);
    const call = events.find((event) => event.kind === "tool-call");
    expect(call).toMatchObject({
      call: { callId: "call_1", name: "echo", arguments: '{"text":"hi"}' },
    });
    expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "tool_use" });
    expect(events.some((event) => event.kind === "usage")).toBe(true);
  });

  it("reports TRANSPORT when the stream closes before [DONE]", async () => {
    const base = await startServer((_request, _respond, chunks) => {
      chunks([`data: ${JSON.stringify({ choices: [{ delta: { content: "par" } }] })}\n\n`]);
    });
    const events = [];
    for await (const event of adapterForWire("openai-chat-completions").stream(
      bound(base, "openai-chat-completions"),
      { messages: [{ role: "user", content: "hi" }] },
    )) {
      events.push(event);
    }
    expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "error" });
  });
});

describe("anthropic-messages adapter", () => {
  it("streams text and tool_use blocks with dual headers", async () => {
    const base = await startServer((request, _respond, chunks) => {
      expect(request.url).toBe("/v1/messages");
      expect(request.headers["x-api-key"]).toBe("sk-test");
      expect(request.headers["anthropic-version"]).toBe("2023-06-01");
      chunks([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 5 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu_1", name: "echo" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"text"' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ':"hi"}' } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "OK" } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ]);
    });
    const events = [];
    for await (const event of adapterForWire("anthropic-messages").stream(
      bound(base, "anthropic-messages"),
      { messages: [{ role: "user", content: "hi" }] },
    )) {
      events.push(event);
    }
    expect(events.filter((event) => event.kind === "text-delta")).toHaveLength(1);
    expect(events.find((event) => event.kind === "tool-call")).toMatchObject({
      call: { callId: "tu_1", name: "echo", arguments: '{"text":"hi"}' },
    });
    expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "tool_use" });
  });

  it("maps tool results into user-role tool_result blocks on complete()", async () => {
    const base = await startServer((request, respond) => {
      const body = JSON.parse(request.body ?? "{}") as {
        messages?: { role: string; content: unknown }[];
      };
      const toolResult = (body.messages ?? []).find(
        (message) =>
          Array.isArray(message.content) &&
          (message.content as { type: string }[]).some((block) => block.type === "tool_result"),
      );
      respond(
        200,
        JSON.stringify({
          content: [{ type: "text", text: toolResult ? "done" : "missing" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
          model: "glm-test",
        }),
      );
    });
    const result = await adapterForWire("anthropic-messages").complete(
      bound(base, "anthropic-messages"),
      {
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: "calling",
            toolCalls: [{ callId: "tu_9", name: "echo", arguments: "{}" }],
          },
          { role: "tool", toolCallId: "tu_9", name: "echo", content: "hi" },
        ],
      },
    );
    expect(result.text).toBe("done");
    expect(result.model).toBe("glm-test");
  });
});

describe("openai-responses adapter", () => {
  it("streams output_text deltas, function_call items, and completed usage", async () => {
    const base = await startServer((request, _respond, chunks) => {
      expect(request.url).toBe("/responses");
      chunks([
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "OK" })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: { type: "function_call", call_id: "fc_1", name: "echo", arguments: '{"text":"hi"}' } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 2, output_tokens: 3 } } })}\n\n`,
      ]);
    });
    const events = [];
    for await (const event of adapterForWire("openai-responses").stream(
      bound(base, "openai-responses"),
      { messages: [{ role: "user", content: "hi" }] },
    )) {
      events.push(event);
    }
    expect(events.find((event) => event.kind === "text-delta")).toMatchObject({ text: "OK" });
    expect(events.find((event) => event.kind === "tool-call")).toMatchObject({
      call: { callId: "fc_1", name: "echo" },
    });
    expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "tool_use" });
  });
});

describe("M05 retry and classification", () => {
  it("waits per Retry-After on 429 then succeeds", async () => {
    let hits = 0;
    const base = await startServer((_request, respond) => {
      hits += 1;
      if (hits === 1) respond(429, "{}", { "retry-after": "0.05" });
      else
        respond(
          200,
          JSON.stringify({
            model: "m",
            choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        );
    });
    const result = await adapterForWire("openai-chat-completions").complete(
      bound(base, "openai-chat-completions"),
      { messages: [{ role: "user", content: "hi" }] },
    );
    expect(result.text).toBe("OK");
    expect(hits).toBe(2);
  });

  it("does not retry 401 and raises AUTH", async () => {
    let hits = 0;
    const base = await startServer((_request, respond) => {
      hits += 1;
      respond(401, "{}");
    });
    await expect(
      adapterForWire("openai-chat-completions").complete(bound(base, "openai-chat-completions"), {
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toMatchObject({ code: "AUTH" });
    expect(hits).toBe(1);
  });
});

describe("M06 bind snapshot and dynamic switch", () => {
  beforeEach(() => {
    if (retained !== undefined) throw retained;
    expect(clients.size + servers.length + external.failures.length).toBe(0);
    vi.stubGlobal("fetch", external.deny);
    vi.stubEnv("MOCK_KEY", undefined);
    vi.stubEnv("MOCK_API_KEY", undefined);
  });
  it("freezes the bound endpoint while new binds see new config", async () => {
    let hits = 0;
    const base = await startServer((request, respond) => {
      hits += 1;
      respond(
        200,
        JSON.stringify({
          model: request.url ?? "",
          choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
          usage: {},
        }),
      );
    });
    const { config, auth } = await workspace();
    await writeFile(
      config,
      `[providers.mock]\ntype = "openai-chat-completions"\nbase_url = "${base}"\napi_key_env = "MOCK_KEY"\n[models.a]\nprovider = "mock"\nmodel = "m1"\n`,
    );
    await writeAuthProvider("mock", "sk-first", auth);
    const client = new ModelClient({ configFile: config, authFile: auth });
    clients.add(client);
    const first = await client.bind("a");
    await writeFile(
      config,
      `[providers.mock]\ntype = "openai-chat-completions"\nbase_url = "${base}"\napi_key_env = "MOCK_KEY"\n[models.a]\nprovider = "mock"\nmodel = "m2"\n`,
    );
    await writeAuthProvider("mock", "sk-second", auth);
    const second = await client.bind("a");
    expect(first.model).toBe("m1");
    expect(first.apiKey).toBe("sk-first");
    expect(second.model).toBe("m2");
    expect(second.apiKey).toBe("sk-second");
    expect(hits).toBe(0);
  });
});

describe("discovery and use", () => {
  beforeEach(() => {
    if (retained !== undefined) throw retained;
    expect(clients.size + servers.length + external.failures.length).toBe(0);
    vi.stubGlobal("fetch", external.deny);
  });
  it("auto-generates model entries, preserves user entries, and sets default", async () => {
    let hits = 0;
    const base = await startServer((request, respond) => {
      hits += 1;
      expect(request.url).toBe("/models");
      expect(request.headers.authorization).toBe("Bearer sk-live");
      if (request.url === "/models") {
        respond(200, JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-embed" }] }));
        return;
      }
      respond(
        200,
        JSON.stringify({
          choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
          usage: {},
        }),
      );
    });
    const { config, auth } = await workspace();
    await writeFile(
      config,
      `[providers.mock]\ntype = "openai-chat-completions"\nbase_url = "${base}"\n[models.handwritten]\nprovider = "deepseek"\nmodel = "custom"\n`,
    );
    await writeAuthProvider("mock", "sk-live", auth);
    const client = new ModelClient({
      configFile: config,
      authFile: auth,
      fetchImpl: (input, init) => {
        expect(String(input)).toBe(base + "/models");
        expect(init?.redirect).toBe("error");
        expect(init?.method ?? "GET").toBe("GET");
        return localFetch(input, init);
      },
    });
    clients.add(client);
    const reports = await client.discover({ provider: "mock" });
    expect(hits).toBe(1);
    expect(reports).toHaveLength(1);
    const added = reports[0]?.added ?? [];
    expect(added.map((entry) => entry.model)).toEqual(["deepseek-chat"]);
    expect(reports[0]?.skippedNonChat).toEqual(["deepseek-embed"]);
    expect(added[0]).toEqual({
      alias: "mock/deepseek-chat",
      model: "deepseek-chat",
      contextWindow: 4096,
      known: false,
      source: "discovered",
      availability: "server-visible",
      contextBudget: { source: "conservative-local", serviceVerified: false },
    });
    const text = await readFile(config, "utf8");
    expect(text).toContain("[models.handwritten]");
    expect(text).toContain('models."mock/deepseek-chat"');
    expect(text).not.toContain("sk-live");

    const loaded = await loadUserConfig(config);
    expect(loaded.models.handwritten?.model).toBe("custom");
    expect(loaded.models["mock/deepseek-chat"]?.origin).toBe("discovered");
    await setDefaultModel("mock/deepseek-chat", config);
    expect((await loadUserConfig(config)).defaultModel).toBe("mock/deepseek-chat");
  });
});

describe("M12 builtin catalog seeding", () => {
  it("reports unavailable without seeding models or changing config", async () => {
    if (retained !== undefined) throw retained;
    expect(clients.size + servers.length + external.failures.length).toBe(0);
    const { config, auth } = await workspace();
    await writeFile(
      config,
      '[providers.deepseek]\ntype = "openai-chat-completions"\nbase_url = "http://127.0.0.1:9"\napi_key_env = "MOCKDS_KEY"\n',
    );
    const original = await readFile(config, "utf8");
    vi.stubEnv("MOCKDS_KEY", "sk-offline");
    vi.stubGlobal("fetch", external.deny);
    let hits = 0;
    const client = new ModelClient({
      configFile: config,
      authFile: auth,
      fetchImpl: (input, init) => {
        expect(String(input)).toBe("http://127.0.0.1:9/models");
        expect(init?.redirect).toBe("error");
        hits += 1;
        return Promise.reject(new TypeError("fixture service unavailable"));
      },
    });
    clients.add(client);
    const reports = await client.discover({ provider: "deepseek" });
    expect(hits).toBe(1);
    expect(reports).toEqual([
      {
        provider: "deepseek",
        status: "failed",
        reason: "unavailable",
        added: [],
        skippedNonChat: [],
      },
    ]);
    expect(await readFile(config, "utf8")).toBe(original);
    const loaded = await loadUserConfig(config);
    expect(loaded.models).toEqual({});
    expect(loaded.defaultModel).toBeUndefined();
  });

  it("never overwrites existing aliases when seeding", async () => {
    const { config, auth } = await workspace();
    await writeFile(
      config,
      '[providers.deepseek]\ntype = "openai-chat-completions"\nbase_url = "http://127.0.0.1:9"\napi_key_env = "MOCKDS_KEY"\n[models."deepseek/deepseek-chat"]\nprovider = "deepseek"\nmodel = "deepseek-chat"\ncontext_window = 64000\n',
    );
    process.env.MOCKDS_KEY = "sk-offline";
    try {
      const reports = await new ModelClient({ configFile: config, authFile: auth }).discover({
        provider: "deepseek",
      });
      expect((reports[0]?.added ?? []).map((entry) => entry.model)).not.toContain("deepseek-chat");
      const loaded = await loadUserConfig(config);
      expect(loaded.models["deepseek/deepseek-chat"]?.context_window).toBe(64_000);
    } finally {
      delete process.env.MOCKDS_KEY;
    }
  });
});

describe("M09 smoke against mock endpoints", () => {
  let base: string;

  beforeEach(async () => {
    base = await startServer((request, respond, chunks) => {
      const body = JSON.parse(request.body ?? "{}") as {
        stream?: boolean;
        tools?: unknown[];
        response_format?: unknown;
        messages?: { role?: string }[];
      };
      if (request.url === "/models") {
        respond(200, JSON.stringify({ data: [{ id: "m1" }] }));
        return;
      }
      if (body.stream === true) {
        chunks([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "O" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "K" }, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ]);
        return;
      }
      if (body.tools !== undefined && body.messages?.some((message) => message.role === "tool")) {
        respond(
          200,
          JSON.stringify({
            model: "m1",
            choices: [{ finish_reason: "stop", message: { content: "hi" } }],
            usage: {},
          }),
        );
        return;
      }
      if (body.tools !== undefined) {
        respond(
          200,
          JSON.stringify({
            model: "m1",
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  tool_calls: [
                    { id: "c1", function: { name: "echo", arguments: '{"text":"hi"}' } },
                  ],
                },
              },
            ],
            usage: {},
          }),
        );
        return;
      }
      respond(
        200,
        JSON.stringify({
          model: "m1",
          choices: [
            {
              message: { content: body.response_format === undefined ? "OK" : '{"ok":true}' },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      );
    });
  });

  it("runs all four checks and reports per-check status", async () => {
    const report = await runSmoke(
      bound(base, "openai-chat-completions"),
      adapterForWire("openai-chat-completions"),
    );
    expect(report.model).toBe("test-model");
    expect(report.checks.map((check) => [check.check, check.status])).toEqual([
      ["plain", "pass"],
      ["streaming", "pass"],
      ["tool_use", "pass"],
      ["json_mode", "pass"],
    ]);
  });
});
