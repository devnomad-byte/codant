import type * as FileSystem from "node:fs";
import type * as FilePromises from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import type * as Net from "node:net";
import type * as Http from "node:http";
import type * as Https from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateSessionModelContext } from "../src/ant/session-model-context.js";
import { runWorkerMessage } from "../src/ant/worker-message.js";
import { runCompact, summaryAsMessage } from "../src/ant/compact-session.js";
import { buildRequestView, retainedContextFits } from "../src/context/request-view.js";
import { ReadFileState } from "../src/ant/scout.js";
import { ImageFiles } from "../src/ant/image-files.js";
import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEntry } from "../src/ant/session-types.js";
import type { WorkerMessageInput } from "../src/ant/worker-types.js";
import type { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import type { ModelClient, ModelTargetIdentity } from "../src/model/client.js";
import type {
  BoundModel,
  NeutralMessage,
  NeutralStreamEvent,
  WireAdapter,
} from "../src/model/types.js";

const io = vi.hoisted(() => {
  const calls: string[] = [];
  const deny = (): never => {
    throw new Error("External IO forbidden in session-model RAM test");
  };
  const block = (source: Record<string, unknown>, label: string): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function"
          ? () => {
              calls.push(`${label}.${key}`);
              return deny();
            }
          : value,
      ]),
    );
  return { calls, deny, block };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FilePromises>();
  return { ...io.block(actual, "fs/promises"), default: io.block(actual, "fs/promises") };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof FileSystem>(),
    blocked = io.block(actual, "fs");
  Object.assign(blocked.realpath as object, {
    native: io.block({ native: actual.realpath.native }, "fs.realpath").native,
  });
  blocked.promises = io.block(actual.promises, "fs/promises");
  return { ...blocked, default: blocked };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildProcess>();
  return { ...io.block(actual, "child"), default: io.block(actual, "child") };
});
vi.mock("node:net", async (original) => {
  const actual = await original<typeof Net>();
  return { ...io.block(actual, "net"), default: io.block(actual, "net") };
});
vi.mock("node:http", async (original) => {
  const actual = await original<typeof Http>();
  return { ...io.block(actual, "http"), default: io.block(actual, "http") };
});
vi.mock("node:https", async (original) => {
  const actual = await original<typeof Https>();
  return { ...io.block(actual, "https"), default: io.block(actual, "https") };
});
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: io.deny }));

const work: { original: Promise<unknown>; settled: boolean; failure?: { reason: unknown } }[] = [];
const images: ImageFiles[] = [];
let activeStreams = 0;
let retained: AggregateError | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  const state: (typeof work)[number] = { original, settled: false };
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
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(() => {
  if (retained !== undefined) throw retained;
  const unconfirmed = work.filter((job) => !job.settled || job.failure !== undefined);
  if (
    unconfirmed.length ||
    activeStreams !== 0 ||
    images.some((owner) => owner.hasActiveWork) ||
    io.calls.length
  ) {
    retained = new AggregateError(
      unconfirmed.map((job) => (job.failure === undefined ? job.original : job.failure.reason)),
      "Original session-model runtime work retained",
      { cause: { work, images, activeStreams, denied: io.calls } },
    );
    throw retained;
  }
  work.length = 0;
  images.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const boundB: BoundModel = Object.freeze({
  alias: "b",
  provider: "ram",
  wire: "openai-chat-completions",
  model: "model-b",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "",
  contextWindow: 128000,
  maxOutputTokens: 4096,
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  capabilities: ["vision"],
} satisfies BoundModel);
const targetB: ModelTargetIdentity = Object.freeze({
  version: 1,
  alias: "b",
  provider: "ram",
  model: "model-b",
  wire: "openai-chat-completions",
  baseUrl: "https://fixture.invalid/v1",
  contextWindow: 128000,
  maxOutputTokens: 4096,
  capabilities: ["vision"],
  configSource: "/RAM/config.toml",
  fingerprint: "b".repeat(64),
  contextBudget: { source: "configured", serviceVerified: false },
} satisfies ModelTargetIdentity);
const summary =
  "## 任务意图\n继续。\n## 生效约束\n保留历史。\n## 已完成\n已核上下文。\n## 未知与风险\n尚未发布。\n## 下一步计划\n完成验证。";
const doc = { content: "RAM project instructions", files: [], truncated: false };
const current: NeutralMessage = { role: "user", content: "current real task" };
const capacityIdentity = { sessionId: "ram-session", taskId: "ram-task", rootTaskId: "ram-root" };
function check(history: NeutralMessage[], bound: BoundModel = boundB) {
  // Only the retained-view fields consumed by the actual validator are supplied; no task is fabricated.
  const entry = { permissionMode: "plan", session: { history, projectDoc: doc } };
  return validateSessionModelContext(entry as unknown as SessionEntry, bound);
}
function ports() {
  const inherited: BoundModel = { ...boundB, alias: "inherited", model: "inherited-model" };
  const fixed: BoundModel = { ...boundB, alias: "exec-fixed", model: "fixed-model" };
  const scopedFixed: BoundModel = { ...fixed };
  const bind = vi.fn<ModelClient["bind"]>(async (alias) =>
    alias === "inherited" ? inherited : boundB,
  );
  const scopeBound = vi.fn<ModelClient["scopeBound"]>(() => scopedFixed);
  const stream = vi.fn<WireAdapter["stream"]>(
    async function* (bound): AsyncIterable<NeutralStreamEvent> {
      activeStreams++;
      try {
        yield { kind: "text-delta", text: bound.model };
        yield { kind: "finish", reason: "stop" };
      } finally {
        activeStreams--;
      }
    },
  );
  const complete = vi.fn<WireAdapter["complete"]>(async (bound) => ({
    text: summary,
    toolCalls: [],
    usage: {},
    finishReason: "stop",
    model: bound.model,
  }));
  const adapter: WireAdapter = { wire: "openai-chat-completions", stream, complete };
  const model = {
    bind,
    scopeBound,
    adapterFor: () => adapter,
    resolveWebSearch: vi.fn<ModelClient["resolveWebSearch"]>(async () => ({
      mode: "none",
      reason: "RAM",
    })),
  } as unknown as ModelClient;
  return { inherited, fixed, scopedFixed, bind, scopeBound, stream, complete, model };
}
function workerFixture() {
  const f = ports(),
    imageFiles = new ImageFiles();
  images.push(imageFiles);
  const input: WorkerMessageInput = {
    sessionId: "ram-session",
    taskId: "ram-task",
    generation: 1,
    text: "current real task",
    history: [],
    projectDoc: doc,
  };
  const prepare = vi.fn<NonNullable<WorkerMessageInput["prepareContext"]>>(
    async () => input.history,
  );
  input.prepareContext = prepare;
  const resolveAlias = vi.fn(async () => "inherited");
  const deps: Parameters<typeof runWorkerMessage>[0] = {
    rootTaskId: "ram-root",
    caste: "worker",
    imageFiles,
    imageDirectory: "RAM-ONLY",
    imageScope: {},
    modelClient: f.model,
    budgetOwner: undefined,
    maxToolRounds: 1,
    readFileState: new ReadFileState(),
    memory: undefined,
    memoryWorkspaceRoot: "RAM-ONLY",
    getMode: () => "plan",
    signal: undefined,
    assertCurrent: () => undefined,
    resolveAlias,
    tools: { writeDomainContext: () => undefined } as unknown as WorkerToolExecution,
    toolSpecs: async () => ({ tools: [], selections: new Map(), projections: new Map() }),
    skillMessagesFor: async () => [],
    skillMessagesAreCurrent: () => true,
    projectSkillHistory: (history) => [...history],
    observeSkillRequest: () => [],
    gitContext: async () => undefined,
    depositSkillTrail: () => undefined,
    executeTool: async () => io.deny(),
  };
  const run = () =>
    own(runWorkerMessage(deps, input, new TurnEmitter(input.sessionId, "ram-turn", undefined)));
  return { ...f, input, prepare, resolveAlias, run };
}

describe("session model actual runtime consumers", () => {
  it("prechecks empty, stored summaries and intact views without weakening normal dispatch input", () => {
    const histories: NeutralMessage[][] = [
      [],
      [summaryAsMessage(summary)],
      [{ role: "assistant", content: "stored assistant summary" }],
      [
        { role: "user", content: "original task" },
        { role: "assistant", content: "original answer" },
      ],
    ];
    for (const history of histories) {
      const original = structuredClone(history);
      expect(check(history)).toBeUndefined();
      expect(retainedContextFits({ bound: boundB, castePrompt: "RAM", history })).toBe(true);
      expect(history).toEqual(original);
    }
    for (const history of [histories[0], histories[2]]) {
      if (history === undefined) throw new Error("RAM history fixture missing");
      expect(() => buildRequestView({ bound: boundB, castePrompt: "RAM", history })).toThrow(
        "本轮缺少用户或任务输入",
      );
    }
  });

  it("rejects a smaller window dropping history, orphan repairs and clipped tool evidence", () => {
    const small = { ...boundB, contextWindow: 8192, maxOutputTokens: 1024 };
    const dropped: NeutralMessage[] = [
      { role: "user", content: "old task" },
      { role: "assistant", content: "a".repeat(9000) },
      current,
    ];
    const repaired: NeutralMessage[] = [
      current,
      { role: "tool", name: "read_file", toolCallId: "orphan", content: "orphan result" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ callId: "missing", name: "read_file", arguments: "{}" }],
      },
    ];
    const clipped: NeutralMessage[] = [
      current,
      {
        role: "assistant",
        content: "",
        toolCalls: [{ callId: "long", name: "read_file", arguments: "{}" }],
      },
      { role: "tool", name: "read_file", toolCallId: "long", content: "t".repeat(50000) },
    ];
    expect(
      buildRequestView({ bound: small, castePrompt: "RAM", history: dropped }).dropped,
    ).toBeGreaterThan(0);
    expect(
      buildRequestView({ bound: boundB, castePrompt: "RAM", history: repaired }).repaired,
    ).toBe(1);
    const projected = buildRequestView({ bound: boundB, castePrompt: "RAM", history: clipped });
    expect(projected.dropped).toBe(0);
    expect(projected.repaired).toBe(0);
    expect(
      projected.request.messages.find((message) => message.role === "tool")?.content,
    ).toContain("裁剪");
    for (const [history, bound] of [
      [dropped, small],
      [repaired, boundB],
      [clipped, boundB],
    ] as const) {
      const original = structuredClone(history);
      expect(retainedContextFits({ bound, castePrompt: "RAM", history })).toBe(false);
      expect(check(history, bound)).toBe("context");
      expect(history).toEqual(original);
    }
  });

  it("requires vision for inline/user references and paired tool image references before binding", () => {
    const inline = {
      type: "image",
      mime: "image/png",
      dataB64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    } as const;
    const reference = {
      type: "imageRef",
      image: {
        version: 1,
        sourceSessionId: "ram-session",
        file: "00000000-0000-4000-8000-000000000001.png",
        mime: "image/png",
        sizeBytes: 68,
        sha256: "a".repeat(64),
      },
    } as const;
    const histories: NeutralMessage[][] = [
      [{ role: "user", content: [inline] }],
      [{ role: "user", content: "stored attachment", contentParts: [reference] }],
      [
        current,
        {
          role: "assistant",
          content: "",
          toolCalls: [{ callId: "image", name: "read_file", arguments: "{}" }],
        },
        {
          role: "tool",
          toolCallId: "image",
          name: "read_file",
          content: "stored image",
          contentParts: [reference],
        },
      ],
    ];
    for (const history of histories) {
      const original = structuredClone(history);
      expect(check(history, { ...boundB, capabilities: [] })).toBe("capability");
      expect(check(history, boundB)).toBeUndefined();
      expect(history).toEqual(original);
    }
  });

  it("dispatches selected B with the guard and same-turn prepared bound, while inheritance and exec stay distinct", async () => {
    for (const mode of ["selected", "inherit", "fixed"] as const) {
      const f = workerFixture();
      if (mode !== "inherit") f.input.modelTarget = targetB;
      if (mode === "fixed") f.input.boundModel = f.fixed;
      const expectedBound =
        mode === "fixed" ? f.scopedFixed : mode === "inherit" ? f.inherited : boundB;
      expect(await f.run()).toMatchObject({ reply: expectedBound.model });
      expect(f.prepare).toHaveBeenCalledOnce();
      expect(f.prepare.mock.calls[0]?.[0]).toBe(expectedBound.contextWindow);
      expect(f.prepare.mock.calls[0]?.[2]).toBe(expectedBound);
      expect(f.stream).toHaveBeenCalledOnce();
      expect(f.stream.mock.calls[0]?.[0]).toBe(expectedBound);
      expect(f.stream.mock.calls[0]?.[1].messages).toContainEqual(current);
      expect(f.complete).not.toHaveBeenCalled();
      const context = { ...capacityIdentity, purpose: "conversation" };
      if (mode === "fixed") {
        expect(f.scopeBound).toHaveBeenCalledWith(f.fixed, undefined, context);
        expect(f.bind).not.toHaveBeenCalled();
        expect(f.resolveAlias).not.toHaveBeenCalled();
      } else {
        expect(f.scopeBound).not.toHaveBeenCalled();
        expect(f.bind).toHaveBeenCalledOnce();
        expect(f.bind).toHaveBeenCalledWith(
          mode === "selected" ? "b" : "inherited",
          undefined,
          context,
          undefined,
          mode === "selected" ? targetB : undefined,
        );
        if (mode === "selected") expect(f.resolveAlias).not.toHaveBeenCalled();
        else expect(f.resolveAlias).toHaveBeenCalledOnce();
      }
    }
  });

  it("compacts through selected B's guarded bind, inherited modelAlias or the fixed scoped bound", async () => {
    const history: NeutralMessage[] = [
      { role: "user", content: "original task" },
      { role: "assistant", content: "original answer" },
      current,
    ];
    for (const mode of ["selected", "inherit", "fixed"] as const) {
      const f = ports(),
        snapshot = vi.fn(async () => undefined);
      const capacityContext = capacityIdentity;
      const options =
        mode === "inherit"
          ? { modelAlias: "inherited" }
          : mode === "fixed"
            ? { modelTarget: targetB, boundModel: f.fixed }
            : { modelTarget: targetB };
      const before = structuredClone(history);
      const outcome = await own(
        runCompact({ modelClient: f.model, snapshot, capacityContext, ...options }, history),
      );
      const expectedBound =
        mode === "fixed" ? f.scopedFixed : mode === "inherit" ? f.inherited : boundB;
      expect(outcome.summary).toBe(summary);
      expect(outcome.modelUsed).toBe(expectedBound.model);
      expect(history).toEqual(before);
      expect(snapshot).toHaveBeenCalledOnce();
      expect(f.complete).toHaveBeenCalledOnce();
      expect(f.complete.mock.calls[0]?.[0]).toBe(expectedBound);
      expect(
        f.complete.mock.calls[0]?.[1].messages.some((message) => message.role === "user"),
      ).toBe(true);
      expect(f.stream).not.toHaveBeenCalled();
      if (mode === "fixed") {
        expect(f.scopeBound).toHaveBeenCalledWith(f.fixed, undefined, {
          ...capacityContext,
          purpose: "compaction",
        });
        expect(f.bind).not.toHaveBeenCalled();
      } else {
        expect(f.scopeBound).not.toHaveBeenCalled();
        expect(f.bind).toHaveBeenCalledOnce();
        expect(f.bind).toHaveBeenCalledWith(
          mode === "selected" ? "b" : "inherited",
          undefined,
          { ...capacityContext, purpose: "compaction" },
          undefined,
          mode === "selected" ? targetB : undefined,
        );
      }
    }
  });
});
