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
    const error = new Error("Unexpected external IO in model-setup connection RAM test");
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
import { negotiateDaemonProtocol } from "../../src/tui/daemon-handshake.js";
import { createTuiFeatureClients } from "../../src/tui/connection-feature-clients.js";
import { TuiRpcError } from "../../src/tui/connection-frame.js";
import { ModelSetupClientError } from "@codant/api/model-setup-client";
import { SESSION_MODEL_METHODS } from "@codant/api/session-model-protocol";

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
async function notSent(original: Promise<unknown>) {
  let reason: unknown;
  try {
    await original;
  } catch (error) {
    reason = error;
  }
  expect(reason).toBeInstanceOf(ModelSetupClientError);
  if (!(reason instanceof ModelSetupClientError)) throw new Error("Original safe refusal missing");
  expect(reason.kind).toBe("not_sent");
  expect(reason.cause).toBeUndefined();
  expected.set(original, reason);
  return reason;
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
      "Original setup feature work retained",
      { cause: { work } },
    );
    throw retained;
  }
  work.length = 0;
  expected.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("actual TUI model setup feature connection", () => {
  it("uses the explicit opt-in and same captured socket gate with only definite pre-admission refusals", async () => {
    let current = true;
    const rejected = new TuiRpcError(-32030, "RAM-private-wire-key");
    const call = vi.fn(
      async (method: string, params: Record<string, unknown>): Promise<unknown> => {
        if (method === "daemon/initialize")
          return {
            protocolVersion: "0.14",
            serverVersion: "RAM",
            instanceId: "original-instance",
            permissionCeiling: { version: 1 },
            capabilities: ["bus/subscribe", ...SESSION_MODEL_METHODS, "model/setup"],
          };
        expect(method).toBe("model/setup");
        if (params.action === "providers")
          return {
            action: "providers",
            ownerId: "original-owner",
            configSource: "/RAM/config.toml",
            providers: [],
            revision: "a".repeat(64),
            nextCursor: null,
            total: 0,
          };
        throw rejected;
      },
    );
    const capabilities = await own(
      negotiateDaemonProtocol(
        { call: call as Parameters<typeof negotiateDaemonProtocol>[0]["call"] },
        () => current,
        () => false,
      ),
    );
    expect(capabilities.supportsModelSetup).toBe(true);
    expect(call.mock.calls[0]?.[1]).toMatchObject({
      requestModelSetup: true,
      requestSessionModel: true,
      protocolVersion: "0.14",
      requestPermissionCeiling: true,
      nonInteractive: false,
    });
    const feature = createTuiFeatureClients({
      call,
      isCurrent: () => current,
      ready: true,
      instanceId: capabilities.instanceId,
      capabilities,
      isNotSent: () => false,
      rpcCode: (error) => (error instanceof TuiRpcError ? error.code : undefined),
    }).modelSetup;
    expect(feature.supported).toBe(true);
    expect((await own(feature.request({ action: "providers" }))).action).toBe("providers");
    const reason = await notSent(
      own(
        feature.request({
          action: "credential",
          ownerId: "original-owner",
          draftId: "original-draft",
          operationId: "original-operation",
          expectedRevision: 1,
          credential: { kind: "provided", secret: "RAM-private-wire-key" },
        }),
      ),
    );
    expect(reason.operationId).toBe("original-operation");
    expect(reason.message).not.toContain("RAM-private-wire-key");
    current = false;
    expect(feature.supported).toBe(false);
    await notSent(own(feature.request({ action: "providers" })));
    expect(call).toHaveBeenCalledTimes(3);
  });
});
