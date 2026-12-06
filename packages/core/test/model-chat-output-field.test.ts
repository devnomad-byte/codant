import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseUserConfig, loadProjectConfig } from "../src/model/config.js";
import { ModelClient } from "../src/model/client.js";
import { ConfigError } from "../src/model/types.js";
import type { ModelBudgetScope } from "../src/model/token-budget.js";
import type { WireType, NeutralStreamEvent } from "../src/model/types.js";

// Only the two explicit fixture config reads are substituted. Config parsing,
// binding, request budgets, Chat wires and capacity probe run their real code.
const ram = vi.hoisted(() => ({
  user: "",
  project: "",
  deny: () => {
    throw new Error("Native IO is forbidden in the Chat field fixture");
  },
}));
vi.mock("node:fs/promises", () => ({
  readFile: async (path: string) => {
    if (path.endsWith("ram-chat-user.toml")) return ram.user;
    if (path.endsWith("ram-chat-project.toml")) return ram.project;
    return ram.deny();
  },
  writeFile: ram.deny,
  mkdir: ram.deny,
  rename: ram.deny,
  unlink: ram.deny,
  rm: ram.deny,
  open: ram.deny,
  stat: ram.deny,
  lstat: ram.deny,
  readdir: ram.deny,
}));
vi.mock("node:child_process", () => ({ spawn: ram.deny, exec: ram.deny, execFile: ram.deny }));
vi.mock("../src/model/credential-manager.js", () => ({
  CredentialManager: class {
    readonly hasActiveWork = false;
    resolve = ram.deny;
    getMetadata = ram.deny;
    async drain() {}
  },
  classifyCredentialResolutionFailure: ram.deny,
}));
const clients: ModelClient[] = [];
beforeEach(() => {
  vi.stubGlobal("fetch", ram.deny);
});
afterEach(async () => {
  // All finite RAM Response bodies/streams and probe.settled are awaited first.
  // ModelClient.drain closes its real capacity owner and self-owned timer work.
  try {
    for (const client of clients.splice(0)) await client.drain();
  } finally {
    ram.user = "";
    ram.project = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

function config(field?: string, output?: number, wire: WireType = "openai-chat-completions") {
  return (
    'default_model="fixture"\n[providers.fixture]\n' +
    `type="${wire}"\nbase_url="https://fixture.invalid/v1"\nauth="none"\nrequest_max_retries=0\n` +
    '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n' +
    (output === undefined ? "" : `max_output_tokens=${output}\n`) +
    (field === undefined ? "" : `chat_max_tokens_field="${field}"\n`)
  );
}
function client(fetchImpl: typeof fetch) {
  const result = new ModelClient({ configFile: resolve("ram-chat-user.toml"), fetchImpl });
  clients.push(result);
  return result;
}
function accounting() {
  const settle = vi.fn(),
    unknown = vi.fn(),
    reserve = vi.fn<ModelBudgetScope["reserve"]>(() => ({
      id: "ram-output-ticket",
      settle,
      unknown,
    }));
  const scope: ModelBudgetScope = {
    rootId: "ram-root",
    taskId: "ram-task",
    purpose: "message",
    reserve,
    reserveSearch: ram.deny,
  };
  return { scope, reserve, settle, unknown };
}
const messages = [{ role: "user" as const, content: "ordinary fixture question" }];
const usage = { prompt_tokens: 4, completion_tokens: 2 };
function completeResponse() {
  return Response.json({
    model: "fixture",
    choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    usage,
  });
}
function bodyOf(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== "string") throw new Error("Expected one actual JSON wire body");
  return JSON.parse(init.body) as Record<string, unknown>;
}
function onlyOutput(body: Record<string, unknown> | undefined, field: string, amount: number) {
  if (body === undefined) throw new Error("Expected an actual captured request body");
  expect(
    Object.keys(body).filter((key) =>
      ["max_tokens", "max_completion_tokens", "max_output_tokens"].includes(key),
    ),
  ).toEqual([field]);
  expect(body[field]).toBe(amount);
}

it("uses an open object schema for LM Studio JSON requests without changing other Chat bodies", async () => {
  ram.user =
    config().replace("https://fixture.invalid/v1", "http://127.0.0.1:11434/v1") +
    '[providers.lmstudio]\ntype="openai-chat-completions"\nbase_url="http://127.0.0.1:1234/v1"\nauth="none"\n' +
    '[models.local]\nprovider="lmstudio"\nmodel="fixture"\ncontext_window=4096\n';
  const sent: Record<string, unknown>[] = [];
  const model = client(async (_url, init) => {
    const body = bodyOf(init);
    sent.push(body);
    if (sent.length === 5) return Response.json({ error: "Unsupported format" }, { status: 400 });
    if (!body.stream) return completeResponse();
    return new Response(
      `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: { content: "{}" }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const local = await model.bind("local");
  const generic = await model.bind();
  const adapter = model.adapterFor(local);
  await adapter.complete(local, { messages, jsonMode: true });
  const events: NeutralStreamEvent[] = [];
  for await (const event of adapter.stream(local, { messages, jsonMode: true })) events.push(event);
  expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "stop" });
  await adapter.complete(local, { messages });
  await model.adapterFor(generic).complete(generic, { messages, jsonMode: true });
  await expect(adapter.complete(local, { messages, jsonMode: true })).rejects.toMatchObject({
    code: "INVALID",
  });
  const schemaFormat = {
    type: "json_schema",
    json_schema: {
      name: "json_response",
      strict: true,
      schema: { type: "object", additionalProperties: true },
    },
  };
  expect(sent.map((body) => body.response_format)).toEqual([
    schemaFormat,
    schemaFormat,
    undefined,
    { type: "json_object" },
    schemaFormat,
  ]);
});

describe("WIKI-070 explicit Chat output field", () => {
  it("accepts only the declared Chat fields and rejects bad enums, non-Chat bindings and project overrides", async () => {
    for (const field of ["max_tokens", "max_completion_tokens"]) {
      expect(parseUserConfig(config(field), "RAM").models?.fixture?.chat_max_tokens_field).toBe(
        field,
      );
    }
    expect(parseUserConfig(config(), "RAM").models?.fixture?.chat_max_tokens_field).toBeUndefined();
    expect(() => parseUserConfig(config("guess_from_model_name"), "RAM")).toThrow(ConfigError);
    for (const wire of ["openai-responses", "anthropic-messages"] as const) {
      expect(() =>
        parseUserConfig(config("max_completion_tokens", undefined, wire), "RAM"),
      ).toThrow(/chat_max_tokens_field/u);
    }
    ram.project = '[models.fixture]\nchat_max_tokens_field="max_completion_tokens"\n';
    await expect(loadProjectConfig(resolve("ram-chat-project.toml"))).rejects.toThrow(ConfigError);
  });

  it("preserves the selected field and output value in frozen old and scoped bindings after a config change", async () => {
    ram.user = config("max_completion_tokens", 23);
    const sent: Record<string, unknown>[] = [];
    const model = client(async (_url, init) => {
      sent.push(bodyOf(init));
      return completeResponse();
    });
    const old = await model.bind();
    ram.user = config("max_tokens", 41);
    const fresh = await model.bind();
    const budget = accounting();
    const scoped = model.scopeBound(old, budget.scope);
    expect(old.chatMaxTokensField).toBe("max_completion_tokens");
    expect(fresh.chatMaxTokensField).toBe("max_tokens");
    expect(scoped.chatMaxTokensField).toBe(old.chatMaxTokensField);
    expect(scoped.maxOutputTokens).toBe(23);
    expect([old, fresh, scoped].every(Object.isFrozen)).toBe(true);
    expect((await model.adapterFor(scoped).complete(scoped, { messages })).text).toBe("OK");
    expect(sent).toHaveLength(1);
    onlyOutput(sent[0], "max_completion_tokens", 23);
    expect(budget.reserve.mock.calls[0]?.[1]).toMatchObject({ outputLimit: 23 });
    expect(model.hasActiveWork).toBe(false);
  });

  it("uses exactly the selected complete field for request, bound and fallback limits with the same budget reservation", async () => {
    const sent: Record<string, unknown>[] = [];
    const model = client(async (_url, init) => {
      sent.push(bodyOf(init));
      return completeResponse();
    });
    const cases = [
      { field: "max_completion_tokens", bound: 31, request: 7, expected: 7 },
      { field: "max_completion_tokens", bound: 31, request: undefined, expected: 31 },
      { field: "max_completion_tokens", bound: undefined, request: undefined, expected: 8192 },
      { field: undefined, bound: 17, request: undefined, expected: 17 },
    ];
    for (const row of cases) {
      ram.user = config(row.field, row.bound);
      const budget = accounting();
      const bound = await model.bind(undefined, budget.scope);
      await model.adapterFor(bound).complete(bound, {
        messages,
        ...(row.request === undefined ? {} : { maxOutputTokens: row.request }),
      });
      onlyOutput(sent.at(-1), row.field ?? "max_tokens", row.expected);
      expect(budget.reserve).toHaveBeenCalledTimes(1);
      expect(budget.reserve.mock.calls[0]?.[1]).toMatchObject({ outputLimit: row.expected });
      expect(budget.settle).toHaveBeenCalledWith(4, 2, usage);
      expect(budget.unknown).not.toHaveBeenCalled();
    }
    expect(sent).toHaveLength(cases.length);
    ram.user = config("max_completion_tokens", 31);
    const bound = await model.bind();
    await expect(
      model.adapterFor(bound).complete(bound, { messages, maxOutputTokens: 0 }),
    ).rejects.toThrow(ConfigError);
    expect(sent).toHaveLength(cases.length);
    expect(model.hasActiveWork).toBe(false);
  });

  it("uses the modern field on the actual Chat stream and settles the matching output reservation", async () => {
    ram.user = config("max_completion_tokens", 37);
    const sent: Record<string, unknown>[] = [];
    const model = client(async (_url, init) => {
      sent.push(bodyOf(init));
      return new Response(
        `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: { content: "OK" }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const budget = accounting();
    const bound = await model.bind(undefined, budget.scope);
    const events: NeutralStreamEvent[] = [];
    for await (const event of model
      .adapterFor(bound)
      .stream(bound, { messages, maxOutputTokens: 11 })) {
      events.push(event);
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]?.stream).toBe(true);
    onlyOutput(sent[0], "max_completion_tokens", 11);
    expect(events.at(-1)).toMatchObject({ kind: "finish", reason: "stop" });
    expect(budget.reserve.mock.calls[0]?.[1]).toMatchObject({ outputLimit: 11 });
    expect(budget.settle).toHaveBeenCalledWith(4, 2, usage);
    expect(budget.unknown).not.toHaveBeenCalled();
    expect(model.hasActiveWork).toBe(false);
  });

  it("inherits the declared field in a real recovery probe with its fixed sixteen-token limit", async () => {
    ram.user = config("max_completion_tokens", 77);
    const sent: Record<string, unknown>[] = [];
    const model = client(async (_url, init) => {
      sent.push(bodyOf(init));
      return sent.length === 1
        ? Response.json(
            { error: { code: "insufficient_quota", message: "RAM quota" } },
            { status: 402 },
          )
        : completeResponse();
    });
    const bound = await model.bind();
    await expect(model.adapterFor(bound).complete(bound, { messages })).rejects.toMatchObject({
      code: "QUOTA",
    });
    const snapshot = model.capacitySnapshot();
    const group = snapshot.groups.find((entry) => entry.blockedReason === "quota");
    if (group?.blockRevision == null)
      throw new Error("Expected the real rejected request to block its capacity group");
    const probe = model.startCapacityProbe({
      alias: "fixture",
      groupId: group.id,
      configRevision: snapshot.configRevision,
      blockRevision: group.blockRevision,
    });
    try {
      expect(await probe.result).toEqual({ status: "recovered" });
    } finally {
      await probe.settled;
    }
    expect(sent).toHaveLength(2);
    onlyOutput(sent[0], "max_completion_tokens", 77);
    onlyOutput(sent[1], "max_completion_tokens", 16);
    expect(sent[1]?.messages).toEqual([{ role: "user", content: "Reply OK." }]);
    expect(sent[1]?.tools).toBeUndefined();
    expect(model.hasActiveWork).toBe(false);
  });
});
