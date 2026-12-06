import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelClient } from "@codant/core/model";
import { testModel } from "../src/model.js";
import { ModelRequests } from "../src/model-rpc.js";
import { modelTestParamsSchema, modelTestResponseSchema } from "../src/protocol.js";
import type { ModelTestParams, ModelTestResponse } from "../src/protocol.js";
import { runSmoke as runActualSmoke } from "../../core/src/model/smoke.js";
import { ModelFailure } from "../../core/src/model/types.js";
import type { BoundModel, WireAdapter } from "../../core/src/model/types.js";

type Answer = { result: unknown } | { error: { code: number; message: string } };
interface Frame {
  jsonrpc: string;
  id: string;
  method: string;
  params: Record<string, unknown>;
}
const ports = vi.hoisted(() => ({
  connect: vi.fn(),
  paths: vi.fn(),
  smoke: vi.fn(),
  answers: [] as Answer[],
  denied: vi.fn((): never => {
    throw new Error("Only this RAM model RPC may run");
  }),
}));
vi.mock("node:net", () => ({ createConnection: ports.connect }));
vi.mock("@codant/core/platform", () => ({ runtimePaths: ports.paths }));
vi.mock("@codant/core/model", () => ({
  runSmoke: ports.smoke,
  authFilePath: ports.denied,
  configFilePath: ports.denied,
  BUILTIN_PROVIDERS: {},
  getBuiltinModelSuggestions: ports.denied,
  loadUserConfig: ports.denied,
  ModelClient: ports.denied,
  setDefaultModel: ports.denied,
  configureModelVision: ports.denied,
  loginCredential: ports.denied,
  logoutCredential: ports.denied,
  CredentialManager: ports.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("node:fs/promises", () => ({
  readFile: ports.denied,
  writeFile: ports.denied,
  open: ports.denied,
  mkdir: ports.denied,
  rename: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
}));

const report: ModelTestResponse = {
  model: "fixture-model",
  checks: [{ check: "vision", status: "pass", latencyMs: 1, model: "fixture-model" }],
};
const sockets = new Set<RamSocket>();
const operations = new Set<Promise<unknown>>();
let blocked: AggregateError | undefined;

function tracked<T>(promise: Promise<T>): Promise<T> {
  operations.add(promise);
  void promise.then(
    () => operations.delete(promise),
    () => operations.delete(promise),
  );
  return promise;
}

/** Serialized JSON frames and close events only; no OS socket is constructed. */
class RamSocket extends EventEmitter {
  readonly frames: Frame[] = [];
  readonly closed: Promise<void>;
  #resolveClose!: () => void;
  #closing = false;
  physicalClosed = false;
  constructor() {
    super();
    this.closed = new Promise<void>((resolve) => {
      this.#resolveClose = resolve;
    });
    sockets.add(this);
  }
  write(text: string): boolean {
    const frame = JSON.parse(text) as Frame;
    this.frames.push(frame);
    const answer = frame.method === "daemon/initialize" ? { result: {} } : ports.answers.shift();
    if (answer === undefined) return ports.denied();
    queueMicrotask(() =>
      this.emit(
        "data",
        Buffer.from(
          JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            ...answer,
          }) + "\n",
        ),
      ),
    );
    return true;
  }
  end(): void {
    this.destroy();
  }
  destroy(): this {
    if (!this.#closing) {
      this.#closing = true;
      queueMicrotask(() => {
        this.physicalClosed = true;
        this.emit("close");
        this.#resolveClose();
      });
    }
    return this;
  }
}

beforeEach(() => {
  if (blocked !== undefined) throw blocked;
  ports.denied.mockClear();
  ports.answers.length = 0;
  ports.smoke.mockReset().mockResolvedValue(report);
  ports.paths.mockReset().mockReturnValue({ endpoint: "RAM-only-model-endpoint" });
  ports.connect.mockReset().mockImplementation(() => {
    const socket = new RamSocket();
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  vi.stubGlobal("fetch", ports.denied);
});
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    for (const socket of sockets) socket.destroy();
    const outcomes = await Promise.allSettled([...operations]);
    for (const outcome of outcomes)
      if (outcome.status === "rejected") failures.push(outcome.reason);
    await Promise.all([...sockets].map((socket) => socket.closed));
    for (const socket of sockets) expect(socket.physicalClosed).toBe(true);
    expect(ports.denied).not.toHaveBeenCalled();
    expect(ports.answers).toEqual([]);
  } catch (cause) {
    failures.push(cause);
  } finally {
    vi.unstubAllGlobals();
  }
  if (failures.length) {
    blocked = new AggregateError(failures, "Original RAM model RPC owners retained");
    throw blocked;
  }
  sockets.clear();
  operations.clear();
});

describe("vision probe RPC contracts", () => {
  it("strictly validates actual API inputs and responses and never downgrades an unsupported daemon", async () => {
    const input = { model: "picture", check: "vision" } satisfies ModelTestParams;
    expect(modelTestParamsSchema.parse(input)).toEqual(input);
    expect(modelTestParamsSchema.parse({})).toEqual({});
    expect(modelTestResponseSchema.parse(report)).toEqual(report);
    ports.answers.push({ result: report });
    expect(await tracked(testModel({ ...input, dataDirectory: "RAM private data" }))).toEqual(
      report,
    );
    expect(ports.paths).toHaveBeenCalledWith("RAM private data");
    const first = [...sockets][0];
    if (first === undefined) throw new Error("Original API socket missing");
    expect(first.frames.filter((frame) => frame.method === "model/test")).toEqual([
      { jsonrpc: "2.0", id: "call", method: "model/test", params: input },
    ]);
    const unchecked = testModel as (options: unknown) => Promise<unknown>;
    for (const invalid of [
      { model: "picture", check: "unknown" },
      { model: "picture", extra: true },
    ]) {
      const count = ports.connect.mock.calls.length;
      await expect(
        tracked(Promise.resolve().then(() => unchecked(invalid))),
      ).rejects.toBeInstanceOf(Error);
      expect(ports.connect).toHaveBeenCalledTimes(count);
    }
    const legacy = {
      model: "fixture-model",
      checks: ["plain", "streaming", "tool_use", "json_mode"].map((check) => ({
        check,
        status: "pass",
        latencyMs: 1,
      })),
    };
    for (const answer of [
      { result: legacy },
      { error: { code: -32601, message: "old method" } },
      { error: { code: -32602, message: "old params" } },
    ]) {
      ports.answers.push(answer);
      const before = ports.connect.mock.calls.length;
      await expect(tracked(testModel(input))).rejects.toThrow(/升级.*daemon|daemon.*升级/);
      expect(ports.connect).toHaveBeenCalledTimes(before + 1);
    }
    ports.answers.push({ result: { ...report, unexpected: true } });
    await expect(tracked(testModel(input))).rejects.toBeInstanceOf(Error);
    ports.answers.push({ error: { code: -32000, message: "original RAM business failure" } });
    const failure: unknown = await tracked(testModel(input)).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({ code: -32000 });
    expect(String(failure)).toContain("original RAM business failure");
    expect(String(failure)).not.toContain("升级");
    for (const socket of sockets)
      expect(socket.frames.filter((frame) => frame.method === "model/test")).toHaveLength(1);
    expect(ports.smoke).not.toHaveBeenCalled();
  });

  it("passes only the vision selection through the actual daemon probe owner after strict parsing", async () => {
    const bound = Object.freeze({
      alias: "picture",
      model: "fixture-model",
      capabilities: ["vision"],
    });
    const adapter = Object.freeze({ kind: "RAM-probe-adapter" });
    const bind = vi.fn(async () => bound);
    const adapterFor = vi.fn(() => adapter);
    const capacity = Object.freeze({ kind: "RAM-original-capacity" });
    const capacityFor = vi.fn(() => capacity);
    const waitForStartup = vi.fn(async () => undefined);
    const frames: unknown[] = [];
    const errors: unknown[] = [];
    const work: Promise<void>[] = [];
    const requests = new ModelRequests({
      modelClient: { bind, adapterFor, capacityFor, waitForStartup } as unknown as ModelClient,
      run: (operation, failed) => {
        const original = tracked(operation());
        work.push(original);
        void original.catch(failed);
      },
      send: (frame) => {
        frames.push(frame);
        return true;
      },
      fail: (id, code, message) => errors.push({ id, code, message }),
      failOperation: (id, error) => errors.push({ id, error }),
    });
    expect(requests.handle("vision", "model/test", { model: "picture", check: "vision" })).toBe(
      true,
    );
    await Promise.all(work);
    expect(bind).toHaveBeenCalledWith("picture", undefined, { purpose: "probe" });
    expect(waitForStartup).toHaveBeenCalledTimes(1);
    expect(adapterFor).toHaveBeenCalledWith(bound);
    expect(capacityFor).toHaveBeenCalledWith(bound);
    expect(waitForStartup.mock.invocationCallOrder[0]).toBeLessThan(
      adapterFor.mock.invocationCallOrder[0] ?? -1,
    );
    expect(waitForStartup.mock.invocationCallOrder[0]).toBeLessThan(
      ports.smoke.mock.invocationCallOrder[0] ?? -1,
    );
    expect(ports.smoke).toHaveBeenCalledTimes(1);
    expect(ports.smoke).toHaveBeenCalledWith(bound, adapter, { capacity, check: "vision" });
    expect(frames).toEqual([{ jsonrpc: "2.0", id: "vision", result: report }]);
    expect(errors).toEqual([]);
    expect(
      requests.handle("bad", "model/test", { model: "picture", check: "vision", extra: true }),
    ).toBe(true);
    expect(errors).toEqual([{ id: "bad", code: -32602, message: "Invalid params" }]);
    expect(bind).toHaveBeenCalledTimes(1);
    expect(ports.smoke).toHaveBeenCalledTimes(1);
    expect(ports.connect).not.toHaveBeenCalled();
  });

  it("returns a tool-check failure through the strict existing client response contract", async () => {
    const bound: BoundModel = {
      alias: "fixture",
      provider: "fixture",
      wire: "openai-chat-completions",
      model: "fixture",
      baseUrl: "https://fixture.invalid/v1",
      apiKey: "",
      contextWindow: 128_000,
      retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    };
    const adapter: WireAdapter = {
      wire: bound.wire,
      async complete(_model, request) {
        if (request.tools !== undefined) throw new ModelFailure("INVALID", "private-upstream-text");
        return {
          text: request.jsonMode ? "private-upstream-text" : "OK",
          toolCalls: [],
          finishReason: "stop",
          usage: {},
          model: "private-upstream-text",
        };
      },
      async *stream() {
        yield { kind: "text-delta", text: "OK" };
        yield { kind: "finish", reason: "stop" };
      },
    };
    const capacity = { owner: { bindingSettled: () => true }, binding: {} };
    const frames: { result: unknown }[] = [];
    const failures: unknown[] = [];
    const work: Promise<void>[] = [];
    ports.smoke.mockImplementation(runActualSmoke);
    const requests = new ModelRequests({
      modelClient: {
        bind: async () => bound,
        adapterFor: () => adapter,
        capacityFor: () => capacity,
        waitForStartup: async () => undefined,
      } as unknown as ModelClient,
      run: (operation, failed) => {
        const original = tracked(operation());
        work.push(original);
        void original.catch(failed);
      },
      send: (frame) => {
        frames.push(frame as { result: unknown });
        return true;
      },
      fail: (_id, code, message) => failures.push({ code, message }),
      failOperation: (_id, error) => failures.push(error),
    });
    expect(requests.handle("check", "model/test", {})).toBe(true);
    await Promise.all(work);
    expect(failures).toEqual([]);
    const result = modelTestResponseSchema.parse(frames[0]?.result);
    expect(result.checks.find((check) => check.check === "tool_use")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("INVALID"),
    });
    expect(result.checks.find((check) => check.check === "json_mode")?.status).toBe("fail");
    expect(JSON.stringify(result)).not.toContain("private-upstream-text");
    ports.answers.push({ result });
    expect(await tracked(testModel({ dataDirectory: "RAM private data" }))).toEqual(result);
  });
});
