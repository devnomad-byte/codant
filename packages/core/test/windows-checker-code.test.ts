/** Actual native bridge; only artifact inspection and the child/pipe boundary are RAM. */
import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WindowsCheckerCodeLease } from "../src/sandbox/windows-checker-code.js";

const ports = vi.hoisted(() => ({
  spawn: vi.fn(),
  inspect: vi.fn(),
  closeArtifact: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in code-domain bridge RAM test");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: ports.spawn,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("../src/sandbox/windows-native-artifact.js", () => ({
  windowsNativeDirectory: () => "RAM/native",
  inspectWindowsNativeArtifact: ports.inspect,
}));

class Input extends EventEmitter {
  readonly frames: unknown[] = [];
  readonly callbacks: ((cause?: Error | null) => void)[] = [];
  ended = false;
  write(bytes: Buffer, callback: (cause?: Error | null) => void): boolean {
    expect(bytes.readUInt32LE(0)).toBe(bytes.length - 4);
    this.frames.push(JSON.parse(bytes.subarray(4).toString("utf8")));
    this.callbacks.push(callback);
    return true;
  }
  end(): this {
    this.ended = true;
    return this;
  }
  acknowledge(): void {
    for (const callback of this.callbacks.splice(0)) callback();
  }
}
class Child extends EventEmitter {
  readonly stdin = new Input();
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly asProcess = this as unknown as ChildProcessWithoutNullStreams;
  get request(): { version: number; ownerId: string; executionId: string } {
    return this.stdin.frames[0] as { version: number; ownerId: string; executionId: string };
  }
  frame(message: unknown, ownerId = this.request.ownerId): void {
    const bytes = Buffer.from(JSON.stringify({ ...this.request, ownerId, message }));
    const size = Buffer.alloc(4);
    size.writeUInt32LE(bytes.length);
    this.stdout.emit("data", Buffer.concat([size, bytes]));
  }
  retire(code = 0): void {
    this.stdin.acknowledge();
    for (const stream of [this.stdin, this.stdout, this.stderr]) stream.emit("close");
    this.emit("close", code, null);
  }
}
const children: Child[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", ports.denied);
  ports.inspect.mockReturnValue({ broker: "RAM/broker", close: ports.closeArtifact });
  ports.spawn.mockImplementation(() => {
    const child = new Child();
    children.push(child);
    void Promise.resolve().then(() => child.emit("spawn"));
    return child.asProcess;
  });
});
afterEach(async () => {
  // RAM events only; never kill an OS child or delete a fixture on failure.
  for (const child of children.splice(0)) child.retire();
  await flush();
  expect(ports.denied).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});
const options = () => ({
  dataDirectory: "D:\\RAM\\data",
  hostExecutable: "D:\\RAM\\codant.exe",
  manifestSHA256: "a".repeat(64),
  signal: new AbortController().signal,
  assertCurrent: vi.fn(),
  progress: vi.fn(),
});
const domain = () => ({
  version: 1,
  hostExecutable: "D:\\RAM\\codant.exe",
  root: "D:\\RAM\\checker-runtime",
  manifestSHA256: "a".repeat(64),
  rootVolume: "original-volume",
  rootFileId: "original-file-id",
  sealSHA256: "b".repeat(64),
  installationSHA256: "c".repeat(64),
});
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

it("keeps the original owner until receipt, process, three pipes and accepted writes all close", async () => {
  const controller = new AbortController();
  const lease = new WindowsCheckerCodeLease({ ...options(), signal: controller.signal });
  expect(ports.spawn).not.toHaveBeenCalled();
  await flush();
  const child = children[0];
  if (child === undefined) throw new Error("Missing RAM child");
  await vi.advanceTimersByTimeAsync(21_000);
  child.frame({ type: "code-ready", codeDomain: domain() });
  await lease.ready;
  expect(lease.describe()).toEqual(domain());
  expect(() => lease.describe("D:\\RAM\\other-data")).toThrow();
  controller.abort(new Error("Hunt cancelled while its checker IO is still active"));
  expect(child.stdin.frames).toHaveLength(1);
  const closing = lease.close();
  let done = false;
  void closing.then(() => {
    done = true;
  });
  expect(() => lease.assertCurrent()).toThrow();
  child.frame({ type: "code-closed", active: 0 });
  child.emit("close", 0, null);
  child.stdin.emit("close");
  child.stdout.emit("close");
  await flush();
  expect(done).toBe(false);
  expect(ports.closeArtifact).not.toHaveBeenCalled();
  child.stderr.emit("close");
  await flush();
  expect(done).toBe(false);
  child.stdin.acknowledge();
  await closing;
  lease.assertClosed();
  expect(ports.closeArtifact).toHaveBeenCalledTimes(1);
  expect(child.stdin.ended).toBe(true);
  expect(child.stdin.frames).toHaveLength(2);
});

it("rejects a foreign source identity even if a later close receipt and exit look successful", async () => {
  const lease = new WindowsCheckerCodeLease(options());
  const ready = expect(lease.ready).rejects.toThrow();
  await flush();
  const child = children[0];
  if (child === undefined) throw new Error("Missing RAM child");
  child.frame({ type: "code-ready", codeDomain: domain() }, "foreign-owner");
  await ready;
  expect(lease.preparationFailure).toBe("protocol-failed");
  const closing = expect(lease.close()).rejects.toThrow("退休证明未确认");
  child.frame({ type: "code-closed", active: 0 });
  child.retire();
  await closing;
  expect(() => lease.assertClosed()).toThrow();
  expect(ports.closeArtifact).not.toHaveBeenCalled();
});

it("rejects a late ready after timeout and waits for the original pipes and writes to close", async () => {
  const lease = new WindowsCheckerCodeLease(options());
  const rejected = lease.ready.catch((cause: unknown) => cause);
  await flush();
  const child = children[0];
  if (child === undefined) throw new Error("Missing RAM child");
  child.stdin.acknowledge();
  await vi.advanceTimersByTimeAsync(149_999);
  expect(child.stdin.frames).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  const cause = await rejected;
  expect(cause).toBeInstanceOf(Error);
  expect((cause as Error).message).toContain("checker代码准备到期");
  expect(lease.preparationFailure).toBe("observation-timeout");
  expect(child.stdin.frames).toHaveLength(2);
  child.frame({ type: "code-ready", codeDomain: domain() });
  expect(() => lease.assertCurrent()).toThrow();
  const closing = lease.close();
  let closed = false;
  void closing.then(() => {
    closed = true;
  });
  child.frame({ type: "failure", stage: "broker", code: "native_execution_failed" });
  child.frame({ type: "failure-settled", active: 0 });
  child.emit("close", 1, null);
  child.stdin.emit("close");
  child.stdout.emit("close");
  await flush();
  expect(closed).toBe(false);
  expect(() => lease.assertClosed()).toThrow();
  expect(ports.closeArtifact).not.toHaveBeenCalled();
  child.stderr.emit("close");
  await flush();
  expect(closed).toBe(false);
  expect(ports.closeArtifact).not.toHaveBeenCalled();
  child.stdin.acknowledge();
  await closing;
  lease.assertClosed();
  expect(ports.closeArtifact).toHaveBeenCalledTimes(1);
  expect(child.stdin.ended).toBe(true);
  await expect(lease.ready).rejects.toBe(cause);
  expect(lease.preparationFailure).toBe("observation-timeout");
  expect(() => lease.assertCurrent()).toThrow();
});

it.each(["preflight-failed", "spawn-failed"] as const)(
  "classifies checker preparation %s without replacing the original rejection",
  async (reason) => {
    const cause = new Error("Private native diagnostic");
    const port = reason === "preflight-failed" ? ports.inspect : ports.spawn;
    port.mockImplementationOnce(() => {
      throw cause;
    });
    const lease = new WindowsCheckerCodeLease(options());
    await expect(lease.ready).rejects.toBe(cause);
    expect(lease.preparationFailure).toBe(reason);
    await lease.close();
    lease.assertClosed();
    expect(children).toHaveLength(0);
    expect(ports.closeArtifact).toHaveBeenCalledTimes(reason === "spawn-failed" ? 1 : 0);
  },
);

it.each([
  {
    report:
      "Error: code initial tree capture\r\n\r\nCaused by:\r\n    0: read original tree\r\n    1: code tree preparation expired\r\n",
    diagnostic: "tree-deadline",
  },
  {
    report:
      "Error: code installation metadata preparation\n\nCaused by:\n    path D:/RAM/private\n",
    diagnostic: "ancestor-preparation",
  },
  {
    report: "private output\nError: code manifest preparation expired\n",
    diagnostic: undefined,
  },
])(
  "classifies a confirmed broker report as $diagnostic only after retirement",
  async ({ report, diagnostic }) => {
    const lease = new WindowsCheckerCodeLease(options());
    const rejected = expect(lease.ready).rejects.toMatchObject({
      stage: "broker",
      code: "native_execution_failed",
    });
    await flush();
    const child = children[0];
    if (child === undefined) throw new Error("Missing RAM child");
    child.frame({ type: "failure", stage: "broker", code: "native_execution_failed" });
    await rejected;
    expect(lease.preparationFailure).toBe("native_execution_failed");
    const closing = lease.close();
    expect(() => lease.assertClosed()).toThrow();
    child.frame({ type: "failure-settled", active: 0 });
    child.stderr.emit("data", Buffer.from(report.slice(0, 17)));
    child.stderr.emit("data", Buffer.from(report.slice(17)));
    expect(lease.preparationDiagnostic).toBeUndefined();
    child.retire(1);
    await closing;
    lease.assertClosed();
    expect(lease.preparationDiagnostic).toBe(diagnostic);
  },
);
