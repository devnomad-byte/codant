import { beforeEach, expect, it, vi } from "vitest";
import { TurnEmitter, type SessionEvent } from "../src/ant/events.js";
import type { ExecutionLease } from "../src/ant/execution-lease.js";
import {
  beginSessionHistoryIdentity,
  sessionHistoryCompleted,
} from "../src/ant/session-history-identity.js";
import { runSessionMessage } from "../src/ant/session-message.js";
import type { SessionEntry, SessionSendOptions } from "../src/ant/session-types.js";
import type { WorkerMessageInput } from "../src/ant/worker-types.js";
import type { SessionSubmission } from "../src/bus/session-submission.js";

const ports = vi.hoisted(() => ({
  append: vi.fn(),
  begin: vi.fn(),
}));

vi.mock("../src/ant/history-manager.js", () => ({ appendSessionHistory: ports.append }));
vi.mock("../src/ant/session-init-owner.js", () => ({ beginSessionInitialization: ports.begin }));

const sessionId = "chat-ram-init";
const taskId = "00000000-0000-4000-8000-000000000001";
const generation = 1;
const submission: SessionSubmission = {
  version: 1,
  kind: "message",
  sessionId,
  submissionId: "00000000-0000-4000-8000-000000000002",
  requestFingerprint: "a".repeat(64),
};
const instruction = "Create the fixture guide";
const rawReply = "Fixture model reply";
const successReply = `已生成 AGENTS.md（原文件创建与关闭已确认）。\n\n${rawReply}`;

beforeEach(() => {
  ports.append.mockReset();
  ports.begin.mockReset().mockReturnValue({
    target: "ram-workspace/AGENTS.md",
    published: true,
    created: true,
    assertCurrent: vi.fn(),
  });
});

function fixture(initialization: boolean) {
  const storageEntered = Promise.withResolvers<undefined>();
  const storageFinish = Promise.withResolvers<undefined>();
  ports.append.mockImplementationOnce(() => {
    storageEntered.resolve(undefined);
    return storageFinish.promise;
  });
  const observed: SessionEvent[] = [];
  const workerEvents: SessionEvent[] = [];
  const agentId = "worker-ram";
  const execution = {
    taskId,
    generation,
    signal: new AbortController().signal,
    assertCurrent: vi.fn(),
  } as unknown as ExecutionLease;
  const entry = {
    session: {
      id: sessionId,
      taskId,
      submissionId: submission.submissionId,
      generation,
      workspaceRoot: "ram-workspace",
      historyDirectory: "ram-history",
      history: [],
      projectDoc: { content: "", files: [], truncated: false },
    },
    scout: {
      id: agentId,
      runMessage: async (input: WorkerMessageInput) => {
        const emitter = new TurnEmitter(
          sessionId,
          "turn-original-init",
          {
            emit(event) {
              workerEvents.push(event);
              input.sink?.emit(event);
            },
          },
          agentId,
        );
        emitter.emit("turn/started");
        emitter.emit("model/completed");
        input.history.push(
          { role: "user", content: instruction },
          { role: "assistant", content: rawReply },
        );
        emitter.emit("turn/completed", { reply: rawReply, durationMs: 17 });
        return { reply: rawReply };
      },
    },
    execution,
    persistedMessages: 0,
  } as unknown as SessionEntry;
  const host = {
    deps: {
      bus: { appendEvidence: vi.fn() },
      createSink: () => ({ emit: (event: SessionEvent) => observed.push(event) }),
      getMode: () => "confirm",
    },
    compaction: { finishPendingPost: async () => undefined },
    shutdown: new AbortController().signal,
    imageFiles: {},
    captureTask: () => ({ assertSourceCurrent: vi.fn() }),
    executionMode: () => "confirm",
    guidance: () => undefined,
    rethrowStorageFailure: () => undefined,
  } as unknown as Parameters<typeof runSessionMessage>[0];
  const closeHistoryIdentity = beginSessionHistoryIdentity(entry, execution);
  const options: SessionSendOptions = initialization ? { operation: { kind: "init" } } : {};
  const result = runSessionMessage(
    host,
    sessionId,
    instruction,
    options,
    entry,
    execution,
    false,
    undefined,
    submission,
  );
  const closed = result.then(
    () => undefined,
    () => undefined,
  );

  return {
    observed,
    workerEvents,
    entry,
    result,
    storageFinish,
    async waitForStorage() {
      await Promise.race([
        storageEntered.promise,
        result.then(() => {
          throw new Error("The turn settled before it reached the original history writer");
        }),
      ]);
    },
    async close() {
      storageFinish.resolve(undefined);
      await closed;
      closeHistoryIdentity();
    },
  };
}

it("publishes one original initialization completion after history confirmation", async () => {
  const turn = fixture(true);
  try {
    await turn.waitForStorage();
    expect(turn.observed.map((event) => event.type)).toEqual(["turn/started", "model/completed"]);
    expect(sessionHistoryCompleted(turn.entry, taskId, generation)).toBe(false);
    turn.storageFinish.resolve(undefined);
    await expect(turn.result).resolves.toBe(successReply);
    expect(turn.observed).toEqual([
      ...turn.workerEvents.slice(0, -1),
      { ...turn.workerEvents.at(-1), reply: successReply },
    ]);
    expect(sessionHistoryCompleted(turn.entry, taskId, generation)).toBe(true);
    expect(turn.entry.session.history.at(-1)).toEqual({ role: "assistant", content: rawReply });
  } finally {
    await turn.close();
  }
});

it("publishes one original initialization failure without a reply when history is unconfirmed", async () => {
  const turn = fixture(true);
  try {
    await turn.waitForStorage();
    expect(turn.observed).toHaveLength(2);
    const storageError = new Error("RAM history write failed");
    turn.storageFinish.reject(storageError);
    await expect(turn.result).rejects.toBe(storageError);
    expect(turn.observed.map((event) => event.type)).toEqual([
      "turn/started",
      "model/completed",
      "turn/failed",
    ]);
    const terminal = turn.observed.at(-1);
    const candidate = turn.workerEvents.at(-1);
    if (terminal === undefined || candidate === undefined)
      throw new Error("Missing terminal event");
    expect(terminal).toMatchObject({
      sessionId: candidate.sessionId,
      turnId: candidate.turnId,
      seq: candidate.seq,
      antId: candidate.antId,
      error: expect.any(String),
    });
    expect(terminal.reply).toBeUndefined();
    expect(sessionHistoryCompleted(turn.entry, taskId, generation)).toBe(false);
    expect(turn.entry.session.history.at(-1)).toEqual({ role: "assistant", content: rawReply });
  } finally {
    await turn.close();
  }
});

it("forwards ordinary chat completion without waiting for the same history port", async () => {
  const turn = fixture(false);
  try {
    await turn.waitForStorage();
    expect(turn.observed).toEqual(turn.workerEvents);
    expect(turn.observed.at(-1)).toMatchObject({ type: "turn/completed", reply: rawReply });
    turn.storageFinish.resolve(undefined);
    await expect(turn.result).resolves.toBe(rawReply);
    expect(turn.observed).toHaveLength(3);
  } finally {
    await turn.close();
  }
});

it("keeps the original initialization incomplete without a creation receipt", async () => {
  ports.begin.mockReturnValueOnce({
    target: "ram-workspace/AGENTS.md",
    published: false,
    created: false,
  });
  const turn = fixture(true);
  try {
    await turn.waitForStorage();
    turn.storageFinish.resolve(undefined);
    await expect(turn.result).rejects.toThrow("本轮没有确认创建 AGENTS.md");
    expect(turn.observed.at(-1)).toMatchObject({ type: "turn/failed", seq: 3 });
    expect(turn.observed.at(-1)?.reply).toBeUndefined();
  } finally {
    await turn.close();
  }
});

it("uses the original sequence when the owner interrupts during history confirmation", async () => {
  const turn = fixture(true);
  const controller = new AbortController();
  turn.entry.turnController = controller;
  try {
    await turn.waitForStorage();
    const reason = new Error("Original request interrupted");
    controller.abort(reason);
    turn.storageFinish.reject(reason);
    await expect(turn.result).rejects.toBe(reason);
    expect(turn.observed.at(-1)).toMatchObject({ type: "turn/interrupted", seq: 3 });
    expect(turn.observed.at(-1)?.reply).toBeUndefined();
  } finally {
    await turn.close();
  }
});
