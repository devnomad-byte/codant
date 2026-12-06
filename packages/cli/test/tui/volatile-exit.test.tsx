import { stripVTControlCharacters } from "node:util";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createElement } from "react";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import type { DaemonHook } from "../../src/tui/daemon-types.js";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import type { ScreenProps } from "../../src/tui/view.js";
import type * as View from "../../src/tui/view.js";
import type * as QueueOriginals from "../../src/tui/queue-originals.js";
import { Root } from "../../src/tui/root.js";
import { useDaemonSender } from "../../src/tui/daemon-sender.js";
import { useDaemonInitSubmit } from "../../src/tui/daemon-sessions.js";
import { useDaemonSkillSubmit } from "../../src/tui/daemon-skill-submit.js";
import { VolatileInputWarnings } from "../../src/tui/daemon-sender-state.js";
import type { PendingHistoryRequest } from "../../src/tui/daemon-types.js";
import { CopyController } from "../../src/tui/copy-controller.js";
import { fakeStdin, StandardTarget } from "./streams.js";
import { RamOutbox } from "./ram-outbox.js";

// Actual Root/input/exit guard, sender, retained inputs, screen model and Ink run.
// Daemon, clipboard and image acquisition are finite RAM ports. No filesystem,
// socket, executor, native helper or model is used; teardown closes owned streams only.
const ports = vi.hoisted(() => ({
  use: (): unknown => {
    throw new Error("RAM daemon not installed");
  },
  props: undefined as unknown,
  staleConfirmation: false,
  fileOnly: false,
  staleOwner: {},
  failures: [] as unknown[],
  deny: (): never => {
    throw new Error("External volatile-exit fixture IO forbidden");
  },
}));
vi.mock("../../src/tui/useDaemon.js", () => ({ useDaemon: () => ports.use() }));
vi.mock("../../src/tui/queue-originals.js", async (original) => {
  const actual = await original<typeof QueueOriginals>();
  return {
    ...actual,
    useQueueOriginals: (...args: Parameters<typeof actual.useQueueOriginals>) => {
      const owner = actual.useQueueOriginals(...args);
      return {
        ...owner,
        getRestored: () =>
          ports.fileOnly
            ? {
                composer: args[1].current,
                body: {
                  text: " ",
                  files: [{ path: "saved.txt" }],
                  permissionCeiling: "plan" as const,
                },
                delivery: { mode: "queue" as const, current: () => true },
                sessionId: "session-S",
                instanceId: "RAM-instance",
                current: () => true,
              }
            : owner.getRestored(),
      };
    },
  };
});
vi.mock("../../src/tui/view.js", async (original) => {
  const view = await original<typeof View>();
  return {
    ...view,
    fitScreenModel: (props: ScreenProps) => {
      ports.props = props;
      const model = view.fitScreenModel(props);
      return ports.staleConfirmation && props.exitConfirm
        ? { ...model, exitConfirmation: ports.staleOwner }
        : model;
    },
  };
});
vi.mock("@codant/api/client", () => ({
  daemonEndpoint: () => "RAM-no-socket",
  pingDaemon: async () => ({ instanceId: "RAM-instance" }),
}));
vi.mock("@codant/api/local-image-input", () => ({
  LocalImageInputs: class {
    hasActiveWork = false;
    drain = async () => [];
    readClipboard = ports.deny;
    readFile = ports.deny;
    readScreen = ports.deny;
    screenTargets = ports.deny;
    cancelScreen = async () => {};
  },
}));
vi.mock("node:net", () => ({
  createConnection: ports.deny,
  createServer: ports.deny,
  connect: ports.deny,
}));
vi.mock("node:child_process", () => ({
  spawn: ports.deny,
  spawnSync: ports.deny,
  exec: ports.deny,
  execSync: ports.deny,
  execFile: ports.deny,
  execFileSync: ports.deny,
  fork: ports.deny,
}));
const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
  expect(ports.failures.splice(0)).toEqual([]);
  ports.staleConfirmation = false;
  ports.fileOnly = false;
  vi.unstubAllGlobals();
});
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("RAM fixture value missing");
  return value;
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function fixture(
  mode: "shared" | "legacy" | "inflight" | "accepted" = "shared",
  columns = 100,
  rows = 30,
) {
  vi.stubGlobal("fetch", ports.deny);
  const claim = deferred<{ permissionCeiling: "confirm" }>();
  const response = deferred<{ status: "completed"; reply: string }>();
  const initialization = deferred<{ client: TuiDaemonClient; sessionId: string }>();
  const saving = deferred<undefined>(),
    outbox = new RamOutbox(),
    createOutbox = outbox.create.bind(outbox);
  outbox.create = (envelope) => {
    const draft = createOutbox(envelope);
    return { ...draft, ready: saving.promise.then(() => draft.ready) };
  };
  let accepted: ((receipt: unknown) => void) | undefined;
  const client = {
    connected: true,
    instanceId: "00000000-0000-4000-8000-000000000001",
    supportsSubmissions: true,
    supportsInit: true,
    supportsImageInput: true,
    supportsFileInput: true,
    inputQueue:
      mode === "shared"
        ? {
            client: {
              supported: true,
              interactive: true,
              claim: () => claim.promise,
              list: ports.deny,
            },
            body: { send: ports.deny },
          }
        : undefined,
    sessionSendSubmission: vi.fn(
      async (_params: unknown, onAccepted: (receipt: unknown) => void) => {
        accepted = onAccepted;
        return response.promise;
      },
    ),
    sessionSend: vi.fn(async () => response.promise),
  } as unknown as TuiDaemonClient;
  const options: Parameters<typeof useDaemonSender>[0] = {
    outbox,
    permissionMode: "confirm",
    clientRef: { current: client },
    sessionIdRef: { current: "session-S" },
    sessionChangeRef: { current: undefined },
    recoveryRef: { current: undefined },
    busyRef: { current: mode === "legacy" },
    activeTurnRef: { current: undefined },
    finishedTurnsRef: { current: new Set() },
    compactingRef: { current: false },
    renderedTurnRef: { current: undefined },
    onEventRef: { current: () => {} },
    setBusy: vi.fn(),
    flushDelta: vi.fn(),
    updateState: vi.fn(),
  };
  const exit = vi.fn(),
    exitSession = vi.fn(async () => {}),
    interrupt = vi.fn(async () => {}),
    approval = vi.fn();
  const senderActions: Promise<void>[] = [];
  let sender!: ReturnType<typeof useDaemonSender>;
  const modelPort = {
    owner: {},
    ready: false,
    supported: false,
    isCurrent: () => false,
    models: { list: ports.deny },
    request: ports.deny,
    status: "unsupported",
    current: undefined,
    state: undefined,
    error: undefined,
    sessionId: "session-S",
    connectionIdentity: {},
    query: ports.deny,
    select: ports.deny,
    target: ports.deny,
  };
  const unsupported = { owner: {}, ready: false, supported: false, isCurrent: () => false };
  const daemon = {
    state: {
      status: "connected",
      permissionMode: "confirm",
      sessionId: "session-S",
      model: "RAM/model",
      busy: true,
      elapsedMs: 0,
    },
    modelSetup: modelPort,
    modelSelection: modelPort,
    inputQueue: { state: { phase: "disconnected" }, supported: mode === "shared" },
    computer: {
      state: { phase: "idle" },
      submission: () => undefined,
      handedOff: () => {},
      close: async () => {},
    },
    workspaceDiff: { ...unsupported },
    fileSuggestions: { ...unsupported },
    skills: { ...unsupported },
    mcp: { ...unsupported },
    scheduler: {},
    memory: {},
    history: {},
    swarm: { ants: [], tasks: [], pheromones: [], seq: 0, loaded: false },
    refreshSwarm: async () => {},
    exitSession,
    interruptTurn: interrupt,
    respondApproval: approval,
    noteKeystroke: () => {},
    approval: undefined,
  } as unknown as DaemonHook;
  ports.use = function useRamDaemon() {
    sender = useDaemonSender(options);
    const firstUse = {
      ...options,
      initializeSession: () => initialization.promise,
      initialSessionOwner: () => () => true,
      sessionOwner: () => ({
        owner: client,
        isCurrent: () => options.clientRef.current === client,
      }),
      submit: sender.submit,
    };
    const submit = useDaemonInitSubmit(firstUse);
    const submitSkill = useDaemonSkillSubmit(firstUse);
    return {
      ...daemon,
      submit,
      submitSkill,
      durableInputs: sender.durableInputs,
      hasVolatileInputs: sender.hasVolatileInputs,
    };
  };
  const input = fakeStdin(),
    output = new StandardTarget(columns, rows),
    errors = new StandardTarget(columns, rows);
  const closed = [input, output, errors].map(
    (stream) => new Promise<void>((done) => stream.once("close", done)),
  );
  const copy = new CopyController({ copy: ports.deny, close: async () => {} });
  const closing = { current: false };
  const signalExit: { current: (() => void) | undefined } = { current: undefined };
  const element = () =>
    createElement(Root, {
      copy,
      signalExit,
      options: { animation: false, ascii: true },
      version: "fixture",
      cwd: () => "RAM/workspace",
      closing,
      onExit: exit,
      onFatal: (error: unknown) => ports.failures.push(error),
    });
  const app = render(element(), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    debug: true,
    interactive: false,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const exited = app.waitUntilExit();
  closes.push(async () => {
    options.clientRef.current = undefined;
    saving.resolve(undefined);
    initialization.resolve({ client, sessionId: "session-S" });
    claim.reject(new Error("RAM fixture closed"));
    response.resolve({ status: "completed", reply: "RAM closed" });
    await Promise.all(senderActions);
    closing.current = true;
    app.unmount();
    await exited;
    await copy.close();
    input.destroy();
    output.destroy();
    errors.destroy();
    await Promise.all(closed);
  });
  // Both deferred ports are owned even when their branch is never entered.
  void claim.promise.catch(() => undefined);
  await vi.waitFor(() => expect(ports.props).toBeDefined());
  const f = {
    exit,
    exitSession,
    interrupt,
    approval,
    client,
    daemon,
    options,
    get sender() {
      return sender;
    },
    props: () => ports.props as ScreenProps,
    key: (value: string) => input.write(value),
    signal: () => required(signalExit.current)(),
    lose: () => response.reject(new Error("RAM response lost")),
    async clearDraft() {
      const text = (ports.props as ScreenProps).draftLines.map((line) => line.text).join("\n");
      for (let index = 0; index < text.length; index++) input.write("\x7f");
      await vi.waitFor(() =>
        expect((ports.props as ScreenProps).draftLines.map((line) => line.text).join("\n")).toBe(
          "",
        ),
      );
    },
    rerender: () => app.rerender(element()),
    async command(text: string) {
      input.write(text);
      await vi.waitFor(() =>
        expect((ports.props as ScreenProps).draftLines.map((line) => line.text).join("\n")).toBe(
          text,
        ),
      );
      input.write("\r");
    },
    retain(text = "original packet") {
      senderActions.push(
        sender.submit(
          text,
          [{ mime: "image/png", dataB64: "AQID" }],
          undefined,
          "message",
          () => {},
        ),
      );
    },
    async frame() {
      await app.waitUntilRenderFlush();
      return stripVTControlCharacters(
        output.chunks
          .findLast((chunk) => stripVTControlCharacters(chunk.toString()).trim())
          ?.toString() ?? "",
      ).trim();
    },
    accept() {
      const input = required(
        client.sessionSendSubmission as unknown as { mock: { calls: unknown[][] } },
      ).mock.calls[0]?.[0] as { submissionId: string };
      required(accepted)({
        version: 1,
        status: "accepted",
        sessionId: "session-S",
        submissionId: input.submissionId,
        taskId: "task-A",
        rootTaskId: "task-A",
        createdAt: 1,
      });
    },
  };
  return f;
}

it("DDD33 warns before exiting a recovered draft containing only file references", async () => {
  ports.fileOnly = true;
  const f = await fixture();
  expect(
    f
      .props()
      .draftLines.map((line) => line.text)
      .join("\n"),
  ).toBe("");
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  expect(await f.frame()).toContain("当前草稿或附件尚未保存");
  expect(f.exit).not.toHaveBeenCalled();
  f.key("\x1b");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(false));
});

it("DDD33 submits a recovered whitespace message with a file instead of ignoring Enter", async () => {
  ports.fileOnly = true;
  const f = await fixture();
  f.key(" ");
  await vi.waitFor(() =>
    expect(
      f
        .props()
        .draftLines.map((line) => line.text)
        .join("\n"),
    ).toBe(" "),
  );
  f.key("\r");
  await vi.waitFor(() => expect(f.sender.durableInputs.list()).toHaveLength(1));
  const draft = required(f.sender.durableInputs.list()[0]);
  expect(f.sender.durableInputs.original(draft.operationId)?.files).toEqual([
    { path: "saved.txt" },
  ]);
  expect(f.sender.durableInputs.original(draft.operationId)?.text).toBe(" ");
});

it("guards /quit for saved originals and attachments; Esc cancels without interrupting the busy Task", async () => {
  const f = await fixture();
  f.retain();
  await vi.waitFor(() => expect(f.sender.hasVolatileInputs()).toBe(true));
  await f.command("/quit");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  expect(f.exit).not.toHaveBeenCalled();
  expect(await f.frame()).toContain("原稿或附件仅保留在客户端内存，退出可能丢失");
  f.key("\x1b");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(false));
  expect(f.interrupt).not.toHaveBeenCalled();
  expect(
    f.sender.durableInputs.original(required(f.sender.durableInputs.list()[0]).operationId)?.images,
  ).toHaveLength(1);
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  f.key("\x03");
  await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(0));
  expect(f.exitSession).not.toHaveBeenCalled();
});

it("preserves /exit intent and does not call session exit before the explicit second Ctrl+C", async () => {
  const f = await fixture();
  f.retain();
  await f.command("/exit");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  expect(f.exitSession).not.toHaveBeenCalled();
  f.key("\x03");
  await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(0));
  expect(f.exitSession).toHaveBeenCalledTimes(1);
  expect(f.interrupt).not.toHaveBeenCalled();
});

it("guards old local FIFO inputs from the help overlay even with an empty composer", async () => {
  const f = await fixture("legacy");
  f.retain();
  await f.command("/help");
  await vi.waitFor(() => expect(f.props().helpOpen).toBe(true));
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  expect(await f.frame()).toContain("退出可能丢失");
  expect(f.exit).not.toHaveBeenCalled();
  f.key("\x1b");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(false));
  expect(f.props().helpOpen).toBe(true);
  expect(f.interrupt).not.toHaveBeenCalled();
});

it("prioritizes exit cancellation over approval keys for an unconfirmed in-flight input", async () => {
  const f = await fixture("inflight");
  f.retain();
  await vi.waitFor(() => expect(f.client.sessionSendSubmission).toHaveBeenCalledTimes(1));
  Object.assign(f.daemon, {
    approval: { approvalId: "approval-A", tool: "bash", path: "RAM action" },
  });
  f.rerender();
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  f.key("\r");
  f.key("\x1b");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(false));
  expect(f.approval).not.toHaveBeenCalled();
  expect(f.interrupt).not.toHaveBeenCalled();
  expect(f.sender.hasVolatileInputs()).toBe(true);
});

it("keeps no-risk exit immediate once the original background input has a correlated acceptance", async () => {
  const f = await fixture("accepted");
  f.retain();
  await vi.waitFor(() => expect(f.client.sessionSendSubmission).toHaveBeenCalledTimes(1));
  f.accept();
  expect(f.sender.hasVolatileInputs()).toBe(false);
  f.key("\x03");
  await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(0));
  expect(f.exitSession).not.toHaveBeenCalled();
  expect(f.interrupt).not.toHaveBeenCalled();
});

it("shows the memory warning in a critical approval frame and cancels exit without rejecting approval", async () => {
  const f = await fixture("inflight", 22, 8);
  f.retain();
  await vi.waitFor(() => expect(f.sender.hasVolatileInputs()).toBe(true));
  Object.assign(f.daemon, {
    approval: { approvalId: "approval-A", tool: "bash", path: "RAM action" },
  });
  f.rerender();
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  const frame = await f.frame();
  expect(frame).toContain("客户端内存");
  expect(frame).toContain("退出可能丢失");
  expect(frame).toContain("Esc 取消");
  expect(frame).not.toContain("Esc 拒绝");
  expect(frame).toMatchInlineSnapshot(`
    "窗口过小：请扩大到至
    少 24×10（当前 22×8）
    原稿仅在客户端内存，
    退出可能丢失
    Ctrl+C 或 Y 退出
    Esc 取消
    Ctrl+C退出·Ctrl+N换行"
  `);
  f.key("\x1b");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(false));
  expect(f.approval).not.toHaveBeenCalled();
  expect(f.interrupt).not.toHaveBeenCalled();
});

it("keeps setup Ctrl+C as cancellation instead of exiting the client", async () => {
  const f = await fixture();
  f.retain();
  await f.command("/model setup");
  await vi.waitFor(() => expect(f.props().setupOpen).toBe(true));
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().setupOpen).toBe(false));
  expect(f.props().exitConfirm).toBe(false);
  expect(f.exit).not.toHaveBeenCalled();
  expect(f.interrupt).not.toHaveBeenCalled();
  expect(f.sender.hasVolatileInputs()).toBe(true);
});

it("requires a fresh press rather than enhanced keyboard repeat or release to confirm exit", async () => {
  const f = await fixture();
  f.retain();
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  f.key("\x1b[99;5:2u");
  f.key("\x1b[99;5:3u");
  await nextTurn();
  await f.frame();
  expect(f.exit).not.toHaveBeenCalled();
  f.key("\x1b[99;5:1u");
  await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(0));
});

it("blocks discard confirmation when a critical approval frame cannot display the full risk", async () => {
  const f = await fixture("inflight", 22, 3);
  f.retain();
  Object.assign(f.daemon, {
    approval: { approvalId: "approval-A", tool: "bash", path: "RAM action" },
  });
  f.rerender();
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  f.key("\x03");
  await nextTurn();
  await f.frame();
  expect(f.exit).not.toHaveBeenCalled();
  f.key("\x1b");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(false));
  expect(f.approval).not.toHaveBeenCalled();
  expect(f.interrupt).not.toHaveBeenCalled();
});

it("keeps the unknown packet owner after general session history confirmation without an input receipt", async () => {
  const f = await fixture("inflight");
  f.retain();
  await vi.waitFor(() => expect(f.client.sessionSendSubmission).toHaveBeenCalledTimes(1));
  f.lose();
  await nextTurn();
  await vi.waitFor(() => expect(f.sender.requestInFlightRef.current).toBe(false));
  f.sender.confirmHistory(f.client, "session-S");
  expect(f.sender.hasVolatileInputs()).toBe(true);
  await f.command("/quit");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  expect(await f.frame()).toContain("退出可能丢失");
  expect(f.exit).not.toHaveBeenCalled();
});

it("bounds strong unknown owners and never releases them merely because a session was restored", () => {
  const owners = new VolatileInputWarnings();
  const packet = {
    text: "original",
    images: [{ mime: "image/png" as const, dataB64: "AQID" }],
    files: undefined,
    operation: undefined,
    intent: "message" as const,
  };
  const requests = Array.from({ length: 32 }, () => ({ confirmed: true }) as PendingHistoryRequest);
  const releases = requests.map((request) => owners.hold(request, packet));
  for (const request of requests) owners.settle(request);
  expect(owners.hasPending).toBe(true);
  expect(owners.canRetain([], packet)).toBe(false);
  expect(() => owners.hold({ confirmed: false } as PendingHistoryRequest, packet)).toThrow(
    "32条或64MiB",
  );
  required(releases[0])();
  expect(owners.canRetain([], packet)).toBe(true);
});

it.each(["/init", "/skill review original"])(
  "guards %s while initialization still owns its original after the editor is cleared",
  async (command) => {
    const f = await fixture();
    await f.command(command);
    await nextTurn();
    expect(f.sender.hasVolatileInputs()).toBe(false); // Still before the actual sender/queue.
    await f.clearDraft();
    f.key("\x03");
    await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
    expect(await f.frame()).toContain("退出可能丢失");
    expect(f.exit).not.toHaveBeenCalled();
  },
);

it("never treats repeated signal requests as confirmation and accepts the visible Y key for /exit", async () => {
  const f = await fixture();
  f.retain();
  await f.command("/exit");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  f.signal();
  f.signal();
  await nextTurn();
  expect(f.exit).not.toHaveBeenCalled();
  expect(f.exitSession).not.toHaveBeenCalled();
  expect(await f.frame()).toContain("Y 确认退出");
  f.key("y");
  await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(0));
  expect(f.exitSession).toHaveBeenCalledTimes(1);
});

it("reports ordinary text not-sent without requiring a modern receipt, permits retry, and keeps later unknowns", async () => {
  const f = await fixture("inflight");
  Object.assign(f.client, { supportsSubmissions: false });
  f.options.sessionIdRef.current = undefined;
  await f.command("ordinary original");
  await nextTurn();
  expect(f.sender.hasVolatileInputs()).toBe(false);
  expect(
    f
      .props()
      .draftLines.map((line) => line.text)
      .join("\n"),
  ).toBe("ordinary original");
  f.options.sessionIdRef.current = "session-S";
  f.key("\r");
  await vi.waitFor(() => expect(f.client.sessionSend).toHaveBeenCalledTimes(1));
  f.lose();
  await nextTurn();
  await vi.waitFor(() => expect(f.sender.requestInFlightRef.current).toBe(false));
  expect(f.sender.hasVolatileInputs()).toBe(true);
  f.key("\r");
  await nextTurn();
  expect(f.client.sessionSend).toHaveBeenCalledTimes(1);
  expect(f.client.sessionSendSubmission).not.toHaveBeenCalled();
});

it("blocks normal approval discard when the ordinary unsent draft warning cannot fit", async () => {
  const f = await fixture("inflight", 24, 10);
  f.key("unsent draft");
  await vi.waitFor(() =>
    expect(
      f
        .props()
        .draftLines.map((line) => line.text)
        .join("\n"),
    ).toBe("unsent draft"),
  );
  Object.assign(f.daemon, {
    approval: { approvalId: "approval-A", tool: "bash", path: "RAM action" },
  });
  f.rerender();
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  expect(f.props().exitWarning).toContain("退出将丢弃");
  f.key("y");
  await nextTurn();
  await f.frame();
  expect(f.exit).not.toHaveBeenCalled();
  f.key("\x1b");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(false));
  expect(f.approval).not.toHaveBeenCalled();
});

it("requires the matching confirmation frame instead of an old frame before discarding", async () => {
  const f = await fixture();
  f.retain();
  ports.staleConfirmation = true;
  f.key("\x03");
  await vi.waitFor(() => expect(f.props().exitConfirm).toBe(true));
  f.key("y");
  await nextTurn();
  expect(f.exit).not.toHaveBeenCalled();
  ports.staleConfirmation = false;
  f.rerender();
  await f.frame();
  f.key("y");
  await vi.waitFor(() => expect(f.exit).toHaveBeenCalledWith(0));
});
