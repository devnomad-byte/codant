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
import { createSessionModelClient, SessionModelClientError } from "../src/session-model-client.js";
import type { SessionModelClientConnection } from "../src/session-model-client.js";
import type { SessionModelSelectParams } from "../src/session-model-protocol.js";

const target = {
  version: 1,
  configSource: "/RAM/config.toml",
  alias: "b",
  provider: "fixture",
  model: "model-b",
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  capabilities: ["vision"],
  contextWindow: 128000,
  contextBudget: { source: "configured", serviceVerified: false },
  fingerprint: "b".repeat(64),
} as const;
const select: SessionModelSelectParams = {
  sessionId: "original-session",
  selectionId: "original-selection",
  expectedCurrentId: null,
  choice: { kind: "alias", alias: "b", sourceIdentity: target },
};
const requested = {
  role: "system",
  name: "codant_session_model",
  version: 1,
  sessionId: select.sessionId,
  selectionId: select.selectionId,
  previousSelectionId: null,
  choice: select.choice,
  ts: 1,
} as const;
function view(
  status: "queued" | "applied" | "failed" | "unconfirmed",
  record: Omit<typeof requested, "previousSelectionId"> & {
    previousSelectionId: string | null;
  } = requested,
) {
  const terminal =
    status === "queued" || status === "unconfirmed"
      ? record
      : status === "failed"
        ? { ...record, phase: "failed", failureCode: "context" }
        : { ...record, phase: "applied" };
  const original = {
    ...terminal,
    phase: status === "queued" || status === "unconfirmed" ? "requested" : status,
  };
  return {
    sessionId: record.sessionId,
    current: status === "applied" ? original : null,
    pending: status === "queued" || status === "unconfirmed" ? { status, record: original } : null,
    failure: status === "failed" ? original : null,
    selection: { status, record: original },
  };
}
function fixture(raw: unknown = view("queued")) {
  let current = true;
  const call = vi.fn<SessionModelClientConnection["call"]>(async () => raw);
  const connection = { call, isCurrent: () => current, supported: () => true };
  return {
    call,
    connection,
    client: createSessionModelClient(connection),
    stale: () => {
      current = false;
    },
  };
}
const gates: { original: Promise<unknown>; settled: boolean }[] = [];
let retained: AggregateError | undefined;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(() => {
  if (retained !== undefined) throw retained;
  if (gates.some((gate) => !gate.settled) || io.failures.length) {
    retained = new AggregateError(io.failures, "Original RAM selection gate retained", {
      cause: { gates },
    });
    throw retained;
  }
  gates.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("shared session model client original identity", () => {
  it("uses actual target metadata, sends one select and keeps queued separate from applied", async () => {
    const f = fixture();
    f.call.mockResolvedValueOnce({
      sessionId: select.sessionId,
      current: null,
      pending: null,
      failure: null,
    });
    f.call.mockResolvedValueOnce({ sessionId: select.sessionId, target, source: "configured" });
    expect(f.client.supported).toBe(true);
    expect(await f.client.query({ sessionId: select.sessionId })).toEqual({
      sessionId: select.sessionId,
      current: null,
      pending: null,
      failure: null,
    });
    const read = await f.client.target({ sessionId: select.sessionId, alias: "b" });
    const input = {
      ...select,
      choice: { kind: "alias" as const, alias: "b", sourceIdentity: read.target },
    };
    const receipt = await f.client.select(input);
    expect(receipt).toEqual(view("queued"));
    expect(receipt.current).toBeNull();
    expect(receipt.pending?.status).toBe("queued");
    expect(f.call.mock.calls).toEqual([
      ["session/modelQuery", { sessionId: select.sessionId }],
      ["session/modelTarget", { sessionId: select.sessionId, alias: "b" }],
      ["session/modelSelect", input],
    ]);
  });

  it("preserves all four exact control receipts without replaying a selection", async () => {
    for (const status of ["queued", "applied", "failed", "unconfirmed"] as const) {
      const f = fixture(view(status));
      expect(await f.client.select(select)).toEqual(view(status));
      expect(f.call).toHaveBeenCalledOnce();
      expect(
        await f.client.query({ sessionId: select.sessionId, selectionId: select.selectionId }),
      ).toEqual(view(status));
      expect(f.call.mock.calls.map(([method]) => method)).toEqual([
        "session/modelSelect",
        "session/modelQuery",
      ]);
    }
  });

  it("rejects malformed params and secret-bearing target data before any RPC", async () => {
    const f = fixture();
    await expect(f.client.query({ sessionId: "" })).rejects.toMatchObject({ name: "ZodError" });
    await expect(f.client.target({ sessionId: select.sessionId, alias: "" })).rejects.toMatchObject(
      { name: "ZodError" },
    );
    await expect(f.client.select({ ...select, selectionId: "" })).rejects.toMatchObject({
      name: "ZodError",
    });
    const unsafe = {
      ...select,
      choice: { kind: "alias", alias: "b", sourceIdentity: { ...target, apiKey: "RAM-not-a-key" } },
    };
    await expect(
      f.client.select(unsafe as unknown as SessionModelSelectParams),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(f.call).not.toHaveBeenCalled();
  });

  it("does not adopt schema-valid receipts from another session, selection or choice", async () => {
    const foreign = { ...requested, sessionId: "other-session" };
    const wrong = [
      view("queued", foreign),
      view("queued", { ...requested, selectionId: "other-selection" }),
      view("queued", { ...requested, previousSelectionId: "other-current" }),
      {
        ...view("queued"),
        selection: {
          status: "queued",
          record: { ...requested, phase: "requested", choice: { kind: "inherit" } },
        },
      },
    ];
    for (const raw of wrong) {
      const f = fixture(raw);
      await expect(f.client.select(select)).rejects.toMatchObject({
        kind: "unknown",
        sessionId: select.sessionId,
        selectionId: select.selectionId,
      });
      expect(f.call).toHaveBeenCalledOnce();
    }
    const f = fixture(view("queued", foreign));
    await expect(
      f.client.query({ sessionId: select.sessionId, selectionId: select.selectionId }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
    f.call.mockResolvedValueOnce(view("queued", { ...requested, selectionId: "other-selection" }));
    await expect(
      f.client.query({ sessionId: select.sessionId, selectionId: select.selectionId }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
    f.call.mockResolvedValueOnce({ sessionId: "other-session", target, source: "configured" });
    await expect(
      f.client.target({ sessionId: select.sessionId, alias: "b" }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
    f.call.mockResolvedValueOnce({
      sessionId: select.sessionId,
      target: { ...target, alias: "a" },
      source: "configured",
    });
    await expect(
      f.client.target({ sessionId: select.sessionId, alias: "b" }),
    ).rejects.toMatchObject({ kind: "invalid_response" });
  });

  it("retains exact definite errors and distinguishes unsent requests from unknown transport outcomes", async () => {
    const f = fixture(),
      rejected = new Error("definite RAM RPC rejection");
    f.call.mockRejectedValueOnce(rejected);
    const rpc = createSessionModelClient({
      ...f.connection,
      rpcCode: (error) => (error === rejected ? -32001 : undefined),
    });
    await expect(rpc.select(select)).rejects.toBe(rejected);
    const unsent = new Error("RAM not sent");
    f.call.mockRejectedValueOnce(unsent);
    const noSend = createSessionModelClient({
      ...f.connection,
      isNotSent: (error) => error === unsent,
    });
    await expect(noSend.select(select)).rejects.toMatchObject({ kind: "not_sent", cause: unsent });
    const timeout = new Error("original RAM transport timeout");
    f.call.mockRejectedValueOnce(timeout);
    await expect(f.client.select(select)).rejects.toMatchObject({
      kind: "unknown",
      sessionId: select.sessionId,
      selectionId: select.selectionId,
      cause: timeout,
    });
    expect(f.call).toHaveBeenCalledTimes(3);
  });

  it("keeps the original inflight owner and recovers only with an explicit same-ID query", async () => {
    const f = fixture();
    let deliver!: (value: unknown) => void;
    const original = new Promise<unknown>((resolve) => {
      deliver = resolve;
    });
    const state = { original, settled: false };
    gates.push(state);
    void original.then(
      () => {
        state.settled = true;
      },
      () => {
        state.settled = true;
      },
    );
    f.call.mockReturnValueOnce(original);
    const selecting = f.client.select(select);
    const observed = expect(selecting).rejects.toBeInstanceOf(SessionModelClientError);
    f.stale();
    deliver(view("queued"));
    await observed;
    await expect(selecting).rejects.toMatchObject({
      kind: "unknown",
      sessionId: select.sessionId,
      selectionId: select.selectionId,
    });
    expect(f.client.supported).toBe(false);
    await expect(
      f.client.query({ sessionId: select.sessionId, selectionId: select.selectionId }),
    ).rejects.toMatchObject({ kind: "not_sent" });
    const recovered = createSessionModelClient({ ...f.connection, isCurrent: () => true });
    f.call.mockResolvedValueOnce(view("applied"));
    expect(
      (await recovered.query({ sessionId: select.sessionId, selectionId: select.selectionId }))
        .selection?.status,
    ).toBe("applied");
    expect(f.call.mock.calls).toEqual([
      ["session/modelSelect", select],
      ["session/modelQuery", { sessionId: select.sessionId, selectionId: select.selectionId }],
    ]);
  });
});
