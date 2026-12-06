/** RAM only: production framing/authorization/close gates, no native artifact or process. */
import { EventEmitter, once } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareWindowsFramedLaunch } from "../src/sandbox/win32-native.js";
import type { SandboxNativeContext, SandboxNativeControl } from "../src/sandbox/native-launch.js";

vi.mock("../src/sandbox/windows-native-artifact.js", () => ({
  inspectWindowsNativeArtifact: () => {
    throw new Error("Artifact IO forbidden in RAM test");
  },
  windowsNativeDirectory: () => {
    throw new Error("Artifact IO forbidden in RAM test");
  },
}));

const held: {
  child: EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough };
  control: SandboxNativeControl;
  close: () => void;
}[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  for (const original of held.splice(0)) {
    original.close(); // This fixture owns the RAM close event, never an OS child.
    await original.control.drain().catch(() => {
      // Expected protocol fault remains unknown; closing RAM streams does not change that fact.
    });
    await Promise.all(
      [original.child.stdin, original.child.stdout, original.child.stderr].map(async (stream) => {
        if (stream.closed) return; // Same RAM stream already supplied its original close.
        const closed = once(stream, "close");
        stream.destroy();
        await closed;
      }),
    );
  }
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

function fixture(rejectAt: "authorize" | "current") {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 7,
  });
  const failure = new Error("Original pre-Commit authorization expired");
  const sent: string[] = [];
  child.stdin.on("data", (raw: Buffer) => {
    expect(raw.readUInt32LE(0)).toBe(raw.length - 4);
    sent.push(raw.subarray(4).toString("utf8"));
  });
  const context: SandboxNativeContext = {
    command: ["git", "status"],
    workspaceRoot: "RAM",
    cwd: "RAM",
    mode: "read-only",
    tempDir: "RAM",
    dataDirectory: "RAM",
    ownerId: "original-owner",
    executionId: "original-execution",
    env: {},
    readOnlyRoots: [],
    missingReadOnlyRoots: [],
    writableRoots: [],
  };
  const authorize = vi.fn(async () => {
    if (rejectAt === "authorize") throw failure;
  });
  const state = vi.fn(),
    fail = vi.fn(),
    inputComplete = vi.fn();
  const launch = prepareWindowsFramedLaunch(context, {
    file: "RAM",
    args: [],
    env: {},
    request: {},
    assertCurrent: () => {
      if (rejectAt === "current") throw failure;
    },
    closeArtifact: () => {},
    preparationMs: 20_000,
    usage: () => {
      throw new Error("A task with no Commit cannot produce usage");
    },
  });
  const control = launch.start(child as unknown as ChildProcess, {
    authorize,
    state,
    fail,
    inputComplete,
    output: () => {
      throw new Error("No-Commit task cannot produce output");
    },
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    child.emit("close", 0, null);
  };
  held.push({ child, control, close });
  function frame(message: unknown, executionId = context.executionId) {
    const body = Buffer.from(
      JSON.stringify({ version: 1, ownerId: context.ownerId, executionId, message }),
    );
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    child.stdout.emit("data", Buffer.concat([header, body]));
  }
  async function rejectBeforeCommit() {
    frame({ type: "prepared" });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(authorize).toHaveBeenCalledOnce();
    expect(fail.mock.calls[0]?.[0]).toBe(failure);
    expect(sent.some((text) => text.includes('"type":"commit"'))).toBe(false);
    expect(sent.filter((text) => text.includes('"type":"stop"'))).toHaveLength(1);
  }
  function stopped() {
    frame({ type: "input-complete" });
    frame({ type: "target-exit", code: 1 });
    frame({ type: "tree-settled", code: 1, active: 0, stopped: true });
  }
  return {
    child,
    control,
    failure,
    sent,
    state,
    fail,
    inputComplete,
    frame,
    close,
    rejectBeforeCommit,
    stopped,
  };
}

describe("DDD40 original no-Commit stop closure", () => {
  it.each(["authorize", "current"] as const)(
    "keeps %s rejection while awaiting complete original closure",
    async (rejectAt) => {
      const original = fixture(rejectAt);
      await original.rejectBeforeCommit();
      const closing = original.control.drain();
      let settled = false;
      void closing.then(
        () => {
          settled = true;
        },
        () => {
          /* The assertion below still awaits the original rejection. */
        },
      );
      original.stopped();
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(original.state.mock.calls).toEqual([["prepared"]]);
      expect(original.inputComplete).toHaveBeenCalledOnce();
      expect(original.fail.mock.calls).toEqual([[original.failure]]);
      original.close();
      await closing;
      expect(settled).toBe(true);
      expect(() => original.control.assertTreeSettled()).not.toThrow();
    },
  );

  it("retains a mismatched original frame as unknown despite a later complete stop and close", async () => {
    const original = fixture("authorize");
    await original.rejectBeforeCommit();
    original.frame({ type: "input-complete" }, "different-execution");
    const protocolCause: unknown = original.fail.mock.calls[1]?.[0];
    expect(protocolCause).toBeInstanceOf(Error);
    expect(protocolCause).not.toBe(original.failure);
    original.stopped();
    original.close();
    const result: unknown = await original.control.drain().catch((cause: unknown) => cause);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).cause).toBe(protocolCause);
    expect(original.state.mock.calls).toEqual([["prepared"]]);
    expect(() => original.control.assertTreeSettled()).toThrow("原 Job/控制通道关闭未确认");
  });
});
