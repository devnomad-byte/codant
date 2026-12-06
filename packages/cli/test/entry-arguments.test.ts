import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

const calls = vi.hoisted(() => ({
  ensureDaemon: vi.fn().mockResolvedValue("ready"),
  stopDaemon: vi.fn().mockResolvedValue("stop result"),
  runChat: vi.fn().mockResolvedValue(0),
  runResume: vi.fn().mockResolvedValue(0),
  runRealHunt: vi.fn().mockResolvedValue(0),
  runTui: vi.fn().mockResolvedValue(0),
  denied: [] as Error[],
  deny: (): never => {
    const error = new Error("Entry argument fixture forbids external IO");
    calls.denied.push(error);
    throw error;
  },
}));
vi.mock("../src/daemon-spawn.js", () => ({
  ensureDaemon: () => own(calls.ensureDaemon()),
  stopDaemon: (...args: unknown[]) => own(calls.stopDaemon(...args)),
}));
vi.mock("@codant/api/chat", () => ({
  runChat: (...args: unknown[]) => own(calls.runChat(...args)),
  runResume: (...args: unknown[]) => own(calls.runResume(...args)),
  runRealHunt: (...args: unknown[]) => own(calls.runRealHunt(...args)),
}));
vi.mock("../src/tui/session.js", () => ({
  runTui: (...args: unknown[]) => own(calls.runTui(...args)),
}));
vi.mock("node:child_process", () => ({
  spawn: calls.deny,
  spawnSync: calls.deny,
  exec: calls.deny,
  execSync: calls.deny,
  execFile: calls.deny,
  execFileSync: calls.deny,
  fork: calls.deny,
}));
vi.mock("node:net", () => ({
  createConnection: calls.deny,
  connect: calls.deny,
  createServer: calls.deny,
}));

const originalArgv = process.argv;
const originalExitCode = process.exitCode;
let stdout = "";
let stderr = "";
const descriptors: { target: object; key: string; original: PropertyDescriptor | undefined }[] = [];
const operations: { original: Promise<unknown>; outcome?: PromiseSettledResult<unknown> }[] = [];
const writes: { done: boolean; original: Promise<void>; complete(): void }[] = [];
const gates = new Set<(reason: unknown) => void>();
let diagnosticEvents: EventEmitter;
let retained: AggregateError | undefined;
let cleanupInProgress: Error | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  const operation: (typeof operations)[number] = { original };
  operations.push(operation);
  void original.then(
    (value) => {
      operation.outcome = { status: "fulfilled", value };
    },
    (reason: unknown) => {
      operation.outcome = { status: "rejected", reason };
    },
  );
  return original;
}
function acknowledge(callback: (error?: Error | null) => void): void {
  let resolve!: () => void, reject!: (error: unknown) => void;
  const original = own(
    new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    }),
  );
  const write = {
    done: false,
    original,
    complete: () => {
      if (write.done) throw new Error("Original stdio callback completed twice");
      write.done = true;
      try {
        callback(null);
        resolve();
      } catch (error) {
        reject(error);
        throw error;
      }
    },
  };
  writes.push(write);
  write.complete();
}
function capability(target: object, key: string, value: unknown): void {
  descriptors.push({ target, key, original: Object.getOwnPropertyDescriptor(target, key) });
  Object.defineProperty(target, key, { configurable: true, value });
}
beforeEach(() => {
  if (cleanupInProgress !== undefined)
    retained ??= new AggregateError([cleanupInProgress], "Original entry cleanup is unknown");
  if (retained !== undefined) throw retained;
  expect(
    operations.length + writes.length + gates.size + descriptors.length + calls.denied.length,
  ).toBe(0);
  vi.resetModules();
  calls.ensureDaemon.mockReset().mockResolvedValue("ready");
  calls.stopDaemon.mockReset().mockResolvedValue("stop result");
  for (const call of [calls.runChat, calls.runResume, calls.runRealHunt, calls.runTui])
    call.mockReset().mockResolvedValue(0);
  const root = resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "entry-arguments-ram");
  for (const [name, value] of Object.entries({
    CODANT_DATA_DIR: root,
    CODANT_CONFIG_FILE: resolve(root, "config.toml"),
    CODANT_AUTH_FILE: resolve(root, "auth.toml"),
    TEMP: root,
    TMP: root,
  }))
    vi.stubEnv(name, value);
  vi.stubGlobal("fetch", calls.deny);
  stdout = "";
  stderr = "";
  diagnosticEvents = new EventEmitter();
  vi.spyOn(process.stderr, "on").mockImplementation((name, listener) => {
    diagnosticEvents.on(name, listener);
    return process.stderr;
  });
  vi.spyOn(process.stderr, "once").mockImplementation((name, listener) => {
    diagnosticEvents.once(name, listener);
    return process.stderr;
  });
  vi.spyOn(process.stderr, "removeListener").mockImplementation((name, listener) => {
    diagnosticEvents.removeListener(name, listener);
    return process.stderr;
  });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    stdout += String(chunk);
    const complete = typeof encoding === "function" ? encoding : callback;
    if (complete !== undefined) acknowledge(complete);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk, encoding, callback) => {
    stderr += String(chunk);
    const complete = typeof encoding === "function" ? encoding : callback;
    if (complete !== undefined) acknowledge(complete);
    return true;
  });
  // Capture the command's exit without terminating the test process.
  vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  process.exitCode = undefined;
});
afterEach(async ({ task }) => {
  if (retained !== undefined) throw retained;
  if (cleanupInProgress !== undefined) throw cleanupInProgress;
  cleanupInProgress = new Error("Original entry cleanup is still in progress");
  const originalFailure =
    task.result?.errors?.[0] ?? new Error("Original hunt gate retired before confirmation");
  for (const retire of [...gates]) retire(originalFailure);
  const failures: unknown[] = [];
  for (const result of await Promise.allSettled(operations.map(({ original }) => original)))
    if (result.status === "rejected") failures.push(result.reason);
  if (
    operations.some(({ outcome }) => outcome === undefined) ||
    writes.some(({ done }) => !done) ||
    gates.size ||
    diagnosticEvents.eventNames().length
  )
    failures.push(new Error("Original entry work is not closed"));
  failures.push(...calls.denied);
  if (failures.length) {
    retained = new AggregateError(failures, "Entry argument fixture retains original owners");
    throw retained;
  }
  for (const { target, key, original } of [...descriptors].reverse()) {
    if (original) Object.defineProperty(target, key, original);
    else Reflect.deleteProperty(target, key);
  }
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  descriptors.length = 0;
  operations.length = 0;
  writes.length = 0;
  cleanupInProgress = undefined;
});

async function run(args: string[]): Promise<void> {
  process.argv = [process.execPath, "codant", ...args];
  await own(import("../src/index.js"));
}

describe("advertised entry arguments", () => {
  it.each([false, true])("routes stop with ascii=%s without launching a daemon", async (ascii) => {
    await run(ascii ? ["stop", "--ascii"] : ["stop"]);
    expect(calls.stopDaemon).toHaveBeenCalledExactlyOnceWith(undefined, ascii);
    expect(calls.ensureDaemon).not.toHaveBeenCalled();
    expect(calls.runTui).not.toHaveBeenCalled();
    expect(stdout).toBe("stop result\n");
    expect(stderr).toBe("");
    expect(process.exitCode).toBeUndefined();
  });

  it.each([["--ascii", "--ascii"], ["--mode", "auto"], ["other"]])(
    "rejects stop arguments %j before touching the lock",
    async (...args) => {
      await run(["stop", ...args]);
      expect(stderr).toContain("Unexpected arguments");
      expect(process.exitCode).toBe(1);
      expect(calls.stopDaemon).not.toHaveBeenCalled();
    },
  );

  it("awaits real hunt output and uses its exit code without terminating stdout", async () => {
    let resolve!: (value: number | PromiseLike<number>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<number>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    own(promise);
    const result = { promise, resolve, reject };
    const retire = (reason: unknown) => {
      if (gates.delete(retire)) result.reject(reason);
    };
    const release = () => {
      if (!gates.delete(retire)) throw new Error("Original hunt gate is no longer pending");
      result.resolve(130);
    };
    gates.add(retire);
    capability(process.stdin, "isTTY", false);
    capability(process.stdout, "isTTY", false);
    capability(process.stderr, "isTTY", false);
    const stdoutEnded = process.stdout.writableEnded;
    calls.runRealHunt.mockReturnValueOnce(result.promise);
    const completed = own(run(["hunt", "task"]));
    try {
      await vi.waitFor(() =>
        expect(calls.runRealHunt).toHaveBeenCalledExactlyOnceWith("task", undefined, {}),
      );
      expect(process.exit).not.toHaveBeenCalled();
      release();
      await completed;
      expect(process.exit).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(130);
      expect(process.stdout.writableEnded).toBe(stdoutEnded);
    } catch (error) {
      retire(error);
      throw error;
    }
  });
  it.each([["--mode", "plan"], ["--mode=plan"]])(
    "passes combined flags to the TTY entry: %j",
    async (...mode) => {
      vi.stubEnv("TERM", "xterm-256color");
      capability(process.stdin, "isTTY", true);
      capability(process.stdin, "setRawMode", () => process.stdin);
      capability(process.stdout, "isTTY", true);
      capability(process.stdout, "columns", 120);
      capability(process.stdout, "rows", 40);
      await run([...mode, "-c", "--ascii", "--no-animation"]);
      expect(calls.runTui).toHaveBeenCalledWith(
        { mode: "plan", continueLast: true, ascii: true, animation: false },
        "0.0.1",
      );
      expect(stderr).toBe("");
      expect(process.exit).toHaveBeenCalledWith(0);
    },
  );
  it.each([["--mode", "plan"], ["--mode=confirm"], ["--mode", "auto", "--ascii", "-c"]])(
    "accepts interactive flags without a TTY: %j",
    async (...args) => {
      await run(args);
      expect(stdout).toContain("Usage: codant");
      expect(stderr).toBe("");
      expect(process.exitCode).not.toBe(1);
      expect(calls.ensureDaemon).not.toHaveBeenCalled();
    },
  );

  it.each(["chat", "resume"])("routes %s --mode plan to the existing API", async (command) => {
    capability(process.stdin, "isTTY", false);
    capability(process.stdout, "isTTY", false);
    await run([command, "--mode", "plan"]);
    expect(stderr).toBe("");
    expect(command === "chat" ? calls.runChat : calls.runResume).toHaveBeenCalledWith("plan");
    expect(process.exit).toHaveBeenCalledWith(0);
  });

  it.each(["chat", "resume"])(
    "rejects malformed %s flags before daemon startup",
    async (command) => {
      await run([command, "--mode", "invalid"]);
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain("plan|confirm|auto|full");
      expect(calls.ensureDaemon).not.toHaveBeenCalled();
      expect(calls.runChat).not.toHaveBeenCalled();
      expect(calls.runResume).not.toHaveBeenCalled();
      expect(calls.runRealHunt).not.toHaveBeenCalled();
      expect(calls.runTui).not.toHaveBeenCalled();
    },
  );

  it("rejects surplus chat arguments before daemon startup", async () => {
    await run(["chat", "unexpected"]);
    expect(stderr).toContain("Unexpected arguments");
    expect(process.exitCode).toBe(1);
    expect(calls.ensureDaemon).not.toHaveBeenCalled();
    expect(calls.runChat).not.toHaveBeenCalled();
    expect(calls.runResume).not.toHaveBeenCalled();
    expect(calls.runRealHunt).not.toHaveBeenCalled();
    expect(calls.runTui).not.toHaveBeenCalled();
  });

  it.each([["--mode"], ["--mode="], ["--mode", "plan", "--bogus"]])(
    "rejects invalid bare flags without side effects: %j",
    async (...args) => {
      await run(args);
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain("codant:");
      expect(calls.ensureDaemon).not.toHaveBeenCalled();
      expect(calls.runTui).not.toHaveBeenCalled();
      expect(calls.runChat).not.toHaveBeenCalled();
      expect(calls.runResume).not.toHaveBeenCalled();
      expect(calls.runRealHunt).not.toHaveBeenCalled();
    },
  );
});

describe("interactive command entry", () => {
  it.each([
    ["chat", false],
    ["resume", false],
    ["chat", true],
    ["resume", true],
  ])(
    "routes modern TTY %s through the existing TUI (display flags: %s)",
    async (command, flags) => {
      vi.stubEnv("TERM", "xterm-256color");
      capability(process.stdin, "isTTY", true);
      capability(process.stdin, "setRawMode", () => process.stdin);
      capability(process.stdout, "isTTY", true);
      capability(process.stdout, "columns", 120);
      capability(process.stdout, "rows", 40);
      calls.runTui.mockResolvedValueOnce(130);
      await run([command, "--mode=plan", ...(flags ? ["--ascii", "--no-animation"] : [])]);
      expect(calls.runTui).toHaveBeenCalledExactlyOnceWith(
        {
          animation: !flags,
          ascii: flags,
          mode: "plan",
          ...(command === "resume" ? { continueLast: true } : {}),
        },
        "0.0.1",
      );
      expect(process.exit).toHaveBeenCalledExactlyOnceWith(130);
      expect(calls.ensureDaemon).not.toHaveBeenCalled();
      expect(calls.runChat).not.toHaveBeenCalled();
      expect(calls.runResume).not.toHaveBeenCalled();
      expect(stdout).toBe("");
      expect(stderr).toBe("");
    },
  );

  it.each([
    ["chat", false, "xterm-256color"],
    ["resume", true, "dumb"],
  ])(
    "rejects %s display flags before daemon startup on an unsupported terminal",
    async (command, tty, term) => {
      vi.stubEnv("TERM", term);
      capability(process.stdin, "isTTY", tty);
      capability(process.stdin, "setRawMode", () => process.stdin);
      capability(process.stdout, "isTTY", tty);
      capability(process.stdout, "columns", 120);
      capability(process.stdout, "rows", 40);
      await run([command, "--ascii", "--no-animation"]);
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain("require an interactive ANSI/VT terminal");
      expect(stdout).toBe("");
      expect(calls.ensureDaemon).not.toHaveBeenCalled();
      expect(calls.runTui).not.toHaveBeenCalled();
      expect(calls.runChat).not.toHaveBeenCalled();
      expect(calls.runResume).not.toHaveBeenCalled();
    },
  );

  it.each(["chat", "resume"])("does not start legacy %s on a dumb TTY", async (command) => {
    vi.stubEnv("TERM", "dumb");
    capability(process.stdin, "isTTY", true);
    capability(process.stdin, "setRawMode", () => process.stdin);
    capability(process.stdout, "isTTY", true);
    capability(process.stdout, "columns", 120);
    capability(process.stdout, "rows", 40);
    await run([command]);
    expect(stdout).toContain("TERM=dumb");
    expect(stderr).toBe("");
    expect(calls.ensureDaemon).not.toHaveBeenCalled();
    expect(calls.runTui).not.toHaveBeenCalled();
    expect(calls.runChat).not.toHaveBeenCalled();
    expect(calls.runResume).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
  });
});
