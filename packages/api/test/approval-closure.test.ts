import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApprovalDecision, ApprovalRequest } from "@codant/core/ant";
import { BusStorageError, FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import type * as Hooks from "@codant/core/hooks";
import {
  approvalClosedNotificationSchema,
  type ApprovalClosedNotification,
} from "../src/approval-notice-protocol.js";
import { acceptConnection } from "../src/connection.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";
import { ScoutApprovals } from "../src/scout-approvals.js";

vi.mock("@codant/core/hooks", async (original) => ({
  ...(await original<typeof Hooks>()),
  hookEngine: () => ({ emit() {} }),
}));
const managers: ScoutApprovals[] = [];
const streams: Duplex[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  for (const manager of managers.splice(0)) manager.stop();
  for (const stream of streams.splice(0)) {
    if (stream.closed) continue;
    await new Promise<void>((resolve) => {
      stream.once("close", resolve);
      stream.destroy();
    });
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
}); // RAM bus, fake timers and RAM streams only; no tool/model/filesystem/process execution.

function fixture() {
  const bus = new PheromoneBus(new FakeClock(100));
  const fatal = vi.fn();
  const manager = new ScoutApprovals(bus, fatal);
  managers.push(manager);
  const controller = new AbortController();
  const request = (approvalId = "approval"): ApprovalRequest => ({
    approvalId,
    tool: "write_file",
    path: "fixture.txt",
    signal: controller.signal,
  });
  const ask = (value = request()) => manager.run("owner", () => manager.requestApproval(value));
  const durable = (approvalId: string): ApprovalRequest => {
    const task = bus.submit({ title: "RAM approval lifecycle" });
    bus.claim(task.id, "writer");
    return {
      ...request(approvalId),
      execution: {
        taskId: task.id,
        actionId: approvalId + "-action",
        agentId: "writer",
        generation: 1,
        fingerprint: "a".repeat(64),
      },
    };
  };
  return { bus, fatal, manager, controller, request, ask, durable };
}

it("accepts only complete settled decisions or an unconfirmed observation", () => {
  for (const decision of ["approved", "approved_for_session", "denied", "abort"])
    expect(
      approvalClosedNotificationSchema.parse({ approvalId: "a", status: "settled", decision }),
    ).toEqual({ approvalId: "a", status: "settled", decision });
  expect(
    approvalClosedNotificationSchema.parse({ approvalId: "a", status: "unconfirmed" }),
  ).toEqual({ approvalId: "a", status: "unconfirmed" });
  for (const value of [
    { approvalId: "", status: "unconfirmed" },
    { approvalId: "a", status: "settled" },
    { approvalId: "a", status: "settled", decision: "expired" },
    { approvalId: "a", status: "unconfirmed", decision: "approved" },
    { approvalId: "a", status: "unconfirmed", secret: "forbidden" },
  ])
    expect(approvalClosedNotificationSchema.safeParse(value).success).toBe(false);
});

it.each<ApprovalDecision>(["approved", "approved_for_session", "denied", "abort"])(
  "publishes %s only after the original durable decision and rejects a late response",
  async (decision) => {
    const f = fixture();
    const notice = f.durable("approval");
    const commit = vi.spyOn(f.bus, "decideApproval");
    const commitsAtNotification: number[] = [];
    const closed = vi.fn((value: ApprovalClosedNotification) => {
      void value;
      commitsAtNotification.push(commit.mock.calls.length);
    });
    f.manager.connect("owner", () => undefined, undefined, undefined, closed);
    const pending = f.ask(notice);
    expect(closed).not.toHaveBeenCalled();
    expect(f.manager.resolveApproval("approval", decision, "owner")).toBe(true);
    await expect(pending).resolves.toBe(decision);
    expect(commit).toHaveBeenCalledExactlyOnceWith(
      notice.execution?.taskId,
      expect.objectContaining({ approvalId: "approval", decision }),
    );
    expect(commitsAtNotification).toEqual([1]);
    expect(closed).toHaveBeenCalledExactlyOnceWith({
      approvalId: "approval",
      status: "settled",
      decision,
    });
    expect(f.manager.resolveApproval("approval", "approved", "owner")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["signal", "disconnect", "stop", "timeout"])(
  "publishes the original %s settlement without leaving a timer or signal listener",
  async (kind) => {
    const f = fixture();
    const closed = vi.fn();
    const remove = vi.spyOn(f.controller.signal, "removeEventListener");
    f.manager.connect("owner", () => undefined, undefined, undefined, closed);
    const pending = f.ask();
    if (kind === "signal") f.controller.abort();
    if (kind === "disconnect") f.manager.disconnect("owner");
    if (kind === "stop") f.manager.stop();
    if (kind === "timeout") {
      await vi.advanceTimersByTimeAsync(119_999);
      expect(closed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    await expect(pending).resolves.toBe("abort");
    expect(closed).toHaveBeenCalledExactlyOnceWith({
      approvalId: "approval",
      status: "settled",
      decision: "abort",
    });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["nonInteractive", "syncDecision", "requestThrows"])(
  "keeps request before closed when %s settles during notification",
  async (kind) => {
    const f = fixture();
    const trace: unknown[] = [];
    const withinRequest: number[] = [];
    f.manager.connect(
      "owner",
      (notice) => {
        trace.push({ request: notice.approvalId });
        if (kind === "requestThrows") throw new Error("RAM request send failed");
        if (kind === "syncDecision")
          f.manager.resolveApproval(notice.approvalId, "approved", "owner");
        withinRequest.push(trace.length);
      },
      undefined,
      undefined,
      (notice) => trace.push(notice),
    );
    const pending =
      kind === "nonInteractive"
        ? f.manager.runNonInteractive("owner", () => f.manager.requestApproval(f.request()))
        : f.ask();
    const decision =
      kind === "nonInteractive" ? "denied" : kind === "syncDecision" ? "approved" : "abort";
    await expect(pending).resolves.toBe(decision);
    expect(trace).toEqual([
      { request: "approval" },
      { approvalId: "approval", status: "settled", decision },
    ]);
    expect(withinRequest).toEqual(kind === "requestThrows" ? [] : [1]);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("retains the captured callback across owner reuse and ignores observation errors", async () => {
  const f = fixture();
  const replacement = vi.fn();
  const foreign = vi.fn();
  const original = vi.fn(() => {
    f.manager.connect("owner", () => undefined, undefined, undefined, replacement);
    throw new Error("RAM closed send failed");
  });
  f.manager.connect("owner", () => undefined, undefined, undefined, original);
  f.manager.connect("foreign", () => undefined, undefined, undefined, foreign);
  const pending = f.ask();
  f.manager.disconnect("owner");
  await expect(pending).resolves.toBe("abort");
  expect(original).toHaveBeenCalledOnce();
  expect(replacement).not.toHaveBeenCalled();
  expect(foreign).not.toHaveBeenCalled();
  replacement.mockImplementation(() => {
    throw new Error("RAM successful decision observation failed");
  });
  const next = f.ask(f.request("next"));
  expect(f.manager.resolveApproval("next", "approved", "owner")).toBe(true);
  await expect(next).resolves.toBe("approved");
  expect(replacement).toHaveBeenCalledExactlyOnceWith({
    approvalId: "next",
    status: "settled",
    decision: "approved",
  });
  expect(vi.getTimerCount()).toBe(0);
});

it("retires only the approval owned by the exiting session's original task", async () => {
  const f = fixture();
  const closed = vi.fn();
  f.manager.connect("owner", () => undefined, undefined, undefined, closed);
  const exiting = f.durable("exiting");
  const staying = f.durable("staying");
  const a = f.ask(exiting);
  const b = f.ask(staying);
  f.manager.closeSessionApprovals({}, Promise.resolve(), () => exiting.execution?.taskId);
  await expect(a).resolves.toBe("abort");
  expect(closed).toHaveBeenCalledExactlyOnceWith({
    approvalId: "exiting",
    status: "settled",
    decision: "abort",
  });
  expect(f.manager.resolveApproval("staying", "denied", "owner")).toBe(true);
  await expect(b).resolves.toBe("denied");
  expect(closed).toHaveBeenLastCalledWith({
    approvalId: "staying",
    status: "settled",
    decision: "denied",
  });
  expect(vi.getTimerCount()).toBe(0);
});

it("reports unconfirmed to each captured owner and preserves the original fatal cause", async () => {
  const f = fixture();
  const first = vi.fn();
  const second = vi.fn(() => {
    throw new Error("RAM second observation failed");
  });
  f.manager.connect("owner", () => undefined, undefined, undefined, first);
  f.manager.connect("other", () => undefined, undefined, undefined, second);
  const a = f.ask(f.durable("a")).catch((error: unknown) => error);
  const b = f.manager
    .run("other", () => f.manager.requestApproval(f.durable("b")))
    .catch((error: unknown) => error);
  const failure = new BusStorageError(new Error("RAM decision persistence failed"));
  vi.spyOn(f.bus, "decideApproval").mockImplementation(() => {
    throw failure;
  });
  f.fatal.mockImplementation(() => {
    throw new Error("RAM fatal observer failed");
  });
  expect(f.manager.resolveApproval("a", "approved", "owner")).toBe(false);
  expect(await a).toBe(failure);
  expect(await b).toBe(failure);
  expect(first).toHaveBeenCalledExactlyOnceWith({ approvalId: "a", status: "unconfirmed" });
  expect(second).toHaveBeenCalledExactlyOnceWith({ approvalId: "b", status: "unconfirmed" });
  expect(f.fatal).toHaveBeenCalledExactlyOnceWith(failure);
  expect(f.bus.decideApproval).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["disconnect", "signal", "stop", "requestCommitFailure"])(
  "does not publish a card lifecycle when %s prevents the request notification",
  async (kind) => {
    const f = fixture();
    const request = f.durable("approval");
    const notify = vi.fn();
    const closed = vi.fn();
    const persist = f.bus.requestApproval.bind(f.bus);
    const failure = new BusStorageError(new Error("RAM request persistence failed"));
    f.manager.connect("owner", notify, undefined, undefined, closed);
    vi.spyOn(f.bus, "requestApproval").mockImplementation((taskId, identity) => {
      if (kind === "requestCommitFailure") throw failure;
      if (kind === "disconnect") f.manager.disconnect("owner");
      if (kind === "signal") f.controller.abort();
      if (kind === "stop") f.manager.stop();
      persist(taskId, identity);
    });
    const pending = f.ask(request);
    if (kind === "requestCommitFailure") await expect(pending).rejects.toBe(failure);
    else await expect(pending).resolves.toBe("abort");
    expect(notify).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);

function connection(
  f: ReturnType<typeof fixture>,
  options: { initialize?: boolean; owner?: boolean } = {},
) {
  const frames: {
    id?: string;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { code: number };
  }[] = [];
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      frames.push(JSON.parse(chunk.toString("utf8")) as (typeof frames)[number]);
      done();
    },
  });
  streams.push(stream);
  acceptConnection(stream as unknown as Socket, "instance", {
    bus: f.bus,
    modelClient: {} as ModelClient,
    scoutRuntime: {
      ...(options.owner === false ? {} : { approvals: f.manager }),
      resolveApproval: f.manager.resolveApproval,
      sessions: { send: async () => f.manager.requestApproval(f.request()) },
    } as unknown as ScoutRuntimeLike,
  });
  const send = (id: string, method: string, params: unknown) =>
    stream.push(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  if (options.initialize !== false) send("init", "daemon/initialize", { protocolVersion: "0.1" });
  return { frames, send };
}
const flush = async () => {
  await vi.advanceTimersByTimeAsync(0);
};

it("sends the new notification only on the original connection before its response receipt", async () => {
  const f = fixture();
  const a = connection(f);
  const b = connection(f);
  a.send("subscribe", "approval/subscribe", {});
  await flush();
  expect(a.frames.find((frame) => frame.id === "subscribe")?.result).toEqual({ subscribed: true });
  a.send("ask", "session/send", { sessionId: "session", text: "RAM request" });
  await flush();
  b.send("wrong", "approval/respond", { approvalId: "approval", decision: "approved" });
  await flush();
  expect(a.frames.filter((frame) => frame.method === "approval/closed")).toEqual([]);
  a.send("decide", "approval/respond", { approvalId: "approval", decision: "denied" });
  await flush();
  const closure = a.frames.findIndex((frame) => frame.method === "approval/closed");
  expect(closure).toBeGreaterThan(
    a.frames.findIndex((frame) => frame.method === "approval/request"),
  );
  expect(a.frames[closure]).toEqual({
    jsonrpc: "2.0",
    method: "approval/closed",
    params: { approvalId: "approval", status: "settled", decision: "denied" },
  });
  expect(a.frames.findIndex((frame) => frame.id === "decide")).toBeGreaterThan(closure);
  expect(a.frames.find((frame) => frame.id === "ask")?.result).toEqual({ reply: "denied" });
  expect(b.frames.filter((frame) => frame.method === "approval/closed")).toEqual([]);
});

it("does not send approval/closed before explicit connection subscription", async () => {
  const f = fixture();
  const a = connection(f);
  const b = connection(f);
  for (const client of [a, b]) {
    client.send("ask", "session/send", { sessionId: "session", text: "RAM request" });
    await flush();
    client.send("decide", "approval/respond", { approvalId: "approval", decision: "denied" });
    await flush();
    expect(client.frames.find((frame) => frame.id === "ask")?.result).toEqual({ reply: "denied" });
    expect(client.frames.some((frame) => frame.method === "approval/request")).toBe(true);
  }
  expect(a.frames.filter((frame) => frame.method === "approval/closed")).toEqual([]);
  expect(b.frames.filter((frame) => frame.method === "approval/closed")).toEqual([]);
  a.send("subscribe", "approval/subscribe", {});
  await flush();
  a.send("next", "session/send", { sessionId: "session", text: "RAM request" });
  await flush();
  a.send("next-decision", "approval/respond", { approvalId: "approval", decision: "denied" });
  await flush();
  expect(a.frames.filter((frame) => frame.method === "approval/closed")).toHaveLength(1);
  expect(b.frames.filter((frame) => frame.method === "approval/closed")).toEqual([]);
});

it("validates approval/subscribe against strict params, initialization and original owner", async () => {
  const f = fixture();
  const client = connection(f, { initialize: false });
  client.send("early", "approval/subscribe", {});
  await flush();
  expect(client.frames.find((frame) => frame.id === "early")?.error?.code).toBe(-32002);
  client.send("init", "daemon/initialize", { protocolVersion: "0.1" });
  for (const [index, params] of [undefined, null, [], { subscribed: true }].entries())
    client.send("invalid-" + index, "approval/subscribe", params);
  await flush();
  for (let index = 0; index < 4; index += 1)
    expect(client.frames.find((frame) => frame.id === "invalid-" + index)?.error?.code).toBe(
      -32602,
    );
  client.send("subscribe", "approval/subscribe", {});
  client.send("again", "approval/subscribe", {});
  await flush();
  expect(client.frames.find((frame) => frame.id === "subscribe")?.result).toEqual({
    subscribed: true,
  });
  expect(client.frames.find((frame) => frame.id === "again")?.result).toEqual({ subscribed: true });
  const missing = connection(f, { owner: false });
  missing.send("subscribe", "approval/subscribe", {});
  await flush();
  expect(missing.frames.find((frame) => frame.id === "subscribe")?.error?.code).toBe(-32001);
  f.manager.stop();
  client.send("lost-owner", "approval/subscribe", {});
  await flush();
  expect(client.frames.find((frame) => frame.id === "lost-owner")?.error?.code).toBe(-32001);
});
