import { EventEmitter } from "node:events";
import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { createElement } from "react";
import { render, renderToString, Text } from "ink";
import stringWidth from "string-width";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  initializeCommandRulesResponseSchema,
  initializeDesktopResponseSchema,
} from "@codant/api/protocol";
import type { CommandRuleNotice, RememberCommandResponse } from "@codant/api/command-rule-protocol";
import type { ApprovalClosedNotification } from "@codant/api/approval-notice-protocol";
import { TuiDaemonClient, type ApprovalRequest } from "../../src/tui/connection.js";
import { useDaemonApprovals } from "../../src/tui/daemon-approvals.js";
import type { TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import {
  approvalChoices,
  DEFAULT_APPROVAL_SELECTION,
  handleApprovalKey,
} from "../../src/tui/approval.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";
import { fakeStdin, StandardTarget } from "./streams.js";

// Real socket client/handshake/strict schemas/FIFO/hook/Ink; the only daemon is this RAM
// EventEmitter transport. No real sockets, files, executors, models or clipboard are opened.
const network = vi.hoisted(() => {
  const deny = vi.fn((): never => {
    throw new Error("TUI rules fixture forbids external I/O");
  });
  return {
    connect: vi.fn(),
    deny,
    blockFilesystem: (source: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(
        Object.keys(source)
          .filter((key) => key !== "default" && key !== "promises")
          .map((key) => {
            const value = source[key];
            return [
              key,
              key === "constants" || (typeof value !== "function" && typeof value !== "object")
                ? value
                : deny,
            ];
          }),
      ),
  };
});
vi.mock("node:net", () => ({ createConnection: network.connect }));
vi.mock("node:child_process", () => ({
  spawn: network.deny,
  spawnSync: network.deny,
  exec: network.deny,
  execSync: network.deny,
  execFile: network.deny,
  execFileSync: network.deny,
  fork: network.deny,
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>();
  const denied = network.blockFilesystem(actual);
  const deniedRealpath = Object.assign(() => network.deny(), { native: network.deny });
  denied.realpath = deniedRealpath;
  denied.realpathSync = deniedRealpath;
  denied.promises = network.blockFilesystem(actual.promises);
  return { ...denied, default: denied };
});
vi.mock("node:fs/promises", async (original) => {
  const denied = network.blockFilesystem(await original<typeof FsPromises>());
  return { ...denied, default: denied };
});
const cleanup: (() => void | Promise<void>)[] = [];
const pending: Promise<unknown>[] = [];
function track<T>(work: Promise<T>): Promise<T> {
  pending.push(work);
  void work.catch(() => undefined);
  return work;
}
beforeEach(() => {
  network.deny.mockClear();
  vi.stubGlobal("fetch", network.deny);
});
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
    await Promise.allSettled(pending.splice(0));
    expect(network.deny).not.toHaveBeenCalled();
  } finally {
    network.connect.mockReset();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const scope = {
  command: "fixture command --name '完整命令'",
  workspaceRoot: "/fixture/logical",
  physicalWorkspaceRoot: "/fixture/physical",
  cwd: "/fixture/physical/sub",
};
const notice = (approvalId: string): CommandRuleNotice => ({
  approvalId,
  available: true,
  candidateId: id(2),
  scope,
});
const approval = (approvalId: string): ApprovalRequest => ({
  approvalId,
  tool: "bash",
  path: "/fixture/physical/sub",
  preview: "原审批预览",
});
const saved = (state: RememberCommandResponse["approval"]): RememberCommandResponse => ({
  saved: true,
  approval: state,
  rule: {
    version: 1,
    ruleId: id(3),
    operationId: id(2),
    revision: 1,
    createdAt: 1,
    scope,
    source: {
      approvalId: "approval",
      ownerId: "owner",
      taskId: "task",
      actionId: "action",
      agentId: "agent",
      generation: 1,
      fingerprint: "a".repeat(64),
    },
  },
});
interface Request {
  id: string;
  method: string;
  params: Record<string, unknown>;
}
class RamSocket extends EventEmitter {
  readonly requests: Request[] = [];
  destroyed = false;
  constructor(
    readonly supported: boolean,
    readonly approvalSubscription: true | number | "invalid" | "hold",
  ) {
    super();
  }
  write(bytes: string | Buffer, callback: (error?: Error) => void): boolean {
    // Every input here is emitted by the real client's bounded encoder.
    const request = JSON.parse(String(bytes)) as Request;
    this.requests.push(request);
    queueMicrotask(() => {
      if (this.destroyed) {
        callback(new Error("RAM socket closed"));
        return;
      }
      callback();
      if (request.method === "daemon/initialize") {
        if (
          request.params.protocolVersion === "0.14" &&
          request.params.requestPermissionCeiling !== true
        ) {
          this.fail(request, -32602);
          return;
        }
        if (
          request.params.requestModelSetup === true ||
          request.params.requestSessionModel === true ||
          request.params.requestSearchStatusEvents === true ||
          request.params.requestModelCapacity === true ||
          request.params.requestTaskHistory === true ||
          request.params.requestTaskChanges === true ||
          request.params.requestMemoryUsage === true
        ) {
          // This RAM endpoint implements approval/rules only. Reject newer opt-ins
          // explicitly so the real negotiator can select its existing strict schema.
          this.fail(request, -32001);
          return;
        }
        if (!this.supported && request.params.requestCommandRules === true) {
          this.fail(request, -32001);
          return;
        }
        const schema = this.supported
          ? initializeCommandRulesResponseSchema
          : initializeDesktopResponseSchema;
        this.respond(
          request,
          schema.parse({
            protocolVersion: "0.14",
            serverVersion: "fixture",
            instanceId: id(1),
            permissionCeiling: { version: 1 },
            capabilities: schema.shape.capabilities.element.options,
          }),
        );
      } else if (request.method === "approval/subscribe") {
        if (this.approvalSubscription === true) this.respond(request, { subscribed: true });
        else if (this.approvalSubscription === "invalid")
          this.respond(request, { subscribed: true, detail: "remote-private-fixture" });
        else if (this.approvalSubscription === "hold") return;
        else this.fail(request, this.approvalSubscription, "remote-private-fixture");
      } else if (request.method === "bus/subscribe") this.respond(request, { lastSeq: 0 });
      // Business replies are explicitly supplied by each test; no automatic successful mutation.
    });
    return true;
  }
  notify(method: string, params: unknown): void {
    this.packet({ jsonrpc: "2.0", method, params });
  }
  respond(request: Request, result: unknown): void {
    this.packet({ jsonrpc: "2.0", id: request.id, result });
  }
  fail(request: Request, code: number, message = "RAM rejection"): void {
    this.packet({ jsonrpc: "2.0", id: request.id, error: { code, message } });
  }
  packet(frame: unknown): void {
    if (!this.destroyed) this.emit("data", Buffer.from(JSON.stringify(frame) + "\n"));
  }
  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit("close");
    }
    return this;
  }
}
async function connect(supported = true, approvalSubscription: true | number | "invalid" = true) {
  const socket = new RamSocket(supported, approvalSubscription);
  network.connect.mockImplementationOnce(() => {
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const client = new TuiDaemonClient("RAM-only");
  cleanup.push(() => client.disconnect());
  await client.connect();
  await client.initialize();
  await client.busSubscribe();
  return { client, socket };
}
function last(socket: RamSocket, method: string): Request {
  const request = socket.requests.findLast((value) => value.method === method);
  if (!request) throw new Error(`missing RAM request ${method}`);
  return request;
}

it("negotiates rules on the original socket, enriches only original FIFO approvals and rejects stale/legacy authority", async () => {
  vi.useFakeTimers();
  const { client, socket } = await connect();
  expect(socket.requests[0]?.params.requestCommandRules).toBe(true);
  expect(client.supportsCommandRules).toBe(true);
  const received: ApprovalRequest[] = [],
    revisions: unknown[] = [];
  client.on("approvalRequest", (request: ApprovalRequest) => received.push(request));
  client.on("commandRulesChanged", (change: unknown) => revisions.push(change));
  client.noteKeystroke();
  socket.notify("approval/request", approval("first"));
  socket.notify("approval/commandRule", notice("first"));
  socket.notify("approval/commandRule", notice("unmatched"));
  expect(received).toEqual([]);
  await vi.advanceTimersByTimeAsync(1100);
  expect(received.map((value) => value.approvalId)).toEqual(["first"]);
  expect(received[0]?.commandRule).toEqual(notice("first"));
  socket.notify("approval/request", approval("second"));
  socket.notify("approval/commandRule", notice("second"));
  socket.notify("approval/commandRule", {
    approvalId: "first",
    available: false,
    reason: "原候选过期",
  });
  expect(received.at(-1)?.commandRule?.available).toBe(false);
  client.approvalCompleted("unmatched");
  expect(received.at(-1)?.approvalId).toBe("first");
  client.approvalCompleted("first");
  expect(received.at(-1)?.approvalId).toBe("second");
  expect(received.at(-1)?.commandRule).toEqual(notice("second"));
  socket.notify("commandRule/changed", { revision: 7 });
  expect(revisions).toEqual([{ revision: 7 }]);
  const rules = client.rules;
  const request = track(rules.remember({ approvalId: "second", candidateId: id(2) }));
  const sent = last(socket, "approval/rememberCommand");
  expect(sent.params).toEqual({ approvalId: "second", candidateId: id(2) });
  socket.respond(sent, saved("notApproved"));
  expect((await request).approval).toBe("notApproved");
  expect(socket.requests.some((value) => value.method === "approval/respond")).toBe(false);
  client.disconnect();
  await expect(rules.list()).rejects.toThrow();

  const legacy = await connect(false);
  const legacyReceived: ApprovalRequest[] = [];
  legacy.client.on("approvalRequest", (value: ApprovalRequest) => legacyReceived.push(value));
  expect(legacy.client.supportsCommandRules).toBe(false);
  legacy.socket.notify("approval/request", approval("old"));
  legacy.socket.notify("approval/commandRule", notice("old"));
  expect(legacyReceived).toEqual([approval("old")]);
  expect(approvalChoices(legacyReceived[0])).toHaveLength(4);
  await expect(
    legacy.client.rules.remember({ approvalId: "old", candidateId: id(2) }),
  ).rejects.toThrow();
  expect(legacy.socket.requests.some((value) => value.method === "approval/rememberCommand")).toBe(
    false,
  );
});

it("keeps persistence and current approval outcomes separate with no automatic retry through the actual approval hook", async () => {
  const { client, socket } = await connect();
  const events: TuiDaemonEvent[] = [];
  const clientRef = { current: client },
    onEventRef = { current: (event: TuiDaemonEvent) => events.push(event) };
  let hook: ReturnType<typeof useDaemonApprovals> | undefined;
  function Harness() {
    hook = useDaemonApprovals(clientRef, onEventRef, () => ({ isCurrent: () => client.connected }));
    return createElement(Text, {}, hook.approval?.approvalId ?? "none");
  }
  const input = fakeStdin(),
    output = new StandardTarget(80, 24);
  const mounted = render(createElement(Harness), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanup.push(async () => {
    client.disconnect();
    mounted.unmount();
    await mounted.waitUntilExit();
    input.destroy();
    output.destroy();
  });
  await vi.waitFor(() => expect(hook).toBeDefined());
  const receive = (request: ApprovalRequest) => hook?.receiveApproval(request);
  client.on("approvalRequest", receive);
  for (const [state, expected] of [
    ["approved", "尚不代表命令已执行或完成"],
    ["notApproved", "本次未批准"],
    ["unknown", "本次批准结果未知"],
  ] as const) {
    socket.notify("approval/request", approval(state));
    socket.notify("approval/commandRule", notice(state));
    await vi.waitFor(() => expect(hook?.approval?.commandRule?.available).toBe(true));
    hook?.respondApproval("remember_command");
    hook?.respondApproval("remember_command"); // Original pending gate prevents duplicate submission.
    expect(last(socket, "approval/rememberCommand").params.approvalId).toBe(state);
    socket.respond(last(socket, "approval/rememberCommand"), saved(state));
    await vi.waitFor(() =>
      expect(events.at(-1)).toMatchObject({
        kind: "system",
        text: expect.stringContaining(expected),
      }),
    );
    expect(events.at(-1)).toMatchObject({ text: expect.stringContaining("已保存") });
    await vi.waitFor(() => expect(hook?.approval).toBeUndefined());
  }
  expect(
    socket.requests.filter((value) => value.method === "approval/rememberCommand"),
  ).toHaveLength(3);
  expect(socket.requests.some((value) => value.method === "approval/respond")).toBe(false);

  socket.notify("approval/request", approval("error"));
  socket.notify("approval/commandRule", notice("error"));
  await vi.waitFor(() => expect(hook?.approval?.approvalId).toBe("error"));
  hook?.respondApproval("remember_command");
  socket.fail(last(socket, "approval/rememberCommand"), -32000);
  await vi.waitFor(() =>
    expect(events.at(-1)).toMatchObject({ text: expect.stringContaining("结果未确认") }),
  );
  expect(
    socket.requests.filter((value) => value.method === "approval/rememberCommand"),
  ).toHaveLength(4);
  expect(events.at(-1)).toMatchObject({ text: expect.stringContaining("不要重发批准") });
});

it("renders two real Ink approval frames with complete scrollable scope and retains deny when the fifth choice arrives", () => {
  vi.stubEnv("NO_COLOR", "1");
  const choices = approvalChoices({ commandRule: notice("view") });
  expect(choices.slice(0, 4)).toEqual(approvalChoices());
  expect(choices[DEFAULT_APPROVAL_SELECTION]?.decision).toBe("denied");
  const decide = vi.fn();
  handleApprovalKey("return", decide, DEFAULT_APPROVAL_SELECTION, true, choices);
  expect(decide).toHaveBeenLastCalledWith("denied");
  handleApprovalKey("return", decide, 4, false, choices);
  expect(decide).toHaveBeenCalledTimes(1);
  handleApprovalKey("return", decide, 4, true, choices);
  expect(decide).toHaveBeenLastCalledWith("remember_command");
  handleApprovalKey("escape", decide, 4, true, choices);
  expect(decide).toHaveBeenLastCalledWith("denied");
  const longNotice = notice("view");
  if (!longNotice.available) throw new Error("missing fixture candidate");
  const command =
    Array.from({ length: 10 }, (_, index) => `arg${index}`).join(" ") + " COMMAND_END";
  const props: ScreenProps = {
    layout: computeLayout({ columns: 80, rows: 24, hasMessages: false }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "ok" },
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "原草稿保留" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
    approval: {
      ...approval("view"),
      commandRule: { ...longNotice, scope: { ...scope, command } },
      preview: "预览\n".repeat(25) + "PREVIEW_END",
    },
  };
  const first = fitScreenModel(props);
  const lastFrame = fitScreenModel({
    ...props,
    approvalScroll: Number.MAX_SAFE_INTEGER,
    approvalSelection: 4,
  });
  const plain = (model: typeof first) =>
    model.lines.map((line) => line.map((part) => part.text).join("")).join("\n");
  expect(plain(first)).toContain("跨会话有效");
  expect(plain(first)).toContain("COMMAND_END");
  for (const path of [scope.workspaceRoot, scope.physicalWorkspaceRoot, scope.cwd])
    expect(plain(first)).toContain(path);
  expect(plain(first)).toContain("▶ 拒绝");
  expect(plain(lastFrame)).toContain("PREVIEW_END");
  expect(plain(lastFrame)).toContain("▶ 在本工作区记住此完整命令");
  for (const model of [first, lastFrame]) {
    expect(model.approvalActionVisible).toBe(true);
    expect(model.lines.length).toBeLessThanOrEqual(23);
    expect(
      model.lines.every((line) => stringWidth(line.map((part) => part.text).join("")) <= 79),
    ).toBe(true);
  }
  expect(
    renderToString(createElement(TuiView, { model: first, accent: undefined }), { columns: 80 }),
  ).toMatchSnapshot();
  expect(
    renderToString(createElement(TuiView, { model: lastFrame, accent: undefined }), {
      columns: 80,
    }),
  ).toMatchSnapshot();
});

it("retires exact active and typing-delayed approvals before promoting the next original card", async () => {
  vi.useFakeTimers();
  const { client, socket } = await connect();
  expect(socket.requests.filter((request) => request.method === "approval/subscribe")).toHaveLength(
    1,
  );
  expect(last(socket, "approval/subscribe").params).toEqual({});
  expect(socket.requests.indexOf(last(socket, "approval/subscribe"))).toBeLessThan(
    socket.requests.indexOf(last(socket, "bus/subscribe")),
  );
  const order: string[] = [];
  client.on("approvalRequest", (request: ApprovalRequest) =>
    order.push(`show:${request.approvalId}`),
  );
  client.on("approvalClosed", (value: ApprovalClosedNotification) =>
    order.push(`closed:${value.approvalId}`),
  );
  client.noteKeystroke();
  socket.notify("approval/request", approval("delayed-ended"));
  socket.notify("approval/request", approval("active"));
  socket.notify("approval/closed", {
    approvalId: "delayed-ended",
    status: "settled",
    decision: "abort",
  });
  await vi.advanceTimersByTimeAsync(1100);
  expect(order).toEqual(["closed:delayed-ended", "show:active"]);
  socket.notify("approval/request", approval("queued-ended"));
  socket.notify("approval/request", approval("next"));
  socket.notify("approval/closed", { approvalId: "queued-ended", status: "unconfirmed" });
  socket.notify("approval/closed", {
    approvalId: "unmatched",
    status: "settled",
    decision: "denied",
  });
  socket.notify("approval/closed", { approvalId: "active", status: "settled", decision: "abort" });
  expect(order).toEqual([
    "closed:delayed-ended",
    "show:active",
    "closed:queued-ended",
    "closed:active",
    "show:next",
  ]);
  client.approvalCompleted("active");
  socket.notify("approval/commandRule", notice("active"));
  expect(order.at(-1)).toBe("show:next");
  socket.notify("approval/closed", { approvalId: "next", status: "settled", decision: "denied" });
  expect(order.at(-1)).toBe("closed:next");
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps legacy TUI approvals pending when subscription is not implemented", async () => {
  const { client, socket } = await connect(true, -32601);
  const shown: ApprovalRequest[] = [];
  const retired: ApprovalClosedNotification[] = [];
  client.on("approvalRequest", (request: ApprovalRequest) => shown.push(request));
  client.on("approvalClosed", (notice: ApprovalClosedNotification) => retired.push(notice));
  socket.notify("approval/request", approval("legacy"));
  socket.notify("approval/closed", {
    approvalId: "legacy",
    status: "settled",
    decision: "abort",
  });
  expect(client.connected).toBe(true);
  expect(shown.map((request) => request.approvalId)).toEqual(["legacy"]);
  expect(retired).toEqual([]);
  expect(socket.requests.filter((request) => request.method === "approval/subscribe")).toHaveLength(
    1,
  );
  client.approvalCompleted("legacy");
});

it.each([-32001, -32602, -32000, "invalid"] as const)(
  "rejects approval subscription failure %s without exposing remote details",
  async (subscription) => {
    const socket = new RamSocket(true, subscription);
    network.connect.mockImplementationOnce(() => {
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    });
    const client = new TuiDaemonClient("RAM-only");
    cleanup.push(() => client.disconnect());
    const notices: string[] = [];
    client.on("connectionError", (text: string) => notices.push(text));
    await client.connect();
    const failure: unknown = await client.initialize().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("审批终态订阅未确认；请检查后台服务后重试。");
    expect((failure as Error).message).not.toContain("remote-private-fixture");
    expect(client.connected).toBe(false);
    expect(socket.destroyed).toBe(true);
    expect(socket.requests.some(({ method }) => method === "bus/subscribe")).toBe(false);
    expect(socket.requests.some(({ method }) => method === "session/send")).toBe(false);
    expect(notices).toEqual([]); // Initial bootstrap reports this failure once.
  },
);

it("reports an approval subscription recovery failure once until a connection succeeds", async () => {
  vi.useFakeTimers();
  const { client, socket } = await connect();
  const notices: string[] = [];
  client.on("connectionError", (text: string) => notices.push(text));
  const retries = [
    new RamSocket(true, -32001),
    new RamSocket(true, -32001),
    new RamSocket(true, true),
    new RamSocket(true, -32001),
  ];
  for (const retry of retries)
    network.connect.mockImplementationOnce(() => {
      queueMicrotask(() => retry.emit("connect"));
      return retry;
    });
  socket.destroy();
  await vi.advanceTimersByTimeAsync(0);
  expect(client.connected).toBe(false);
  expect(notices).toEqual(["审批终态订阅未确认；请检查后台服务后重试。"]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(client.connected).toBe(false);
  expect(notices).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2000);
  expect(client.connected).toBe(true);
  retries[2]?.destroy();
  await vi.advanceTimersByTimeAsync(0);
  expect(client.connected).toBe(false);
  expect(notices).toHaveLength(2);
  expect(
    retries.every((retry) => !retry.requests.some(({ method }) => method === "session/send")),
  ).toBe(true);
});

it("reports a dropped approval subscription without letting an old socket affect its replacement", async () => {
  vi.useFakeTimers();
  const { client, socket } = await connect();
  const notices: string[] = [];
  client.on("connectionError", (text: string) => notices.push(text));
  const dropped = new RamSocket(true, "hold");
  const restored = new RamSocket(true, true);
  const stale = new RamSocket(true, "hold");
  const replacement = new RamSocket(true, true);
  for (const next of [dropped, restored, stale, replacement])
    network.connect.mockImplementationOnce(() => {
      queueMicrotask(() => next.emit("connect"));
      return next;
    });

  socket.destroy();
  await vi.advanceTimersByTimeAsync(0);
  expect(dropped.requests.some(({ method }) => method === "approval/subscribe")).toBe(true);
  dropped.destroy();
  await vi.advanceTimersByTimeAsync(0);
  expect(notices).toEqual(["审批终态订阅未确认；请检查后台服务后重试。"]);
  expect(client.connected).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(client.connected).toBe(true);
  expect(client.instanceId).toBe(id(1));

  restored.destroy();
  await vi.advanceTimersByTimeAsync(0);
  expect(stale.requests.some(({ method }) => method === "approval/subscribe")).toBe(true);
  stale.destroy();
  const connecting = client.connect();
  await connecting;
  await client.initialize();
  await client.busSubscribe();
  expect(client.connected).toBe(true);
  expect(client.instanceId).toBe(id(1));
  expect(notices).toHaveLength(1);
  expect(
    [dropped, restored, stale, replacement].every(
      (next) => !next.requests.some(({ method }) => method === "session/send"),
    ),
  ).toBe(true);
});

function closureFrame(request: ApprovalRequest | undefined): string {
  const props: ScreenProps = {
    layout: computeLayout({ columns: 80, rows: 24, hasMessages: false }),
    ascii: true,
    accent: undefined,
    brandFrame: 0,
    cwd: "fixture",
    version: "fixture",
    probe: { status: "ok" },
    messages: [],
    messageScroll: 0,
    draftLines: [{ text: "原草稿保留" }],
    cursorVisual: { row: 0, column: 0 },
    pasteMode: false,
    mentionPanel: undefined,
    helpOpen: false,
    helpScroll: 0,
    statusOpen: false,
    contextOpen: false,
    contextData: undefined,
    compactCount: 0,
    memoryOpen: false,
    sessionsOpen: false,
    sessionList: [],
    sessionCursor: 0,
    swarm: undefined,
    exitConfirm: false,
    screenReader: false,
    approval: request,
  };
  return renderToString(
    createElement(TuiView, { model: fitScreenModel(props), accent: undefined }),
    { columns: 80 },
  );
}

it.each(["respond", "remember"] as const)(
  "fences a late %s receipt after authoritative closure without blocking or clearing the next Ink card",
  async (kind) => {
    vi.stubEnv("NO_COLOR", "1");
    const { client, socket } = await connect();
    const events: TuiDaemonEvent[] = [];
    const clientRef = { current: client };
    const onEventRef = { current: (event: TuiDaemonEvent) => events.push(event) };
    let hook: ReturnType<typeof useDaemonApprovals> | undefined;
    function Harness() {
      hook = useDaemonApprovals(clientRef, onEventRef, () => ({
        isCurrent: () => client.connected,
      }));
      return createElement(Text, {}, hook.approval?.approvalId ?? "none");
    }
    const input = fakeStdin(),
      output = new StandardTarget(80, 24);
    const inputClosed = new Promise<void>((resolve) => input.once("close", resolve));
    const outputClosed = new Promise<void>((resolve) => output.once("close", resolve));
    const mounted = render(createElement(Harness), {
      stdin: input,
      stdout: output as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    cleanup.push(async () => {
      client.disconnect();
      mounted.unmount();
      await mounted.waitUntilExit();
      input.destroy();
      output.destroy();
      await Promise.all([inputClosed, outputClosed]);
    });
    await vi.waitFor(() => expect(hook).toBeDefined());
    client.on("approvalRequest", (request: ApprovalRequest) => hook?.receiveApproval(request));
    client.on("approvalClosed", (value: ApprovalClosedNotification) => hook?.closeApproval(value));
    socket.notify("approval/request", approval("first"));
    socket.notify("approval/commandRule", notice("first"));
    await vi.waitFor(() => expect(hook?.approval?.commandRule?.available).toBe(true));
    const pendingFrame = closureFrame(hook?.approval);
    hook?.respondApproval(kind === "remember" ? "remember_command" : "approved");
    const original = last(
      socket,
      kind === "remember" ? "approval/rememberCommand" : "approval/respond",
    );
    socket.notify("approval/request", approval("next"));
    socket.notify("approval/closed", { approvalId: "first", status: "settled", decision: "abort" });
    await vi.waitFor(() => expect(hook?.approval?.approvalId).toBe("next"));
    const nextFrame = closureFrame(hook?.approval);
    hook?.respondApproval("denied");
    const next = last(socket, "approval/respond");
    expect(next.params.approvalId).toBe("next");
    socket.respond(original, kind === "remember" ? saved("notApproved") : { ok: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(hook?.approval?.approvalId).toBe("next");
    if (kind === "remember") {
      expect(events.at(-1)).toMatchObject({
        text: expect.stringContaining(`已保存 ${id(3)}，修订 1；本次未批准`),
      });
    }
    hook?.respondApproval("approved");
    expect(
      socket.requests.filter((request) =>
        ["approval/respond", "approval/rememberCommand"].includes(request.method),
      ),
    ).toHaveLength(2);
    socket.notify("approval/closed", { approvalId: "next", status: "unconfirmed" });
    await vi.waitFor(() => expect(hook?.approval).toBeUndefined());
    socket.respond(next, { ok: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events).toHaveLength(kind === "remember" ? 3 : 2);
    expect(events[0]).toMatchObject({
      text: expect.stringContaining("审批已结束，不代表工具完成"),
      asciiText: expect.stringContaining("approval closed; tool completion is separate"),
    });
    expect(events.at(-1)).toMatchObject({
      text: expect.stringContaining("原审批结果未确认"),
      asciiText: expect.stringContaining("the original decision is unconfirmed"),
    });
    expect({
      pending: pendingFrame,
      next: nextFrame,
      closed: closureFrame(hook?.approval),
    }).toMatchSnapshot();
  },
);

it("keeps an approval bound to its original session when its rule notice is enriched", async () => {
  const { client, socket } = await connect();
  const clientRef = { current: client };
  const onEventRef = { current: (): void => undefined };
  let generation = 1;
  let hook: ReturnType<typeof useDaemonApprovals> | undefined;
  function Harness() {
    hook = useDaemonApprovals(clientRef, onEventRef, () => {
      const original = generation;
      return { isCurrent: () => client.connected && generation === original };
    });
    return createElement(Text, {}, hook.approval?.approvalId ?? "none");
  }
  const input = fakeStdin(),
    output = new StandardTarget(80, 24);
  const mounted = render(createElement(Harness), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanup.push(async () => {
    client.disconnect();
    mounted.unmount();
    await mounted.waitUntilExit();
    input.destroy();
    output.destroy();
  });
  await vi.waitFor(() => expect(hook).toBeDefined());
  client.on("approvalRequest", (request: ApprovalRequest) => hook?.receiveApproval(request));
  socket.notify("approval/request", approval("first"));
  await vi.waitFor(() => expect(hook?.approval?.approvalId).toBe("first"));
  hook?.respondApproval("denied");
  const first = last(socket, "approval/respond");
  socket.notify("approval/commandRule", notice("first"));
  await vi.waitFor(() => expect(hook?.approval?.commandRule?.available).toBe(true));
  socket.respond(first, { ok: true });
  await vi.waitFor(() => expect(hook?.approval).toBeUndefined());
  expect(hook?.ownApprovalSettled("first")).toBe(true);

  socket.notify("approval/request", approval("second"));
  await vi.waitFor(() => expect(hook?.approval?.approvalId).toBe("second"));
  generation += 1;
  socket.notify("approval/commandRule", notice("second"));
  await vi.waitFor(() => expect(hook?.approval?.commandRule?.available).toBe(true));
  hook?.respondApproval("denied");
  await vi.waitFor(() => expect(hook?.approval?.localWarning).toContain("原会话已变化"));
  expect(socket.requests.filter((request) => request.method === "approval/respond")).toHaveLength(
    1,
  );
  expect(closureFrame(hook?.approval)).toContain("The original session changed.");
});
