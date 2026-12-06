import type * as Files from "node:fs/promises";
import type * as Fs from "node:fs";
import type * as Net from "node:net";
import type * as Child from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelClient } from "../src/model/client.js";
import { CredentialManager } from "../src/model/credential-manager.js";
import { ConfigError } from "../src/model/types.js";
import { ModelDiscoveryFailure } from "../src/model/discover-service.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import type { ModelDraftInput, ModelDraftOperation } from "../src/model/draft.js";
import type { ResolvedConfig } from "../src/model/config.js";
import type * as ModelConfig from "../src/model/config.js";

const io = vi.hoisted(() => {
  const failures: unknown[] = [];
  const deny = (): never => {
    const error = new Error("External draft operation IO forbidden");
    failures.push(error);
    throw error;
  };
  const block = (source: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" ? deny : value,
      ]),
    );
  return { failures, deny, block, config: undefined as unknown, key: "RAM-configured-one" };
});
vi.mock("../src/model/config.js", async (original) => ({
  ...(await original<typeof ModelConfig>()),
  loadUserConfig: async () => io.config,
}));
vi.mock("node:fs/promises", async (original) => {
  const blocked = io.block(await original<typeof Files>());
  return { ...blocked, default: blocked };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>(),
    blocked = io.block(actual);
  Object.assign(blocked.realpath as object, { native: io.deny });
  blocked.promises = io.block(actual.promises);
  return { ...blocked, default: blocked };
});
vi.mock("node:net", async (original) => {
  const blocked = io.block(await original<typeof Net>());
  return { ...blocked, default: blocked };
});
vi.mock("node:child_process", async (original) => {
  const blocked = io.block(await original<typeof Child>());
  return { ...blocked, default: blocked };
});
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: io.deny }));

const provider = {
  type: "openai-chat-completions",
  base_url: "https://fixture.invalid/v1",
  api_key_env: "RAM_DRAFT_KEY",
  request_max_retries: 0,
} as const;
const model = { provider: "fixture", model: "model-a", context_window: 8192 };
const input: ModelDraftInput = {
  provider: "fixture",
  providerConfig: provider,
  credential: { kind: "configured" },
};
const secret = "RAM-private-draft-secret";
const clients: ModelClient[] = [],
  declaredRetained = new Set<ModelClient>();
const expected = new Map<Promise<unknown>, unknown>();
const work: {
  original: Promise<unknown>;
  settled: boolean;
  failure: { reason: unknown } | undefined;
}[] = [];
let retained: AggregateError | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  const state = { original, settled: false, failure: undefined as { reason: unknown } | undefined };
  work.push(state);
  void original.then(
    () => {
      state.settled = true;
    },
    (reason: unknown) => {
      state.settled = true;
      state.failure = { reason };
    },
  );
  return original;
}
function operation<T>(original: ModelDraftOperation<T>): ModelDraftOperation<T> {
  own(original.result);
  own(original.settled);
  return original;
}
function create(fetchImpl: typeof fetch): ModelClient {
  const client = new ModelClient({
    configFile: "/RAM/config.toml",
    authFile: "/RAM/auth.toml",
    fetchImpl,
  });
  clients.push(client);
  return client;
}
function configuration(): ResolvedConfig {
  const providers = { fixture: { ...provider, capacity_groups: ["account"] } };
  const models = { old: { ...model, capacity_groups: ["model"] } };
  const group = {
    max_concurrency: 1,
    source_kind: "user" as const,
    source: "RAM fixture",
    observed_at: "2026-10-20",
  };
  return {
    configSource: "/RAM/config.toml",
    projectDoc: projectDocConfigSchema.parse({}),
    providers,
    models,
    defaultModel: "old",
    modelCapacity: resolveCapacityConfig(
      {
        max_wait_ms: 1000,
        max_pending: 8,
        max_pending_per_principal: 4,
        groups: { account: { ...group, scope: "account" }, model: { ...group, scope: "model" } },
      },
      providers,
      models,
    ),
  };
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  io.config = configuration();
  io.key = "RAM-configured-one";
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
  vi.spyOn(CredentialManager.prototype, "resolve").mockImplementation(async () => ({
    apiKey: io.key,
    envNames: ["RAM_DRAFT_KEY"],
  }));
  vi.spyOn(CredentialManager.prototype, "getMetadata").mockResolvedValue({
    source: "env",
    verification: "configured-unverified",
    envNames: ["RAM_DRAFT_KEY"],
  });
});
afterEach(async () => {
  const unknown = work.filter(
    (item) =>
      !item.settled ||
      (item.failure !== undefined &&
        (!expected.has(item.original) || expected.get(item.original) !== item.failure.reason)),
  );
  if (unknown.length || io.failures.length) {
    retained = new AggregateError([...unknown, ...io.failures], "Original draft graph retained", {
      cause: { clients, work },
    });
    throw retained;
  }
  try {
    for (const client of clients) {
      if (declaredRetained.has(client)) continue;
      expect(client.hasActiveWork).toBe(false);
      await own(client.drain());
      expect(client.capacitySnapshot().status).toBe("closed");
    }
  } catch (cause) {
    retained = new AggregateError([cause], "Original draft first-close retained", {
      cause: { clients, work },
    });
    throw retained;
  }
  if (declaredRetained.size) {
    retained = new AggregateError([], "Declared original RAM cancel failure retained", {
      cause: { clients: [...clients], work: [...work] },
    });
  } else {
    clients.length = 0;
    work.length = 0;
    expected.clear();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ModelClient owned read-only setup drafts", () => {
  it("discovers before choosing a model, hot-reads credentials and leaves ordinary configuration unchanged", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://fixture.invalid/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + io.key);
      expect(init?.redirect).toBe("error");
      return Response.json({ data: [{ id: "server-visible" }] });
    });
    const client = create(fetchImpl);
    for (const key of ["RAM-configured-one", "RAM-configured-two"]) {
      io.key = key;
      const run = operation(client.startDraftDiscovery(input));
      expect(await run.result).toEqual(["server-visible"]);
      await run.settled;
    }
    expect(CredentialManager.prototype.resolve).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect((await own(client.list())).map((item) => item.alias)).toEqual(["old"]);
    expect((await own(client.readTarget())).alias).toBe("old");
    expect(Object.keys((await own(client.readHuntCheckConfig())).models)).toEqual(["old"]);
  });

  it("keeps shared provider and model groups through original stream closure and removes reflected secrets from fixed checks", async () => {
    let entered!: () => void, release!: () => void;
    const cancelling = own(
      new Promise<void>((resolve) => {
        entered = resolve;
      }),
    );
    const originalCancel = own(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          ),
        );
      },
      cancel() {
        entered();
        return originalCancel;
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://fixture.invalid/v1/chat/completions");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + secret);
      const request = JSON.parse(String(init?.body)) as {
        stream: boolean;
        tools?: unknown;
        response_format?: unknown;
      };
      if (request.stream) return new Response(body);
      return Response.json({
        model: secret,
        choices: [
          {
            finish_reason: request.tools ? "tool_calls" : "stop",
            message: request.tools
              ? {
                  tool_calls: [
                    {
                      id: "echo-1",
                      function: { name: "echo", arguments: JSON.stringify({ text: secret }) },
                    },
                  ],
                }
              : { content: request.response_format ? secret : "OK" },
          },
        ],
      });
    });
    const client = create(fetchImpl),
      original = await own(client.bind("old"));
    const adapter = vi.spyOn(client, "adapterFor");
    const run = operation(
      client.startDraftSmoke({
        ...input,
        credential: { kind: "provided", apiKey: secret },
        model,
        sourceAlias: "old",
      }),
    );
    await cancelling;
    const bound = adapter.mock.calls[0]?.[0];
    if (bound === undefined) throw new Error("Original draft Bound missing");
    const ref = client.capacityFor(bound);
    expect(ref.owner).toBe(client.capacityFor(original).owner);
    expect(ref.owner.bindingSettled(ref.binding)).toBe(false);
    const groups = client.capacitySnapshot().groups;
    expect(
      groups
        .filter((group) => group.counts.sent + group.counts.closing > 0)
        .map((group) => group.id)
        .sort(),
    ).toEqual(["user:account", "user:model"]);
    expect(() => client.startDraftDiscovery(input)).toThrow("原草稿操作尚未收束");
    expect((await own(client.readTarget())).alias).toBe("old");
    expect((await own(client.list())).map((item) => item.alias)).toEqual(["old"]);
    expect(ref.owner.bindingSettled(ref.binding)).toBe(false);
    release();
    const report = await run.result;
    await run.settled;
    expect(report.checks.map((check) => check.status)).toEqual(["pass", "pass", "fail", "fail"]);
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(report.checks.every((check) => check.model === undefined)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(body.locked).toBe(false);
    expect(ref.owner.bindingSettled(ref.binding)).toBe(true);
  });

  it("rejects changed credential/model sources, retains renamed-origin limits and defaults only a new origin", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const groups = client.capacitySnapshot().groups;
      if (String(url) === "https://fixture.invalid/v1/models") {
        expect(groups.filter((group) => group.counts.sent > 0).map((group) => group.id)).toEqual([
          "user:account",
        ]);
        expect(groups.some((group) => group.id === "origin:https://fixture.invalid")).toBe(false);
      } else {
        expect(String(url)).toBe("https://new.invalid/v1/models");
        expect(
          groups.find((group) => group.id === "origin:https://new.invalid")?.configuration
            ?.maxConcurrency,
        ).toBe(4);
      }
      return Response.json({ data: [] });
    });
    const client = create(fetchImpl);
    for (const run of [
      () =>
        client.startDraftDiscovery({
          ...input,
          providerConfig: { ...provider, base_url: "https://new.invalid/v1" },
        }),
      () =>
        client.startDraftDiscovery({
          ...input,
          providerConfig: { ...provider, type: "openai-responses" },
        }),
      () =>
        client.startDraftSmoke({
          ...input,
          model: { ...model, model: "different-model" },
          sourceAlias: "old",
        }),
      () => client.startDraftDiscovery({ ...input, provider: "unconfigured-alias" }),
    ]) {
      const current = operation<unknown>(run());
      let reason: unknown;
      try {
        await current.result;
      } catch (cause) {
        reason = cause;
      }
      expect(reason).toBeInstanceOf(ConfigError);
      if (!(reason instanceof ConfigError))
        throw new Error("Original target guard rejection missing");
      expect(reason.message).toMatch(/草稿/);
      expected.set(current.result, reason);
      await current.settled;
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(CredentialManager.prototype.resolve).not.toHaveBeenCalled();
    expect(() =>
      client.startDraftDiscovery({
        ...input,
        providerConfig: { ...provider, capacity_groups: ["account"] },
      }),
    ).toThrow("未经信任的容量组");
    const renamed = operation(
      client.startDraftDiscovery({
        ...input,
        provider: "unconfigured-alias",
        credential: { kind: "provided", apiKey: secret },
      }),
    );
    expect(await renamed.result).toEqual([]);
    await renamed.settled;
    const selected = operation(
      client.startDraftDiscovery({
        ...input,
        providerConfig: { ...provider, base_url: "https://new.invalid/v1" },
        credential: { kind: "provided", apiKey: secret },
      }),
    );
    expect(await selected.result).toEqual([]);
    await selected.settled;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(CredentialManager.prototype.resolve).not.toHaveBeenCalled();
  });

  it("rejects a reflected directory before publishing any ID for provided and configured credentials", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const key = new Headers(init?.headers).get("authorization")?.slice(7);
      if (!key) throw new Error("Original selected RAM credential missing");
      return Response.json({ data: [{ id: "safe-model" }, { id: "prefix-" + key + "-suffix" }] });
    });
    const client = create(fetchImpl);
    for (const credential of [
      { kind: "provided", apiKey: secret } as const,
      { kind: "configured" } as const,
    ]) {
      const run = operation(client.startDraftDiscovery({ ...input, credential }));
      let reason: unknown;
      try {
        await run.result;
      } catch (cause) {
        reason = cause;
      }
      expect(reason).toBeInstanceOf(ModelDiscoveryFailure);
      if (!(reason instanceof ModelDiscoveryFailure))
        throw new Error("Original reflection refusal missing");
      expect(reason.reason).toBe("protocol");
      expect(reason.streamUnconfirmed).toBe(false);
      expect(reason.message).not.toContain(secret);
      expect(reason.message).not.toContain(io.key);
      expected.set(run.result, reason);
      await run.settled;
      expect(client.hasActiveWork).toBe(false);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("retains the original genuine late cancel failure and refuses another draft without replay or cleanup", async () => {
    let entered!: () => void, fail!: (reason: unknown) => void;
    const cancelling = own(
      new Promise<void>((resolve) => {
        entered = resolve;
      }),
    );
    const originalCancel = own(
      new Promise<void>((resolve, reject) => {
        void resolve;
        fail = reject;
      }),
    );
    const cancel = vi.fn(() => {
      entered();
      return originalCancel;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1_048_577));
      },
      cancel,
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body));
    const client = create(fetchImpl),
      bound = await own(client.bind("old"));
    const owner = client.capacityFor(bound).owner;
    const run = operation(client.startDraftDiscovery(input));
    await cancelling;
    const cause = new Error("Original RAM cancel genuinely failed late");
    fail(cause);
    let failure: unknown, closure: unknown;
    try {
      await run.result;
    } catch (error) {
      failure = error;
    }
    try {
      await run.settled;
    } catch (error) {
      closure = error;
    }
    expect(failure).toBeInstanceOf(ModelDiscoveryFailure);
    if (!(failure instanceof ModelDiscoveryFailure) || !(closure instanceof Error))
      throw new Error("Original discovery and first-close failures missing");
    expect(failure.reason).toBe("unknown");
    expect(failure.streamUnconfirmed).toBe(true);
    expect(closure.message).toContain("关闭未确认");
    expect(closure.cause).toBe(failure);
    expect(work.find((item) => item.original === originalCancel)?.failure?.reason).toBe(cause);
    expected.set(originalCancel, cause);
    expected.set(run.result, failure);
    expected.set(run.settled, closure);
    expect(client.hasActiveWork).toBe(true);
    expect(owner.snapshot().requests).toHaveLength(1);
    expect(body.locked).toBe(true);
    expect(() => client.startDraftDiscovery(input)).toThrow("原草稿操作尚未收束");
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel.mock.results[0]?.value).toBe(originalCancel);
    expect(fetchImpl).toHaveBeenCalledOnce();
    declaredRetained.add(client);
  });
});
