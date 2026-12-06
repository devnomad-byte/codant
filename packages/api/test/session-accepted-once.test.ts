import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionImageClient, SessionImageClientError } from "../src/session-image-client.js";
import type { SessionImageConnection } from "../src/session-image-client.js";
import {
  sessionSendV6ResponseSchema,
  sessionTaskAcceptedNotificationSchema,
} from "../src/submission-protocol.js";
import type { SessionTaskAcceptedNotification } from "../src/submission-protocol.js";

// Only transport notifications/final response are RAM. The real SDK and strict
// schemas run; no daemon, model, native IO, timer or filesystem cleanup exists.
const forbidden = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error("IO is forbidden in SDK accepted-once fixture");
  }),
);
vi.mock("node:fs", () => ({
  openSync: forbidden,
  readFileSync: forbidden,
  writeFileSync: forbidden,
  rmSync: forbidden,
  unlinkSync: forbidden,
}));
vi.mock("node:fs/promises", () => ({
  open: forbidden,
  readFile: forbidden,
  writeFile: forbidden,
  mkdir: forbidden,
  rename: forbidden,
  rm: forbidden,
  unlink: forbidden,
}));
vi.mock("node:child_process", () => ({
  spawn: forbidden,
  spawnSync: forbidden,
  exec: forbidden,
  execSync: forbidden,
  execFile: forbidden,
  execFileSync: forbidden,
}));

const input = {
  sessionId: "accepted-once-session",
  submissionId: "f4acb59e-27ef-4f20-9d79-0e0cdf9cc560",
  text: "Ordinary RAM transport input",
};
const receipt = sessionTaskAcceptedNotificationSchema.parse({
  version: 1,
  status: "accepted",
  sessionId: input.sessionId,
  submissionId: input.submissionId,
  taskId: "accepted-once-task",
  rootTaskId: "accepted-once-task",
  createdAt: 123,
});
const completed = sessionSendV6ResponseSchema.parse({
  status: "completed",
  reply: "done",
  receipt,
});
const owners: {
  sends: number;
  observed: number;
  unobserved: number;
  active: boolean;
  settled: boolean;
}[] = [];
beforeEach(() => {
  forbidden.mockClear();
  vi.stubGlobal("fetch", forbidden);
});
afterEach(() => {
  try {
    for (const owner of owners.splice(0)) {
      expect(owner).toEqual({ sends: 1, observed: 1, unobserved: 1, active: false, settled: true });
    }
    expect(forbidden).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

function transport(notifications: readonly unknown[], final: unknown) {
  const owner = { sends: 0, observed: 0, unobserved: 0, active: false, settled: false };
  owners.push(owner);
  let observer: ((value: unknown) => void) | undefined;
  const connection: SessionImageConnection = {
    supported: true,
    supportsImageInput: false,
    isCurrent: () => true,
    async call(method, params) {
      owner.sends++;
      expect(method).toBe("session/send");
      expect(params).toEqual(input);
      expect(owner.sends).toBe(1);
      expect(owner.active).toBe(true);
      for (const notification of notifications) observer?.(notification);
      return final;
    },
    observeAccepted(listener) {
      expect(observer).toBeUndefined();
      observer = listener;
      owner.observed++;
      owner.active = true;
      return () => {
        expect(observer).toBe(listener);
        observer = undefined;
        owner.unobserved++;
        owner.active = false;
      };
    },
  };
  const client = createSessionImageClient(connection);
  return (callback: (value: SessionTaskAcceptedNotification) => void) => {
    const original = client.send(input, callback);
    void original.then(
      () => {
        owner.settled = true;
      },
      () => {
        owner.settled = true;
      },
    );
    return original;
  };
}

describe("SDK accepted callback is once per original send", () => {
  it("deduplicates repeated notifications and the matching final receipt", async () => {
    const callback = vi.fn();
    const send = transport([receipt, { ...receipt }], completed);
    await expect(send(callback)).resolves.toEqual(completed);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(receipt);
  });

  it("accepts a final-only receipt exactly once", async () => {
    const callback = vi.fn();
    const send = transport([], completed);
    await expect(send(callback)).resolves.toEqual(completed);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(receipt);
  });

  it("retains the first receipt and unknown failure when the final receipt conflicts", async () => {
    const callback = vi.fn();
    const other = { ...receipt, taskId: "other-task", rootTaskId: "other-task" };
    const send = transport([receipt], { status: "completed", reply: "other", receipt: other });
    const failure: unknown = await send(callback).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SessionImageClientError);
    if (!(failure instanceof SessionImageClientError))
      throw new Error("Expected original SDK error");
    expect(failure.kind).toBe("unknown");
    expect(failure.receipt).toEqual(receipt);
    expect(failure.sessionId).toBe(input.sessionId);
    expect(failure.submissionId).toBe(input.submissionId);
    expect(failure.acquired).toBeUndefined();
    expect(failure.cause).toBeInstanceOf(Error);
    expect((failure.cause as Error).message).toBe("原会话最终回执与已受理身份不符。");
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("calls a throwing observer once and retains its exact cause plus the acquired result", async () => {
    const originalCause = new Error("original accepted observer failure");
    const callback = vi.fn(() => {
      throw originalCause;
    });
    const send = transport([receipt, { ...receipt }], completed);
    const failure: unknown = await send(callback).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SessionImageClientError);
    if (!(failure instanceof SessionImageClientError))
      throw new Error("Expected original SDK error");
    expect(callback).toHaveBeenCalledTimes(1);
    expect(failure.kind).toBe("unknown");
    expect(failure.cause).toBe(originalCause);
    expect(failure.receipt).toEqual(receipt);
    expect(failure.acquired).toEqual(completed);
    expect(failure.sessionId).toBe(input.sessionId);
    expect(failure.submissionId).toBe(input.submissionId);
  });
});
