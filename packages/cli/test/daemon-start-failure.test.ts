import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  mkdir: vi.fn(),
  open: vi.fn(() => 17),
  close: vi.fn(),
  spawn: vi.fn(),
  probes: [] as string[],
  sockets: [] as {
    socket: EventEmitter & { destroy: ReturnType<typeof vi.fn> };
    firstClose: Promise<void>;
    closed: boolean;
  }[],
}));
vi.mock("node:fs", () => ({ mkdirSync: f.mkdir, openSync: f.open, closeSync: f.close }));
vi.mock("@codant/api/client", async () => ({
  ...(await import("../../core/src/sqlite-runtime.js")),
  daemonPaths: (directory: string | undefined) => {
    if (directory !== (process.platform === "win32" ? "D:/fake-start" : "/fake-start"))
      throw new Error("unexpected daemon fixture root");
    return { directory: directory + "/run", endpoint: "fake-endpoint", lock: "fake-lock" };
  },
  requestDaemonShutdown: () => {
    throw new Error("unexpected daemon shutdown");
  },
}));
vi.mock("node:fs/promises", () => ({
  readFile: () => {
    throw new Error("unexpected lock read");
  },
  unlink: () => {
    throw new Error("deletion forbidden");
  },
}));
vi.mock("node:child_process", () => ({ spawn: f.spawn }));
vi.mock("node:net", () => ({
  connect: () => {
    // Finite RAM transport: the same socket closes after its own destroy.
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    let resolveClose!: () => void;
    const firstClose = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    void firstClose.catch(() => undefined);
    const record = { socket, firstClose, closed: false };
    socket.once("close", () => {
      record.closed = true;
      resolveClose();
    });
    socket.destroy.mockImplementation(() => {
      if (socket.destroy.mock.calls.length !== 1) throw new Error("RAM socket destroyed twice");
      queueMicrotask(() => socket.emit("close"));
    });
    f.sockets.push(record);
    const state = f.probes.shift() ?? "ready";
    if (state !== "hold")
      queueMicrotask(() =>
        state === "ready"
          ? socket.emit("connect")
          : socket.emit("error", Object.assign(new Error("fake private detail"), { code: state })),
      );
    return socket;
  },
}));
import { ensureDaemon, probeEndpoint } from "../src/daemon-spawn.js";
import {
  STARTUP_CHANNEL_ENV,
  describeStartupDiagnostic,
  encodeStartupDiagnostic,
} from "@codant/api/startup-diagnostic";

let child: EventEmitter & {
  unref: ReturnType<typeof vi.fn>;
  stdio?: ((EventEmitter & { destroy: ReturnType<typeof vi.fn> }) | null)[];
};
let childClose: Promise<void>,
  childClosed = false;
let diagnostics = "",
  retained: AggregateError | undefined,
  cleanupStarted = false;
const work = new Map<Promise<unknown>, { settled: boolean; rejected: boolean; reason: unknown }>();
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
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(cleanupStarted).toBe(false);
  expect(work.size).toBe(0);
  vi.useFakeTimers();
  vi.clearAllMocks();
  diagnostics = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk, encoding, callback) => {
    diagnostics += String(chunk);
    const complete = typeof encoding === "function" ? encoding : callback;
    complete?.(null);
    return true;
  });
  f.probes.length = 0;
  f.sockets.length = 0;
  f.mkdir.mockReset();
  f.open.mockReset().mockReturnValue(17);
  f.close.mockReset();
  child = Object.assign(new EventEmitter(), { unref: vi.fn() });
  childClosed = false;
  childClose = new Promise<void>((resolve) => {
    child.once("close", () => {
      childClosed = true;
      resolve();
    });
  });
  void childClose.catch(() => undefined);
  child.once("exit", () => queueMicrotask(() => child.emit("close")));
  f.spawn.mockReset().mockImplementation(() => {
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  if (cleanupStarted) throw new Error("Original startup cleanup already started");
  cleanupStarted = true;
  try {
    for (const [original, state] of work) {
      if (!state.settled) throw new Error("Original startup work pending", { cause: original });
      if (state.rejected) throw state.reason;
      await original;
    }
    for (const record of f.sockets) {
      expect(record.socket.destroy).toHaveBeenCalledOnce();
      expect(record.closed).toBe(true);
      await record.firstClose;
    }
    if (f.spawn.mock.results.some((result) => result.type === "return" && result.value === child)) {
      expect(childClosed).toBe(true);
      await childClose;
    }
    expect(vi.getTimerCount()).toBe(0);
  } catch (cause) {
    retained = new AggregateError([cause], "Original startup RAM graph retained", { cause });
    throw retained;
  }
  work.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  cleanupStarted = false;
});
const options = {
  dataDirectory: process.platform === "win32" ? "D:/fake-start" : "/fake-start",
  entryPath: "fake-entry",
  timeoutMs: 1000,
  pollMs: 10,
};

// Parent-FD open/close injections retired; exact original body remains in the wx before image.
it.each(["mkdir", "spawn"] as const)(
  "startup failure contains synchronous %s errors",
  async (at) => {
    f.probes.push("ENOENT", "ENOENT");
    const failure = new Error("fake private detail");
    f[at].mockImplementation(() => {
      throw failure;
    });
    const running = own(ensureDaemon(options));
    await vi.advanceTimersByTimeAsync(0);
    expect(await running).toBe("failed");
    expect(f[at].mock.results[0]?.value).toBe(failure);
    expect(f.open).not.toHaveBeenCalled();
    expect(f.close).not.toHaveBeenCalled();
    expect(diagnostics).toContain("codant logs list --offline");
    expect(diagnostics).not.toContain(failure.message);
    if (at === "mkdir") expect(f.spawn).not.toHaveBeenCalled();
  },
);
it("uses a competing ready daemon after a synchronous spawn error without respawning", async () => {
  f.probes.push("ENOENT", "ready");
  f.spawn.mockImplementation(() => {
    throw new Error("fixture spawn error");
  });
  const notices: string[] = [];
  const running = own(
    ensureDaemon({ ...options, onStartupNotice: (notice) => notices.push(notice) }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(await running).toBe("existing");
  expect(f.spawn).toHaveBeenCalledOnce();
  expect(notices).toEqual([]);
});
it("startup failure handles child error without an unhandled emitter exception", async () => {
  f.probes.push("ENOENT", "ENOENT");
  f.spawn.mockImplementation(() => child);
  const running = own(ensureDaemon(options));
  await vi.advanceTimersByTimeAsync(0);
  expect(child.listenerCount("error")).toBeGreaterThan(0);
  const failure = new Error("fake private detail");
  child.emit("error", failure);
  child.emit("close"); // Original RAM child, not a process kill or production cleanup.
  expect(await running).toBe("failed");
  expect(f.open).not.toHaveBeenCalled();
  expect(f.close).not.toHaveBeenCalled();
  expect(diagnostics).toContain("codant logs list --offline");
  expect(diagnostics).not.toContain(failure.message);
});
it("uses a competing ready daemon after an asynchronous spawn error without respawning", async () => {
  f.probes.push("ENOENT", "ready");
  f.spawn.mockImplementation(() => child);
  const notices: string[] = [];
  const running = own(
    ensureDaemon({ ...options, onStartupNotice: (notice) => notices.push(notice) }),
  );
  await vi.advanceTimersByTimeAsync(0);
  child.emit("error", new Error("fixture spawn error"));
  child.emit("close");
  expect(await running).toBe("existing");
  expect(f.spawn).toHaveBeenCalledOnce();
  expect(notices).toEqual([]);
});
it("startup failure uses an optional private diagnostic pipe without a parent log fd", async () => {
  f.probes.push("ENOENT", "ready");
  const running = own(ensureDaemon(options));
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(10);
  expect(await running).toBe("spawned");
  expect(f.mkdir).toHaveBeenCalledWith(expect.any(String), { recursive: true, mode: 0o700 });
  expect(f.open).not.toHaveBeenCalled();
  expect(f.close).not.toHaveBeenCalled();
  expect(f.spawn).toHaveBeenCalledWith(process.execPath, ["fake-entry", "serve"], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore", "pipe"],
    cwd: process.cwd(),
    env: {
      ...process.env,
      CODANT_DATA_DIR: options.dataDirectory,
      [STARTUP_CHANNEL_ENV]: "1",
    },
  });
  expect(child.unref).toHaveBeenCalledOnce();
  expect(() => child.emit("error", new Error("late fake error"))).not.toThrow();
  expect(f.sockets.every(({ socket }) => socket.destroy.mock.calls.length === 1)).toBe(true);
  expect(diagnostics).not.toContain("后台启动");
  expect(diagnostics).not.toContain("private");
  expect(vi.getTimerCount()).toBe(0);
  child.emit("close"); // Finite RAM child lifetime only.
});
it.each(["EACCES", "EBUSY", "hold"])("startup failure does not spawn on %s", async (state) => {
  f.probes.push(state);
  const running = ensureDaemon(options);
  await vi.runAllTimersAsync();
  expect(await running).toBe("failed");
  expect(f.spawn).not.toHaveBeenCalled();
  expect(diagnostics).toContain("确认无后台后可运行 codant serve 查看诊断");
});
it("startup failure preserves existing and a competing winner after child exit", async () => {
  expect(await ensureDaemon(options)).toBe("existing");
  expect(f.spawn).not.toHaveBeenCalled();
  f.probes.push("ECONNREFUSED", "ENOENT", "ready");
  const running = ensureDaemon(options);
  await vi.advanceTimersByTimeAsync(0);
  child.emit("exit", 1);
  await vi.runAllTimersAsync();
  expect(await running).toBe("spawned");
});

function diagnosticPipe() {
  const pipe = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  let closed = false;
  pipe.once("close", () => {
    closed = true;
  });
  pipe.destroy.mockImplementation(() => {
    if (!closed) queueMicrotask(() => pipe.emit("close"));
    return pipe;
  });
  child.stdio = [null, null, null, pipe];
  return pipe;
}

const startupDiagnostic = { version: 1, kind: "user_config_invalid" } as const;
it("freezes the child environment and shows a confirmed directory only to the interactive owner", async () => {
  const previous = process.env.CODANT_CONFIG_FILE;
  process.env.CODANT_CONFIG_FILE = "original-config";
  try {
    f.probes.push(...Array<string>(12).fill("ENOENT"));
    const pipe = diagnosticPipe(),
      progress: string[] = [],
      notices: string[] = [];
    const running = own(
      ensureDaemon({
        ...options,
        timeoutMs: 100,
        onStartupProgress: (message) => progress.push(message),
        onStartupNotice: (message) => notices.push(message),
      }),
    );
    process.env.CODANT_CONFIG_FILE = "changed-config";
    await vi.advanceTimersByTimeAsync(0);
    const childOptions = f.spawn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
    expect(childOptions.env.CODANT_CONFIG_FILE).toBe("original-config");
    expect(childOptions.env.CODANT_DATA_DIR).toBe(options.dataDirectory);
    pipe.emit(
      "data",
      encodeStartupDiagnostic({ version: 1, kind: "command_rule_ancestor", depth: 1 }),
    );
    pipe.emit("end");
    pipe.emit("close");
    child.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(await running).toBe("failed");
    expect(progress.join()).toContain("fake-start");
    expect(notices.join()).toContain("fake-start");
    expect(diagnostics).not.toContain("fake-start");
  } finally {
    if (previous === undefined) delete process.env.CODANT_CONFIG_FILE;
    else process.env.CODANT_CONFIG_FILE = previous;
  }
});

it("does not expose a directory in noninteractive startup stderr", async () => {
  f.probes.push(...Array<string>(12).fill("ENOENT"));
  const pipe = diagnosticPipe();
  const running = own(ensureDaemon({ ...options, timeoutMs: 100 }));
  await vi.advanceTimersByTimeAsync(0);
  pipe.emit(
    "data",
    encodeStartupDiagnostic({ version: 1, kind: "command_rule_ancestor", depth: 1 }),
  );
  pipe.emit("end");
  pipe.emit("close");
  child.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(await running).toBe("failed");
  expect(diagnostics).toContain("安全检查未通过");
  expect(diagnostics).not.toContain("fake-start");
});

it("bounds startup polling by elapsed time if the wall clock moves back", async () => {
  f.probes.push(...Array<string>(15).fill("ENOENT"));
  const settled = vi.fn();
  const running = own(ensureDaemon({ ...options, timeoutMs: 100 }).then(settled));
  await vi.advanceTimersByTimeAsync(20);
  const readWallClock = Date.now;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => readWallClock() - 60_000);
  try {
    await vi.advanceTimersByTimeAsync(79);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith("failed");
    expect(f.spawn).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
    child.emit("exit", 1);
    await vi.runAllTimersAsync();
    await running;
  }
});

it("reports a complete early diagnostic as an exited candidate", async () => {
  f.probes.push("ENOENT", "ENOENT", "ready");
  const pipe = diagnosticPipe(),
    progress: string[] = [];
  const running = own(
    ensureDaemon({ ...options, onStartupProgress: (message) => progress.push(message) }),
  );
  await vi.advanceTimersByTimeAsync(0);
  pipe.emit("data", encodeStartupDiagnostic(startupDiagnostic));
  pipe.emit("end");
  pipe.emit("close");
  child.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(10);
  expect(progress).toHaveLength(1);
  expect(progress[0]).toContain("本次后台启动进程已退出");
  expect(progress[0]).toContain(describeStartupDiagnostic(startupDiagnostic));
  await vi.advanceTimersByTimeAsync(10);
  expect(await running).toBe("spawned");
  expect(diagnostics).not.toContain("后台启动");
  expect(diagnostics).not.toContain("private");
});

it("reports an exited candidate while still waiting for a competing daemon", async () => {
  f.probes.push("ENOENT", "ENOENT", "ENOENT", "ready");
  const pipe = diagnosticPipe(),
    progress: string[] = [],
    notices: string[] = [];
  const running = own(
    ensureDaemon({
      ...options,
      onStartupProgress: (message) => progress.push(message),
      onStartupNotice: (message) => notices.push(message),
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  child.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(10);
  expect(progress).toEqual(["本次后台启动进程已退出，正在检查是否已有其他后台服务…"]);
  expect(work.get(running)?.settled).toBe(false);
  pipe.emit("data", encodeStartupDiagnostic(startupDiagnostic));
  pipe.emit("end");
  pipe.emit("close");
  await vi.advanceTimersByTimeAsync(10);
  expect(progress[1]).toContain(describeStartupDiagnostic(startupDiagnostic));
  expect(progress[1]).toContain("仍在检查");
  await vi.advanceTimersByTimeAsync(10);
  expect(await running).toBe("spawned");
  expect(notices).toEqual([]);
  expect(progress).toHaveLength(2);
});

it("keeps invalid child output private and ignores a progress callback failure", async () => {
  f.probes.push("ENOENT", "ENOENT", "ready");
  const pipe = diagnosticPipe(),
    progress: string[] = [];
  const running = own(
    ensureDaemon({
      ...options,
      onStartupProgress: (message) => {
        progress.push(message);
        throw new Error("private callback detail");
      },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  pipe.emit("data", Buffer.from("private-invalid\n"));
  pipe.emit("end");
  pipe.emit("close");
  child.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(10);
  expect(progress).toEqual(["本次后台启动进程已退出，正在检查是否已有其他后台服务…"]);
  await vi.advanceTimersByTimeAsync(10);
  expect(await running).toBe("spawned");
  expect(progress.join()).not.toContain("private");
  expect(diagnostics).toBe("");
});

it.each([0, null])("does not call a non-failed child exit a failure: %s", async (code) => {
  f.probes.push("ENOENT", "ENOENT", "ready");
  const progress: string[] = [];
  const running = own(ensureDaemon({ ...options, onStartupProgress: (s) => progress.push(s) }));
  await vi.advanceTimersByTimeAsync(0);
  child.emit("exit", code, code === null ? "SIGTERM" : null);
  await vi.advanceTimersByTimeAsync(20);
  expect(await running).toBe("spawned");
  expect(progress).toEqual([]);
});

it("accepts only the original child frame after pipe EOF, close and nonzero exit", async () => {
  f.probes.push("ENOENT", "ENOENT");
  const pipe = diagnosticPipe(),
    notices: string[] = [];
  const running = own(
    ensureDaemon({
      ...options,
      timeoutMs: 100,
      pollMs: 100,
      onStartupNotice: (s) => notices.push(s),
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const frame = encodeStartupDiagnostic(startupDiagnostic);
  pipe.emit("data", frame.subarray(0, 8));
  pipe.emit("data", frame.subarray(8));
  pipe.emit("end");
  pipe.emit("close");
  child.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(await running).toBe("failed");
  expect(notices).toEqual([describeStartupDiagnostic(startupDiagnostic)]);
  expect(pipe.destroy).not.toHaveBeenCalled();
  expect(f.spawn).toHaveBeenCalledOnce();
});

it.each(["malformed", "no-end", "no-close", "zero-exit", "pipe-error"])(
  "does not adopt incomplete or invalid original startup evidence: %s",
  async (scenario) => {
    f.probes.push("ENOENT", "ENOENT");
    const pipe = diagnosticPipe(),
      notices: string[] = [];
    const running = own(
      ensureDaemon({
        ...options,
        timeoutMs: 100,
        pollMs: 100,
        onStartupNotice: (s) => notices.push(s),
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    pipe.emit(
      "data",
      scenario === "malformed"
        ? Buffer.from("private-invalid\n")
        : encodeStartupDiagnostic(startupDiagnostic),
    );
    if (scenario === "pipe-error") pipe.emit("error", new Error("private-pipe-error"));
    if (scenario !== "no-end") pipe.emit("end");
    if (scenario !== "no-close") pipe.emit("close");
    child.emit("exit", scenario === "zero-exit" ? 0 : 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(await running).toBe("failed");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("本次后台启动未确认");
    expect(notices[0]).not.toContain("private");
    expect(notices[0]).not.toBe(describeStartupDiagnostic(startupDiagnostic));
    expect(pipe.destroy).toHaveBeenCalledTimes(scenario === "no-close" ? 1 : 0);
  },
);

it("prefers a ready competing endpoint over a failed child's diagnostic", async () => {
  f.probes.push("ENOENT", "ready");
  const pipe = diagnosticPipe(),
    notices: string[] = [];
  const running = own(
    ensureDaemon({
      ...options,
      timeoutMs: 100,
      pollMs: 100,
      onStartupNotice: (s) => notices.push(s),
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  pipe.emit("data", encodeStartupDiagnostic(startupDiagnostic));
  pipe.emit("end");
  pipe.emit("close");
  child.emit("exit", 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(await running).toBe("spawned");
  expect(notices).toEqual([]);
  expect(pipe.destroy).not.toHaveBeenCalled();
});

it("falls back only after a synchronous unsupported-extra-stdio validation failure", async () => {
  f.probes.push("ENOENT", "ready");
  f.spawn
    .mockImplementationOnce(() => {
      throw Object.assign(new TypeError("stdio[3] pipe unsupported"), {
        code: "ERR_INVALID_ARG_VALUE",
      });
    })
    .mockImplementationOnce(() => {
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
  const running = own(ensureDaemon(options));
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(10);
  expect(await running).toBe("spawned");
  expect(f.spawn).toHaveBeenCalledTimes(2);
  const fallback = f.spawn.mock.calls[1]?.[2] as { stdio: string; env: NodeJS.ProcessEnv };
  expect(fallback.stdio).toBe("ignore");
  expect(fallback.env[STARTUP_CHANNEL_ENV]).toBeUndefined();
  child.emit("close");
});

it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1])(
  "startup failure rejects invalid poll bounds %s",
  async (pollMs) => {
    f.probes.push("ENOENT");
    const running = ensureDaemon({ ...options, pollMs }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(await running).toBe("failed");
    expect(f.spawn).not.toHaveBeenCalled();
  },
);
it("startup failure clears completed public probe timers", async () => {
  expect(await probeEndpoint("fake-endpoint")).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
