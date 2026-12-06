import { stripVTControlCharacters } from "node:util";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createElement } from "react";
import { render, Text } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { sessionQueueMutationResponseSchema } from "@codant/api/session-queue-protocol";
import { SessionQueueClientError } from "@codant/api/session-queue-client";
import type { SessionQueueClient } from "@codant/api/session-queue-client";
import type { QueuedInputBody, QueuedInputSnapshot } from "@codant/api/session-queue-protocol";
import type { ClientOutboxTarget, SqliteOutboxRecovery } from "@codant/api/sqlite-outbox";
import { attemptFor, SqliteOutboxRuntimeError } from "@codant/api/sqlite-outbox";
import type { LocalImageInputs } from "@codant/api/local-image-input";
import type { TuiDaemonClient } from "../../src/tui/connection.js";
import type { DaemonHook, WorkspaceBinding } from "../../src/tui/daemon-types.js";
import { useDaemonSender } from "../../src/tui/daemon-sender.js";
import { useDaemonDraft } from "../../src/tui/daemon-draft.js";
import { useDaemonSkillSubmit } from "../../src/tui/daemon-skill-submit.js";
import { useDaemonMessages } from "../../src/tui/daemon-messages.js";
import { useQueueOriginals } from "../../src/tui/queue-originals.js";
import * as queueFiles from "../../src/tui/queue-original-files.js";
import { restoredCeilingHint } from "../../src/tui/restored-mode.js";
import { useRootInput } from "../../src/tui/root-input.js";
import { Composer } from "../../src/tui/composer.js";
import { pasteTaskText } from "../../src/tui/draft-image-paste.js";
import { ImageDraft } from "../../src/tui/image-draft.js";
import { TuiQueueSubmissions } from "../../src/tui/queue-submissions.js";
import { QueuePanel } from "../../src/tui/queue-panel.js";
import { useDaemonSessions } from "../../src/tui/daemon-sessions.js";
import { useSkillCommands } from "../../src/tui/skill-commands.js";
import { RamOutbox } from "./ram-outbox.js";
import { fakeStdin, StandardTarget } from "./streams.js";

type UploadRecoveryRequest = Parameters<NonNullable<SessionQueueClient["recoverUpload"]>>[0];

// Actual sender/draft/originals/message hooks, queue, receipt/hash helpers and Ink run.
// Persistence and daemon ports are RAM substitutes. Workspace/file metadata are read
// from the existing test root; no worker, socket, model or native helper is started.
// Cleanup closes only the streams owned by this fixture.
const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("RAM original missing");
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
function receipt(
  row: SqliteOutboxRecovery,
  effective?: NonNullable<QueuedInputBody["permissionCeiling"]>,
) {
  const e = row.envelope,
    a = required(row.attempt);
  return sessionQueueMutationResponseSchema.parse({
    operationId: e.operationId,
    queueVersion: 1,
    input: {
      sessionId: e.sessionId,
      inputId: e.inputId,
      submissionId: e.submissionId,
      revision: e.revision,
      mode: e.mode,
      ...(e.target === undefined ? {} : { target: e.target }),
      source: "cli",
      delivery: "queued",
      taskOutcome: "none",
      physicalState: "none",
      adoption: "none",
      permissionCeiling: effective ?? a.permissionCeiling,
      contentSha256: a.contentSha256,
      contentBytes: a.contentBytes,
      textBytes: Buffer.byteLength(e.body.text),
      imageCount: e.body.images?.length ?? 0,
      fileCount: e.body.files?.length ?? 0,
      preview: e.body.text.slice(0, 200),
      createdAt: 1,
      updatedAt: 1,
    },
  });
}
async function mount(
  outbox = new RamOutbox(),
  release = () => {},
  permissionMode: NonNullable<QueuedInputBody["permissionCeiling"]> = "confirm",
  showLabel = false,
  expectCloseFailure = false,
  enableKeys = false,
  display: { ascii?: boolean; delivery?: Parameters<DaemonHook["submit"]>[7] } = {},
) {
  const { ascii = false, delivery } = display;
  const network: {
    target: ClientOutboxTarget;
    body: QueuedInputBody;
    gate: ReturnType<typeof deferred<ReturnType<typeof receipt>>>;
  }[] = [];
  const get = vi.fn();
  const pair = {
    client: {
      supported: true,
      interactive: true,
      claim: vi.fn(async () => ({ permissionCeiling: "plan" })),
      list: vi.fn(async () => ({ queueVersion: 0 })),
      activity: vi.fn(),
      get,
    },
    body: {
      read: vi.fn(),
      send: vi.fn(async (target: ClientOutboxTarget, body: QueuedInputBody) => {
        const gate = deferred<ReturnType<typeof receipt>>();
        network.push({ target, body, gate });
        return gate.promise;
      }),
    },
  };
  const client = {
    connected: true,
    instanceId: "instance-original",
    supportsSubmissions: true,
    supportsImageInput: true,
    supportsFileInput: true,
    supportsInit: true,
    inputQueue: pair,
  } as unknown as TuiDaemonClient;
  const workspaceBindingRef: { current: WorkspaceBinding | undefined } = { current: undefined };
  const options: Parameters<typeof useDaemonSender>[0] = {
    outbox,
    workspaceBindingRef,
    permissionMode,
    clientRef: { current: client },
    sessionIdRef: { current: "session-S" },
    sessionChangeRef: { current: undefined },
    recoveryRef: { current: undefined },
    busyRef: { current: false },
    activeTurnRef: { current: undefined },
    finishedTurnsRef: { current: new Set() },
    compactingRef: { current: false },
    renderedTurnRef: { current: undefined },
    onEventRef: { current: () => {} },
    setBusy: () => {},
    flushDelta: () => {},
    updateState: () => {},
  };
  const composer = { current: new Composer() },
    generation = { current: 0 },
    actions: Promise<void>[] = [];
  const skillOwner = {};
  const newDraft = vi.fn();
  const images = new ImageDraft(
    { drain: async () => [] } as unknown as LocalImageInputs,
    () => {},
    () => {},
  );
  let sender!: ReturnType<typeof useDaemonSender>, messages!: ReturnType<typeof useDaemonMessages>;
  let submit!: ReturnType<typeof useDaemonDraft>, originals!: ReturnType<typeof useQueueOriginals>;
  let skillCommand!: ReturnType<typeof useSkillCommands>;
  let parallelDelay: Promise<void> | undefined;
  const parallel = vi.fn((...args: Parameters<DaemonHook["submit"]>) =>
    parallelDelay === undefined
      ? sender.submit(...args)
      : parallelDelay.then(() => sender.submit(...args)),
  );
  function Probe() {
    messages = useDaemonMessages(ascii);
    options.onEventRef.current = messages.onDaemonEvent;
    sender = useDaemonSender(options);
    const submitSkill = useDaemonSkillSubmit({
      clientRef: options.clientRef,
      sessionIdRef: options.sessionIdRef,
      sessionChangeRef: options.sessionChangeRef,
      initializeSession: async () => ({ client, sessionId: "session-S" }),
      initialSessionOwner: () => () => options.clientRef.current === client,
      sessionOwner: () => ({
        owner: skillOwner,
        isCurrent: () => options.clientRef.current === client,
      }),
      submit: sender.submit,
    });
    const capture = () => ({
      pair,
      sessionId: "session-S",
      instanceId: client.instanceId,
      current: options.clientRef.current === client,
    });
    const daemon = {
      workspaceRoot: () =>
        workspaceBindingRef.current?.current() ? workspaceBindingRef.current.root : undefined,
      state: { status: "connected", sessionId: "session-S", permissionMode },
      durableInputs: sender.durableInputs,
      computer: { submission: () => undefined, handedOff: () => {} },
      skills: { owner: skillOwner },
      inputQueue: {
        supported: true,
        ...(showLabel
          ? {
              state: {
                phase: "ready",
                sessionId: "session-S",
                activity: {
                  sessionId: "session-S",
                  queueVersion: 0,
                  guidanceOpen: true,
                  activity: {
                    sessionId: "session-S",
                    kind: "message",
                    origin: "session",
                    phase: "running",
                    identity: {
                      sessionId: "session-S",
                      taskId: "task-new",
                      agentId: "ant-new",
                      generation: 4,
                    },
                  },
                },
              },
            }
          : {}),
        capture,
        check: async (store: TuiQueueSubmissions, operationId: string) => {
          const current = () => options.clientRef.current === client;
          const result = await store.checkOriginal(client, operationId, current);
          return { ...result, sameSession: result.sessionId === "session-S" };
        },
      },
      submit: (...args: Parameters<DaemonHook["submit"]>) => {
        const action = sender.submit(...args);
        actions.push(action);
        return action;
      },
      submitParallel: (...args: Parameters<DaemonHook["submit"]>) => {
        const action = parallel(...args);
        actions.push(action);
        return action;
      },
      submitSkill: (...args: Parameters<DaemonHook["submitSkill"]>) => {
        const action = submitSkill(...args);
        actions.push(action);
        return action;
      },
    } as unknown as DaemonHook;
    originals = useQueueOriginals(
      daemon,
      composer,
      images,
      generation,
      messages.addMessage,
      () => {},
      messages.onDaemonEvent,
      messages.captureScene,
      ascii,
    );
    submit = useDaemonDraft({
      ascii,
      daemon,
      composerRef: composer,
      pendingImages: images.images,
      imageOwner: images,
      clearImages: (parts) => images.consume(parts),
      draftGenerationRef: generation,
      capturing: false,
      addMessage: messages.addMessage,
      restored: originals.restored,
      getRestored: originals.getRestored,
      ...(delivery === undefined ? {} : { delivery }),
      newDraft: (owner) => {
        if (originals.getRestored() !== owner) return;
        newDraft();
        originals.newDraft(owner);
      },
    });
    skillCommand = useSkillCommands({
      daemon,
      panel: { openPanel: () => {} } as unknown as Parameters<typeof useSkillCommands>[0]["panel"],
      composerRef: composer,
      images: images.images,
      setImages: images.update,
      clearImages: (parts) => images.consume(parts),
      draftGenerationRef: generation,
      addMessage: messages.addMessage,
    });
    useRootInput({
      queueEditor: originals,
      exitingRef: { current: !enableKeys },
      approvalId: undefined,
      exitConfirm: false,
      setupPanel: { controller: { open: false } },
      modelPanel: { open: false },
      queuePanel: { state: { open: false } },
      mcpPanel: { open: false },
      skillPanel: { open: false },
      helpOpen: false,
      contextOpen: false,
      memoryOpen: false,
      swarmOpen: false,
      copy: { state: { open: false } },
      sessionsOpen: false,
      statusOpen: false,
      workspaceDiff: { state: { open: false } },
      daemonHook: daemon,
      composerRef: composer,
      draftGenerationRef: generation,
    } as unknown as Parameters<typeof useRootInput>[0]);
    return createElement(
      Text,
      null,
      messages.messages.map((message) => message.text).join("\n") +
        (showLabel && originals.label ? "\n" + originals.label : "") +
        (ascii && originals.restored ? "\n> " + composer.current.text : ""),
    );
  }
  const input = fakeStdin(),
    output = new StandardTarget(ascii ? 100 : 200, 40),
    errors = new StandardTarget(ascii ? 100 : 200, 40);
  const closed = [input, output, errors].map(
    (stream) => new Promise<void>((done) => stream.once("close", done)),
  );
  const app = render(createElement(Probe), {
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
    release();
    for (const item of network) item.gate.reject(new Error("RAM network closed"));
    await Promise.all(actions);
    if (expectCloseFailure)
      await expect(sender.closeInputs()).rejects.toThrow("本地原稿保存、未发送记录或关闭未确认");
    else await sender.closeInputs();
    app.unmount();
    await exited;
    await images.drain();
    input.destroy();
    output.destroy();
    errors.destroy();
    await Promise.all(closed);
  });
  await vi.waitFor(() => expect(sender).toBeDefined());
  return {
    network,
    pair,
    parallel,
    get,
    delayParallel(wait: Promise<void>) {
      parallelDelay = wait;
    },
    client,
    composer,
    generation,
    key: (value: string) => input.write(value),
    images,
    newDraft,
    get sender() {
      return sender;
    },
    get originals() {
      return originals;
    },
    get messages() {
      return messages.messages;
    },
    inputNotice(operationId: string, text: string) {
      messages.onDaemonEvent({ kind: "input-notice", operationId, text });
    },
    history(text: string) {
      messages.addMessage(text, "user");
    },
    command(text: string) {
      composer.current.clear();
      composer.current.insert(text);
      generation.current++;
      return originals.command(text);
    },
    setWorkspaceRoot(root: string | undefined) {
      workspaceBindingRef.current = root === undefined ? undefined : { root, current: () => true };
    },
    submitCurrent() {
      submit();
    },
    editText(text: string) {
      composer.current.clear();
      composer.current.insert(text);
      generation.current++;
    },
    submitSkill(text: string) {
      return skillCommand(text);
    },
    async waitActions() {
      await Promise.all(actions);
    },
    send(text: string) {
      composer.current = new Composer(text);
      generation.current++;
      submit();
      return required(sender.durableInputs.list().at(-1));
    },
    sendParallel(text: string) {
      composer.current = new Composer(text);
      generation.current++;
      submit(undefined, "parallel");
      return required(sender.durableInputs.list().at(-1));
    },
    async frame() {
      await app.waitUntilRenderFlush();
      return stripVTControlCharacters(
        output.chunks
          .findLast((chunk) => stripVTControlCharacters(chunk.toString()).trim())
          ?.toString() ?? "",
      );
    },
  };
}

async function installEditingDraft(
  f: Awaited<ReturnType<typeof mount>>,
  overrides: Partial<QueuedInputBody> = {},
  copy = false,
) {
  const input: QueuedInputSnapshot = {
    sessionId: "session-S",
    inputId: randomUUID(),
    submissionId: randomUUID(),
    revision: 1,
    mode: "queue",
    source: "cli",
    delivery: copy ? "withdrawn" : "queued",
    taskOutcome: "none",
    physicalState: "none",
    adoption: "none",
    permissionCeiling: "plan",
    contentSha256: "a".repeat(64),
    contentBytes: 100,
    textBytes: 16,
    imageCount: 1,
    fileCount: overrides.files?.length ?? 0,
    preview: "编辑",
    createdAt: 1,
    updatedAt: 1,
  };
  f.pair.body.read.mockResolvedValue({
    text: "需要恢复的编辑稿",
    intent: "message",
    permissionCeiling: "plan",
    images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=" }],
    ...overrides,
  });
  const observer = {
    pair: f.pair,
    sessionId: "session-S",
    instanceId: f.client.instanceId,
    current: true,
  };
  const state = {
    phase: "ready",
    sessionId: "session-S",
    page: { queueVersion: 1, data: [input] },
  };
  const panel = new QueuePanel(
    () => {},
    () => {},
  );
  panel.bindEditor(f.originals.edit);
  panel.open({
    state: { permissionMode: "full" },
    inputQueue: { state, capture: () => observer },
  } as unknown as DaemonHook);
  if (copy) {
    await panel.copy();
    await vi.waitFor(() => expect(f.originals.restored?.copied).toBe(true));
  } else {
    await panel.edit();
    await vi.waitFor(() => expect(f.originals.restored?.edit?.input.inputId).toBe(input.inputId));
  }
  return input;
}

it("keeps ordinary and skill drafts editable when the SQLite runtime is unsafe", async () => {
  const outbox = new RamOutbox();
  const create = vi.spyOn(outbox, "create").mockImplementation(() => {
    throw new SqliteOutboxRuntimeError("outdated");
  });
  const f = await mount(outbox);
  const image = { mime: "image/png" as const, dataB64: "iVBORw0KGgo=", label: "原图片" };
  f.images.update([image]);
  f.history("测试图片已就绪");
  await vi.waitFor(async () => expect(await f.frame()).toContain("测试图片已就绪"));

  const composer = f.composer.current;
  const text = "请检查 @docs/example.ts 的逻辑";
  composer.insert(text);
  f.submitCurrent();
  await f.waitActions();
  await vi.waitFor(async () => expect(await f.frame()).toContain("本地 SQLite 版本过旧"));
  expect(create).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.objectContaining({
        text,
        files: [{ path: "docs/example.ts" }],
        images: [{ mime: "image/png", dataB64: image.dataB64 }],
      }),
    }),
  );
  expect(f.composer.current).toBe(composer);
  expect(composer.text).toBe(text);
  expect(f.images.images).toEqual([image]);
  expect(f.newDraft).not.toHaveBeenCalled();
  expect(f.sender.durableInputs.list()).toHaveLength(0);
  expect(outbox.rows.size).toBe(0);
  const warning = (await f.frame()).split("\n").find((line) => line.includes("本地 SQLite"));
  expect(warning).toMatchInlineSnapshot(
    `"本地 SQLite 版本过旧，保稿需要 3.53.4 或更新。请升级 Node.js 至 22.23.4+ 或 24.20.0+，或更新 Codant 安装包后重启。"`,
  );
  composer.insert("，补充要求");
  expect(composer.text).toBe(text + "，补充要求");

  composer.clear();
  const skillText = "/skill review 请看 @docs/example.ts";
  composer.insert(skillText);
  f.history("技能草稿已就绪");
  await vi.waitFor(async () => expect(await f.frame()).toContain("技能草稿已就绪"));
  expect(f.submitSkill(skillText)).toBe(true);
  await f.waitActions();
  expect(create).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenLastCalledWith(
    expect.objectContaining({
      body: expect.objectContaining({
        text: "$review 请看 @docs/example.ts",
        images: [{ mime: "image/png", dataB64: image.dataB64 }],
      }),
    }),
  );
  expect(f.composer.current).toBe(composer);
  expect(composer.text).toBe(skillText);
  expect(f.images.images).toEqual([image]);
  await vi.waitFor(() =>
    expect(f.messages.some((message) => message.text.includes("原稿及附件保留"))).toBe(true),
  );
  composer.insert("，补充技能要求");
  expect(f.submitSkill(composer.text)).toBe(true);
  await f.waitActions();
  expect(create).toHaveBeenCalledTimes(3);
  expect(composer.text).toBe(skillText + "，补充技能要求");
  expect(f.images.images).toEqual([image]);
  expect(f.sender.durableInputs.list()).toHaveLength(0);
  expect(f.network).toHaveLength(0);
  expect(f.pair.client.claim).not.toHaveBeenCalled();
  expect(f.pair.client.list).not.toHaveBeenCalled();
  expect(f.pair.body.send).not.toHaveBeenCalled();
});

it("renders refused shared drafts in ASCII and restores without sending", async () => {
  const outbox = new RamOutbox();
  const root = await realpath(process.env.CODANT_DDD33_TEST_WORKSPACE ?? process.cwd());
  const target = { sessionId: "session-S", taskId: "task-old", agentId: "ant-old", generation: 3 };
  const f = await mount(outbox, undefined, "plan", true, false, false, {
    ascii: true,
    delivery: { mode: "interrupt-send", target, current: () => true },
  });
  f.setWorkspaceRoot(root);
  const recover = vi.fn(async (request: UploadRecoveryRequest) => ({
    version: 1,
    ...request,
    status: "sealed",
  }));
  Object.assign(f.pair.client, { recoverUpload: recover });
  const original = "保留原稿 and file names exactly";
  const draft = f.send(original);
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  const attempt = required(required(outbox.rows.get(draft.operationId)).attempt);
  const identity = {
    sessionId: draft.sessionId,
    inputId: draft.inputId,
    operationId: draft.operationId,
  };
  required(f.network[0]).gate.reject(
    new SessionQueueClientError("rejected", identity, new Error("Conflict"), {
      ...identity,
      state: "opened",
      submissionId: draft.submissionId,
      transferId: draft.operationId,
      offset: attempt.contentBytes,
      bytes: attempt.contentBytes,
      sha256: attempt.contentSha256,
    }),
  );
  await f.waitActions();

  await vi.waitFor(async () =>
    expect(await f.frame()).toContain("The daemon rejected this input without recording it."),
  );
  const frames = [await f.frame()];
  expect(frames[0]).toContain("The original upload is pending.");
  f.command("/queue drafts");
  await vi.waitFor(async () =>
    expect(await f.frame()).toContain("Saved locally | attempted/unknown"),
  );
  frames.push(await f.frame());
  expect(frames[1]).toContain(`Operation ${draft.operationId}`);
  expect(frames[1]).toContain(original);

  const foreign = vi.spyOn(outbox, "read").mockRejectedValueOnce(new Error("Backend 故障"));
  f.command(`/queue show ${randomUUID()}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("Backend \\u6545\\u969c"));
  foreign.mockRestore();
  f.command(`/queue show ${draft.operationId}`);
  await vi.waitFor(async () =>
    expect(await f.frame()).toContain("Preview only. Viewing does not send the draft"),
  );
  frames.push(await f.frame());
  expect(frames[2]).toContain("Draft permission limit plan");
  expect(frames[2]).toContain('Task "task-old"');
  expect(frames[2]).toContain(original);

  f.command(`/queue restore ${draft.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain(`> ${original}`));
  frames.push(await f.frame());
  expect(frames[3]).toContain("Original draft restored. It has not been sent.");
  expect(frames[3]).toContain("Restored draft: interrupt-send");
  expect(f.originals.restored?.delivery).toMatchObject({ mode: "interrupt-send", target });
  expect(f.originals.restored?.body.permissionCeiling).toBe("plan");
  expect(f.composer.current.text).toBe(original);
  expect(recover).toHaveBeenCalledOnce();
  expect(f.network).toHaveLength(1);
  for (const frame of frames)
    expect(frame.replaceAll(original, "draft text")).not.toMatch(/[^\x20-\x7e\r\n]/u);
  expect(
    frames
      .map((frame, index) =>
        frame
          .split("\n")
          .find((line) =>
            line.startsWith(
              [
                "Input was not accepted.",
                "Saved locally | attempted/unknown",
                "Draft permission limit",
                "> ",
              ][index] ?? "",
            ),
          ),
      )
      .map((line) => line?.trimEnd()),
  ).toMatchInlineSnapshot(`
    [
      "Input was not accepted. The original upload is pending.",
      "Saved locally | attempted/unknown | Session session-S",
      "Draft permission limit plan",
      "> 保留原稿 and file names exactly",
    ]
  `);
  if (process.env.CODANT_DDD33_PRINT_FRAME === "1")
    for (const [i, frame] of frames.entries())
      process.stdout.write(
        `BEGIN DDD33 ASCII draft ${i + 1}\n${frame}\nEND DDD33 ASCII draft ${i + 1}\n`,
      );
});

it("renders a pending upload separately from its persistent unknown state", async () => {
  const root = await realpath(process.cwd()),
    otherRoot = await realpath(dirname(dirname(root))),
    outbox = new RamOutbox(),
    create = outbox.create.bind(outbox);
  outbox.create = (envelope) => ({
    ...create(envelope),
    refusedExact: async () => {
      throw new Error("RAM refusal persistence unknown");
    },
  });
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  const uploadClose = vi.fn(async () => {});
  const recoverUpload = vi.fn(async (input: UploadRecoveryRequest) => ({
    version: 1,
    ...input,
    status: "sealed",
  }));
  Object.assign(f.pair.client, { uploadClose, recoverUpload });
  const draft = f.send("测试保留");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  const sent = required(f.network[0]),
    saved = required(outbox.rows.get(draft.operationId)),
    attempt = required(saved.attempt),
    identity = {
      sessionId: draft.sessionId,
      inputId: draft.inputId,
      operationId: draft.operationId,
    };
  sent.gate.reject(
    new SessionQueueClientError("not_sent", identity, new Error("RAM append failure"), {
      ...identity,
      state: "opened",
      submissionId: draft.submissionId,
      transferId: draft.operationId,
      offset: 0,
      bytes: attempt.contentBytes,
      sha256: attempt.contentSha256,
    }),
  );
  await f.waitActions();
  expect(f.sender.durableInputs.list().at(-1)).toMatchObject({
    phase: "unconfirmed",
    pendingUploadClose: true,
  });
  await vi.waitFor(async () =>
    expect(await f.frame()).toContain(`/queue restore ${draft.operationId}`),
  );
  const pendingNotice = required(
    f.messages.find((message) => message.inputOperationId === draft.operationId),
  );
  expect(pendingNotice.text).not.toContain(`/queue check ${draft.operationId}`);
  const pendingFrame = (await f.frame())
    .replaceAll(draft.operationId, "<operation>")
    .split("\n")
    .filter((line) => line.includes("本次输入未受理") || line.includes("先关闭原上传再恢复"))
    .join("\n");
  expect(pendingFrame).toMatchInlineSnapshot(`
    "本次输入未受理；原上传待处理。
    使用 /queue restore <operation> 先关闭原上传再恢复；不会自动发送。"
  `);
  f.command("/queue drafts");
  await vi.waitFor(async () => expect(await f.frame()).toContain("本次未受理，原上传待处理"));
  const frame = (await f.frame())
    .split("\n")
    .filter((line) => line.includes("attempted/unknown") || line.includes("原上传待处理"))
    .join("\n");
  expect(frame).toMatchInlineSnapshot(`
    "本次输入未受理；原上传待处理。
    本地已保存 · attempted/unknown · 会话 session-S
    本次未受理，原上传待处理 · unconfirmed · 会话 session-S"
  `);
  expect(await f.frame()).toContain(`使用 /queue restore ${draft.operationId} 先关闭原上传再恢复`);
  const diskRead = vi.spyOn(outbox, "read");
  f.setWorkspaceRoot(otherRoot);
  f.command(`/queue restore ${draft.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("原工作区与当前会话未能共同确认"));
  expect(uploadClose).not.toHaveBeenCalled();
  expect(diskRead).not.toHaveBeenCalled();
  expect(f.sender.durableInputs.list().at(-1)?.pendingUploadClose).toBe(true);
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${draft.operationId}`);
  await vi.waitFor(() =>
    expect(f.sender.durableInputs.list().at(-1)).toMatchObject({
      phase: "unconfirmed",
      refusalWriteUnconfirmed: true,
    }),
  );
  expect(recoverUpload).toHaveBeenCalledOnce();
  expect(uploadClose).not.toHaveBeenCalled();
  expect(f.sender.durableInputs.list().at(-1)?.pendingUploadClose).toBeUndefined();
  const uncertainNotice = required(
    f.messages.find((message) => message.inputOperationId === draft.operationId),
  );
  expect(uncertainNotice.text).toContain("原拒绝事实落盘未确认");
  expect(uncertainNotice.text).not.toContain(`/queue restore ${draft.operationId}`);
  expect(uncertainNotice.text).not.toContain(`/queue check ${draft.operationId}`);
  f.command("/queue drafts");
  await vi.waitFor(async () => expect(await f.frame()).toContain("原拒绝事实落盘未确认，原稿保留"));
  const unknownList = required(
    f.messages.findLast((message) => message.text.includes("原拒绝事实落盘未确认，原稿保留")),
  );
  expect(unknownList.text).toContain("attempted/unknown");
  expect(unknownList.text).not.toContain(`使用 /queue restore ${draft.operationId}`);
  const unknownFrame = (await f.frame())
    .slice((await f.frame()).lastIndexOf("本地已保存 · attempted/unknown"))
    .split("\n")
    .filter(
      (line) =>
        line.includes("attempted/unknown") || line.includes("原拒绝事实落盘未确认，原稿保留"),
    )
    .join("\n");
  expect(unknownFrame).toMatchInlineSnapshot(`
    "本地已保存 · attempted/unknown · 会话 session-S
    原拒绝事实落盘未确认，原稿保留 · unconfirmed · 会话 session-S"
  `);
  expect(f.network).toHaveLength(1);

  const successOutbox = new RamOutbox(),
    success = await mount(successOutbox);
  success.setWorkspaceRoot(root);
  const closeSuccess = vi.fn(async () => {});
  const recoverSuccess = vi.fn(async (input: UploadRecoveryRequest) => ({
    version: 1,
    ...input,
    status: "sealed",
  }));
  Object.assign(success.pair.client, { uploadClose: closeSuccess, recoverUpload: recoverSuccess });
  const original = success.send("可恢复原稿");
  await vi.waitFor(() => expect(success.network).toHaveLength(1));
  const originalAttempt = required(required(successOutbox.rows.get(original.operationId)).attempt);
  const originalIdentity = {
    sessionId: original.sessionId,
    inputId: original.inputId,
    operationId: original.operationId,
  };
  required(success.network[0]).gate.reject(
    new SessionQueueClientError("not_sent", originalIdentity, new Error("RAM append failure"), {
      ...originalIdentity,
      state: "opened",
      submissionId: original.submissionId,
      transferId: original.operationId,
      offset: 0,
      bytes: originalAttempt.contentBytes,
      sha256: originalAttempt.contentSha256,
    }),
  );
  await success.waitActions();
  await vi.waitFor(() =>
    expect(
      success.messages.some((message) => message.inputOperationId === original.operationId),
    ).toBe(true),
  );
  success.command(`/queue restore ${original.operationId}`);
  await vi.waitFor(() => expect(success.originals.restored?.body.text).toBe("可恢复原稿"));
  expect(recoverSuccess).toHaveBeenCalledOnce();
  expect(closeSuccess).not.toHaveBeenCalled();
  expect(
    success.messages.some((message) => message.inputOperationId === original.operationId),
  ).toBe(false);
  expect(await success.frame()).toContain("完整原稿已恢复，尚未发送");
  expect(success.network).toHaveLength(1);

  const recordedOutbox = new RamOutbox(),
    recorded = await mount(recordedOutbox, undefined, "confirm", false, false, false, {
      ascii: true,
    });
  recorded.setWorkspaceRoot(root);
  const alreadySent = recorded.send("已被另一客户端受理的输入");
  await vi.waitFor(() => expect(recorded.network).toHaveLength(1));
  const recordedSaved = required(recordedOutbox.rows.get(alreadySent.operationId));
  const recordedAttempt = required(recordedSaved.attempt);
  const originalReceipt = receipt(recordedSaved);
  const recordedGate = deferred<undefined>();
  const recordedRecovery = vi.fn(async (input: UploadRecoveryRequest) => {
    await recordedGate.promise;
    return { version: 1, ...input, status: "recorded", receipt: originalReceipt };
  });
  Object.assign(recorded.pair.client, { recoverUpload: recordedRecovery });
  recorded.get.mockResolvedValue({
    view: "operation",
    sessionId: alreadySent.sessionId,
    operationId: alreadySent.operationId,
    result: { status: "recorded", receipt: originalReceipt },
  });
  required(recorded.network[0]).gate.reject(
    new SessionQueueClientError(
      "not_sent",
      {
        sessionId: alreadySent.sessionId,
        inputId: alreadySent.inputId,
        operationId: alreadySent.operationId,
      },
      new Error("RAM append failure"),
      {
        state: "opened",
        sessionId: alreadySent.sessionId,
        inputId: alreadySent.inputId,
        operationId: alreadySent.operationId,
        submissionId: alreadySent.submissionId,
        transferId: alreadySent.operationId,
        offset: 0,
        bytes: recordedAttempt.contentBytes,
        sha256: recordedAttempt.contentSha256,
      },
    ),
  );
  await recorded.waitActions();
  recorded.command(`/queue restore ${alreadySent.operationId}`);
  await vi.waitFor(() => expect(recordedRecovery).toHaveBeenCalledOnce());
  recorded.editText("另一份未发送的草稿");
  recordedGate.resolve(undefined);
  await vi.waitFor(async () =>
    expect(await recorded.frame()).toContain("The daemon already accepted the original input."),
  );
  expect(await recorded.frame()).not.toContain("Draft recovery is unconfirmed");
  expect(await recorded.frame()).not.toContain("Input was not accepted");
  const recordedFrame = (await recorded.frame())
    .replaceAll(alreadySent.operationId, "<operation>")
    .split("\n")
    .filter((line) => line.includes("The daemon already accepted the original input."))
    .map((line) => line.trimEnd())
    .join("\n");
  expect(recordedFrame).toMatchInlineSnapshot(
    `"The daemon already accepted the original input. It was not restored or resent. Use /queue check"`,
  );
  expect(await recorded.frame()).toContain(`/queue check`);
  expect(await recorded.frame()).toContain(alreadySent.operationId);
  expect(recorded.originals.restored).toBeUndefined();
  expect(recorded.composer.current.text).toBe("另一份未发送的草稿");
  expect(recordedOutbox.rows.get(alreadySent.operationId)?.recordedPhase).toBe("attempted");
  expect(recorded.sender.durableInputs.hasOriginals()).toBe(true);
  expect(recorded.network).toHaveLength(1);
  recorded.command(`/queue check ${alreadySent.operationId}`);
  await vi.waitFor(() => expect(recordedOutbox.rows.has(alreadySent.operationId)).toBe(false));
  expect(recorded.sender.durableInputs.hasOriginals()).toBe(false);
  expect(recorded.network).toHaveLength(1);

  const retryOutbox = new RamOutbox(),
    retry = await mount(retryOutbox);
  retry.setWorkspaceRoot(root);
  const withFile = retry.send("请查看 @package.json");
  await vi.waitFor(() => expect(retry.network).toHaveLength(1));
  const retryAttempt = required(required(retryOutbox.rows.get(withFile.operationId)).attempt);
  const retryRecovery = vi.fn(async () => {
    throw new Error("RAM recovery lost");
  });
  Object.assign(retry.pair.client, { recoverUpload: retryRecovery });
  required(retry.network[0]).gate.reject(
    new SessionQueueClientError(
      "not_sent",
      {
        sessionId: withFile.sessionId,
        inputId: withFile.inputId,
        operationId: withFile.operationId,
      },
      new Error("RAM append failure"),
      {
        state: "opened",
        sessionId: withFile.sessionId,
        inputId: withFile.inputId,
        operationId: withFile.operationId,
        submissionId: withFile.submissionId,
        transferId: withFile.operationId,
        offset: 0,
        bytes: retryAttempt.contentBytes,
        sha256: retryAttempt.contentSha256,
      },
    ),
  );
  await retry.waitActions();
  const referenceCheck = vi.spyOn(queueFiles, "resolveReferences");
  try {
    retry.command(`/queue restore ${withFile.operationId}`);
    await vi.waitFor(() => expect(retryRecovery).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(retry.sender.durableInputs.list().at(-1)?.localSaved).toBe(false),
    );
    referenceCheck.mockRejectedValueOnce(new Error("文件引用无法安全确认：文件已变化"));
    retry.command(`/queue restore ${withFile.operationId}`);
    await vi.waitFor(async () => expect(await retry.frame()).toContain("文件引用无法安全确认"));
    expect(retryRecovery).toHaveBeenCalledOnce();
    expect(retry.originals.restored).toBeUndefined();
    expect(retry.sender.durableInputs.original(withFile.operationId)?.text).toContain(
      "@package.json",
    );
  } finally {
    referenceCheck.mockRestore();
  }
});

it.each(["sync", "async"] as const)(
  "recovers a locally unsent edit after %s save failure without a later upload",
  async (failure) => {
    const outbox = new RamOutbox(),
      create = outbox.create.bind(outbox);
    outbox.create = (envelope) => {
      if (envelope.body.text !== "需要恢复的编辑稿") return create(envelope);
      if (failure === "sync") throw new Error("RAM save failed");
      return {
        ...create(envelope),
        ready: Promise.reject(new Error("RAM save acknowledgement lost")),
      };
    };
    const f = await mount(outbox, () => {}, "full");
    f.setWorkspaceRoot(await realpath(process.cwd()));
    const first = f.send("先发送的原稿");
    await vi.waitFor(() => expect(f.network).toHaveLength(1));
    const input = await installEditingDraft(f);
    f.submitCurrent();
    await vi.waitFor(() => expect(f.sender.durableInputs.list().at(-1)?.locallyUnsent).toBe(true));
    const second = required(f.sender.durableInputs.list().at(-1));
    await vi.waitFor(() => expect(f.originals.restored).toBeUndefined());
    f.command("/queue drafts");
    await vi.waitFor(async () => expect(await f.frame()).toContain("内存确认未上传"));
    if (failure === "async")
      expect(required(outbox.rows.get(second.operationId)).status).toBe("unknown");
    f.command(`/queue restore ${second.operationId}`);
    await vi.waitFor(() => expect(f.originals.restored?.edit?.input.inputId).toBe(input.inputId));
    expect(f.originals.restored?.body).toMatchObject({
      text: "需要恢复的编辑稿",
      intent: "message",
      permissionCeiling: "plan",
      images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=" }],
    });
    expect(f.images.images).toHaveLength(1);
    required(f.network[0]).gate.resolve(receipt(required(outbox.rows.get(first.operationId))));
    await f.waitActions();
    expect(f.network).toHaveLength(1);
    expect(f.sender.durableInputs.list().at(-1)?.phase).toBe("transferred");
    if (failure === "async")
      expect(required(outbox.rows.get(second.operationId)).status).toBe("unknown");
  },
);

it("preserves a locally unsent original if its connection changes or image installation fails", async () => {
  const outbox = new RamOutbox(),
    create = outbox.create.bind(outbox);
  outbox.create = (envelope) => {
    if (envelope.body.text === "需要恢复的编辑稿") throw new Error("RAM save failed");
    return create(envelope);
  };
  const f = await mount(outbox, () => {}, "full", false, true);
  f.setWorkspaceRoot(await realpath(process.cwd()));
  const first = f.send("先发送的原稿");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  await installEditingDraft(f);
  f.submitCurrent();
  await vi.waitFor(() => expect(f.sender.durableInputs.list().at(-1)?.locallyUnsent).toBe(true));
  const second = required(f.sender.durableInputs.list().at(-1));
  await vi.waitFor(() => expect(f.originals.restored).toBeUndefined());
  const original = f.sender.durableInputs.original(second.operationId);
  Object.assign(f.client, { connected: false });
  f.command(`/queue restore ${second.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("原连接、会话和实例"));
  expect(f.sender.durableInputs.original(second.operationId)).toEqual(original);
  Object.assign(f.client, { connected: true });
  await f.images.drain();
  f.command(`/queue restore ${second.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("图片输入正在关闭"));
  expect(f.sender.durableInputs.original(second.operationId)).toEqual(original);
  expect(f.composer.current.isEmpty).toBe(true);
  required(f.network[0]).gate.resolve(receipt(required(outbox.rows.get(first.operationId))));
  await f.waitActions();
  expect(f.network).toHaveLength(1);
});

function refused(ceiling: NonNullable<QueuedInputBody["permissionCeiling"]>): SqliteOutboxRecovery {
  return {
    status: "refused",
    recordedPhase: "refused",
    envelope: {
      version: 1,
      sessionId: "session-S",
      instanceId: "old-instance",
      operationId: randomUUID(),
      inputId: randomUUID(),
      submissionId: randomUUID(),
      revision: 1,
      body: { text: "恢复正文", intent: "message", permissionCeiling: ceiling },
      mode: "queue",
      createdAt: 1,
    },
    refusal: "not_sent",
  };
}

function attemptedOriginal(sessionId: string, text: string): SqliteOutboxRecovery {
  const template = refused("plan").envelope;
  const envelope = { ...template, sessionId, body: { ...template.body, text } };
  const target: ClientOutboxTarget = {
    kind: "submit",
    command: {
      sessionId: envelope.sessionId,
      inputId: envelope.inputId,
      operationId: envelope.operationId,
      submissionId: envelope.submissionId,
      expectedQueueVersion: 0,
      revision: 1,
      mode: "queue",
    },
  };
  return {
    status: "unknown",
    recordedPhase: "attempted",
    envelope,
    attempt: attemptFor(envelope, target, envelope.body),
  };
}

it("checks a saved original from another session without projecting its text", async () => {
  const row = attemptedOriginal("session-A", "不应进入当前会话的原稿正文");
  const outbox = new RamOutbox();
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox);
  const otherOperation = randomUUID();
  f.inputNotice(otherOperation, "当前会话的其他原操作提示");
  f.history("当前会话既有对话");
  await vi.waitFor(() =>
    expect(f.messages.some((message) => message.inputOperationId === otherOperation)).toBe(true),
  );
  f.get.mockResolvedValue({
    view: "operation",
    sessionId: row.envelope.sessionId,
    operationId: row.envelope.operationId,
    result: { status: "recorded", receipt: receipt(row) },
  });

  expect(f.command(`/queue check ${row.envelope.operationId}`)).toBe(true);
  await vi.waitFor(async () => {
    const frame = await f.frame();
    expect(frame).toContain(`原会话 ${JSON.stringify(row.envelope.sessionId)} 的原操作已记录`);
    expect(frame).toContain("任务是否完成");
  });
  expect(
    (await f.frame()).split("\n").find((line) => line.includes('原会话 "session-A" 的原操作')),
  ).toMatchInlineSnapshot(
    `"原会话 "session-A" 的原操作已记录；本地临时副本已清理。任务是否完成请查看原会话队列。"`,
  );
  expect(f.get).toHaveBeenCalledTimes(1);
  expect(f.get).toHaveBeenCalledWith({
    view: "operation",
    sessionId: "session-A",
    operationId: row.envelope.operationId,
  });
  expect(outbox.rows.has(row.envelope.operationId)).toBe(false);
  expect(f.messages.some((message) => message.text.includes(row.envelope.body.text))).toBe(false);
  expect(f.messages.some((message) => message.inputOperationId === otherOperation)).toBe(true);
  expect(f.messages.some((message) => message.text === "当前会话既有对话")).toBe(true);
  expect(f.pair.client.claim).not.toHaveBeenCalled();
  expect(f.pair.body.send).not.toHaveBeenCalled();
  expect(f.network).toHaveLength(0);
});

it("keeps another session's original when the daemon cannot access that session", async () => {
  const row = attemptedOriginal("session-A", "原会话不可用时保留的正文");
  const outbox = new RamOutbox();
  outbox.rows.set(row.envelope.operationId, row);
  const before = structuredClone(row);
  const f = await mount(outbox);
  f.get.mockRejectedValue(new Error("原会话不可用，无法查询原操作"));

  expect(f.command(`/queue check ${row.envelope.operationId}`)).toBe(true);
  await vi.waitFor(async () => expect(await f.frame()).toContain("原会话不可用，无法查询原操作"));
  expect(f.get).toHaveBeenCalledTimes(1);
  expect(f.get).toHaveBeenCalledWith({
    view: "operation",
    sessionId: "session-A",
    operationId: row.envelope.operationId,
  });
  expect(await outbox.read(row.envelope.operationId)).toEqual(before);
  expect(outbox.events.some((event) => event.startsWith("confirm:"))).toBe(false);
  expect(f.messages.some((message) => message.text.includes(row.envelope.body.text))).toBe(false);
  expect(f.pair.client.claim).not.toHaveBeenCalled();
  expect(f.pair.body.send).not.toHaveBeenCalled();
  expect(f.network).toHaveLength(0);
});

it("fences the first original read against duplicate checks and copying", async () => {
  const row = attemptedOriginal("session-A", "首次读取期间保留的原稿");
  const outbox = new RamOutbox();
  outbox.rows.set(row.envelope.operationId, row);
  const read = outbox.read.bind(outbox),
    entered = deferred<undefined>(),
    release = deferred<undefined>();
  outbox.read = async (operationId) => {
    entered.resolve(undefined);
    await release.promise;
    return read(operationId);
  };
  const f = await mount(outbox, () => release.resolve(undefined));
  let current = true;
  const checking = f.sender.durableInputs.checkOriginal(
    f.client,
    row.envelope.operationId,
    () => current,
  );
  await entered.promise;
  expect(f.sender.durableInputs.isChecking(row.envelope.operationId)).toBe(true);
  await expect(
    f.sender.durableInputs.checkOriginal(f.client, row.envelope.operationId, () => true),
  ).rejects.toThrow("查回仍在进行");
  f.command(`/queue copy ${row.envelope.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("暂不能复制"));
  current = false;
  release.resolve(undefined);
  await expect(checking).rejects.toThrow("当前现场已变化");
  expect(outbox.rows.has(row.envelope.operationId)).toBe(true);
  expect(f.get).not.toHaveBeenCalled();
  expect(f.network).toHaveLength(0);
});

it.each([
  { label: "after leaving and returning", invalidate: true },
  { label: "after a failed same-session switch", invalidate: false },
])("does not invoke an old accepted callback $label", async ({ invalidate }) => {
  const outbox = new RamOutbox(),
    f = await mount(outbox);
  const saved = f.send("旧场景的原稿正文");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  required(f.network[0]).gate.reject(new Error("RAM response lost"));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("unconfirmed"));
  const row = required(outbox.rows.get(saved.operationId));
  const before = f.messages.filter((message) => message.text === row.envelope.body.text).length;
  if (invalidate) {
    f.sender.durableInputs.invalidate();
    f.sender.durableInputs.invalidate();
  }
  f.editText("新场景正在编辑的草稿");
  f.get.mockResolvedValue({
    view: "operation",
    sessionId: row.envelope.sessionId,
    operationId: row.envelope.operationId,
    result: { status: "recorded", receipt: receipt(row) },
  });
  await f.sender.durableInputs.checkOriginal(f.client, saved.operationId, () => true);
  await f.frame();
  expect(f.messages.filter((message) => message.text === row.envelope.body.text)).toHaveLength(
    before,
  );
  expect(f.composer.current.text).toBe("新场景正在编辑的草稿");
  expect(outbox.rows.has(saved.operationId)).toBe(false);
  expect(f.network).toHaveLength(1);
});

it("DDD33 shows the original in-memory draft details without sending", async () => {
  const outbox = new RamOutbox();
  const create = vi.spyOn(outbox, "create").mockImplementation(() => {
    throw new Error("RAM save unavailable");
  });
  const f = await mount(outbox, () => {}, "full", false, true);
  const workspace = "D:\\原项目\\目录";
  const target = {
    sessionId: "session-S",
    taskId: "task-A\nnext",
    agentId: "ant-A",
    generation: 3,
  };
  const input: QueuedInputSnapshot = {
    sessionId: "session-S",
    inputId: randomUUID(),
    submissionId: randomUUID(),
    revision: 1,
    mode: "interrupt-send",
    target,
    source: "cli",
    delivery: "queued",
    taskOutcome: "none",
    physicalState: "none",
    adoption: "none",
    permissionCeiling: "confirm",
    contentSha256: "a".repeat(64),
    contentBytes: 200,
    textBytes: 20,
    imageCount: 1,
    fileCount: 1,
    preview: "编辑原稿",
    createdAt: 1,
    updatedAt: 1,
  };
  const body: QueuedInputBody = {
    text: "内存原稿正文",
    permissionCeiling: "plan",
    images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=", detail: "high" }],
    files: [{ path: "docs/原文件.ts" }],
  };
  const owner = {
    client: f.client,
    pair: f.pair,
    sessionId: "session-S",
    permissionMode: "full",
    workspaceRoot: workspace,
    current: () => true,
  } as unknown as Parameters<TuiQueueSubmissions["submit"]>[0];
  await f.sender.durableInputs.submit(
    owner,
    body,
    () => {},
    () => {},
    { mode: "interrupt-send", target, current: () => true },
    { input, queueVersion: 2 },
  );
  const summary = required(f.sender.durableInputs.list().at(-1));
  const original = structuredClone(f.sender.durableInputs.original(summary.operationId));
  const originalSummary = structuredClone(summary);
  expect(create).toHaveBeenCalledOnce();
  expect(outbox.rows.size).toBe(0);

  expect(f.command(`/queue show ${summary.operationId}`)).toBe(true);
  await vi.waitFor(async () => expect(await f.frame()).toContain("内存原稿正文"));
  const frame = await f.frame();
  expect(frame).toContain("客户端持有完整原稿，本地保存未确认");
  expect(frame).toContain(`原工作区 ${JSON.stringify(workspace)}`);
  expect(frame).toContain("原发送方式 interrupt-send");
  expect(frame).toContain(
    `原目标 会话 ${JSON.stringify(target.sessionId)} · 任务 ${JSON.stringify(target.taskId)} · 码蚁 ${JSON.stringify(target.agentId)} · 世代 3`,
  );
  expect(frame).toContain("原意图 未记录");
  expect(frame).toContain("原稿权限上限 plan");
  expect(frame).toContain("原编辑项权限上限 confirm");
  expect(frame).toContain("原发送尝试权限上限 当前内存视图未确认");
  expect(frame).toContain("图片 1: image/png · 细节 high");
  expect(frame).toContain("docs/原文件.ts");
  expect(frame).toContain("文件内容可能变化");
  expect(frame).toContain("仅查看；不发送");
  expect(
    frame
      .replaceAll(summary.operationId, "<operation>")
      .replaceAll(JSON.stringify(workspace), '"<workspace>"'),
  ).toMatchInlineSnapshot(`
    "客户端持有完整原稿，本地保存未确认；退出可能丢失
    会话 "session-S"
    操作 <operation>
    原工作区 "<workspace>"
    原发送方式 interrupt-send
    原目标 会话 "session-S" · 任务 "task-A\\nnext" · 码蚁 "ant-A" · 世代 3
    原意图 未记录
    原稿权限上限 plan
    原编辑项权限上限 confirm
    原发送尝试权限上限 当前内存视图未确认
    实际权限仍受当前会话和授权限制；未记录不代表未发送。
    内存原稿正文
    图片 1: image/png · 细节 high（仅格式信息，未显示图像）
    文件引用 [{"path":"docs/原文件.ts"}]
    文件引用是路径，文件内容可能变化；恢复时会重新核对。
    仅查看；不发送、不恢复旧授权。"
  `);

  expect(f.sender.durableInputs.original(summary.operationId)).toEqual(original);
  expect(f.sender.durableInputs.list().at(-1)).toEqual(originalSummary);
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);
  expect(f.pair.client.claim).not.toHaveBeenCalled();
  expect(f.pair.client.list).not.toHaveBeenCalled();
  expect(f.pair.client.activity).not.toHaveBeenCalled();
  expect(f.get).not.toHaveBeenCalled();
  expect(f.pair.body.read).not.toHaveBeenCalled();
  expect(f.pair.body.send).not.toHaveBeenCalled();
});

it("DDD33 shows the recorded disk draft details without sending or changing the record", async () => {
  const base = refused("full"),
    outbox = new RamOutbox();
  base.envelope.body = {
    text: "磁盘原稿正文",
    intent: "message",
    operation: { kind: "init" },
    permissionCeiling: "full",
    images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=", detail: "low" }],
    files: [{ path: "docs/原文件.ts" }],
  };
  const e = base.envelope;
  const attempt = attemptFor(
    e,
    {
      kind: "submit",
      command: {
        sessionId: e.sessionId,
        operationId: e.operationId,
        inputId: e.inputId,
        submissionId: e.submissionId,
        expectedQueueVersion: 0,
        revision: 1,
        mode: "queue",
      },
    },
    { ...e.body, permissionCeiling: "plan" },
  );
  const row: SqliteOutboxRecovery = {
    envelope: e,
    status: "unknown",
    recordedPhase: "attempted",
    attempt,
  };
  outbox.rows.set(e.operationId, row);
  const original = structuredClone(row);
  const read = vi.spyOn(outbox, "read");
  const f = await mount(outbox);

  expect(f.sender.durableInputs.original(e.operationId)).toBeUndefined();
  expect(f.command(`/queue show ${e.operationId}`)).toBe(true);
  await vi.waitFor(async () => expect(await f.frame()).toContain("磁盘原稿正文"));
  const frame = await f.frame();
  expect(frame).toContain("本地原稿 · attempted/unknown");
  expect(frame).toContain("原工作区 未记录或未确认");
  expect(frame).toContain("原发送方式 queue");
  expect(frame).toContain("原目标 无（排队发送）");
  expect(frame).toContain("原意图 message/init");
  expect(frame).toContain("原稿权限上限 full");
  expect(frame).toContain("原发送尝试权限上限 plan");
  expect(frame).not.toContain("原编辑项权限上限");
  expect(frame).toContain("图片 1: image/png · 细节 low");
  expect(frame).toContain("docs/原文件.ts");
  expect(frame).toContain("文件内容可能变化");
  expect(frame).toContain("仅查看；不发送");
  expect(
    frame
      .replaceAll(e.operationId, "<operation>")
      .replaceAll(e.inputId, "<input>")
      .replaceAll(e.submissionId, "<submission>"),
  ).toMatchInlineSnapshot(`
    "本地原稿 · attempted/unknown
    会话 "session-S"
    操作 <operation>
    输入 <input> · 提交 <submission> · 修订 1
    原工作区 未记录或未确认
    原发送方式 queue
    原目标 无（排队发送）
    原意图 message/init
    原稿权限上限 full
    原发送尝试权限上限 plan
    实际权限仍受当前会话和授权限制；未记录不代表未发送。
    磁盘原稿正文
    图片 1: image/png · 细节 low（仅格式信息，未显示图像）
    文件引用 [{"path":"docs/原文件.ts"}]
    文件引用是路径，文件内容可能变化；恢复时会重新核对。
    仅查看；不发送、不恢复旧权限或宿主授权。"
  `);

  expect(read).toHaveBeenCalledOnce();
  expect(outbox.rows.get(e.operationId)).toEqual(original);
  expect(outbox.events).toEqual([]);
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);
  expect(f.pair.client.claim).not.toHaveBeenCalled();
  expect(f.pair.client.list).not.toHaveBeenCalled();
  expect(f.pair.client.activity).not.toHaveBeenCalled();
  expect(f.get).not.toHaveBeenCalled();
  expect(f.pair.body.read).not.toHaveBeenCalled();
  expect(f.pair.body.send).not.toHaveBeenCalled();
});

it("DDD33 restored parallel input keeps its target and switches modes without losing the draft", async () => {
  const root = await realpath(process.cwd()),
    row = refused("plan"),
    outbox = new RamOutbox();
  const target = { sessionId: "session-S", taskId: "task-A", agentId: "ant-A", generation: 3 };
  row.envelope.workspaceRoot = root;
  row.envelope.mode = "interrupt-send";
  row.envelope.target = target;
  row.envelope.body = {
    text: "并行原稿",
    intent: "parallel",
    permissionCeiling: "plan",
    images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=" }],
  };
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox, () => {}, "full", true);
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.delivery.mode).toBe("interrupt-send"));
  expect(f.originals.restored?.body.intent).toBe("parallel");
  const rendered = (await f.frame())
    .split("\n")
    .find((line) => line.includes("恢复稿·interrupt-send · parallel"));
  expect(rendered).toMatchInlineSnapshot(
    `"草稿上限 plan · 恢复稿·interrupt-send · parallel Task task-A · 蚁 ant-A · 世代3（最近观察：原目标已变化或不可用，发送可能拒绝或暂停） · 文件0 · Ctrl+T切换发送方式 · Ctrl+F移除文件"`,
  );
  const composer = f.composer.current,
    pictures = f.images.images;
  f.originals.openModeMenu();
  await vi.waitFor(() => expect(f.originals.modeMenuOpen).toBe(true));
  f.originals.chooseMode("queue");
  await vi.waitFor(() => expect(f.originals.restored?.delivery.mode).toBe("queue"));
  expect(f.composer.current).toBe(composer);
  expect(f.composer.current.text).toBe("并行原稿");
  expect(f.images.images).toBe(pictures);
  expect(f.originals.restored?.body.intent).toBe("parallel");
  f.pair.client.activity.mockResolvedValue({
    sessionId: "session-S",
    queueVersion: 0,
    activity: {
      sessionId: "session-S",
      kind: "message",
      origin: "session",
      phase: "running",
      identity: target,
    },
    guidanceOpen: true,
  });
  f.originals.openModeMenu();
  await vi.waitFor(() => expect(f.originals.modeMenuOpen).toBe(true));
  f.originals.chooseMode("interrupt-send");
  await vi.waitFor(() => expect(f.originals.restored?.delivery.mode).toBe("interrupt-send"));
  expect(f.network).toHaveLength(0);
  f.submitCurrent();
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  expect(f.parallel).toHaveBeenCalledOnce();
  const sent = required(f.network[0]);
  expect(sent.body.intent).toBe("parallel");
  expect(sent.body.permissionCeiling).toBe("plan");
  expect(sent.body.images).toEqual(row.envelope.body.images);
  expect(sent.target.kind).toBe("submit");
  if (sent.target.kind !== "submit") throw new Error("expected submit");
  expect(sent.target.command.mode).toBe("interrupt-send");
  if (sent.target.command.mode !== "interrupt-send") throw new Error("expected original target");
  expect(sent.target.command.target).toEqual(target);
  expect(sent.target.command.operationId).not.toBe(row.envelope.operationId);
  expect(outbox.rows.has(row.envelope.operationId)).toBe(true);
});

it("DDD33 restores init and edit semantics under the original workspace and revision", async () => {
  const root = await realpath(process.cwd()),
    init = refused("confirm"),
    outbox = new RamOutbox();
  init.envelope.workspaceRoot = root;
  init.envelope.body = {
    text: "初始化项目",
    intent: "message",
    operation: { kind: "init" },
    permissionCeiling: "confirm",
  };
  outbox.rows.set(init.envelope.operationId, init);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${init.envelope.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.body.operation).toEqual({ kind: "init" }));
  expect(f.network).toHaveLength(0);
  f.setWorkspaceRoot(undefined);
  f.submitCurrent();
  await vi.waitFor(async () => expect(await f.frame()).toContain("原会话已变化"));
  expect(f.network).toHaveLength(0);
  expect(f.composer.current.text).toBe("初始化项目");

  const edit = refused("full"),
    editOutbox = new RamOutbox();
  const target = { sessionId: "session-S", taskId: "task-B", agentId: "ant-B", generation: 4 };
  const input: QueuedInputSnapshot = {
    sessionId: "session-S",
    inputId: randomUUID(),
    submissionId: randomUUID(),
    revision: 2,
    mode: "interrupt-send",
    target,
    source: "cli",
    delivery: "waitingForStop",
    taskOutcome: "none",
    physicalState: "none",
    adoption: "none",
    permissionCeiling: "plan",
    contentSha256: "a".repeat(64),
    contentBytes: 8,
    textBytes: 4,
    imageCount: 0,
    fileCount: 0,
    preview: "原文",
    createdAt: 1,
    updatedAt: 1,
  };
  edit.envelope.workspaceRoot = root;
  edit.envelope.inputId = input.inputId;
  edit.envelope.revision = input.revision + 1;
  edit.envelope.mode = input.mode;
  edit.envelope.target = target;
  edit.envelope.edit = { input, queueVersion: 7 };
  editOutbox.rows.set(edit.envelope.operationId, edit);
  const g = await mount(editOutbox, () => {}, "full");
  g.setWorkspaceRoot(root);
  g.command(`/queue restore ${edit.envelope.operationId}`);
  await vi.waitFor(() => expect(g.originals.restored?.edit?.input.inputId).toBe(input.inputId));
  expect(g.originals.restored?.body.permissionCeiling).toBe("plan");
  g.originals.openModeMenu();
  await vi.waitFor(async () => expect(await g.frame()).toContain("发送方式固定"));
  g.get.mockResolvedValue({
    view: "metadata",
    input: { ...input, target: { ...target, generation: 5 } },
    queueVersion: 8,
  });
  g.originals.rebase();
  await vi.waitFor(async () => expect(await g.frame()).toContain("模式或目标已变化"));
  expect(g.originals.restored?.edit?.queueVersion).toBe(7);
  g.submitCurrent();
  await vi.waitFor(() => expect(g.network).toHaveLength(1));
  const sent = required(g.network[0]);
  expect(sent.target.kind).toBe("edit");
  if (sent.target.kind !== "edit") throw new Error("expected edit");
  expect(sent.target.inputId).toBe(input.inputId);
  expect(sent.target.expectedRevision).toBe(2);
  expect(sent.target.expectedQueueVersion).toBe(7);
  expect(sent.body.permissionCeiling).toBe("plan");
});

it("DDD33 missing original root requires explicit ordinary copy even without attachments", async () => {
  const root = await realpath(process.cwd()),
    row = refused("plan"),
    outbox = new RamOutbox();
  row.envelope.sessionId = "another-session";
  row.envelope.body = { text: "旧并行稿", intent: "parallel", permissionCeiling: "plan" };
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("restore-here"));
  expect(f.originals.restored).toBeUndefined();
  f.command(`/queue restore-here ${row.envelope.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.body.intent).toBe("message"));
  expect(f.originals.restored?.delivery.mode).toBe("queue");
  expect(f.originals.restored?.body.permissionCeiling).toBe("plan");
  expect(outbox.rows.has(row.envelope.operationId)).toBe(true);
  expect(f.network).toHaveLength(0);
});

it("DDD33 memory parallel input without attachments requires explicit cross-workspace copy", async () => {
  const root = await realpath(process.cwd()),
    other = await realpath(dirname(dirname(root)));
  const outbox = new RamOutbox(),
    f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.pair.client.claim.mockRejectedValueOnce(new Error("controlled claim refusal"));
  const original = f.sendParallel("并行原稿");
  await vi.waitFor(() => expect(f.sender.durableInputs.list().at(-1)?.phase).toBe("refused"));
  f.setWorkspaceRoot(other);
  f.command(`/queue restore ${original.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("restore-here"));
  expect(f.originals.restored).toBeUndefined();
  expect(f.sender.durableInputs.original(original.operationId)?.intent).toBe("parallel");
  f.command(`/queue restore-here ${original.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.body.intent).toBe("message"));
  expect(f.originals.restored?.delivery.mode).toBe("queue");
  expect(outbox.rows.has(original.operationId)).toBe(true);
  expect(f.network).toHaveLength(0);

  const failedOutbox = new RamOutbox(),
    create = failedOutbox.create.bind(failedOutbox);
  failedOutbox.create = (envelope) => {
    if (envelope.body.intent === "parallel") throw new Error("RAM save failed");
    return create(envelope);
  };
  const failed = await mount(failedOutbox, () => {}, "confirm", false, true);
  failed.setWorkspaceRoot(root);
  const unsent = failed.sendParallel("内存并行稿");
  await vi.waitFor(() =>
    expect(failed.sender.durableInputs.list().at(-1)?.locallyUnsent).toBe(true),
  );
  failed.setWorkspaceRoot(other);
  failed.command(`/queue restore ${unsent.operationId}`);
  await vi.waitFor(async () =>
    expect(await failed.frame()).toContain("原工作区与当前会话未能共同确认"),
  );
  expect(failed.originals.restored).toBeUndefined();
  expect(failed.sender.durableInputs.original(unsent.operationId)?.intent).toBe("parallel");
  expect(failed.network).toHaveLength(0);
});

it("DDD33 restored memory draft cannot send after its workspace changes", async () => {
  const root = await realpath(process.cwd()),
    other = await realpath(dirname(dirname(root)));
  const outbox = new RamOutbox(),
    f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.pair.client.claim.mockRejectedValueOnce(new Error("controlled claim refusal"));
  const original = f.sendParallel("原项目并行稿");
  await vi.waitFor(() => expect(f.sender.durableInputs.list().at(-1)?.phase).toBe("refused"));
  f.command(`/queue restore ${original.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.body.intent).toBe("parallel"));
  f.setWorkspaceRoot(other);
  f.submitCurrent();
  await vi.waitFor(async () => expect(await f.frame()).toContain("原会话已变化"));
  expect(f.composer.current.text).toBe("原项目并行稿");
  expect(f.parallel).toHaveBeenCalledOnce();
  expect(f.network).toHaveLength(0);
});

it("DDD33 edit menu copies the current draft without losing text or attachments", async () => {
  const root = await realpath(process.cwd()),
    other = await realpath(dirname(dirname(root)));
  const outbox = new RamOutbox(),
    create = outbox.create.bind(outbox);
  outbox.create = (envelope) => {
    if (envelope.body.text === "需要恢复的编辑稿") throw new Error("RAM save failed");
    return create(envelope);
  };
  const f = await mount(outbox, () => {}, "full", true, false, true);
  f.setWorkspaceRoot(root);
  const input = await installEditingDraft(f, {
    operation: { kind: "init" },
    files: [{ path: "package.json" }],
  });
  f.submitCurrent();
  await vi.waitFor(() => expect(f.sender.durableInputs.list().at(-1)?.locallyUnsent).toBe(true));
  const old = required(f.sender.durableInputs.list().at(-1));
  await vi.waitFor(() => expect(f.originals.restored).toBeUndefined());
  f.command(`/queue restore ${old.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.edit?.input.inputId).toBe(input.inputId));
  const composer = f.composer.current;
  composer.insert(" 新增正文");
  f.images.update([...f.images.images, { mime: "image/png", dataB64: "AQID", label: "new" }]);
  const pictures = f.images.images;
  f.key("\x14");
  await vi.waitFor(() => expect(f.originals.modeMenuOpen).toBe(true));
  const label = (await f.frame()).split("\n").find((line) => line.includes("C复制普通新稿"));
  expect(label?.replaceAll(input.inputId, "<input>")).toMatchInlineSnapshot(
    `"草稿上限 plan · 编辑·queue · <input> r1 · message/init · 文件1 · C复制普通新稿 Esc取消 · Ctrl+F移除文件"`,
  );
  f.setWorkspaceRoot(other);
  f.key("c");
  await vi.waitFor(async () => expect(await f.frame()).toContain("原会话或工作区未确认"));
  expect(f.originals.restored?.edit?.input.inputId).toBe(input.inputId);
  expect(f.composer.current).toBe(composer);
  expect(f.images.images).toBe(pictures);
  f.setWorkspaceRoot(root);
  f.key("c");
  await vi.waitFor(() => expect(f.originals.restored?.copied).toBe(true));
  expect(await f.frame()).toContain("草稿上限 plan · 复制新稿");
  expect(f.originals.restored?.edit).toBeUndefined();
  expect(f.originals.restored?.operationId).toBeUndefined();
  expect(f.originals.restored?.body).toMatchObject({
    text: "需要恢复的编辑稿 新增正文",
    intent: "message",
    permissionCeiling: "plan",
    files: [{ path: "package.json" }],
  });
  expect(f.originals.restored?.body.operation).toBeUndefined();
  expect(f.originals.restored?.delivery.mode).toBe("queue");
  expect(f.composer.current).toBe(composer);
  expect(f.images.images).toBe(pictures);
  expect(f.network).toHaveLength(0);
  f.submitCurrent();
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  const sent = required(f.network[0]);
  expect(sent.body.images).toHaveLength(2);
  expect(sent.body.files).toEqual([{ path: "package.json" }]);
  expect(sent.body.operation).toBeUndefined();
  expect(sent.body.permissionCeiling).toBe("plan");
  expect(sent.target.kind).toBe("submit");
  if (sent.target.kind !== "submit") throw new Error("expected new submission");
  expect(sent.target.command.inputId).not.toBe(input.inputId);
  expect(sent.target.command.operationId).not.toBe(old.operationId);
  expect(outbox.rows.has(old.operationId)).toBe(false);

  const copied = await mount(new RamOutbox());
  copied.setWorkspaceRoot(root);
  await installEditingDraft(copied, { files: [{ path: "package.json" }] }, true);
  copied.setWorkspaceRoot(other);
  copied.submitCurrent();
  await vi.waitFor(async () => expect(await copied.frame()).toContain("原会话已变化"));
  expect(copied.network).toHaveLength(0);
  expect(copied.originals.restored?.body.files).toEqual([{ path: "package.json" }]);

  const unbound = await mount(new RamOutbox());
  await installEditingDraft(unbound, {}, true);
  await vi.waitFor(async () =>
    expect(await unbound.frame()).toContain("当前工作区未确认，草稿保留，暂不能发送"),
  );
  unbound.submitCurrent();
  expect(unbound.network).toHaveLength(0);
});

it("clears only the original temporary notice after a disk draft is explicitly rebound", async () => {
  const root = await realpath(process.cwd()),
    row = refused("plan"),
    outbox = new RamOutbox(),
    otherOperation = randomUUID();
  row.envelope.sessionId = "another-session";
  row.envelope.body.files = [{ path: "package.json" }];
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.inputNotice(row.envelope.operationId, "原操作临时提示");
  f.inputNotice(otherOperation, "其他操作临时提示");
  f.history("既有对话历史");
  await vi.waitFor(() =>
    expect(f.messages.some((item) => item.inputOperationId === otherOperation)).toBe(true),
  );
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("restore-here"));
  expect(f.messages.some((item) => item.inputOperationId === row.envelope.operationId)).toBe(true);
  expect(f.originals.restored).toBeUndefined();
  f.command(`/queue restore-here ${row.envelope.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.body.text).toBe("恢复正文"));
  expect(f.messages.some((item) => item.inputOperationId === row.envelope.operationId)).toBe(false);
  expect(f.messages.some((item) => item.inputOperationId === otherOperation)).toBe(true);
  expect(f.messages.some((item) => item.kind === "user" && item.text === "既有对话历史")).toBe(
    true,
  );
  expect(outbox.rows.has(row.envelope.operationId)).toBe(true);
  expect(f.network).toHaveLength(0);
  const frame = (await f.frame())
    .split("\n")
    .filter((line) => line === "其他操作临时提示" || line === "既有对话历史")
    .join("\n");
  expect(frame).toMatchInlineSnapshot(`
    "其他操作临时提示
    既有对话历史"
  `);
});

it("binds only the canonical cwd actually acknowledged by start/resume and invalidates it on reset", async () => {
  const root = await realpath(process.cwd());
  const pair = { client: { supported: true } };
  const connection = {};
  const temporaryHold = {};
  const client = {
    connected: true,
    connectionIdentity: connection,
    inputQueue: pair,
    instanceId: "daemon-1",
    sessionStart: vi.fn(async () => ({ sessionId: "session-S" })),
    sessionResumeSelection: vi.fn(
      async (
        _id: string,
        _cwd: string,
        _connection: object,
        _allowLegacy: boolean,
        selected: (result: {
          sessionId: string;
          restored: number;
          preview: [];
          selection: "cold";
        }) => void,
      ) => {
        const result = {
          sessionId: "session-S",
          restored: 1,
          preview: [] as [],
          selection: "cold" as const,
        };
        selected(result);
        return result;
      },
    ),
    sessionAttach: vi.fn(
      async (
        id: string,
        callback: (state: { sessionId: string; status: "idle"; mode: "confirm" }) => void,
      ) => {
        const state = { sessionId: id, status: "idle" as const, mode: "confirm" as const };
        callback(state);
        return state;
      },
    ),
    sessionExit: vi.fn(async () => {}),
  } as unknown as TuiDaemonClient;
  const binding: { current: WorkspaceBinding | undefined } = { current: undefined };
  const session: { current: string | undefined } = { current: undefined };
  const options: Parameters<typeof useDaemonSessions>[0] = {
    workspaceBindingRef: binding,
    clientRef: { current: client },
    sessionIdRef: session,
    sessionChangeRef: { current: undefined },
    recoveryRef: { current: undefined },
    busyRef: { current: false },
    requestInFlightRef: { current: false },
    onEventRef: { current: () => {} },
    updateState: (partial) => {
      if ("sessionId" in partial) session.current = partial.sessionId;
    },
    setBusy: () => {},
    discardDelta: () => {},
    resetSender: () => {},
    drainQueue: () => {},
    hasHeld: () => false,
    notifyHeld: () => {},
    getQueueHold: () => undefined,
    ensureQueueHold: () => temporaryHold,
    releaseQueueHold: (_client, _sessionId, hold) => hold === temporaryHold,
    pauseQueue: () => {},
  };
  let hook!: ReturnType<typeof useDaemonSessions>;
  function Probe() {
    hook = useDaemonSessions(options);
    return createElement(Text, null, "workspace binding");
  }
  const input = fakeStdin(),
    output = new StandardTarget(100, 10),
    errors = new StandardTarget(100, 10);
  const closed = [input, output, errors].map(
    (stream) => new Promise<void>((done) => stream.once("close", done)),
  );
  const app = render(createElement(Probe), {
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
    app.unmount();
    await exited;
    input.destroy();
    output.destroy();
    errors.destroy();
    await Promise.all(closed);
  });
  await vi.waitFor(() => expect(hook).toBeDefined());
  await hook.newSession();
  expect(client.sessionStart).toHaveBeenCalledWith(root);
  expect(binding.current?.root).toBe(root);
  expect(binding.current?.current()).toBe(true);
  expect(await hook.resumeSession("session-S")).toBe(true);
  expect(client.sessionResumeSelection).toHaveBeenCalledWith(
    "session-S",
    root,
    connection,
    false,
    expect.any(Function),
    expect.any(Function),
  );
  expect(binding.current?.current()).toBe(true);
  hook.resetSessions();
  expect(binding.current).toBeUndefined();
  await client.sessionAttach("session-S", () => {});
  expect(binding.current).toBeUndefined();
  const missing = join(root, "__codant_missing_workspace_for_test__");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(missing);
  try {
    await hook.newSession();
    expect(client.sessionStart).toHaveBeenLastCalledWith(missing);
    expect(binding.current).toBeUndefined();
  } finally {
    cwd.mockRestore();
  }
});

it("restores same-session file references under the confirmed root and records it on the next send", async () => {
  const root = await realpath(process.cwd()),
    row = refused("plan"),
    outbox = new RamOutbox();
  row.envelope.workspaceRoot = root;
  row.envelope.body = {
    text: "请读 @package.json",
    intent: "message",
    permissionCeiling: "plan",
    files: [{ path: "package.json" }],
    images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=" }],
  };
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox, () => {}, "full");
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(() =>
    expect(f.originals.restored?.body.files).toEqual([{ path: "package.json" }]),
  );
  expect(f.images.images).toHaveLength(1);
  expect(f.network).toHaveLength(0);
  f.submitCurrent();
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  const sent = required(f.network[0]),
    target = sent.target;
  const op = target.kind === "submit" ? target.command.operationId : target.operationId;
  expect(required(outbox.rows.get(op)).envelope.workspaceRoot).toBe(root);
  expect(sent.body.permissionCeiling).toBe("plan");
  expect(sent.body.files).toEqual([{ path: "package.json" }]);
});

it("previews the actual file target before explicitly rebinding a legacy draft", async () => {
  const root = await realpath(process.cwd()),
    row = refused("plan"),
    outbox = new RamOutbox();
  row.envelope.sessionId = "another-session";
  row.envelope.body = {
    text: "旧稿",
    intent: "parallel",
    permissionCeiling: "plan",
    files: [{ path: "package.json" }],
  };
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox, () => {}, "full");
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("restore-here"));
  const normalizedRoot = root.replaceAll("\\", "/");
  const frame = (await f.frame())
    .replaceAll("\\\\", "/")
    .replaceAll("\\", "/")
    .replaceAll(normalizedRoot, "<WORKSPACE>");
  const preview = frame
    .split("\n")
    .filter(
      (line) =>
        line.includes("原会话 another-session") ||
        line.includes("当前会话 session-S") ||
        line.includes('"package.json" →'),
    )
    .join("\n");
  expect(preview).toMatchInlineSnapshot(`
    "原会话 another-session · 原工作区 未知
    当前会话 session-S · 当前工作区 <WORKSPACE>
    "package.json" → "<WORKSPACE>/package.json""
  `);
  expect(f.network).toHaveLength(0);
  f.command(`/queue restore-here ${row.envelope.operationId}`);
  await vi.waitFor(() =>
    expect(f.originals.restored?.body.files).toEqual([{ path: "package.json" }]),
  );
  expect(f.originals.restored?.body.intent).toBe("message");
  expect(f.originals.restored?.body.permissionCeiling).toBe("plan");
  expect(f.network).toHaveLength(0);
  expect(outbox.rows.has(row.envelope.operationId)).toBe(true);
});

it("DDD33 repairs unavailable file references without losing the original or sending twice", async () => {
  const root = await realpath(process.cwd());
  const missing = `__codant_missing_${randomUUID()}.txt`;
  const original = refused("confirm").envelope;
  original.workspaceRoot = root;
  original.body = {
    text: `保留正文 @${missing}`,
    intent: "parallel",
    permissionCeiling: "confirm",
    files: [{ path: "package.json" }, { path: missing }, { path: "tsconfig.json" }],
    images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=" }],
  };
  const row: SqliteOutboxRecovery = {
    status: "unknown",
    recordedPhase: "saved",
    envelope: original,
  };
  const before = structuredClone(row),
    outbox = new RamOutbox();
  outbox.rows.set(original.operationId, row);
  const f = await mount(outbox, () => {}, "full", true, false, true);
  f.setWorkspaceRoot(root);
  f.command(`/queue copy-edit ${original.operationId}`);
  await vi.waitFor(async () =>
    expect(await f.frame()).toContain(`/queue restore-edit ${original.operationId}`),
  );
  expect(await f.frame()).toContain("未确认（不存在、不可访问或不在允许范围）");
  expect(await f.frame()).toContain("发送副本可能重复执行");
  const preview = (await f.frame())
    .replaceAll("\\\\", "/")
    .replaceAll("\\", "/")
    .replaceAll(root.replaceAll("\\", "/"), "<WORKSPACE>")
    .replaceAll(missing, "<missing>")
    .split("\n")
    .filter(
      (line) =>
        line.startsWith("原会话 ") ||
        line.startsWith("当前会话 ") ||
        line.includes('"package.json"（附件）') ||
        line.includes('"<missing>"（附件+正文@）') ||
        line.includes('"tsconfig.json"（附件）'),
    )
    .join("\n");
  expect(preview).toMatchInlineSnapshot(`
    "原会话 "session-S" · 原工作区 "<WORKSPACE>"
    当前会话 "session-S" · 当前工作区 "<WORKSPACE>"
    "package.json"（附件） → "<WORKSPACE>/package.json"
    "<missing>"（附件+正文@） → 未确认（不存在、不可访问或不在允许范围）
    "tsconfig.json"（附件） → "<WORKSPACE>/tsconfig.json""
  `);
  expect(f.originals.restored).toBeUndefined();
  f.command(`/queue restore-edit ${original.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.fileValidation).toBeDefined());
  expect(f.composer.current.text).toBe(original.body.text);
  expect(f.originals.restored?.body.files).toEqual(original.body.files);
  expect(f.images.images.map(({ mime, dataB64 }) => ({ mime, dataB64 }))).toEqual(
    original.body.images,
  );
  expect(f.originals.restored?.body.intent).toBe("message");
  expect(outbox.rows.get(original.operationId)).toEqual(before);

  f.originals.removeFile();
  await vi.waitFor(() => expect(f.originals.fileMenuOpen).toBe(true));
  const menu = (await f.frame())
    .split("\n")
    .filter(
      (line) =>
        line.includes("选择要从当前编辑稿移除") ||
        /^[123]\. /u.test(line) ||
        line.includes("原保稿不变；正文中的 @ 引用需自行编辑"),
    )
    .join("\n")
    .replaceAll(missing, "<missing>");
  expect(menu).toMatchInlineSnapshot(`
    "选择要从当前编辑稿移除的文件（按序号，Esc 取消）：
    1. "package.json"
    2. "<missing>"
    3. "tsconfig.json"
    原保稿不变；正文中的 @ 引用需自行编辑。"
  `);
  f.key("2");
  await vi.waitFor(() =>
    expect(f.originals.restored?.body.files).toEqual([
      { path: "package.json" },
      { path: "tsconfig.json" },
    ]),
  );
  f.submitCurrent();
  await vi.waitFor(async () => expect(await f.frame()).toContain("文件引用未确认，未发送"));
  expect(f.network).toHaveLength(0);
  expect(f.composer.current.text).toBe(original.body.text);
  expect(f.images.images).toHaveLength(1);
  f.editText("已修复正文 @package.json");
  f.submitCurrent();
  f.submitCurrent();
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  expect(required(f.network[0]).body.files).toEqual([
    { path: "package.json" },
    { path: "tsconfig.json" },
  ]);
  expect(required(f.network[0]).body.permissionCeiling).toBe("confirm");
  expect(outbox.rows.get(original.operationId)).toEqual(before);
});

it("DDD33 refuses an unavailable-reference copy when the preview workspace changes", async () => {
  const root = await realpath(process.cwd()),
    other = await realpath(dirname(root));
  const original = refused("plan").envelope;
  original.workspaceRoot = root;
  original.body.files = [{ path: `__codant_missing_${randomUUID()}.txt` }];
  const row: SqliteOutboxRecovery = {
    status: "unknown",
    recordedPhase: "saved",
    envelope: original,
  };
  const outbox = new RamOutbox();
  outbox.rows.set(original.operationId, row);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue copy-edit ${original.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("restore-edit"));
  f.setWorkspaceRoot(other);
  f.command(`/queue restore-edit ${original.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("原稿、文件目标或会话已变化"));
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);
  expect(outbox.rows.get(original.operationId)).toEqual(row);
});

it.each([
  { name: "unclosed", text: '未完成的引用 @"还没写完', error: "文件提及的JSON引号尚未闭合" },
  { name: "empty", text: '空文件引用 @""', error: "文件提及路径不能为空" },
])(
  "DDD33 keeps $name mentions editable and never overwrites a files-only recovered draft",
  async ({ text, error }) => {
    const root = await realpath(process.cwd());
    const original = refused("plan").envelope;
    original.workspaceRoot = root;
    original.body = {
      text,
      intent: "message",
      permissionCeiling: "plan",
      files: [{ path: "package.json" }],
    };
    const other = refused("plan").envelope;
    other.workspaceRoot = root;
    const row: SqliteOutboxRecovery = {
      status: "unknown",
      recordedPhase: "saved",
      envelope: original,
    };
    const outbox = new RamOutbox();
    outbox.rows.set(original.operationId, row);
    outbox.rows.set(other.operationId, {
      status: "unknown",
      recordedPhase: "saved",
      envelope: other,
    });
    const f = await mount(outbox);
    f.setWorkspaceRoot(root);
    f.command(`/queue copy-edit ${original.operationId}`);
    await vi.waitFor(async () => expect(await f.frame()).toContain("正文中的 @ 格式未完成"));
    f.command(`/queue restore-edit ${original.operationId}`);
    await vi.waitFor(() => expect(f.originals.restored?.fileValidation).toBeDefined());
    expect(f.composer.current.text).toBe(original.body.text);
    f.submitCurrent();
    await vi.waitFor(async () => expect(await f.frame()).toContain(error));
    expect(f.network).toHaveLength(0);
    const retained = f.originals.getRestored();
    f.editText("");
    f.command(`/queue copy-edit ${other.operationId}`);
    await vi.waitFor(async () => expect(await f.frame()).toContain("当前仍有恢复稿或文件引用"));
    expect(f.originals.getRestored()).toBe(retained);
    expect(f.originals.getRestored()?.body.files).toEqual([{ path: "package.json" }]);
    expect(outbox.rows.get(original.operationId)).toEqual(row);
    expect(f.network).toHaveLength(0);
  },
);

it("DDD33 keeps a newer repair preview when an older confirmation returns late", async () => {
  const root = await realpath(process.cwd()),
    outbox = new RamOutbox();
  const first = refused("plan").envelope,
    second = refused("plan").envelope;
  first.workspaceRoot = second.workspaceRoot = root;
  const firstRow: SqliteOutboxRecovery = {
    status: "unknown",
    recordedPhase: "saved",
    envelope: first,
  };
  const secondRow: SqliteOutboxRecovery = {
    status: "unknown",
    recordedPhase: "saved",
    envelope: second,
  };
  outbox.rows.set(first.operationId, firstRow);
  outbox.rows.set(second.operationId, secondRow);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue copy-edit ${first.operationId}`);
  await vi.waitFor(async () =>
    expect(await f.frame()).toContain(`/queue restore-edit ${first.operationId}`),
  );
  const read = outbox.read.bind(outbox),
    gate = deferred<SqliteOutboxRecovery | null>();
  let waiting = false;
  outbox.read = async (operationId) => {
    if (operationId === first.operationId && !waiting) {
      waiting = true;
      return gate.promise;
    }
    return read(operationId);
  };
  f.command(`/queue restore-edit ${first.operationId}`);
  await vi.waitFor(() => expect(waiting).toBe(true));
  f.command(`/queue copy-edit ${second.operationId}`);
  await vi.waitFor(async () =>
    expect(await f.frame()).toContain(`/queue restore-edit ${second.operationId}`),
  );
  gate.resolve(null);
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.command(`/queue restore-edit ${second.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.operationId).toBe(second.operationId));
  expect(outbox.rows.get(first.operationId)).toEqual(firstRow);
  expect(outbox.rows.get(second.operationId)).toEqual(secondRow);
  expect(f.network).toHaveLength(0);
});

it("DDD33 does not send a repair draft changed during asynchronous file validation", async () => {
  const root = await realpath(process.cwd()),
    outbox = new RamOutbox();
  const original = refused("plan").envelope;
  original.workspaceRoot = root;
  original.body = {
    text: "待检查 @package.json",
    permissionCeiling: "plan",
    files: [{ path: "package.json" }],
  };
  const row: SqliteOutboxRecovery = {
    status: "unknown",
    recordedPhase: "saved",
    envelope: original,
  };
  outbox.rows.set(original.operationId, row);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue copy-edit ${original.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("restore-edit"));
  f.command(`/queue restore-edit ${original.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.fileValidation).toBeDefined());
  const gate = deferred<undefined>(),
    actual = queueFiles.resolveRestoredReferences;
  const validation = vi
    .spyOn(queueFiles, "resolveRestoredReferences")
    .mockImplementation(async (...args) => {
      await gate.promise;
      return actual(...args);
    });
  try {
    f.submitCurrent();
    await vi.waitFor(() => expect(validation).toHaveBeenCalledTimes(1));
    f.editText("用户继续输入的新内容");
    f.images.update([{ mime: "image/png", dataB64: "iVBORw0KGgo=", label: "新图" }]);
    gate.resolve(undefined);
    await vi.waitFor(async () =>
      expect(await f.frame()).toContain("文件确认期间现场、正文或附件已变化"),
    );
    expect(f.network).toHaveLength(0);
    expect(f.composer.current.text).toBe("用户继续输入的新内容");
    expect(f.images.images).toHaveLength(1);
    expect(outbox.rows.get(original.operationId)).toEqual(row);
  } finally {
    gate.resolve(undefined);
    validation.mockRestore();
  }
});

it("DDD33 allows a same-scene unsent memory draft to repair a missing reference", async () => {
  const root = await realpath(process.cwd()),
    missing = `__codant_missing_${randomUUID()}.txt`;
  const outbox = new RamOutbox(),
    create = outbox.create.bind(outbox);
  outbox.create = (envelope) => {
    if (envelope.body.text === `内存保稿 @${missing}`) throw new Error("RAM save failed");
    return create(envelope);
  };
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  const first = f.send("先发送的原稿");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  f.images.update([{ mime: "image/png", dataB64: "iVBORw0KGgo=", label: "test" }]);
  f.command("/queue drafts");
  await vi.waitFor(async () => expect(await f.frame()).toContain("/queue restore"));
  const second = f.send(`内存保稿 @${missing}`);
  f.command(`/queue restore ${second.operationId}`);
  await vi.waitFor(async () =>
    expect(await f.frame()).toContain(`/queue edit-original ${second.operationId}`),
  );
  expect(f.sender.durableInputs.original(second.operationId)).toBeDefined();
  f.command(`/queue edit-original ${second.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.fileValidation).toBeDefined());
  expect(f.composer.current.text).toBe(`内存保稿 @${missing}`);
  expect(f.originals.restored?.body.files).toEqual([{ path: missing }]);
  expect(f.images.images).toHaveLength(1);
  f.submitCurrent();
  await vi.waitFor(async () => expect(await f.frame()).toContain("文件引用未确认，未发送"));
  expect(f.network).toHaveLength(1);
  required(f.network[0]).gate.resolve(receipt(required(outbox.rows.get(first.operationId))));
  await f.waitActions();
});

it("DDD33 keeps file validation when an unsent editing draft becomes an ordinary copy", async () => {
  const root = await realpath(process.cwd()),
    missing = `__codant_missing_${randomUUID()}.txt`;
  const outbox = new RamOutbox(),
    create = outbox.create.bind(outbox);
  outbox.create = (envelope) => {
    if (envelope.body.text === `编辑原稿 @${missing}`) throw new Error("RAM save failed");
    return create(envelope);
  };
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  await installEditingDraft(f, { text: `编辑原稿 @${missing}`, files: [{ path: missing }] });
  f.submitCurrent();
  await vi.waitFor(() =>
    expect(f.sender.durableInputs.list().some((item) => item.locallyUnsent)).toBe(true),
  );
  const original = required(f.sender.durableInputs.list().find((item) => item.locallyUnsent));
  f.command(`/queue edit-original ${original.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.fileValidation).toBeDefined());
  expect(f.originals.restored?.edit).toBeDefined();
  f.originals.openModeMenu();
  await vi.waitFor(() => expect(f.originals.modeMenuOpen).toBe(true));
  f.originals.copyEdit();
  await vi.waitFor(() => expect(f.originals.restored?.copied).toBe(true));
  expect(f.originals.restored?.fileValidation).toBeDefined();
  f.submitCurrent();
  await vi.waitFor(async () => expect(await f.frame()).toContain("文件引用未确认，未发送"));
  expect(f.network).toHaveLength(0);
  expect(f.composer.current.text).toBe(`编辑原稿 @${missing}`);
});

it("keeps a delayed image paste as text while the original file menu owns the draft", async () => {
  const root = await realpath(process.cwd());
  const f = await mount(new RamOutbox());
  f.setWorkspaceRoot(root);
  await installEditingDraft(f, { text: "原稿 ", files: [{ path: "package.json" }] });
  const original = f.originals;
  original.openModeMenu();
  expect(original.editorMenuOpen()).toBe(true);
  original.closeModeMenu();
  expect(original.editorMenuOpen()).toBe(false);

  const capture = Promise.withResolvers<Awaited<ReturnType<LocalImageInputs["readFile"]>>>();
  const readFile = vi.fn(() => capture.promise);
  const acquired = {
    name: "reference.png",
    sizeBytes: 68,
    image: {
      mime: "image/png" as const,
      dataB64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    },
  };
  const images = new ImageDraft(
    { readFile, drain: async () => [] } as unknown as LocalImageInputs,
    () => {},
    () => {},
  );
  const imagePath = join(root, acquired.name);
  try {
    pasteTaskText(imagePath, {
      workspace: root,
      editor: f.composer,
      revision: f.generation,
      images,
      allowsAttachment: () => !original.editorMenuOpen(),
      insert: (edit) => {
        edit();
        f.generation.current += 1;
      },
    });
    await Promise.resolve();
    expect(readFile).toHaveBeenCalledOnce();
    original.removeFile();
    expect(original.editorMenuOpen()).toBe(true);
    capture.resolve(acquired);
    await vi.waitFor(() => expect(images.capturing).toBe(false));
    expect(f.composer.current.text).toBe(`原稿 ${imagePath}`);
    expect(images.images).toEqual([]);
    original.chooseFile(0);
    await vi.waitFor(() => expect(f.originals.getRestored()?.body.files).toBeUndefined());
    expect(f.network).toHaveLength(0);
  } finally {
    capture.resolve(acquired);
    await images.drain();
  }
});

it("DDD33 preserves a newer edited repair draft when parallel saving arrives late", async () => {
  const root = await realpath(process.cwd()),
    missing = `__codant_missing_${randomUUID()}.txt`;
  const outbox = new RamOutbox(),
    create = outbox.create.bind(outbox);
  outbox.create = (envelope) => {
    if (envelope.body.text === `并行原稿 @${missing}`) throw new Error("RAM save failed");
    return create(envelope);
  };
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.images.update([{ mime: "image/png", dataB64: "iVBORw0KGgo=", label: "原图" }]);
  f.command("/queue drafts");
  await vi.waitFor(async () => expect(await f.frame()).toContain("/queue restore"));
  const original = f.sendParallel(`并行原稿 @${missing}`);
  f.command(`/queue edit-original ${original.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.fileValidation).toBeDefined());
  expect(f.originals.restored?.body.intent).toBe("parallel");
  f.originals.removeFile();
  await vi.waitFor(() => expect(f.originals.fileMenuOpen).toBe(true));
  f.originals.chooseFile(0);
  await vi.waitFor(() => expect(f.originals.restored?.body.files).toBeUndefined());
  f.editText("修复后的并行稿 @package.json");
  const owner = f.originals.getRestored(),
    gate = deferred<undefined>(),
    calls = f.parallel.mock.calls.length;
  f.delayParallel(gate.promise);
  f.submitCurrent();
  await vi.waitFor(() => expect(f.parallel.mock.calls.length).toBe(calls + 1));
  f.editText("用户继续编辑的新正文");
  f.images.update([
    ...f.images.images,
    { mime: "image/png", dataB64: "iVBORw0KGgo=", label: "新图" },
  ]);
  gate.resolve(undefined);
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  expect(f.composer.current.text).toBe("用户继续编辑的新正文");
  expect(f.originals.getRestored()).toBe(owner);
  expect(f.originals.getRestored()?.body.permissionCeiling).toBe("confirm");
  expect(f.images.images).toHaveLength(2);
});

it("does not use a stale file preview after the confirmed workspace changes", async () => {
  const root = await realpath(process.cwd()),
    otherRoot = await realpath(dirname(dirname(root)));
  const row = refused("plan"),
    outbox = new RamOutbox();
  row.envelope.body.files = [{ path: "package.json" }];
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("restore-here"));
  f.setWorkspaceRoot(otherRoot);
  f.command(`/queue restore-here ${row.envelope.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("原稿、文件目标或会话已变化"));
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);
  expect(outbox.rows.has(row.envelope.operationId)).toBe(true);
});

it("requires an explicit file preview when an in-memory refused draft's workspace changes", async () => {
  const root = await realpath(process.cwd()),
    otherRoot = await realpath(dirname(dirname(root)));
  const outbox = new RamOutbox(),
    f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.pair.client.claim.mockRejectedValueOnce(new Error("controlled claim refusal"));
  const first = f.send("读取 @package.json");
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("refused"));
  f.setWorkspaceRoot(otherRoot);
  f.command(`/queue restore ${first.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("restore-here"));
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);
});

it.each(["unknown", "changed", "same"] as const)(
  "preserves a locally unsent file draft when its original workspace is %s",
  async (binding) => {
    const root = await realpath(process.cwd()),
      otherRoot = await realpath(dirname(dirname(root)));
    const outbox = new RamOutbox(),
      create = outbox.create.bind(outbox);
    outbox.create = (envelope) => {
      if (envelope.body.text === "恢复 @package.json") throw new Error("RAM save failed");
      return create(envelope);
    };
    const f = await mount(outbox, () => {}, "confirm", false, binding !== "same");
    f.setWorkspaceRoot(binding === "unknown" ? undefined : root);
    const first = f.send("先发送的原稿");
    await vi.waitFor(() => expect(f.network).toHaveLength(1));
    f.images.update([{ mime: "image/png", dataB64: "iVBORw0KGgo=", label: "test" }]);
    f.command("/queue drafts");
    await vi.waitFor(async () => expect(await f.frame()).toContain("/queue restore"));
    const second = f.send("恢复 @package.json");
    const original = f.sender.durableInputs.original(second.operationId);
    expect(original?.files).toEqual([{ path: "package.json" }]);
    expect(original?.images).toHaveLength(1);
    f.setWorkspaceRoot(binding === "changed" ? otherRoot : root);
    f.command(`/queue restore ${second.operationId}`);
    if (binding === "same") {
      await vi.waitFor(() =>
        expect(f.originals.restored?.body.files).toEqual([{ path: "package.json" }]),
      );
      expect(f.images.images).toHaveLength(1);
    } else {
      await vi.waitFor(async () =>
        expect(await f.frame()).toContain("原工作区与当前会话未能共同确认"),
      );
      expect(f.sender.durableInputs.original(second.operationId)).toEqual(original);
      expect(f.originals.restored).toBeUndefined();
      expect(outbox.rows.has(second.operationId)).toBe(false);
    }
    required(f.network[0]).gate.resolve(receipt(required(outbox.rows.get(first.operationId))));
    await f.waitActions();
    expect(f.network).toHaveLength(1);
  },
);

it("restores a workspace-contained absolute reference without changing its spelling", async () => {
  const root = await realpath(process.cwd()),
    row = refused("plan"),
    outbox = new RamOutbox();
  const absolute = join(root, "package.json");
  row.envelope.workspaceRoot = root;
  row.envelope.body.files = [{ path: absolute }];
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.body.files).toEqual([{ path: absolute }]));
  expect(f.network).toHaveLength(0);
});

it("rejects an absolute reference outside the original workspace", async () => {
  const root = await realpath(process.cwd()),
    row = refused("plan"),
    outbox = new RamOutbox();
  row.envelope.workspaceRoot = root;
  row.envelope.body.files = [{ path: join(dirname(dirname(root)), "package.json") }];
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("请重新选择或编辑原稿"));
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);
});

it.each(["mention", "absolute"] as const)(
  "keeps unsafe %s file references without silently remapping them",
  async (kind) => {
    const root = await realpath(process.cwd()),
      row = refused("plan"),
      outbox = new RamOutbox();
    row.envelope.workspaceRoot = kind === "absolute" ? undefined : root;
    row.envelope.body =
      kind === "mention"
        ? {
            text: "请读 @../package.json",
            intent: "message",
            permissionCeiling: "plan",
            files: [{ path: "package.json" }],
          }
        : {
            text: "文件",
            intent: "message",
            permissionCeiling: "plan",
            files: [{ path: join(root, "package.json") }],
          };
    outbox.rows.set(row.envelope.operationId, row);
    const f = await mount(outbox);
    f.setWorkspaceRoot(root);
    f.command(`/queue restore ${row.envelope.operationId}`);
    await vi.waitFor(async () => expect(await f.frame()).toContain("请重新选择或编辑原稿"));
    expect(f.originals.restored).toBeUndefined();
    expect(f.network).toHaveLength(0);
  },
);

it("does not restore file references without a confirmed current root or an explicit refusal", async () => {
  const root = await realpath(process.cwd()),
    row = refused("plan"),
    outbox = new RamOutbox();
  row.envelope.workspaceRoot = root;
  row.envelope.body.files = [{ path: "package.json" }];
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox);
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(async () =>
    expect(await f.frame()).toContain("当前工作区尚未通过会话启动或恢复确认"),
  );
  f.setWorkspaceRoot(root);
  outbox.rows.set(row.envelope.operationId, {
    ...row,
    status: "unknown",
    recordedPhase: "attempted",
  });
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("原稿未明确拒绝"));
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);
});

it.each([
  ["plan", "full", "full", "plan", "plan"],
  ["full", "plan", "plan", "full", "plan"],
] as const)(
  "restores ceiling %s under current %s and sends the original ceiling",
  async (originalCeiling, currentMode, grant, expectedBody, expectedReceipt) => {
    const root = await realpath(process.cwd()),
      row = refused(originalCeiling),
      outbox = new RamOutbox();
    row.envelope.workspaceRoot = root;
    outbox.rows.set(row.envelope.operationId, row);
    const f = await mount(outbox, () => {}, currentMode);
    f.setWorkspaceRoot(root);
    f.pair.client.claim.mockResolvedValue({ permissionCeiling: grant });
    f.command(`/queue restore ${row.envelope.operationId}`);
    await vi.waitFor(() =>
      expect(f.originals.restored?.body.permissionCeiling).toBe(originalCeiling),
    );
    expect(f.network).toHaveLength(0);
    f.submitCurrent();
    await vi.waitFor(() => expect(f.network).toHaveLength(1));
    expect(f.pair.client.claim).toHaveBeenCalledWith({
      sessionId: "session-S",
      permissionCeiling: currentMode,
    });
    expect(required(f.network[0]).body.permissionCeiling).toBe(expectedBody);
    const target = required(f.network[0]).target;
    const saved = required(
      outbox.rows.get(target.kind === "submit" ? target.command.operationId : target.operationId),
    );
    required(f.network[0]).gate.resolve(receipt(saved, expectedReceipt));
    await vi.waitFor(() => expect(f.sender.durableInputs.list().at(-1)?.phase).toBe("accepted"));
  },
);

it("copies an unknown attempted edit only after warning and explicit confirmation", async () => {
  const root = await realpath(process.cwd()),
    original = refused("full").envelope,
    outbox = new RamOutbox();
  const target = {
    sessionId: original.sessionId,
    taskId: "old-task",
    agentId: "old-ant",
    generation: 3,
  };
  const input: QueuedInputSnapshot = {
    sessionId: original.sessionId,
    inputId: original.inputId,
    submissionId: randomUUID(),
    revision: 1,
    mode: "interrupt-send",
    target,
    source: "cli",
    delivery: "waitingForStop",
    taskOutcome: "none",
    physicalState: "none",
    adoption: "none",
    permissionCeiling: "confirm",
    contentSha256: "a".repeat(64),
    contentBytes: 12,
    textBytes: 6,
    imageCount: 0,
    fileCount: 0,
    preview: "原输入",
    createdAt: 1,
    updatedAt: 1,
  };
  original.workspaceRoot = root;
  original.revision = 2;
  original.mode = "interrupt-send";
  original.target = target;
  original.edit = { input, queueVersion: 7 };
  original.body = {
    text: "未知原稿 @package.json",
    intent: "message",
    operation: { kind: "init" },
    permissionCeiling: "full",
    files: [{ path: "package.json" }],
    images: [{ mime: "image/png", dataB64: "iVBORw0KGgo=" }],
  };
  const attemptTarget = {
    kind: "edit" as const,
    sessionId: original.sessionId,
    inputId: original.inputId,
    operationId: original.operationId,
    submissionId: original.submissionId,
    expectedRevision: input.revision,
    expectedQueueVersion: 7,
  };
  const row: SqliteOutboxRecovery = {
    status: "unknown",
    recordedPhase: "attempted",
    envelope: original,
    attempt: attemptFor(original, attemptTarget, { ...original.body, permissionCeiling: "plan" }),
  };
  outbox.rows.set(original.operationId, row);
  const before = structuredClone(row),
    f = await mount(outbox, () => {}, "full", true);
  f.setWorkspaceRoot(root);
  const recover = vi.fn(),
    closeUpload = vi.fn();
  Object.assign(f.pair.client, { recoverUpload: recover, uploadClose: closeUpload });
  f.inputNotice(original.operationId, "原操作仍未知");
  f.command(`/queue restore-here ${original.operationId}`);
  await vi.waitFor(async () =>
    expect(await f.frame()).toContain(`/queue copy ${original.operationId}`),
  );
  expect(f.originals.restored).toBeUndefined();
  f.command(`/queue copy ${original.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("发送副本可能重复执行"));
  expect(await f.frame()).toContain(`/queue check ${original.operationId}`);
  expect(await f.frame()).toContain("查无回执不等于未执行");
  expect(
    (await f.frame())
      .split("\n")
      .find((line) => line.includes("请先使用 /queue check"))
      ?.replace(original.operationId, "<operation>"),
  ).toMatchInlineSnapshot(
    `"⚠ 原任务状态未知，可能已经执行或修改文件；发送副本可能重复执行。请先使用 /queue check <operation>"`,
  );
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);
  f.command(`/queue restore-here ${original.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.copied).toBe(true));
  const frame = await f.frame();
  expect(frame).toContain("原任务可能已经执行或修改文件");
  expect(frame).toContain("发送副本可能重复执行");
  expect(frame).toContain("原操作仍未知");
  expect(frame).toContain("草稿上限 plan · 复制新稿");
  if (process.env.CODANT_DDD33_CAPTURE_UNKNOWN === "1")
    process.stdout.write(`DDD33_UNKNOWN_FRAME_BEGIN\n${frame}\nDDD33_UNKNOWN_FRAME_END\n`);
  expect(f.composer.current.text).toBe(original.body.text);
  expect(f.originals.restored?.body).toEqual({
    text: original.body.text,
    intent: "message",
    permissionCeiling: "plan",
    files: original.body.files,
    images: original.body.images,
  });
  expect(f.originals.restored?.edit).toBeUndefined();
  expect(f.originals.restored?.delivery.mode).toBe("queue");
  expect(f.network).toHaveLength(0);
  expect(outbox.rows.get(original.operationId)).toEqual(before);
  expect(recover).not.toHaveBeenCalled();
  expect(closeUpload).not.toHaveBeenCalled();
  expect(outbox.events).not.toContain(`confirm:${original.operationId}`);

  f.submitCurrent();
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  const submitted = required(f.network[0]);
  expect(submitted.target.kind).toBe("submit");
  if (submitted.target.kind !== "submit") throw new Error("expected a new ordinary submission");
  expect(submitted.target.command.operationId).not.toBe(original.operationId);
  expect(submitted.target.command.inputId).not.toBe(original.inputId);
  expect(submitted.target.command.submissionId).not.toBe(original.submissionId);
  expect(submitted.target.command.mode).toBe("queue");
  expect(submitted.body.permissionCeiling).toBe("plan");
  expect(submitted.body.operation).toBeUndefined();
  expect(outbox.rows.get(original.operationId)).toEqual(before);
});

it.each([
  ["a legacy refused upload", "not_sent"],
  ["a legacy rejected upload", "rejected"],
] as const)(
  "copies %s after daemon restart without restoring its attempt",
  async (_label, refusal) => {
    const ascii = refusal === "rejected";
    const root = await realpath(process.cwd()),
      row = refused("full"),
      original = row.envelope,
      outbox = new RamOutbox();
    row.refusal = refusal;
    original.workspaceRoot = root;
    original.body.files = [{ path: "package.json" }];
    if (refusal === "rejected") {
      original.mode = "interrupt-send";
      original.target = {
        sessionId: original.sessionId,
        taskId: "original-foreground-task",
        agentId: "original-worker",
        generation: 3,
      };
    }
    row.attempt = attemptFor(
      original,
      {
        kind: "submit",
        command: {
          sessionId: original.sessionId,
          inputId: original.inputId,
          operationId: original.operationId,
          submissionId: original.submissionId,
          expectedQueueVersion: 0,
          revision: 1,
          mode: original.mode,
          ...(original.target === undefined ? {} : { target: original.target }),
        },
      },
      { ...original.body, permissionCeiling: "plan" },
    );
    outbox.rows.set(original.operationId, row);
    const before = structuredClone(row),
      f = await mount(outbox, () => {}, "full", true, false, false, { ascii });
    f.setWorkspaceRoot(root);
    expect(f.client.instanceId).not.toBe(original.instanceId);
    const recoverUpload = vi.fn();
    Object.assign(f.pair.client, { recoverUpload });
    const originalMismatch = ascii
      ? "The original upload belongs to a different"
      : "原上传不属于当前";
    const copyWarning = ascii ? "Sending the copy may run it twice" : "发送副本可能重复执行";

    f.command(`/queue restore ${original.operationId}`);
    await vi.waitFor(async () => expect(await f.frame()).toContain(originalMismatch));
    f.command(`/queue restore-here ${original.operationId}`);
    await vi.waitFor(async () =>
      expect(await f.frame()).toContain(`/queue copy ${original.operationId}`),
    );
    expect(f.originals.restored).toBeUndefined();

    f.setWorkspaceRoot(dirname(root));
    f.command(`/queue copy ${original.operationId}`);
    await vi.waitFor(async () => expect(await f.frame()).toContain(originalMismatch));
    expect(f.originals.restored).toBeUndefined();

    f.setWorkspaceRoot(root);
    f.command(`/queue copy ${original.operationId}`);
    await vi.waitFor(async () => expect(await f.frame()).toContain(copyWarning));
    const preview = await f.frame();
    expect(preview).toContain(`/queue restore-here ${original.operationId}`);
    if (ascii) expect(preview).toContain("Original session session-S | Original workspace");
    expect(f.originals.restored).toBeUndefined();
    f.command(`/queue restore-here ${original.operationId}`);
    await vi.waitFor(() => expect(f.originals.restored?.copied).toBe(true));
    expect(f.originals.restored?.body).toEqual({ ...original.body, permissionCeiling: "plan" });
    const frame = await f.frame();
    expect(frame).toContain(copyWarning);
    expect(frame).toContain(ascii ? "Copied as a new draft. It has not been sent." : "尚未发送");
    expect(frame).toContain(ascii ? "Draft limit plan | Copied draft" : "草稿上限 plan · 复制新稿");
    const delivery = required(f.originals.restored?.delivery);
    expect(delivery.mode).toBe("queue");
    expect(delivery).not.toHaveProperty("target");
    expect(outbox.rows.get(original.operationId)).toEqual(before);
    expect(f.pair.client.claim).not.toHaveBeenCalled();
    expect(recoverUpload).not.toHaveBeenCalled();
    expect(f.network).toHaveLength(0);
    process.stdout.write(`DDD33_LEGACY_COPY_BEGIN\n${frame}\nDDD33_LEGACY_COPY_END\n`);
  },
);

it("copies an unknown saved parallel draft without an attempt only after confirmation", async () => {
  const root = await realpath(process.cwd()),
    original = refused("confirm").envelope,
    outbox = new RamOutbox();
  original.workspaceRoot = root;
  original.body = { text: "未知并行草稿", intent: "parallel", permissionCeiling: "confirm" };
  const row: SqliteOutboxRecovery = {
    status: "unknown",
    recordedPhase: "saved",
    envelope: original,
  };
  outbox.rows.set(original.operationId, row);
  const before = structuredClone(row),
    f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue copy ${original.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("发送副本可能重复执行"));
  f.command(`/queue restore-here ${original.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.copied).toBe(true));
  expect(f.originals.restored?.body.intent).toBe("message");
  expect(f.originals.restored?.body.permissionCeiling).toBe("confirm");
  expect(f.originals.restored?.delivery.mode).toBe("queue");
  expect(outbox.rows.get(original.operationId)).toEqual(before);
  expect(f.network).toHaveLength(0);
});

it("does not copy an unknown original whose sender is still saved or transmitting", async () => {
  const root = await realpath(process.cwd()),
    outbox = new RamOutbox(),
    f = await mount(outbox);
  f.setWorkspaceRoot(root);
  const first = f.send("仍在发送的原稿");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  const second = f.send("已经保存但尚未发送的原稿");
  await vi.waitFor(() =>
    expect(
      f.sender.durableInputs.list().find((item) => item.operationId === second.operationId)?.phase,
    ).toBe("saved"),
  );
  for (const draft of [first, second]) {
    f.command(`/queue copy ${draft.operationId}`);
    await vi.waitFor(async () => expect(await f.frame()).toContain("原客户端仍在保存、发送或收束"));
    expect(f.sender.durableInputs.original(draft.operationId)).toBeDefined();
  }
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(1);
  required(f.network[0]).gate.resolve(receipt(required(outbox.rows.get(first.operationId))));
  await vi.waitFor(() => expect(f.network).toHaveLength(2));
  required(f.network[1]).gate.resolve(receipt(required(outbox.rows.get(second.operationId))));
  await f.waitActions();
});

it("rechecks the unknown original after preview and keeps a newer composer intact", async () => {
  const root = await realpath(process.cwd()),
    original = refused("plan").envelope,
    outbox = new RamOutbox();
  original.workspaceRoot = root;
  const row: SqliteOutboxRecovery = {
    status: "unknown",
    recordedPhase: "saved",
    envelope: original,
  };
  outbox.rows.set(original.operationId, row);
  const f = await mount(outbox);
  f.setWorkspaceRoot(root);
  f.command(`/queue copy ${original.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("发送副本可能重复执行"));
  const read = outbox.read.bind(outbox),
    gate = deferred<SqliteOutboxRecovery | null>();
  let reads = 0;
  outbox.read = async (id) => {
    reads++;
    return reads === 2 ? gate.promise : read(id);
  };
  f.command(`/queue restore-here ${original.operationId}`);
  await vi.waitFor(() => expect(reads).toBe(2));
  f.composer.current.insert("用户正在输入的新草稿");
  gate.resolve(await read(original.operationId));
  await vi.waitFor(async () => expect(await f.frame()).toContain("原稿、文件目标或现场已变化"));
  expect(f.composer.current.text).toBe("用户正在输入的新草稿");
  expect(f.originals.restored).toBeUndefined();
  expect(outbox.rows.get(original.operationId)).toEqual(row);
  expect(f.network).toHaveLength(0);
});

it("keeps a recorded attempt without upload-close proof and does not transfer another session's draft", async () => {
  const root = await realpath(process.cwd()),
    row = refused("full"),
    e = row.envelope,
    outbox = new RamOutbox();
  row.attempt = attemptFor(
    e,
    {
      kind: "submit",
      command: {
        sessionId: e.sessionId,
        inputId: e.inputId,
        operationId: e.operationId,
        submissionId: e.submissionId,
        expectedQueueVersion: 0,
        revision: 1,
        mode: "queue",
      },
    },
    { ...e.body, permissionCeiling: "plan" },
  );
  outbox.rows.set(e.operationId, row);
  const f = await mount(outbox, () => {}, "full");
  f.command(`/queue restore ${e.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("上传关闭证据不可用"));
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);

  const other = refused("plan");
  other.envelope.sessionId = "another-session";
  other.envelope.workspaceRoot = root;
  f.setWorkspaceRoot(root);
  outbox.rows.set(other.envelope.operationId, other);
  f.command(`/queue restore ${other.envelope.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("restore-here"));
  expect(f.originals.restored).toBeUndefined();
  expect(f.network).toHaveLength(0);
  expect(outbox.rows.has(other.envelope.operationId)).toBe(true);
});

it("refuses to send a restored capped draft through the legacy path", async () => {
  const root = await realpath(process.cwd()),
    row = refused("plan"),
    outbox = new RamOutbox();
  row.envelope.workspaceRoot = root;
  outbox.rows.set(row.envelope.operationId, row);
  const f = await mount(outbox, () => {}, "full");
  f.setWorkspaceRoot(root);
  f.command(`/queue restore ${row.envelope.operationId}`);
  await vi.waitFor(() => expect(f.originals.restored?.body.permissionCeiling).toBe("plan"));
  f.pair.client.supported = false;
  f.submitCurrent();
  await vi.waitFor(async () => expect(await f.frame()).toContain("共享队列"));
  expect(f.network).toHaveLength(0);
  expect(f.composer.current.text).toBe("恢复正文");
  expect(outbox.rows.has(row.envelope.operationId)).toBe(true);
});

it("labels a copied draft without a recorded ceiling honestly", async () => {
  const f = await mount(new RamOutbox(), () => {}, "full", true);
  f.setWorkspaceRoot(await realpath(process.cwd()));
  f.originals.edit({ text: "无原权限上限记录", intent: "message" }, undefined, {
    pair: f.pair,
    sessionId: "session-S",
    instanceId: f.client.instanceId,
    current: true,
  } as unknown as Parameters<typeof f.originals.edit>[2]);
  await vi.waitFor(() => expect(f.originals.restored?.copied).toBe(true));
  expect(await f.frame()).toContain("草稿上限 未记录 · 复制新稿");
  expect(await f.frame()).toContain("实际权限仍受当前会话和授权约束");
  expect(f.network).toHaveLength(0);
});

it.each([true, false])(
  "uses the tighter snapshot ceiling when copying/editing (%s)",
  async (copy) => {
    const f = await mount(new RamOutbox(), () => {}, "full", true);
    f.setWorkspaceRoot(await realpath(process.cwd()));
    f.pair.client.claim.mockResolvedValue({ permissionCeiling: "full" });
    const input: QueuedInputSnapshot = {
      sessionId: "session-S",
      inputId: randomUUID(),
      submissionId: randomUUID(),
      revision: 1,
      mode: "queue",
      source: "cli",
      delivery: copy ? "withdrawn" : "queued",
      taskOutcome: "none",
      physicalState: "none",
      adoption: "none",
      permissionCeiling: "plan",
      contentSha256: "a".repeat(64),
      contentBytes: 100,
      textBytes: 6,
      imageCount: 0,
      fileCount: 0,
      preview: "原文",
      createdAt: 1,
      updatedAt: 1,
    };
    f.pair.body.read.mockResolvedValue({
      text: "原文",
      intent: "message",
      permissionCeiling: "full",
    });
    const observer = {
      pair: f.pair,
      sessionId: "session-S",
      instanceId: f.client.instanceId,
      current: true,
    };
    const state = {
      phase: "ready",
      sessionId: "session-S",
      page: { queueVersion: 1, data: [input] },
    };
    const panel = new QueuePanel(
      () => {},
      () => {},
    );
    panel.bindEditor(f.originals.edit);
    panel.open({
      state: { permissionMode: "full" },
      inputQueue: { state, capture: () => observer },
    } as unknown as DaemonHook);
    await (copy ? panel.copy() : panel.edit());
    await vi.waitFor(() => expect(f.originals.restored?.body.permissionCeiling).toBe("plan"));
    const restored = required(f.originals.restored);
    expect(await f.frame()).toContain("草稿上限 plan");
    expect(await f.frame()).toContain("实际权限仍受当前会话和授权约束");
    if (!copy)
      expect(
        restoredCeilingHint({ ...restored, body: { ...restored.body, permissionCeiling: "full" } }),
      ).toBe("草稿上限 plan");
    f.submitCurrent();
    await vi.waitFor(() => expect(f.network).toHaveLength(1));
    expect(required(f.network[0]).body.permissionCeiling).toBe("plan");
  },
);

it("consumes only the submitted queue command while async work leaves later typing intact", async () => {
  const row = refused("plan"),
    outbox = new RamOutbox(),
    gate = deferred<undefined>();
  outbox.rows.set(row.envelope.operationId, row);
  const read = outbox.read.bind(outbox);
  outbox.read = async (id) => {
    await gate.promise;
    return read(id);
  };
  const f = await mount(outbox, () => gate.resolve(undefined));
  f.command(`/queue show ${row.envelope.operationId}`);
  expect(f.composer.current.text).toBe("");
  f.composer.current.insert("新的输入");
  gate.resolve(undefined);
  await vi.waitFor(async () => expect(await f.frame()).toContain("恢复正文"));
  expect(f.composer.current.text).toBe("新的输入");
  f.command("/queue drafts");
  await vi.waitFor(async () => expect(await f.frame()).toContain("/queue restore"));
  f.command(`/queue check ${row.envelope.operationId}`);
  expect(f.composer.current.text).toBe("");
  f.command(`/queue discard-refused ${row.envelope.operationId}`);
  expect(f.composer.current.text).toBe("");
  await vi.waitFor(() => expect(outbox.rows.has(row.envelope.operationId)).toBe(false));
});

it("keeps the full in-memory original when the image editor has closed during recovery", async () => {
  const outbox = new RamOutbox(),
    f = await mount(outbox);
  f.images.update([{ mime: "image/png", dataB64: "iVBORw0KGgo=", label: "test" }]);
  f.command("/queue drafts");
  await vi.waitFor(async () => expect(await f.frame()).toContain("/queue restore"));
  const saved = f.send("图片原稿");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  required(f.network[0]).gate.reject(
    new SessionQueueClientError(
      "not_sent",
      {
        sessionId: saved.sessionId,
        inputId: saved.inputId,
        operationId: saved.operationId,
      },
      new Error("controlled rejection"),
    ),
  );
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("refused"));
  const original = f.sender.durableInputs.original(saved.operationId);
  expect(original?.images).toHaveLength(1);
  await f.images.drain();
  f.command(`/queue restore ${saved.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("图片输入正在关闭"));
  expect(f.composer.current.isEmpty).toBe(true);
  expect(f.originals.restored).toBeUndefined();
  expect(f.sender.durableInputs.original(saved.operationId)).toEqual(original);
  expect(outbox.rows.has(saved.operationId)).toBe(true);
  expect(f.network).toHaveLength(1);
});

it("saves independent drafts before the previous network result and awaits the exact attempted record before upload", async () => {
  const outbox = new RamOutbox(),
    a = deferred<undefined>(),
    b = deferred<undefined>(),
    attempted = deferred<undefined>();
  const original = outbox.create.bind(outbox);
  let count = 0;
  outbox.create = (envelope) => {
    const draft = original(envelope),
      gate = count++ === 0 ? a : b;
    return {
      ...draft,
      ready: gate.promise.then(() => draft.ready),
      attempted: async (target, body) => {
        await draft.attempted(target, body);
        await attempted.promise;
      },
    };
  };
  const f = await mount(outbox, () => {
    a.resolve(undefined);
    b.resolve(undefined);
    attempted.resolve(undefined);
  });
  const first = f.send("first original"),
    second = f.send("second original");
  expect(f.composer.current.text).toBe("");
  expect(f.newDraft).toHaveBeenCalledTimes(2);
  expect(outbox.events.filter((event) => event.startsWith("save:"))).toHaveLength(2);
  expect(await f.frame()).toContain("正在保存到本地");
  expect(f.network).toHaveLength(0);
  expect(f.sender.hasVolatileInputs()).toBe(true);
  a.resolve(undefined);
  b.resolve(undefined);
  await vi.waitFor(() =>
    expect(f.sender.durableInputs.list().every((draft) => draft.localSaved)).toBe(true),
  );
  expect(f.network).toHaveLength(0);
  expect(f.sender.hasVolatileInputs()).toBe(false);
  expect(await f.frame()).toContain("原稿已保存到本地");
  expect(f.newDraft).toHaveBeenCalledTimes(2);
  attempted.resolve(undefined);
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  expect(required(outbox.rows.get(first.operationId)).attempt?.permissionCeiling).toBe("confirm");
  required(f.network[0]).gate.resolve(receipt(required(outbox.rows.get(first.operationId))));
  await vi.waitFor(() => expect(f.network).toHaveLength(2));
  required(f.network[1]).gate.reject(new Error("RAM response lost"));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[1]?.phase).toBe("unconfirmed"));
  expect(outbox.rows.has(first.operationId)).toBe(false);
  expect(f.sender.durableInputs.original(first.operationId)).toBeUndefined();
  expect(f.sender.durableInputs.original(second.operationId)?.text).toBe("second original");
  expect(outbox.rows.has(second.operationId)).toBe(true);
  expect(f.network).toHaveLength(2);
});

it("shows a synchronous local save failure immediately while an older upload is waiting", async () => {
  const outbox = new RamOutbox(),
    create = outbox.create.bind(outbox);
  outbox.create = (envelope) => {
    if (envelope.body.text === "unsaved original") throw new Error("RAM private store unavailable");
    return create(envelope);
  };
  const f = await mount(outbox);
  const first = f.send("older original");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  const second = f.send("unsaved original");
  expect(f.sender.durableInputs.list()[1]?.phase).toBe("unconfirmed");
  expect(f.sender.hasVolatileInputs()).toBe(true);
  f.originals.command("/queue show " + second.operationId);
  await vi.waitFor(async () => expect(await f.frame()).toContain("unsaved original"));
  expect(await f.frame()).toContain("客户端持有完整原稿");
  required(f.network[0]).gate.resolve(receipt(required(outbox.rows.get(first.operationId))));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[1]?.reason).toContain("客户端内存"));
  expect(f.network).toHaveLength(1);
  expect(f.sender.durableInputs.original(second.operationId)?.text).toBe("unsaved original");
});

it("checks a recovered original on a new daemon instance without sending and keeps confirmed backend facts when retirement fails", async () => {
  const outbox = new RamOutbox(),
    f = await mount(outbox);
  const saved = f.send("recover this original");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  required(f.network[0]).gate.reject(new Error("RAM response lost"));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("unconfirmed"));
  const row = required(outbox.rows.get(saved.operationId)),
    originalReceipt = receipt(row);
  Object.assign(f.client, { instanceId: "new-daemon-instance" });
  const recovered = new TuiQueueSubmissions(new RamOutbox(outbox.rows));
  const wrong = structuredClone(originalReceipt);
  wrong.input.contentSha256 = "b".repeat(64);
  f.get.mockResolvedValue({
    view: "operation",
    sessionId: "session-S",
    operationId: saved.operationId,
    result: { status: "recorded", receipt: wrong },
  });
  await expect(
    recovered.check(f.client, "session-S", saved.operationId, () => true),
  ).rejects.toThrow("回执");
  expect(outbox.rows.has(saved.operationId)).toBe(true);
  f.get.mockResolvedValue({
    view: "operation",
    sessionId: "session-S",
    operationId: saved.operationId,
    result: { status: "recorded", receipt: originalReceipt },
  });
  const retirement = new RamOutbox(outbox.rows);
  retirement.confirm = async () => {
    throw new Error("RAM retirement ACK lost");
  };
  const pending = new TuiQueueSubmissions(retirement);
  expect(await pending.check(f.client, "session-S", saved.operationId, () => true)).toContain(
    "后台原操作已确认",
  );
  expect(outbox.rows.has(saved.operationId)).toBe(true);
  expect(f.network).toHaveLength(1);
  await recovered.check(f.client, "session-S", saved.operationId, () => true);
  expect(outbox.rows.has(saved.operationId)).toBe(false);
  await recovered.close();
  await pending.close();
});

it("keeps its full in-memory original when confirmed local cleanup remains unknown", async () => {
  const outbox = new RamOutbox(),
    confirmation = deferred<undefined>(),
    entered = deferred<undefined>();
  outbox.confirm = async () => {
    entered.resolve(undefined);
    await confirmation.promise;
    throw new Error("RAM original cleanup outcome unknown");
  };
  outbox.confirmExact = async () => {
    throw new Error("RAM exact cleanup outcome unknown");
  };
  const f = await mount(outbox, () => confirmation.resolve(undefined));
  const saved = f.send("保留完整内存原稿");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  const row = required(outbox.rows.get(saved.operationId));
  const originalReceipt = receipt(row);
  required(f.network[0]).gate.resolve(originalReceipt);
  await entered.promise;
  expect(f.sender.hasVolatileInputs()).toBe(true);
  expect(f.sender.durableInputs.original(saved.operationId)?.text).toBe("保留完整内存原稿");
  confirmation.resolve(undefined);
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.reason).toContain("回收未确认"));
  expect(await f.frame()).toContain("完整原稿暂留内存");
  expect(f.sender.durableInputs.original(saved.operationId)?.text).toBe("保留完整内存原稿");
  expect(f.sender.hasVolatileInputs()).toBe(true);
  f.get.mockResolvedValue({
    view: "operation",
    sessionId: "session-S",
    operationId: saved.operationId,
    result: { status: "recorded", receipt: originalReceipt },
  });
  expect(
    await f.sender.durableInputs.check(f.client, "session-S", saved.operationId, () => true),
  ).toContain("本地副本是否保留未确认");
  expect(f.sender.durableInputs.original(saved.operationId)?.text).toBe("保留完整内存原稿");
  expect(f.sender.hasVolatileInputs()).toBe(true);
  expect(outbox.rows.has(saved.operationId)).toBe(true);
  expect(f.network).toHaveLength(1);
});

it("protects the in-memory original while a recovered cleanup is in flight", async () => {
  const outbox = new RamOutbox(),
    cleanup = deferred<undefined>(),
    entered = deferred<undefined>(),
    confirmExact = outbox.confirmExact.bind(outbox);
  outbox.confirmExact = async (...args) => {
    entered.resolve(undefined);
    await cleanup.promise;
    await confirmExact(...args);
  };
  const f = await mount(outbox, () => cleanup.resolve(undefined));
  const saved = f.send("查回时保留内存原稿");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  required(f.network[0]).gate.reject(new Error("RAM response lost"));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("unconfirmed"));
  expect(f.sender.hasVolatileInputs()).toBe(false);
  const originalReceipt = receipt(required(outbox.rows.get(saved.operationId)));
  f.get.mockResolvedValue({
    view: "operation",
    sessionId: "session-S",
    operationId: saved.operationId,
    result: { status: "recorded", receipt: originalReceipt },
  });
  const checking = f.sender.durableInputs.check(
    f.client,
    "session-S",
    saved.operationId,
    () => true,
  );
  await entered.promise;
  expect(f.sender.hasVolatileInputs()).toBe(true);
  expect(f.sender.durableInputs.original(saved.operationId)?.text).toBe("查回时保留内存原稿");
  cleanup.resolve(undefined);
  await checking;
  expect(f.sender.hasVolatileInputs()).toBe(false);
  expect(f.sender.durableInputs.original(saved.operationId)).toBeUndefined();
  expect(f.network).toHaveLength(1);
});

it("keeps an unconfirmed saved draft copyable after an original lookup finds no receipt", async () => {
  const outbox = new RamOutbox(),
    lookup = deferred<unknown>();
  const f = await mount(outbox, () =>
    lookup.resolve({ view: "operation", result: { status: "unknown" } }),
  );
  f.setWorkspaceRoot(await realpath("."));
  const saved = f.send("未确认但本地保存的原稿");
  await vi.waitFor(() => expect(f.network).toHaveLength(1));
  required(f.network[0]).gate.reject(new Error("RAM response lost"));
  await vi.waitFor(() => expect(f.sender.durableInputs.list()[0]?.phase).toBe("unconfirmed"));
  f.get.mockReturnValue(lookup.promise);
  const checking = f.sender.durableInputs.check(
    f.client,
    "session-S",
    saved.operationId,
    () => true,
  );
  await vi.waitFor(() => expect(f.sender.durableInputs.isChecking(saved.operationId)).toBe(true));
  expect(f.sender.durableInputs.list()[0]?.localSaved).toBe(true);
  await expect(
    f.sender.durableInputs.check(f.client, "session-S", saved.operationId, () => true),
  ).rejects.toThrow("仍在进行");
  f.command(`/queue copy ${saved.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("暂不能复制"));
  lookup.resolve({
    view: "operation",
    sessionId: "session-S",
    operationId: saved.operationId,
    result: { status: "unknown" },
  });
  await expect(checking).rejects.toThrow("尚无确认回执");
  expect(f.sender.durableInputs.list()[0]?.localSaved).toBe(true);
  expect(f.sender.hasVolatileInputs()).toBe(false);
  f.command(`/queue copy ${saved.operationId}`);
  await vi.waitFor(async () => expect(await f.frame()).toContain("确认在当前工作区复制"));
  expect(outbox.rows.has(saved.operationId)).toBe(true);
  expect(f.network).toHaveLength(1);
});

it("waits for already-started local writes before closing storage and never uploads after close", async () => {
  const outbox = new RamOutbox(),
    saving = deferred<undefined>(),
    closing = deferred<undefined>(),
    create = outbox.create.bind(outbox);
  outbox.create = (envelope) => ({ ...create(envelope), ready: saving.promise });
  const close = vi.fn(async () => closing.promise);
  outbox.close = close;
  const f = await mount(outbox, () => {
    saving.resolve(undefined);
    closing.resolve(undefined);
  });
  f.send("saved on exit");
  let complete = false;
  const result = f.sender.closeInputs().then(() => {
    complete = true;
  });
  await Promise.resolve();
  expect(close).not.toHaveBeenCalled();
  saving.resolve(undefined);
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(complete).toBe(false);
  closing.resolve(undefined);
  await result;
  expect(f.network).toHaveLength(0);
  expect(outbox.rows.size).toBe(1);
});
