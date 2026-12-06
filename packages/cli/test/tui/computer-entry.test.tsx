import { EventEmitter } from "node:events";
import { createElement } from "react";
import { render, renderToString, Text } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import type { DesktopClient } from "@codant/api/desktop-client";
import type { DesktopAccessStatus, DesktopStatusResponse } from "@codant/api/desktop-protocol";
import type { TuiDaemonClient, SessionState } from "../../src/tui/connection.js";
import { computerStatusText, parseComputerCommand } from "../../src/computer-command.js";
import { ComputerController, type ComputerOwner } from "../../src/tui/computer-controller.js";
import { computerBanner } from "../../src/tui/computer-view.js";
import { useDaemonComputer } from "../../src/tui/daemon-computer.js";
import { computeLayout } from "../../src/tui/layout.js";
import { fitScreenModel, TuiView, type ScreenProps } from "../../src/tui/view.js";
import { fakeStdin, StandardTarget } from "./streams.js";

// Native selection/confirmation and daemon transport are RAM ports. No OS or clipboard calls.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
function fixture(targetLabel = "原目标") {
  let current = true;
  let state: DesktopStatusResponse = { sessionId: id(1), accesses: [] };
  let targetIndex = 10;
  const targets: DesktopAccessStatus["grant"]["targets"] = [];
  const client = {
    targets: vi.fn<DesktopClient["targets"]>(async (params) => {
      if (
        params.targetKind === "clipboard" &&
        targets.some((target) => target.kind === "clipboard")
      )
        throw new Error("宿主目标选择未完成：invalidTarget");
      const target = {
        id: id(++targetIndex),
        kind: params.targetKind,
        revision: 1,
        label: targetLabel + " " + params.targetKind,
      };
      targets.push(target);
      return { sessionId: id(1), targets: [target], selected: true, truncated: false };
    }),
    grant: vi.fn<DesktopClient["grant"]>(async ({ request }) => {
      const access: DesktopAccessStatus = {
        sessionId: id(1),
        accessId: id(2),
        owned: true,
        grant: {
          grantId: id(3),
          state: "active",
          reason: null,
          expiresAt: Math.floor(Date.now() / 1000) + 900,
          remainingSeconds: 900,
          permissions: request.permissions,
          targets: [...targets],
          inFlight: null,
        },
      };
      state = { sessionId: id(1), accesses: [access] };
      return access;
    }),
    status: vi.fn<DesktopClient["status"]>(async () => state),
    revoke: vi.fn<DesktopClient["revoke"]>(async () => {
      state = {
        ...state,
        accesses: state.accesses.map((entry) => ({
          ...entry,
          grant: { ...entry.grant, state: "closed", reason: "revoked" },
        })),
      };
      return state;
    }),
  };
  const owner: ComputerOwner = { identity: {}, sessionId: id(1), client, current: () => current };
  const report = vi.fn(),
    controller = new ComputerController(vi.fn(), report);
  return {
    client,
    owner,
    controller,
    report,
    prepare: async () => owner,
    disconnect: () => {
      current = false;
    },
    get state() {
      return state;
    },
    set state(value: DesktopStatusResponse) {
      state = value;
    },
  };
}

it("offers readable ASCII host help without preparing a native request", async () => {
  const f = fixture();
  const prepare = vi.fn(f.prepare);
  await f.controller.execute(parseComputerCommand(["help"]), {}, prepare);
  const [normal, ascii] = f.report.mock.calls[0] ?? [];
  expect(normal).toContain("分别授权");
  expect(ascii).toMatch(/^[\x20-\x7e\n]+$/u);
  expect(ascii).toContain("requires separate approval in every sandbox mode");
  expect(ascii).toContain("leaves the draft unsent and grants no host access");
  expect(ascii).toContain("clipboardRead=clipboard clipboardWrite=clipboard (approved separately)");
  expect(ascii).toContain("--minutes 1..60");
  expect(ascii).toContain("/computer revoke revokes access immediately.");
  expect(ascii).toContain(
    "/computer stop revokes access and waits for the original resources to close.",
  );
  expect(prepare).not.toHaveBeenCalled();
  expect(f.client.targets).not.toHaveBeenCalled();
  expect(f.client.grant).not.toHaveBeenCalled();
});

const refusedChoice = parseComputerCommand(["allow", "observe=window"]);
const idleAccess: DesktopAccessStatus = {
  sessionId: id(1),
  accessId: id(2),
  owned: true,
  grant: {
    grantId: null,
    state: "idle",
    reason: null,
    expiresAt: null,
    remainingSeconds: 0,
    permissions: [],
    targets: [],
    inFlight: null,
  },
};

it("restores ordinary submission after a failed host request with no owned access", async () => {
  const f = fixture();
  const draft = { text: "保留原稿" };
  f.client.targets.mockRejectedValueOnce(new Error("宿主目标选择未完成：cancelled"));
  await f.controller.execute(refusedChoice, draft, f.prepare);

  expect(f.client.status).toHaveBeenCalledExactlyOnceWith({ sessionId: id(1) });
  expect(f.client.grant).not.toHaveBeenCalled();
  expect(f.client.revoke).not.toHaveBeenCalled();
  expect(f.controller.submission(draft, false, "queue")).toBeUndefined();
  expect(f.controller.state.pendingSubmissionId).toBeUndefined();
  expect(draft.text).toBe("保留原稿");
  expect(f.report.mock.calls[0]?.[1]).toContain("The draft is kept and can be sent normally.");
});

it("retires only the idle access from a failed host request", async () => {
  const f = fixture();
  const draft = {};
  const foreign = { ...idleAccess, accessId: id(3), owned: false };
  f.state = { sessionId: id(1), accesses: [idleAccess, foreign] };
  f.client.targets.mockRejectedValueOnce(new Error("宿主目标选择未完成：cancelled"));
  f.client.revoke.mockImplementationOnce(async () => {
    f.state = { sessionId: id(1), accesses: [foreign] };
    return f.state;
  });
  await f.controller.execute(refusedChoice, draft, f.prepare);

  expect(f.client.grant).not.toHaveBeenCalled();
  expect(f.client.revoke).toHaveBeenCalledExactlyOnceWith({
    sessionId: id(1),
    accessId: idleAccess.accessId,
    waitForClose: true,
  });
  expect(f.controller.state.snapshot?.accesses).toEqual([foreign]);
  expect(f.controller.submission(draft, false, "queue")).toBeUndefined();
});

it("preserves the send gate after a failed host request with an unconfirmed grant", async () => {
  const f = fixture();
  const draft = {};
  f.state = {
    sessionId: id(1),
    accesses: [{ ...idleAccess, grant: { ...idleAccess.grant, state: "selecting" } }],
  };
  f.client.grant.mockRejectedValueOnce(new Error("宿主授权结果未确认"));
  await f.controller.execute(refusedChoice, draft, f.prepare);
  expect(f.client.status).toHaveBeenCalledExactlyOnceWith({ sessionId: id(1) });
  expect(f.client.revoke).not.toHaveBeenCalled();
  expect(() => f.controller.submission(draft, false, "queue")).toThrow(/宿主授权尚未确认/u);
  expect(f.report.mock.calls.at(-1)?.[1]).toContain("/computer stop");
});

it("keeps a late failed host request recovery tied to the original session", async () => {
  const f = fixture();
  const reached = Promise.withResolvers<undefined>();
  const reply = Promise.withResolvers<DesktopStatusResponse>();
  f.client.targets.mockRejectedValueOnce(new Error("宿主目标选择未完成：cancelled"));
  f.client.status.mockImplementationOnce(() => {
    reached.resolve(undefined);
    return reply.promise;
  });
  const operation = f.controller.execute(refusedChoice, {}, f.prepare);
  await reached.promise;
  f.disconnect();
  f.controller.sync(undefined, undefined);
  reply.resolve({ sessionId: id(1), accesses: [idleAccess] });
  await operation;

  expect(f.client.revoke).not.toHaveBeenCalled();
  expect(f.controller.state.snapshot).toBeUndefined();
  expect(f.report).not.toHaveBeenCalled();
});

it("requires explicit capabilities and binds native-confirmed turn authority to the original draft UUID", async () => {
  expect(() => parseComputerCommand(["allow"])).toThrow();
  expect(() => parseComputerCommand(["allow", "desktopInput=window"])).toThrow();
  expect(() => parseComputerCommand(["allow", "observe=window", "--minutes", "61"])).toThrow();
  const f = fixture(),
    draft = {};
  const command = parseComputerCommand([
    "allow",
    "observe=window",
    "windowAction=window",
    "desktopInput=desktop",
    "clipboardRead=clipboard",
    "clipboardWrite=clipboard",
  ]);
  await f.controller.execute(command, draft, f.prepare);
  expect(f.client.targets.mock.calls.map(([request]) => request.targetKind)).toEqual([
    "window",
    "window",
    "desktop",
    "clipboard",
  ]);
  expect(f.client.grant).toHaveBeenCalledOnce();
  const proof = f.controller.submission(draft, false, "queue");
  const original = f.client.grant.mock.calls[0]?.[0].request;
  if (original?.scope !== "turn") throw new Error("missing original grant request");
  expect(original.permissions).toEqual([
    { capability: "observe", targetId: id(11) },
    { capability: "windowAction", targetId: id(12) },
    { capability: "desktopInput", targetId: id(13) },
    { capability: "clipboardRead", targetId: id(14) },
    { capability: "clipboardWrite", targetId: id(14) },
  ]);
  expect(proof?.submissionId).toBe(original.submissionId);
  expect(() => f.controller.submission({}, false, "queue")).toThrow();
  expect(() => f.controller.submission(draft, true, "queue")).toThrow();
  expect(() => f.controller.submission(draft, false, "steer")).toThrow();
  f.controller.handedOff(draft, proof);
  expect(f.controller.submission(draft, false, "queue")).toBeUndefined();
  expect(proof?.current()).toBe(true); // Accepted sender keeps its original connection proof.
  f.disconnect();
  f.controller.sync(undefined, undefined);
  expect(proof?.current()).toBe(false);
  expect(f.controller.state.phase).toBe("unknown");
  expect(f.controller.state.snapshot).toBeUndefined();
});

it("reads status on the original owner while native selection is pending", async () => {
  const f = fixture();
  const draft = { text: "原稿仍待发" };
  const prepare = vi.fn(f.prepare);
  const gate = Promise.withResolvers<undefined>();
  const select = f.client.targets.getMockImplementation();
  if (select === undefined) throw new Error("missing original fixture selection");
  f.client.targets.mockImplementationOnce(async (params) => {
    await gate.promise;
    return select(params);
  });
  f.state = {
    sessionId: id(1),
    accesses: [
      {
        sessionId: id(1),
        accessId: id(2),
        owned: false,
        grant: {
          grantId: null,
          state: "idle",
          reason: null,
          expiresAt: null,
          remainingSeconds: 0,
          permissions: [],
          targets: [],
          inFlight: null,
        },
      },
    ],
  };
  const status = f.state;
  const allowing = f.controller.execute(
    parseComputerCommand(["allow", "clipboardRead=clipboard"]),
    draft,
    prepare,
  );
  await tick();
  const original = f.controller.state;
  try {
    expect(original.phase).toBe("working");
    expect(original.pendingSubmissionId).toBeDefined();
    await f.controller.execute(parseComputerCommand(["status"]), draft, prepare);
    expect(f.client.status).toHaveBeenCalledExactlyOnceWith({ sessionId: f.owner.sessionId });
    expect(f.report).toHaveBeenCalledExactlyOnceWith(
      computerStatusText(status),
      `Host access | Session ${id(1)}\n${id(2)} | Other connection (stop only) | idle`,
    );
    expect(prepare).toHaveBeenCalledOnce();
    expect(f.client.targets).toHaveBeenCalledOnce();
    expect(f.client.grant).not.toHaveBeenCalled();
    expect(f.controller.state).toMatchObject(original);
    expect(() => f.controller.submission(draft, false, "queue")).toThrow("草稿保留");
  } finally {
    gate.resolve(undefined);
    await allowing;
  }
  expect(f.client.grant).toHaveBeenCalledExactlyOnceWith({
    sessionId: id(1),
    request: expect.objectContaining({ scope: "turn", submissionId: original.pendingSubmissionId }),
  });
  expect(f.controller.submission(draft, false, "queue")?.submissionId).toBe(
    original.pendingSubmissionId,
  );
  expect(() => f.controller.submission({ ...draft }, false, "queue")).toThrow("原待发草稿");
});

it("renders host access identity and target labels in ASCII without losing the original Unicode receipt", async () => {
  const f = fixture("窗😀\u001b");
  await f.controller.execute(parseComputerCommand(["allow", "observe=window"]), {}, f.prepare);
  const access = f.state.accesses[0];
  if (!access) throw new Error("missing access");
  const sessionId = "legacy-会\u001b";
  const status: DesktopStatusResponse = {
    ...f.state,
    sessionId,
    accesses: [
      { ...access, sessionId, grant: { ...access.grant, state: "closing", reason: "revoked" } },
    ],
  };
  const frame = renderToString(createElement(Text, null, computerStatusText(status, true)), {
    columns: 116,
  });
  const escaped = "\\u{7a97}\\u{1f600}\\u{1b} window";
  expect(frame).toMatch(/^[\x20-\x7e\n]+$/u);
  expect(frame).toContain("Host access | Session legacy-\\u{4f1a}\\u{1b}");
  expect(frame).toContain(`${id(2)} | This connection | closing / revoked`);
  expect(frame).toContain("observe -> window " + escaped);
  expect(frame).toContain("Resource closure is unconfirmed.");
  expect(computerBanner(f.controller.state, 116, true).join("\n")).toContain(escaped);
  expect(computerStatusText(status)).toContain("observe → window 窗😀\\u{1b} window");
});

it("keeps the unconfirmed stop visible and releases ordinary sends after the original daemon seals access", async () => {
  const f = fixture();
  const draft = {};
  await f.controller.execute(parseComputerCommand(["allow", "observe=window"]), draft, f.prepare);
  const owned = f.state.accesses[0];
  if (!owned) throw new Error("missing original access");
  f.state = {
    ...f.state,
    accesses: [
      {
        ...owned,
        grant: {
          grantId: null,
          state: "closing",
          reason: "revoked",
          expiresAt: null,
          remainingSeconds: 0,
          permissions: [],
          targets: [],
          inFlight: null,
        },
      },
    ],
  };
  f.client.revoke.mockRejectedValueOnce(new Error("宿主原生资源关闭未确认"));

  await f.controller.execute(parseComputerCommand(["stop"]), draft, f.prepare);

  expect(f.client.revoke).toHaveBeenCalledExactlyOnceWith({ sessionId: id(1), waitForClose: true });
  expect(f.client.status).toHaveBeenCalledExactlyOnceWith({ sessionId: id(1) });
  expect(f.controller.submission(draft, false, "queue")).toBeUndefined();
  expect(f.controller.state).toMatchObject({ phase: "unknown", snapshot: f.state });
  expect(f.report).toHaveBeenLastCalledWith(expect.stringContaining("普通任务可以继续提交"));
  expect(
    renderToString(
      createElement(Text, null, computerBanner(f.controller.state, 90, true).join("\n")),
    ),
  ).toMatchInlineSnapshot(`
    "/computer stop | Host access: closure unconfirmed | /computer status
    This connection closing / not granted"
  `);
});

it.each(["idle", "active", "unavailable", "different-session"] as const)(
  "retains the send barrier when the failed stop has %s status",
  async (status) => {
    const f = fixture();
    const draft = {};
    await f.controller.execute(parseComputerCommand(["allow", "observe=window"]), draft, f.prepare);
    const owned = f.state.accesses[0];
    if (!owned) throw new Error("missing original access");
    f.client.revoke.mockRejectedValueOnce(new Error("close unconfirmed"));
    if (status === "unavailable") {
      f.client.status.mockRejectedValueOnce(new Error("status unavailable"));
    } else {
      f.client.status.mockResolvedValueOnce({
        sessionId: status === "different-session" ? id(99) : id(1),
        accesses: [
          {
            ...owned,
            grant: { ...owned.grant, state: status === "different-session" ? "closing" : status },
          },
        ],
      });
    }
    await f.controller.execute(parseComputerCommand(["stop"]), draft, f.prepare);
    expect(() => f.controller.submission(draft, false, "queue")).toThrow("草稿保留");
    expect(f.controller.state.phase).toBe("unknown");
  },
);

it("ignores a stale stop status when a newer authorization has taken ownership", async () => {
  const f = fixture();
  const oldStatus = Promise.withResolvers<DesktopStatusResponse>();
  f.client.revoke.mockRejectedValueOnce(new Error("old stop pending"));
  f.client.status.mockReturnValueOnce(oldStatus.promise);
  const stop = f.controller.execute(parseComputerCommand(["stop"]), {}, f.prepare);
  await tick();
  expect(f.client.status).toHaveBeenCalledOnce();

  f.client.targets.mockRejectedValueOnce(new Error("new selection unconfirmed"));
  f.client.status.mockRejectedValueOnce(new Error("new host status unavailable"));
  await f.controller.execute(parseComputerCommand(["allow", "observe=window"]), {}, f.prepare);
  oldStatus.resolve({ sessionId: id(1), accesses: [] });
  await stop;

  expect(f.controller.state.notice).toBe("new selection unconfirmed");
  expect(() => f.controller.submission({}, false, "queue")).toThrow("草稿保留");
});

it("ignores a stale stop status when the originating connection closed before sync", async () => {
  const f = fixture();
  const oldStatus = Promise.withResolvers<DesktopStatusResponse>();
  f.client.revoke.mockRejectedValueOnce(new Error("old stop pending"));
  f.client.status.mockReturnValueOnce(oldStatus.promise);
  const stop = f.controller.execute(parseComputerCommand(["stop"]), {}, f.prepare);
  await tick();
  expect(f.client.status).toHaveBeenCalledOnce();
  const stateBeforeDisconnect = f.controller.state;

  f.disconnect();
  oldStatus.resolve({ sessionId: id(1), accesses: [] });
  await stop;

  expect(f.controller.state).toBe(stateBeforeDisconnect);
  expect(f.report).not.toHaveBeenCalled();
});

it("does not revoke another connection on exit and closes a pending original selection before adopting late grants", async () => {
  const observer = fixture();
  await observer.controller.execute(
    parseComputerCommand(["allow", "observe=window"]),
    {},
    observer.prepare,
  );
  const observed = observer.state.accesses[0];
  if (!observed) throw new Error("missing observer state");
  observed.owned = false;
  observer.controller.receive(observer.owner, observer.state);
  await observer.controller.close();
  expect(observer.client.revoke).not.toHaveBeenCalled();
  const f = fixture();
  let resolveSelection: (value: Awaited<ReturnType<DesktopClient["targets"]>>) => void = () => {
    throw new Error("resolver not initialized");
  };
  const selection = new Promise<Awaited<ReturnType<DesktopClient["targets"]>>>((resolve) => {
    resolveSelection = resolve;
  });
  const gate = { promise: selection, resolve: resolveSelection };
  f.client.targets.mockImplementation(async () => gate.promise);
  f.state = {
    sessionId: id(1),
    accesses: [
      {
        sessionId: id(1),
        accessId: id(2),
        owned: true,
        grant: {
          grantId: null,
          state: "selecting",
          reason: null,
          expiresAt: null,
          remainingSeconds: 0,
          permissions: [],
          targets: [],
          inFlight: null,
        },
      },
    ],
  };
  f.client.revoke.mockImplementation(async () => {
    gate.resolve({ sessionId: id(1), selected: false, truncated: false, targets: [] });
    return { sessionId: id(1), accesses: [] };
  });
  const request = f.controller.execute(
    parseComputerCommand(["allow", "observe=window"]),
    {},
    f.prepare,
  );
  try {
    await tick();
    await f.controller.close();
    await request;
  } finally {
    gate.resolve({ sessionId: id(1), selected: false, truncated: false, targets: [] });
    await request;
  }
  expect(f.client.revoke).toHaveBeenCalledWith({
    sessionId: id(1),
    accessId: id(2),
    waitForClose: true,
  });
  expect(f.client.grant).not.toHaveBeenCalled();
});

it("reads status once on original attachment, follows notifications, and clears authority on disconnect", async () => {
  const f = fixture();
  await f.controller.execute(parseComputerCommand(["allow", "observe=window"]), {}, f.prepare);
  const observed = f.state.accesses[0];
  if (!observed) throw new Error("missing observer state");
  observed.owned = false;
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    connected: true,
    supportsDesktop: true,
    desktop: f.client,
  }) as unknown as TuiDaemonClient;
  const clientRef = { current: client },
    sessionIdRef = { current: id(1) };
  let view: ReturnType<typeof useDaemonComputer> | undefined;
  const state = { status: "connected", sessionId: id(1) } as SessionState;
  const scene = { owner: {}, isCurrent: () => client.connected };
  const sessionOwner = () => scene;
  function Harness() {
    view = useDaemonComputer({
      clientRef,
      sessionIdRef,
      state,
      onEventRef: { current: vi.fn() },
      initializeSession: async () => ({ client, sessionId: id(1) }),
      sessionOwner,
    });
    return createElement(Text, {}, view.state.phase);
  }
  const input = fakeStdin(),
    output = new StandardTarget(80, 24);
  const mounted = render(createElement(Harness), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanups.push(async () => {
    mounted.unmount();
    await mounted.waitUntilExit();
    input.destroy();
    output.destroy();
  });
  await vi.waitFor(() => expect(view?.state.snapshot?.accesses[0]?.owned).toBe(false));
  expect(f.client.status).toHaveBeenCalledTimes(1);
  emitter.emit("desktopChanged", { ...f.state, accesses: [] });
  await vi.waitFor(() => expect(view?.state.snapshot?.accesses).toEqual([]));
  emitter.emit("stateChange", "disconnected");
  await vi.waitFor(() => expect(view?.state.snapshot).toBeUndefined());
  expect(f.client.status).toHaveBeenCalledTimes(1);
});

it("renders actual Ink authorization and unknown-close banners above busy work and approval without losing the draft", async () => {
  vi.stubEnv("NO_COLOR", "1");
  const f = fixture("Fixture target");
  await f.controller.execute(
    parseComputerCommand([
      "allow",
      "observe=window",
      "desktopInput=desktop",
      "clipboardRead=clipboard",
    ]),
    {},
    f.prepare,
  );
  // Stable time affects display. The transport and native selection are RAM fixtures.
  const granted = f.state.accesses[0];
  if (!granted) throw new Error("missing grant");
  granted.grant.expiresAt = 2_000_000_000;
  const mentionedActions = (line: string) =>
    [...line.matchAll(/\/computer (stop|status)(?=\s|$)/gu)].map(
      ([command]) => parseComputerCommand(command.split(" ").slice(1)).kind,
    );
  const expectActions = (frame: string) => {
    const lines = frame.split("\n");
    expect(mentionedActions(lines[0] ?? "")[0]).toBe("stop");
    expect(lines.slice(0, 2).flatMap(mentionedActions)).toContain("status");
  };
  const frameFor = (props: ScreenProps, columns: number) => {
    const model = fitScreenModel(props);
    expect(model.lines.length).toBeLessThanOrEqual(props.layout.maxFrameRows);
    return renderToString(createElement(TuiView, { model, accent: undefined }), { columns });
  };
  for (const [columns, rows] of [
    [80, 24],
    [40, 16],
  ] as const) {
    const props = {
      layout: computeLayout({ columns, rows, hasMessages: true }),
      ascii: false,
      accent: undefined,
      brandFrame: 0,
      cwd: "RAM",
      version: "fixture",
      probe: { status: "ok" },
      daemon: {
        status: "connected",
        model: "RAM model",
        permissionMode: "confirm",
        busy: true,
        elapsedMs: 1000,
        phase: "Running fixture task",
      },
      computer: f.controller.state,
      approval: undefined,
      messages: [],
      messageScroll: 0,
      draftLines: [{ text: "未发送草稿" }],
      cursorVisual: { row: 0, column: 0 },
      pasteMode: false,
      helpOpen: false,
      helpScroll: 0,
      statusOpen: false,
      contextOpen: false,
      memoryOpen: false,
      sessionsOpen: false,
      sessionList: [],
      sessionCursor: 0,
      exitConfirm: false,
      screenReader: true,
    } as unknown as ScreenProps;
    const frame = frameFor(props, columns);
    expectActions(frame);
    expect(frame).toContain("全桌面输入");
    expect(frame).toContain("未发送草稿");
    expect(frame).toMatchSnapshot(`actual host status ${columns}x${rows}`);
    const closing = frameFor(
      {
        ...props,
        computer: { ...f.controller.state, phase: "unknown" },
        approval: { approvalId: id(90), tool: "fixture", path: "RAM only" },
      },
      columns,
    );
    expectActions(closing);
    expect(closing).toContain("关闭未知");
    expect(closing).toContain("拒绝");
    expect(closing).toMatchSnapshot(`actual host closure and approval ${columns}x${rows}`);

    if (columns !== 40) continue;
    const narrow = {
      ...props,
      ascii: true,
      layout: computeLayout({ columns: 24, rows, hasMessages: true }),
      draftLines: [{ text: "Pending draft" }],
    };
    const ascii = frameFor(narrow, 24);
    expectActions(ascii);
    expect(ascii).toContain("Pending draft");
    expect(ascii).toMatchSnapshot("actual ASCII host actions 24x16");
    for (const phase of ["working", "unknown"] as const) {
      expectActions(frameFor({ ...narrow, computer: { phase } }, 24));
    }
    const revoked = frameFor(
      {
        ...narrow,
        computer: { phase: "ready", snapshot: { sessionId: id(1), accesses: [] } },
      },
      24,
    );
    expect(revoked.split("\n").slice(0, 2).flatMap(mentionedActions)).toEqual(["status"]);
    expect(revoked).not.toContain("/computer stop");
    const tiny = frameFor(
      {
        ...narrow,
        layout: computeLayout({ columns: 13, rows, hasMessages: true }),
        computer: { phase: "unknown" },
      },
      13,
    );
    expect(tiny.split("\n")[0]).not.toMatch(/\/[a-z]+/iu);
  }
});
