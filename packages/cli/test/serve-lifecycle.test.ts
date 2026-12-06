import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  start: vi.fn(),
  classify: vi.fn(),
  skillHost: vi.fn(() => undefined),
  checkerHost: vi.fn(() => undefined),
  takeChannel: vi.fn(),
  report: vi.fn(),
  closeChannel: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("External serve fixture IO forbidden");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: f.denied,
  spawnSync: f.denied,
  exec: f.denied,
  execSync: f.denied,
  execFile: f.denied,
  execFileSync: f.denied,
  fork: f.denied,
}));
vi.mock("@codant/api/daemon", () => ({
  startDaemon: f.start,
  classifyDaemonStartupFailure: f.classify,
}));
// Plain Node supplies neither host capability; their assembly is outside this lifecycle case.
vi.mock("@codant/api/skill-import-entry", () => ({ cliSkillGithubImporterHost: f.skillHost }));
vi.mock("@codant/api/checker-host-entry", () => ({ cliHuntCheckerHostSource: f.checkerHost }));
vi.mock("../src/startup-child-diagnostic.js", () => ({
  takeStartupDiagnosticChannel: f.takeChannel,
}));
const argv = process.argv,
  exitCode = process.exitCode;
const handlers = new Map<string, () => void>();
let output = "",
  errors = "";
let retained: AggregateError | undefined,
  cleanupStarted = false;
let stderrErrors = 0,
  stderrCloses = 0;
let signalReady: (() => void) | undefined;
const work = new Map<Promise<unknown>, { settled: boolean; rejected: boolean; reason: unknown }>();
const expected = new Map<Promise<unknown>, unknown>();
const writes: { original: Promise<undefined>; done: boolean }[] = [];
function own<T>(original: Promise<T>): Promise<T> {
  const state = { settled: false, rejected: false, reason: undefined as unknown };
  work.set(original, state);
  void original.then(
    () => {
      state.settled = true;
    },
    (reason: unknown) => {
      state.settled = true;
      state.rejected = true;
      state.reason = reason;
    },
  );
  return original;
}
function acknowledge(callback: (error?: Error | null) => void): void {
  let resolve!: (value: undefined) => void, reject!: (cause: unknown) => void;
  const original = own(
    new Promise<undefined>((done, fail) => {
      resolve = done;
      reject = fail;
    }),
  );
  const write = { original, done: false };
  writes.push(write);
  if (write.done) throw new Error("Original write callback completed twice");
  write.done = true;
  try {
    callback(null);
    resolve(undefined);
  } catch (cause) {
    reject(cause);
    throw cause;
  }
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(cleanupStarted).toBe(false);
  expect(signalReady).toBeUndefined();
  expect(work.size + expected.size + writes.length + handlers.size).toBe(0);
  vi.resetModules();
  f.denied.mockClear();
  vi.stubGlobal("fetch", f.denied);
  const root = join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "serve-ram");
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.json"));
  stderrErrors = process.stderr.listenerCount("error");
  stderrCloses = process.stderr.listenerCount("close");
  f.start.mockReset();
  f.classify.mockReset();
  f.skillHost.mockClear();
  f.checkerHost.mockClear();
  f.takeChannel.mockReset().mockReturnValue(undefined);
  f.report.mockReset();
  f.closeChannel.mockReset();
  handlers.clear();
  output = errors = "";
  process.argv = [process.execPath, "codant", "serve"];
  process.exitCode = undefined;
  const on = process.on;
  vi.spyOn(process, "on").mockImplementation(function (event, listener) {
    if (event === "SIGINT" || event === "SIGTERM") {
      handlers.set(event, listener);
      return process;
    }
    return on.call(process, event, listener);
  });
  const remove = process.removeListener;
  vi.spyOn(process, "removeListener").mockImplementation(function (event, listener) {
    if ((event === "SIGINT" || event === "SIGTERM") && handlers.get(event) === listener) {
      handlers.delete(event);
      return process;
    }
    return remove.call(process, event, listener);
  });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encoding, callback) => {
    output += String(chunk);
    if (
      String(chunk) ===
      JSON.stringify({ ready: true, instanceId: "owner", pid: process.pid }) + "\n"
    ) {
      if (signalReady === undefined) throw new Error("Original serve ready gate missing");
      signalReady();
    }
    const complete = typeof encoding === "function" ? encoding : callback;
    if (complete !== undefined) acknowledge(complete);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk, encoding, callback) => {
    errors += String(chunk);
    const complete = typeof encoding === "function" ? encoding : callback;
    if (complete !== undefined) acknowledge(complete);
    return true;
  });
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("forced exit forbidden");
  });
  vi.spyOn(process, "kill").mockImplementation(() => {
    throw new Error("kill forbidden");
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  if (cleanupStarted) throw new Error("Original serve cleanup already started");
  cleanupStarted = true;
  try {
    for (const [original, state] of work) {
      if (!state.settled) throw new Error("Original serve work pending", { cause: original });
      if (state.rejected && (!expected.has(original) || expected.get(original) !== state.reason))
        throw state.reason;
    }
    for (const [original, cause] of expected) {
      const state = work.get(original);
      expect(state).toMatchObject({ settled: true, rejected: true, reason: cause });
      expect(state?.reason).toBe(cause);
      await expect(original).rejects.toBe(cause);
    }
    expect(writes.every((write) => write.done)).toBe(true);
    for (const write of writes) await write.original;
    expect(handlers.size).toBe(0);
    expect(process.stderr.listenerCount("error")).toBe(stderrErrors);
    expect(process.stderr.listenerCount("close")).toBe(stderrCloses);
    expect(f.denied).not.toHaveBeenCalled();
  } catch (cause) {
    retained = new AggregateError([cause], "Original serve fixture retained", { cause });
    throw retained;
  }
  process.argv = argv;
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  work.clear();
  expected.clear();
  writes.length = 0;
  signalReady = undefined;
  cleanupStarted = false;
});
it.each([false, true])(
  "reports a direct startup error (explicit recovery: %s)",
  async (recover) => {
    if (recover) process.argv.push("--recover-lock");
    const error = new Error("fixture startup error");
    const original = own(Promise.reject(error));
    expected.set(original, error);
    f.start.mockReturnValue(original);
    f.takeChannel.mockReturnValue({ report: f.report, close: f.closeChannel });
    await own(import("../src/index.js"));
    expect(f.start).toHaveBeenCalledExactlyOnceWith(
      recover ? { captureStderr: true, recoverDaemonLock: true } : { captureStderr: true },
    );
    expect(f.classify).toHaveBeenCalledExactlyOnceWith(error);
    expect(f.report).toHaveBeenCalledExactlyOnceWith(error, undefined);
    expect(f.closeChannel).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  },
);

it("does not report host construction failures as daemon configuration facts", async () => {
  f.takeChannel.mockReturnValue({ report: f.report, close: f.closeChannel });
  f.skillHost.mockImplementationOnce(() => {
    throw new Error("fixture host failure");
  });
  await own(import("../src/index.js"));
  expect(f.start).not.toHaveBeenCalled();
  expect(f.report).not.toHaveBeenCalled();
  expect(f.closeChannel).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(1);
});

it.each(["idle", "rpc", "signal", "failed", "repeated"])(
  "serve lifecycle awaits %s completion without OS signals",
  async (reason) => {
    let resolveCompletion!: (value: undefined) => void, rejectCompletion!: (cause: unknown) => void;
    const originalClosed = own(
      new Promise<undefined>((resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      }),
    );
    const completion = {
      promise: originalClosed,
      resolve: resolveCompletion,
      reject: rejectCompletion,
    };
    const close = vi.fn(() => completion.promise);
    f.start.mockImplementation(() =>
      own(
        Promise.resolve({
          instanceId: "owner",
          endpoint: "unused",
          closed: completion.promise,
          close,
        }),
      ),
    );
    let resolveReady!: (value: undefined) => void;
    const ready = own(
      new Promise<undefined>((resolve) => {
        resolveReady = resolve;
      }),
    );
    let readySeen = false;
    signalReady = () => {
      if (readySeen) throw new Error("Original serve ready gate completed twice");
      readySeen = true;
      resolveReady(undefined);
    };
    let completed = false;
    const imported = own(import("../src/index.js"));
    const run = own(
      imported.then(() => {
        completed = true;
      }),
    );
    const endedBeforeReady = (cause?: unknown): never => {
      throw new Error(`Original serve entry settled before ready\n${errors}`, {
        cause: {
          original: cause,
          imported,
          importState: { ...work.get(imported) },
          runState: { ...work.get(run) },
        },
      });
    };
    const ended = own(
      run.then(() => {
        if (!readySeen) endedBeforeReady();
      }, endedBeforeReady),
    );
    await Promise.race([ready, ended]);
    expect(output).toContain('"ready":true');
    expect(f.skillHost.mock.calls).toEqual([[]]);
    expect(f.checkerHost.mock.calls).toEqual([[]]);
    expect(f.start).toHaveBeenCalledWith({ captureStderr: true });
    expect(completed).toBe(false);
    const stop = handlers.get("SIGTERM");
    expect(stop).toBeTypeOf("function");
    if (reason === "signal" || reason === "repeated") stop?.();
    if (reason === "repeated") {
      stop?.();
      expect(close).toHaveBeenCalledTimes(2);
      expect(completed).toBe(false);
      expect(process.on).toHaveBeenCalledWith("SIGINT", stop);
      expect(process.on).toHaveBeenCalledWith("SIGTERM", stop);
    }
    const failure = new Error("fixture close failure");
    if (reason === "failed") completion.reject(failure);
    else completion.resolve(undefined);
    await run;
    expect(completed).toBe(true);
    expect(close).toHaveBeenCalledTimes(reason === "repeated" ? 2 : reason === "signal" ? 1 : 0);
    expect(process.removeListener).toHaveBeenCalledWith("SIGINT", stop);
    expect(process.removeListener).toHaveBeenCalledWith("SIGTERM", stop);
    expect(process.exit).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
    if (reason === "failed") {
      await expect(originalClosed).rejects.toBe(failure);
      expect(process.exitCode).toBe(1);
      expect(errors).toBe("codant: fixture close failure\n");
      expected.set(originalClosed, failure);
    } else {
      expect(process.exitCode).not.toBe(1);
      expect(errors).toBe("");
    }
  },
);
