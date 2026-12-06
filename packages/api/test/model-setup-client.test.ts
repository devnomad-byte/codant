import type * as Files from "node:fs";
import type * as FilePromises from "node:fs/promises";
import type * as Child from "node:child_process";
import type * as Net from "node:net";
import type * as Http from "node:http";
import type * as Https from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const io = vi.hoisted(() => {
  const failures: Error[] = [];
  const deny = (): never => {
    const error = new Error("Unexpected external IO in model-setup client RAM test");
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
  return { failures, deny, block };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FilePromises>(),
    blocked = io.block(actual);
  return { ...blocked, default: blocked };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Files>(),
    blocked = io.block(actual);
  Object.assign(blocked.realpath as object, { native: io.deny });
  blocked.promises = io.block(actual.promises);
  return { ...blocked, default: blocked };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof Child>(),
    blocked = io.block(actual);
  return { ...blocked, default: blocked };
});
vi.mock("node:net", async (original) => {
  const actual = await original<typeof Net>(),
    blocked = io.block(actual);
  return { ...blocked, default: blocked };
});
vi.mock("node:http", async (original) => {
  const actual = await original<typeof Http>(),
    blocked = io.block(actual);
  return { ...blocked, default: blocked };
});
vi.mock("node:https", async (original) => {
  const actual = await original<typeof Https>(),
    blocked = io.block(actual);
  return { ...blocked, default: blocked };
});
import {
  assertModelSetupFrame,
  createModelSetupClient,
  ModelSetupClientError,
} from "../src/model-setup-client.js";
import type { ModelSetupSnapshot, ModelSetupParams } from "../src/model-setup-protocol.js";
import { ConnectionProtocol } from "../src/protocol-initialization.js";
import { negotiateSessionProtocol } from "../src/session-handshake.js";

const snapshot: ModelSetupSnapshot = {
  ownerId: "original-owner",
  draftId: "original-draft",
  revision: 1,
  target: {
    provider: "fixture",
    wire: "openai-chat-completions",
    baseUrl: "https://fixture.invalid/v1",
    auth: "credential",
    source: "custom",
    configSource: "/RAM/config.toml",
  },
  credential: "missing",
  model: null,
  status: "ready",
  operation: null,
  checks: [],
  canCommit: false,
  commit: null,
  error: null,
};
const create: ModelSetupParams = {
  action: "create",
  ownerId: snapshot.ownerId,
  draftId: snapshot.draftId,
  provider: {
    kind: "custom",
    wire: snapshot.target.wire,
    baseUrl: snapshot.target.baseUrl,
    auth: "credential",
  },
};
const credential: ModelSetupParams = {
  action: "credential",
  ownerId: snapshot.ownerId,
  draftId: snapshot.draftId,
  operationId: "original-operation",
  expectedRevision: 1,
  credential: { kind: "provided", secret: "RAM-private-wire-key" },
};
const accepted = {
  action: "credential",
  snapshot: {
    ...snapshot,
    revision: 2,
    credential: "provided",
    operation: {
      operationId: credential.operationId,
      action: "credential",
      status: "completed",
      settled: true,
    },
  },
};
const work: {
  original: Promise<unknown>;
  settled: boolean;
  failure: { reason: unknown } | undefined;
}[] = [];
const expected = new Map<Promise<unknown>, unknown>();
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
async function refused(original: Promise<unknown>, kind: ModelSetupClientError["kind"]) {
  let reason: unknown;
  try {
    await original;
  } catch (error) {
    reason = error;
  }
  expect(reason).toBeInstanceOf(ModelSetupClientError);
  if (!(reason instanceof ModelSetupClientError))
    throw new Error("Original safe client error missing");
  expect(reason.kind).toBe(kind);
  expect(reason.message).not.toContain("RAM-private-wire-key");
  expect(reason.cause).toBeUndefined();
  expected.set(original, reason);
  return reason;
}
function bridge(setup: boolean, transform: (value: unknown) => unknown = (value) => value) {
  let result: unknown;
  const errors: { code: number }[] = [];
  const protocol = new ConnectionProtocol({
    instanceId: "instance",
    available: () => ({
      runtime: true,
      history: true,
      shutdown: true,
      submission: true,
      queries: true,
      inputQueue: true,
      permissionCeiling: true,
      modelCapacity: true,
      taskHistory: true,
      taskChanges: true,
      memoryUsage: true,
      sessionModel: true,
      modelSetup: setup,
    }),
    connectApprovals: () => undefined,
    onInitialized: () => undefined,
    send: (value) => {
      result = (value as { result: unknown }).result;
      return true;
    },
    fail: (_id, code) => {
      const error = { code };
      errors.push(error);
      throw error;
    },
    failOperation: (_id, error) => {
      throw error;
    },
  });
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    expect(method).toBe("daemon/initialize");
    protocol.initialize("original-init", params);
    return transform(result);
  });
  return { call, protocol, errors };
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(() => {
  const unknown = work.filter(
    (item) =>
      !item.settled ||
      (item.failure !== undefined &&
        (!expected.has(item.original) || expected.get(item.original) !== item.failure.reason)),
  );
  if (unknown.length || io.failures.length) {
    retained = new AggregateError(
      [...unknown, ...io.failures],
      "Original setup client RAM work retained",
      { cause: { work } },
    );
    throw retained;
  }
  work.length = 0;
  expected.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("model setup negotiated original transport", () => {
  it("passes bounded action observation deadlines to exactly one original call without waiting or retrying", async () => {
    const identity = {
      ownerId: snapshot.ownerId,
      draftId: snapshot.draftId,
      operationId: "original-observation",
      expectedRevision: 1,
    };
    const expectedTimeout = {
      providers: 30_000,
      create: 30_000,
      credential: 30_000,
      discover: 90_000,
      models: 30_000,
      test: 240_000,
      commit: 30_000,
      query: 30_000,
      cancel: 240_000,
    } satisfies Record<ModelSetupParams["action"], number>;
    const actions: ModelSetupParams[] = [
      { action: "providers" },
      create,
      credential,
      { action: "discover", ...identity },
      { action: "test", ...identity, model: { id: "model-a" }, vision: false },
      { action: "cancel", ...identity, targetOperationId: "original-target" },
      { action: "commit", ...identity, alias: "model-a", makeDefault: false },
      { action: "query", ownerId: snapshot.ownerId, draftId: snapshot.draftId },
      {
        action: "models",
        ownerId: snapshot.ownerId,
        draftId: snapshot.draftId,
        discoveryOperationId: "original-discovery",
      },
    ];
    for (const params of actions) {
      const page = {
        ownerId: snapshot.ownerId,
        revision: "a".repeat(64),
        nextCursor: null,
        total: 0,
      };
      const response =
        params.action === "providers"
          ? { action: params.action, ...page, configSource: "/RAM/config.toml", providers: [] }
          : params.action === "models"
            ? {
                action: params.action,
                ...page,
                draftId: params.draftId,
                discoveryOperationId: params.discoveryOperationId,
                models: [],
              }
            : {
                action: params.action,
                snapshot:
                  "expectedRevision" in params
                    ? {
                        ...snapshot,
                        revision: params.expectedRevision + 1,
                        status: "running",
                        operation: {
                          operationId: params.operationId,
                          action: params.action,
                          status: "running",
                          settled: false,
                        },
                      }
                    : snapshot,
              };
      const raw = own(Promise.resolve(response));
      const call = vi.fn(() => raw);
      const client = createModelSetupClient({ call, isCurrent: () => true, supported: () => true });
      await own(client.request(params));
      expect(call).toHaveBeenCalledExactlyOnceWith(
        "model/setup",
        params,
        expectedTimeout[params.action],
      );
      expect(call.mock.results[0]?.value).toBe(raw);
    }
  });

  it("negotiates the actual optional port, refuses absent producers and preserves default initialization", async () => {
    for (const requested of [true, false]) {
      const f = bridge(true);
      const result = await own(
        negotiateSessionProtocol(
          f,
          () => true,
          () => false,
          { requestModelSetup: requested },
        ),
      );
      expect(result.supportsModelSetup).toBe(requested);
      expect(f.protocol.modelSetupEnabled).toBe(requested);
      expect(f.call).toHaveBeenCalledOnce();
      if (requested) expect(f.call.mock.calls[0]?.[1].requestModelSetup).toBe(true);
      else expect(f.call.mock.calls[0]?.[1]).not.toHaveProperty("requestModelSetup");
    }
    const old = bridge(false);
    const result = await own(
      negotiateSessionProtocol(
        old,
        () => true,
        (error) =>
          typeof error === "object" && error !== null && "code" in error && error.code === -32001,
        { requestModelSetup: true },
      ),
    );
    expect(result.supportsModelSetup).toBe(false);
    expect(old.errors).toEqual([{ code: -32001 }]);
    expect(old.call).toHaveBeenCalledTimes(2);
    expect(old.call.mock.calls[1]?.[1]).not.toHaveProperty("requestModelSetup");
  });

  it("never falls back from valid-looking initialization missing an explicitly requested setup or model port", async () => {
    for (const missing of ["model/setup", "session/modelQuery"]) {
      const f = bridge(true, (value) => {
        const response = value as { capabilities: string[] };
        return {
          ...response,
          capabilities: response.capabilities.filter((method) => method !== missing),
        };
      });
      const original = own(
        negotiateSessionProtocol(
          f,
          () => true,
          () => true,
          { requestModelSetup: true, requestSessionModel: true },
        ),
      );
      let reason: unknown;
      try {
        await original;
      } catch (error) {
        reason = error;
      }
      expect(reason).toBeInstanceOf(Error);
      if (!(reason instanceof Error)) throw new Error("Original initialization failure missing");
      expect(reason.message).toContain("初始化");
      expected.set(original, reason);
      expect(f.call).toHaveBeenCalledOnce();
    }
  });

  it("accepts original receipts and rejects schema-valid other owners, drafts and operation IDs", async () => {
    const variants = [
      accepted,
      { ...accepted, snapshot: { ...accepted.snapshot, ownerId: "other-owner" } },
      { ...accepted, snapshot: { ...accepted.snapshot, draftId: "other-draft" } },
      {
        ...accepted,
        snapshot: {
          ...accepted.snapshot,
          operation: { ...accepted.snapshot.operation, operationId: "other-operation" },
        },
      },
    ];
    for (const [index, response] of variants.entries()) {
      const call = vi.fn(async () => response);
      const client = createModelSetupClient({ call, isCurrent: () => true, supported: () => true });
      const original = own(client.request(credential));
      if (index === 0) expect(await original).toEqual(accepted);
      else {
        const reason = await refused(original, "unknown");
        expect(reason.operationId).toBe(credential.operationId);
      }
      expect(call).toHaveBeenCalledExactlyOnceWith("model/setup", credential, 30_000);
    }
  });

  it("distinguishes only the three definite pre-admission refusals and preserves safe unknown IDs", async () => {
    for (const code of [-32601, -32602, -32030, -32022, -32000]) {
      const cause = Object.assign(new Error("RAM-private-wire-key"), { code });
      const raw = own(Promise.reject(cause));
      const call = vi.fn(() => raw);
      const client = createModelSetupClient({
        call,
        isCurrent: () => true,
        supported: () => true,
        rpcCode: (error) => (error === cause ? code : undefined),
      });
      const original = own(client.request(credential));
      const reason = await refused(
        original,
        [-32601, -32602, -32030].includes(code) ? "not_sent" : "unknown",
      );
      expect(reason.ownerId).toBe(credential.ownerId);
      expect(reason.draftId).toBe(credential.draftId);
      expect(reason.operationId).toBe(credential.operationId);
      expect(JSON.stringify(reason)).not.toContain("RAM-private-wire-key");
      expected.set(raw, cause);
      expect(call).toHaveBeenCalledOnce();
    }
  });

  it("rejects a late original socket result and does not send through a stale or unnegotiated owner", async () => {
    let current = true,
      deliver!: (value: unknown) => void;
    const raw = own(
      new Promise<unknown>((resolve) => {
        deliver = resolve;
      }),
    );
    const call = vi.fn(() => raw);
    const client = createModelSetupClient({
      call,
      isCurrent: () => current,
      supported: () => true,
    });
    const original = own(client.request(create));
    current = false;
    deliver({ action: "create", snapshot });
    const reason = await refused(original, "unknown");
    expect(reason.draftId).toBe(create.draftId);
    await refused(own(client.request(create)), "not_sent");
    expect(call).toHaveBeenCalledOnce();
    const unsupported = createModelSetupClient({
      call,
      isCurrent: () => true,
      supported: () => false,
    });
    await refused(own(unsupported.request(create)), "not_sent");
    expect(call).toHaveBeenCalledOnce();
  });

  it("bounds complete UTF8 envelopes and refuses a page that violates the requested default limit", async () => {
    const envelope = {
      jsonrpc: "2.0",
      id: "original-id",
      method: "model/setup",
      params: { value: "密".repeat(24_000) },
    };
    expect(JSON.stringify(envelope).length).toBeLessThan(65_536);
    expect(new TextEncoder().encode(JSON.stringify(envelope)).byteLength).toBeGreaterThan(65_536);
    expect(() => assertModelSetupFrame(envelope)).toThrow("64KiB");
    const call = vi.fn(async () => ({
      action: "providers",
      ownerId: snapshot.ownerId,
      configSource: "/RAM/config.toml",
      revision: "a".repeat(64),
      nextCursor: null,
      total: 21,
      providers: Array.from({ length: 21 }, (_, index) => ({
        provider: "provider-" + index,
        wire: "openai-responses",
        baseUrl: "https://fixture.invalid/v1",
        auth: "none",
        source: "configured",
        credential: "none",
      })),
    }));
    const client = createModelSetupClient({ call, isCurrent: () => true, supported: () => true });
    await refused(own(client.request({ action: "providers" })), "invalid_response");
    expect(call).toHaveBeenCalledOnce();
  });
});
