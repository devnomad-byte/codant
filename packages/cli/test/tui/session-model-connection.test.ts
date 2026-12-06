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
    const error = new Error("Unexpected external IO in session-model client RAM test");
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
import { handleTuiNotification } from "../../src/tui/connection-notifications.js";
import { SESSION_MODEL_METHODS } from "@codant/api/session-model-protocol";

const initialization = {
  protocolVersion: "0.14",
  serverVersion: "RAM",
  instanceId: "original-instance",
  permissionCeiling: { version: 1 },
  capabilities: ["bus/subscribe", ...SESSION_MODEL_METHODS],
};
const state = { sessionId: "original-session", current: null, pending: null, failure: null };
beforeEach(() => {
  expect(io.failures).toEqual([]);
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(() => {
  expect(io.failures).toEqual([]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function notifications(supported: boolean) {
  const emit = vi.fn(),
    invalid = vi.fn();
  return {
    emit,
    invalid,
    deps: {
      protocolVersion: "0.14",
      supportsSubmissions: false,
      taskObservation: false,
      supportsSessionAttachment: false,
      supportsSessionModel: supported,
      emit,
      invalid,
      pushBus: io.deny,
    },
  };
}

describe("TUI original session model feature ports", () => {
  it("requests independent opt-in and exposes the negotiated original feature and typed notification", async () => {
    let current = true;
    const call = vi.fn(
      async (method: string, params: Record<string, unknown>): Promise<unknown> => {
        if (method === "daemon/initialize") return initialization;
        if (method === "session/modelQuery") {
          expect(params).toEqual({ sessionId: state.sessionId });
          return state;
        }
        throw new Error("Unexpected RAM business call");
      },
    );
    const capabilities = await negotiateDaemonProtocol(
      { call: call as Parameters<typeof negotiateDaemonProtocol>[0]["call"] },
      () => current,
      () => false,
    );
    expect(capabilities.supportsSessionModel).toBe(true);
    expect(call.mock.calls[0]).toEqual([
      "daemon/initialize",
      {
        protocolVersion: "0.14",
        requestSessionModel: true,
        requestDesktop: true,
        requestCommandRules: true,
        requestMemoryUsage: true,
        requestModelCapacity: true,
        requestTaskHistory: true,
        requestTaskChanges: true,
        requestPermissionCeiling: true,
        nonInteractive: false,
      },
    ]);
    const feature = createTuiFeatureClients({
      call,
      isCurrent: () => current,
      ready: true,
      instanceId: capabilities.instanceId,
      capabilities,
      isNotSent: () => false,
      rpcCode: () => undefined,
    }).modelSelection;
    expect(feature.supported).toBe(true);
    expect(await feature.query({ sessionId: state.sessionId })).toEqual(state);
    const n = notifications(true);
    expect(handleTuiNotification({ method: "session/modelChanged", params: state }, n.deps)).toBe(
      true,
    );
    expect(n.emit).toHaveBeenCalledWith("sessionModelChanged", state);
    expect(n.invalid).not.toHaveBeenCalled();
    current = false;
    await expect(feature.query({ sessionId: state.sessionId })).rejects.toMatchObject({
      kind: "not_sent",
    });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("keeps an explicitly rejected old handshake unavailable without trying a model operation", async () => {
    const rejected = new Error("old initializer rejects only the new opt-in");
    const call = vi.fn(
      async (_method: string, params: Record<string, unknown>): Promise<unknown> => {
        if (params.requestSessionModel === true) throw rejected;
        return { ...initialization, capabilities: ["bus/subscribe"] };
      },
    );
    const capabilities = await negotiateDaemonProtocol(
      { call: call as Parameters<typeof negotiateDaemonProtocol>[0]["call"] },
      () => true,
      () => false,
      (error) => error === rejected,
    );
    expect(capabilities.supportsSessionModel).toBe(false);
    expect(call.mock.calls).toHaveLength(2);
    expect(call.mock.calls[1]?.[1]).not.toHaveProperty("requestSessionModel");
    const feature = createTuiFeatureClients({
      call,
      isCurrent: () => true,
      ready: true,
      instanceId: capabilities.instanceId,
      capabilities,
      isNotSent: () => false,
      rpcCode: () => undefined,
    }).modelSelection;
    await expect(feature.query({ sessionId: state.sessionId })).rejects.toMatchObject({
      kind: "not_sent",
    });
    expect(call.mock.calls).toHaveLength(2);
    const n = notifications(false);
    expect(handleTuiNotification({ method: "session/modelChanged", params: state }, n.deps)).toBe(
      true,
    );
    expect(n.emit).not.toHaveBeenCalled();
    expect(n.invalid).not.toHaveBeenCalled();
  });

  it("does not downgrade an accepted initialization missing one model method", async () => {
    const call = vi.fn(async () => ({
      ...initialization,
      capabilities: [
        "bus/subscribe",
        ...SESSION_MODEL_METHODS.filter((method) => method !== "session/modelChanged"),
      ],
    }));
    await expect(
      negotiateDaemonProtocol(
        { call: call as Parameters<typeof negotiateDaemonProtocol>[0]["call"] },
        () => true,
        () => false,
      ),
    ).rejects.toThrow("daemon初始化响应无效");
    expect(call).toHaveBeenCalledOnce();
  });

  it("rejects a malformed negotiated model notification through the existing invalid-owner port", () => {
    const n = notifications(true);
    expect(
      handleTuiNotification(
        { method: "session/modelChanged", params: { ...state, apiKey: "RAM-not-a-key" } },
        n.deps,
      ),
    ).toBe(true);
    expect(n.emit).not.toHaveBeenCalled();
    expect(n.invalid).toHaveBeenCalledOnce();
  });
});
