import { EventEmitter } from "node:events";
import type { PassThrough } from "node:stream";
import type * as Files from "node:fs/promises";
import type * as Fs from "node:fs";
import type * as Net from "node:net";
import type * as Child from "node:child_process";
import { createElement } from "react";
import { render, renderToString, Text } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionModelClient,
  SessionModelClientError,
} from "@codant/api/session-model-client";
import type { SessionModelClientConnection } from "@codant/api/session-model-client";
import type {
  SessionModelQueryResponse,
  SessionModelTargetResponse,
  SessionModelSelectParams,
} from "@codant/api/session-model-protocol";
import { TuiRpcError } from "../../src/tui/connection.js";
import type { TuiDaemonClient, SessionState } from "../../src/tui/connection.js";
import { useDaemonModelSelection } from "../../src/tui/daemon-model-selection.js";
import { useDaemonMessages } from "../../src/tui/daemon-messages.js";
import type { ModelSelectionTransport } from "../../src/tui/daemon-model-selection.js";
import { bootstrapDaemon } from "../../src/tui/daemon-bootstrap.js";
import { fakeStdin, StandardTarget } from "./streams.js";
import type { RawRecorder } from "./streams.js";

const io = vi.hoisted(() => {
  const failures: unknown[] = [];
  const deny = (): never => {
    const error = new Error("External IO forbidden in model owner RAM test");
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

type Work = {
  original: Promise<unknown>;
  label: string;
  settled: boolean;
  failure?: { reason: unknown };
};
const work: Work[] = [],
  expected = new Map<Promise<unknown>, unknown>();
const fixtures: { close(): Promise<void> }[] = [];
let retained: AggregateError | undefined;
function own<T>(original: Promise<T>, label = "action"): Promise<T> {
  if (work.some((item) => item.original === original)) return original;
  const item: Work = { original, label, settled: false };
  work.push(item);
  void original.then(
    () => {
      item.settled = true;
    },
    (reason: unknown) => {
      item.settled = true;
      item.failure = { reason };
    },
  );
  return original;
}
const a = {
  version: 1,
  alias: "a",
  provider: "fixture",
  model: "model-a",
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  capabilities: [],
  contextWindow: 128000,
  configSource: "/RAM/config.toml",
  fingerprint: "a".repeat(64),
  contextBudget: { source: "configured", serviceVerified: false },
} as const;
const b = { ...a, alias: "b", model: "model-b", fingerprint: "b".repeat(64) } as const;
const initial = (sessionId: string): SessionModelQueryResponse => ({
  sessionId,
  current: null,
  pending: null,
  failure: null,
});
const selection: SessionModelSelectParams = {
  sessionId: "session-one",
  selectionId: "original-selection",
  expectedCurrentId: null,
  choice: { kind: "alias", alias: "b", sourceIdentity: b },
};
const requested = {
  role: "system",
  name: "codant_session_model",
  version: 1,
  sessionId: selection.sessionId,
  selectionId: selection.selectionId,
  previousSelectionId: null,
  choice: selection.choice,
  phase: "requested",
  ts: 1,
} as const;
const queued: SessionModelQueryResponse = {
  ...initial(selection.sessionId),
  pending: { status: "queued", record: requested },
  selection: { status: "queued", record: requested },
};
const applied = { ...requested, phase: "applied", ts: 2 } as const;
const complete: SessionModelQueryResponse = {
  ...initial(selection.sessionId),
  current: applied,
  selection: { status: "applied", record: applied },
};
class MemoryDaemon extends EventEmitter {
  connected = true;
  supportsSessionModel = true;
  socket = {};
  state = initial(selection.sessionId);
  destination: SessionModelTargetResponse = {
    sessionId: selection.sessionId,
    target: a,
    source: "global",
  };
  readonly records: { method: string; original: Promise<unknown> }[] = [];
  readonly modelList = vi.fn(() => own(Promise.resolve({ models: [] }), "rpc"));
  readonly raw = vi.fn<SessionModelClientConnection["call"]>(async (method, params) => {
    if (method === "session/modelQuery") {
      const { selection: ticket, ...state } = this.state;
      return params.selectionId === undefined ? state : { ...state, selection: ticket };
    }
    if (method === "session/modelTarget")
      return params.alias === undefined
        ? this.destination
        : {
            sessionId: params.sessionId,
            target: params.alias === "b" ? b : a,
            source: "configured",
          };
    throw new Error("Unexpected RAM selection operation");
  });
  get connectionIdentity(): object | undefined {
    return this.connected ? this.socket : undefined;
  }
  get modelSelection() {
    const socket = this.socket;
    return createSessionModelClient({
      call: (method, params) => {
        const original = this.raw(method, params);
        this.records.push({ method, original });
        return own(original, "rpc");
      },
      isCurrent: () => this.connected && this.socket === socket,
      supported: () => this.supportsSessionModel,
      rpcCode: (error) => (error instanceof TuiRpcError ? error.code : undefined),
    });
  }
}
const wait = (predicate: () => boolean) =>
  own(
    vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 1000, interval: 5 }),
    "observe",
  );
function mount(client = new MemoryDaemon(), ascii = false) {
  const input = fakeStdin() as ReturnType<typeof fakeStdin> &
    PassThrough & { readonly recorder: RawRecorder };
  const output = new StandardTarget(),
    errors = new StandardTarget();
  const closes = [input, output, errors].map((stream) => {
    let confirm!: () => void;
    const original = own(
      new Promise<void>((resolve) => {
        confirm = resolve;
      }),
      "stream-close",
    );
    const state = { stream, closed: false, original };
    stream.once("close", () => {
      state.closed = true;
      confirm();
    });
    return state;
  });
  const clientRef = { current: client as unknown as TuiDaemonClient | undefined };
  const sessionIdRef = { current: selection.sessionId as string | undefined };
  const sessionChangeRef = { current: undefined as symbol | undefined };
  let generation = {},
    transport: ModelSelectionTransport | undefined,
    messages: ReturnType<typeof useDaemonMessages>,
    renders = 0;
  const update = vi.fn<(partial: Partial<SessionState>) => void>();
  const sessionOwner = () => {
    const owner = generation,
      id = sessionIdRef.current;
    return {
      owner,
      isCurrent: () => generation === owner && sessionIdRef.current === id && client.connected,
    };
  };
  function Probe() {
    renders++;
    messages = useDaemonMessages(ascii);
    transport = useDaemonModelSelection({
      ascii,
      clientRef,
      sessionIdRef,
      sessionChangeRef,
      sessionOwner,
      state: { status: client.connected ? "connected" : "disconnected" },
      updateState: update,
    });
    return createElement(Text, {}, "actual model owner hook");
  }
  const app = render(createElement(Probe), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const exited = own(app.waitUntilExit(), "ink-exit");
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= own(
      (async () => {
        app.unmount();
        await exited;
        for (const stream of [output, errors])
          await own(
            new Promise<void>((resolve, reject) => {
              stream.write("", (error) => {
                if (error) reject(error);
                else resolve();
              });
            }),
            "write-barrier",
          );
        input.destroy();
        output.destroy();
        errors.destroy();
        await Promise.all(closes.map((state) => state.original));
        expect(closes.every((state) => state.closed && state.stream.closed)).toBe(true);
        expect(input.recorder.rawModeCalls.at(-1) ?? false).toBe(false);
        expect(client.listenerCount("sessionModelChanged")).toBe(0);
      })(),
      "fixture-close",
    ));
  const f = {
    client,
    closes,
    close,
    update,
    get: () => {
      if (!transport) throw new Error("Actual hook not rendered");
      return transport;
    },
    renders: () => renders,
    rerender: () => app.rerender(createElement(Probe)),
    session: (id: string) => {
      sessionIdRef.current = id;
      generation = {};
      app.rerender(createElement(Probe));
    },
    header: () => update.mock.calls.at(-1)?.[0].model,
    messages: () => messages,
  };
  fixtures.push(f);
  return f;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const unknown = () =>
    work.filter(
      (item) =>
        (item.failure !== undefined &&
          (!expected.has(item.original) || expected.get(item.original) !== item.failure.reason)) ||
        (!item.settled && !["ink-exit", "stream-close"].includes(item.label)),
    );
  if (unknown().length || io.failures.length) {
    retained = new AggregateError(
      [...unknown(), ...io.failures],
      "Original model hook graph retained",
      { cause: { work, fixtures } },
    );
    throw retained;
  }
  try {
    for (const f of fixtures) await f.close();
  } catch (cause) {
    retained = new AggregateError([cause], "Original model hook first-close retained", {
      cause: { work, fixtures },
    });
    throw retained;
  }
  expect(work.every((item) => item.settled)).toBe(true);
  fixtures.length = 0;
  work.length = 0;
  expected.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("actual rendered daemon model selection owner", () => {
  it("renders ASCII model source and session notices without rewriting restored text", async () => {
    const f = mount(undefined, true);
    await wait(() => f.get().status === "ready");
    const previousScene = f.messages().captureScene();
    f.messages().onDaemonEvent({ kind: "session-cleared" });
    await wait(() => f.messages().messages[0]?.text === "New session opened");
    expect(previousScene()).toBe(false);
    const opened = f.messages().messages[0]?.text;

    f.messages().onDaemonEvent({
      kind: "session-restored",
      sessionId: selection.sessionId,
      selection: "live",
      restored: 3,
      preview: [{ role: "user", text: "原始会话正文" }],
    });
    await wait(() => f.messages().messages.length === 3);
    expect(f.messages().messages[1]?.copySource).toEqual({
      text: "原始会话正文",
      completeness: "preview",
    });
    const lines = [f.header(), opened, ...f.messages().messages.map((message) => message.text)];
    expect(renderToString(createElement(Text, {}, lines.join("\n")), { columns: 80 }))
      .toMatchInlineSnapshot(`
      "a (global)
      New session opened
      Connected to an active session (3 in memory). Earlier activity may be incomplete
       and persistence is unconfirmed.
      原始会话正文
      2 earlier in-memory messages are outside the preview."
    `);
  });

  it("keeps transport stable across render and candidate reads without changing the actual header", async () => {
    const f = mount();
    await wait(() => f.get().status === "ready");
    const original = f.get(),
      owner = original.owner,
      before = f.renders();
    expect(f.header()).toBe("a（全局）");
    expect(
      (await own(original.target({ sessionId: selection.sessionId, alias: "b" }))).target,
    ).toEqual(b);
    expect(f.header()).toBe("a（全局）");
    f.rerender();
    await wait(() => f.renders() > before);
    expect(f.get()).toBe(original);
    expect(f.get().owner).toBe(owner);
    expect(
      f.client.raw.mock.calls.filter(([method]) => method === "session/modelQuery"),
    ).toHaveLength(1);
  });

  it("retains the old model for unknown and queued receipts and confirms only the original-ID outcome", async () => {
    const f = mount();
    await wait(() => f.get().status === "ready");
    const cause = new Error("original RAM response lost after admission");
    f.client.raw.mockImplementationOnce((method, params) => {
      expect(method).toBe("session/modelSelect");
      expect(params).toEqual(selection);
      f.client.state = queued;
      return Promise.reject(cause);
    });
    const original = own(f.get().select(selection));
    let reason: unknown;
    try {
      await original;
    } catch (error) {
      reason = error;
    }
    expect(reason).toBeInstanceOf(SessionModelClientError);
    if (!(reason instanceof SessionModelClientError))
      throw new Error("Original unknown selection missing");
    expect(reason.cause).toBe(cause);
    expect(reason).toMatchObject({
      kind: "unknown",
      sessionId: selection.sessionId,
      selectionId: selection.selectionId,
      cause,
    });
    const failed = f.client.records.at(-1);
    if (!failed) throw new Error("Original failed RPC missing");
    expected.set(failed.original, cause);
    expected.set(original, reason);
    expect(f.get().status).toBe("unknown");
    expect(f.get().current?.target.alias).toBe("a");
    expect(f.header()).toContain("选择未确认");
    f.client.emit("sessionModelChanged", queued);
    await wait(() => f.get().state?.pending?.status === "queued" && f.get().status === "ready");
    expect(f.header()).toBe("a（全局，待应用）");
    expect(
      (
        await own(
          f.get().query({ sessionId: selection.sessionId, selectionId: selection.selectionId }),
        )
      ).selection?.status,
    ).toBe("queued");
    f.client.state = complete;
    f.client.destination = { sessionId: selection.sessionId, target: b, source: "session" };
    f.client.emit("sessionModelChanged", complete);
    await wait(() => f.get().current?.target.alias === "b" && f.get().status === "ready");
    expect(f.header()).toBe("b（会话）");
    expect(f.client.raw.mock.calls.filter(([method]) => method === "session/modelSelect")).toEqual([
      ["session/modelSelect", selection],
    ]);
  });

  it("rejects old socket reads on the same client and ignores the old session's notifications", async () => {
    const client = new MemoryDaemon();
    let deliver!: (value: unknown) => void;
    const original = own(
      new Promise<unknown>((resolve) => {
        deliver = resolve;
      }),
      "rpc",
    );
    client.raw
      .mockImplementationOnce(async () => initial(selection.sessionId))
      .mockReturnValueOnce(original);
    const f = mount(client);
    await wait(() => f.client.records.some((record) => record.method === "session/modelTarget"));
    const old = f.get(),
      headerStart = f.update.mock.calls.length;
    f.client.socket = {};
    f.client.state = complete;
    f.client.destination = { sessionId: selection.sessionId, target: b, source: "session" };
    f.rerender();
    await wait(() => f.get().status === "ready" && f.get().current?.target.alias === "b");
    expect(f.get().owner).not.toBe(old.owner);
    expect(old.isCurrent()).toBe(false);
    deliver({ sessionId: selection.sessionId, target: a, source: "global" });
    await own(original, "observe");
    expect(
      f.update.mock.calls.slice(headerStart).some(([value]) => value.model === "a（全局）"),
    ).toBe(false);
    const other = "session-two";
    f.client.state = initial(other);
    f.client.destination = { sessionId: other, target: a, source: "project" };
    f.session(other);
    await wait(() => f.get().sessionId === other && f.get().status === "ready");
    const calls = f.client.records.length;
    f.client.emit("sessionModelChanged", complete);
    expect(f.client.records).toHaveLength(calls);
    expect(f.header()).toBe("a（项目）");
  });

  it.each([false, true])(
    "preserves unconfigured and disconnected states with ASCII %s",
    async (ascii) => {
      const client = new MemoryDaemon();
      client.supportsSessionModel = false;
      const f = mount(client, ascii);
      const unsupported = ascii ? "Session model selection unavailable" : "会话选模未协商";
      await wait(() => f.get().status === "unsupported" && f.header() === unsupported);
      expect(client.raw).not.toHaveBeenCalled();
      const cause = new TuiRpcError(-32000, "RAM: no configured model target");
      client.supportsSessionModel = true;
      client.socket = {};
      client.raw.mockImplementation(async (method) => {
        if (method === "session/modelQuery") return initial(selection.sessionId);
        throw cause;
      });
      f.rerender();
      await wait(() => f.get().status === "unconfigured");
      expect(f.get().error).toBe(cause.message);
      expect(f.header()).toBe("未配置");
      expect(client.modelList).toHaveBeenCalledOnce();
      const failed = client.records.at(-1);
      if (!failed) throw new Error("Original target failure missing");
      expected.set(failed.original, cause);
      client.connected = false;
      f.rerender();
      const disconnected = ascii ? "Daemon disconnected" : "daemon未连接";
      await wait(() => f.get().status === "disconnected" && f.header() === disconnected);
    },
  );

  it("bootstraps the actual session without allowing a global directory default to write its model", async () => {
    const modelList = vi.fn(async () => ({ models: [] })),
      updateState = vi.fn();
    const client = {
      connect: async () => undefined,
      initialize: async () => undefined,
      busSubscribe: async () => undefined,
      connected: true,
      modelList,
    } as unknown as TuiDaemonClient;
    const initializeSession = vi.fn(async () => ({ client, sessionId: selection.sessionId }));
    await own(
      bootstrapDaemon({
        client,
        continueLast: false,
        initializeSession,
        updateState,
        emit: io.deny,
        getSessionId: () => selection.sessionId,
        isCurrent: () => true,
      }),
    );
    expect(initializeSession).toHaveBeenCalledOnce();
    expect(modelList).not.toHaveBeenCalled();
    expect(updateState).not.toHaveBeenCalled();
  });
});
