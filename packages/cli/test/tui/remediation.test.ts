import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type * as Ink from "ink";
import type * as Net from "node:net";
import { LocalClipboard } from "@codant/api/local-clipboard";
import { ImageDraft } from "../../src/tui/image-draft.js";

const { spawnSentinel } = vi.hoisted(() => ({
  spawnSentinel: vi.fn(() => {
    throw new Error("Real daemon startup forbidden in TUI tests");
  }),
}));
const io = vi.hoisted(() => ({
  failures: [] as unknown[],
  deny: (): never => {
    const error = new Error("Lifecycle fixture forbids external IO or host process control");
    io.failures.push(error);
    throw error;
  },
}));
vi.mock("node:child_process", () => ({
  spawn: io.deny,
  spawnSync: io.deny,
  exec: io.deny,
  execSync: io.deny,
  execFile: io.deny,
  execFileSync: io.deny,
  fork: io.deny,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: io.deny,
  connect: io.deny,
  createServer: io.deny,
}));
vi.mock("ink", async (original) => {
  const actual = await original<typeof Ink>();
  return {
    ...actual,
    render: (...args: Parameters<typeof actual.render>) => {
      const options = args[1];
      if (options && typeof options === "object") {
        if ("stdout" in options && options.stdout) observeClose(options.stdout);
        if ("stdin" in options && options.stdin) observeClose(options.stdin);
      }
      const app = actual.render(...args);
      own(app.waitUntilExit());
      return app;
    },
  };
});
vi.mock("../../src/tui/useDaemon.js", async () => ({
  useDaemon: (await import("./daemon-fixture.js")).offlineDaemon,
}));
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: spawnSentinel }));

// ping mock：默认在途，可按用例 resolve（迟到探测/状态层用例按需放行）。
const pingDeferred: Array<{
  original: Promise<{ instanceId: string }>;
  settled: boolean;
  resolve: (value: { instanceId: string }) => void;
  reject: (error: Error) => void;
}> = [];

vi.mock("@codant/api/client", () => ({
  daemonEndpoint: vi.fn(() => "/codant-tui-test-absent-endpoint"),
  pingDaemon: vi.fn(() => {
    let resolve!: (value: { instanceId: string }) => void;
    let reject!: (error: Error) => void;
    const original = own(
      new Promise<{ instanceId: string }>((done, fail) => {
        resolve = done;
        reject = fail;
      }),
    );
    const probe = {
      original,
      settled: false,
      resolve: (value: { instanceId: string }) => {
        probe.settled = true;
        resolve(value);
      },
      reject: (error: Error) => {
        probe.settled = true;
        reject(error);
      },
    };
    pingDeferred.push(probe);
    return original;
  }),
}));

import { runTui } from "../../src/tui/session.js";
import * as Session from "../../src/tui/session.js";
import { fakeStdin, GateTarget, StandardTarget } from "./streams.js";

const operations: { original: Promise<unknown>; settled: boolean }[] = [];
const streams = new Map<
  NodeJS.ReadStream | NodeJS.WriteStream,
  { closed: boolean; original: Promise<void> }
>();
const runs: { input: NodeJS.ReadStream; original: Promise<number>; settled: boolean }[] = [];
const intervals = new Set<ReturnType<typeof setInterval>>();
const waits = new Set<{ timer: ReturnType<typeof setTimeout>; finish: () => void }>();
const actualRunTui = Session.runTui;
const actualClipboardClose = LocalClipboard.prototype.close;
const actualImageDrain = ImageDraft.prototype.drain;
const actualSetInterval = globalThis.setInterval;
const actualClearInterval = globalThis.clearInterval;
let retained: AggregateError | undefined;
let cleanupInProgress: Error | undefined;
let baseline:
  | {
      argv: string[];
      exitCode: typeof process.exitCode;
      descriptors: Map<"stdin" | "stdout" | "stderr", PropertyDescriptor | undefined>;
    }
  | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  const operation = { original, settled: false };
  operations.push(operation);
  void original.then(
    () => {
      operation.settled = true;
    },
    () => {
      operation.settled = true;
    },
  );
  return original;
}
function observeClose(stream: NodeJS.ReadStream | NodeJS.WriteStream): void {
  if (streams.has(stream)) return;
  const state = { closed: false, original: Promise.resolve() };
  state.original = new Promise<void>((done) => {
    const close = () => {
      if (!stream.closed) return;
      stream.off("close", close);
      state.closed = true;
      done();
    };
    stream.on("close", close);
  });
  streams.set(stream, state);
}
const sleep = (ms: number): Promise<void> =>
  own(
    new Promise((resolve) => {
      const wait = {
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        finish: () => {
          waits.delete(wait);
          resolve();
        },
      };
      wait.timer = setTimeout(wait.finish, ms);
      waits.add(wait);
    }),
  );

function asStream(target: GateTarget | StandardTarget): NodeJS.WriteStream {
  return target as unknown as NodeJS.WriteStream;
}

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  return own(
    new Promise((resolve, reject) => {
      const started = Date.now();
      const check = (): void => {
        if (predicate()) resolve();
        else if (Date.now() - started > timeoutMs) reject(new Error("waitFor timeout"));
        else setTimeout(check, 20);
      };
      check();
    }),
  );
}

beforeEach(async () => {
  if (cleanupInProgress !== undefined)
    retained ??= new AggregateError([cleanupInProgress], "Original lifecycle cleanup is unknown");
  if (retained !== undefined) throw retained;
  expect(
    operations.length +
      streams.size +
      runs.length +
      intervals.size +
      waits.size +
      pingDeferred.length,
  ).toBe(0);
  baseline = {
    argv: process.argv,
    exitCode: process.exitCode,
    descriptors: new Map(
      ["stdin", "stdout", "stderr"].map((name) => [
        name as "stdin" | "stdout" | "stderr",
        Object.getOwnPropertyDescriptor(process, name),
      ]),
    ),
  };
  const root = await mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "lifecycle-"));
  for (const [name, value] of Object.entries({
    NO_COLOR: "1",
    CODANT_DATA_DIR: root,
    CODANT_CONFIG_FILE: join(root, "config.toml"),
    CODANT_AUTH_FILE: join(root, "auth.toml"),
    TEMP: root,
    TMP: root,
  }))
    vi.stubEnv(name, value);
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.spyOn(LocalClipboard.prototype, "close").mockImplementation(function (this: LocalClipboard) {
    return own(actualClipboardClose.call(this));
  });
  vi.spyOn(ImageDraft.prototype, "drain").mockImplementation(function (this: ImageDraft) {
    return own(actualImageDrain.call(this));
  });
  const errors = new StandardTarget(120, 40);
  observeClose(asStream(errors));
  Object.defineProperty(process, "stderr", { configurable: true, value: asStream(errors) });
  vi.spyOn(globalThis, "setInterval").mockImplementation(((
    ...args: Parameters<typeof setInterval>
  ) => {
    const interval = actualSetInterval(...args);
    intervals.add(interval);
    return interval;
  }) as typeof setInterval);
  vi.spyOn(globalThis, "clearInterval").mockImplementation((interval) => {
    actualClearInterval(interval);
    intervals.delete(interval as ReturnType<typeof setInterval>);
  });
  vi.spyOn(Session, "runTui").mockImplementation((...args) => {
    const input = args[2]?.stdin ?? process.stdin;
    observeClose(input);
    observeClose(args[2]?.stdout ?? process.stdout);
    const original = own(actualRunTui(...args));
    const run = { input, original, settled: false };
    runs.push(run);
    void original.then(
      () => {
        run.settled = true;
      },
      () => {
        run.settled = true;
      },
    );
    return original;
  });
});

afterEach(async () => {
  if (retained !== undefined) throw retained;
  if (cleanupInProgress !== undefined) throw cleanupInProgress;
  cleanupInProgress = new Error("Original lifecycle cleanup is still in progress");
  for (const run of runs) if (!run.settled && !run.input.readableEnded) run.input.push(null);
  await Promise.allSettled(runs.map(({ original }) => original));
  for (const probe of pingDeferred)
    if (!probe.settled) probe.resolve({ instanceId: "closed-original-probe" });
  for (const wait of [...waits]) {
    clearTimeout(wait.timer);
    wait.finish();
  }
  await Promise.allSettled(operations.map(({ original }) => original));
  for (const stream of streams.keys()) if (!stream.destroyed) stream.destroy();
  await Promise.all([...streams.values()].map(({ original }) => original));
  const failures = [...io.failures];
  if (
    intervals.size ||
    waits.size ||
    operations.some(({ settled }) => !settled) ||
    [...streams].some(([stream, state]) => !stream.destroyed || !stream.closed || !state.closed)
  )
    failures.push(new Error("Original lifecycle work, timer or first close remains unknown"));
  if (failures.length) {
    retained = new AggregateError(failures, "Original lifecycle owners retained");
    throw retained;
  }
  expect(spawnSentinel).not.toHaveBeenCalled();
  if (baseline === undefined) throw new Error("Original process descriptors were not captured");
  process.argv = baseline.argv;
  process.exitCode = baseline.exitCode;
  for (const [name, descriptor] of baseline.descriptors) {
    if (descriptor) Object.defineProperty(process, name, descriptor);
    else Reflect.deleteProperty(process, name);
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  operations.length = 0;
  streams.clear();
  runs.length = 0;
  pingDeferred.length = 0;
  baseline = undefined;
  cleanupInProgress = undefined;
});

describe("real target error/close converge (V01)", () => {
  it("standard Writable async write errors exit 1 without hanging", async () => {
    const target = new StandardTarget(120, 40);
    const input = fakeStdin();
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.byteLength > 0);
    target.behavior = "async-error";
    input.write("\x03");
    const code = await running;
    expect(code).toBe(1);
    input.destroy();
    target.destroy();
  }, 15000);

  it("target destroyed mid-flight plus EOF exits 1 with listeners released", async () => {
    const target = new StandardTarget(120, 40);
    const input = fakeStdin();
    const errorBaseline = target.listenerCount("error");
    const resizeBaseline = target.listenerCount("resize");
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.byteLength > 0);
    target.behavior = "never-complete";
    input.write("\x03");
    await sleep(80);
    target.destroy(); // 在途回调未完成时销毁目标（V01 场景）
    input.end(); // EOF 不得掩盖在途写失败（V01/V02 交错）
    const code = await Promise.race([running, sleep(4000).then(() => "TIMEOUT")]);
    expect(code).toBe(1);
    expect(target.listenerCount("error")).toBe(errorBaseline);
    expect(target.listenerCount("resize")).toBe(resizeBaseline);
    input.destroy();
  }, 15000);
});

describe("teardown write failure upgrades the exit code (V02)", () => {
  it("EOF settles 0 but failed restore writes return 1", async () => {
    const target = new GateTarget(120, 40, { auto: false });
    const input = fakeStdin();
    const pump = setInterval(() => {
      if (target.bytes.includes("\x1b[?1049l")) clearInterval(pump);
      else target.release();
    }, 25);
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    input.end(); // EOF 先兑现 0
    await waitFor(() => target.bytes.includes("\x1b[?1049l") && target.pending.length > 0);
    clearInterval(pump);
    target.release(new Error("restore boom")); // 收尾恢复字节写失败
    const code = await running;
    expect(code).toBe(1);
    input.destroy();
    target.destroy();
  }, 15000);
});

describe("render failure keeps flushing a healthy target (V03)", () => {
  it("cwd throw exits 1 and the restore sequence still completes", async () => {
    const target = new GateTarget(120, 40, { auto: false });
    const input = fakeStdin();
    const pump = setInterval(() => target.release(), 25);
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
      cwd: () => {
        throw new Error("render boom");
      },
    });
    const code = await running;
    clearInterval(pump);
    target.release();
    expect(code).toBe(1);
    expect(target.bytes).toContain("\x1b[?1049l"); // 健康目标上的恢复字节未被丢弃
    input.destroy();
    target.destroy();
  }, 15000);
});

describe("signal handling stays alive through cleanup (V04)", () => {
  it("in-process SIGTERM exits 0 with full restore and no self-kill", async () => {
    const killCalls: Array<[number, string | undefined]> = [];
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string) => {
      killCalls.push([pid, signal]);
      return true;
    }) as unknown as typeof process.kill);
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    process.emit("SIGTERM");
    const code = await running;
    expect(code).toBe(0);
    expect(target.bytes).toContain("\x1b[?1049l"); // 恢复字节完成后才返回
    expect(killCalls).toEqual([]); // 持久监听阻止 signal-exit 抢先自终止
    input.destroy();
    target.destroy();
  }, 15000);

  it("repeated SIGINT settles once without breaking restore", async () => {
    const killCalls: Array<[number, string | undefined]> = [];
    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string) => {
      killCalls.push([pid, signal]);
      return true;
    }) as unknown as typeof process.kill);
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    process.emit("SIGINT");
    process.emit("SIGINT");
    const code = await running;
    expect(code).toBe(0);
    expect(target.bytes).toContain("\x1b[?1049l");
    expect(killCalls).toEqual([]);
    input.destroy();
    target.destroy();
  }, 15000);
});

describe("brand frame observation hook (V09/N01)", () => {
  it("tiny window with animation on reports only the frozen frame", async () => {
    const target = new GateTarget(20, 8);
    const input = fakeStdin();
    const frames: number[] = [];
    const running = runTui({ animation: true, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
      onBrandFrame: (frame) => frames.push(frame),
    });
    await waitFor(() => target.bytes.includes("窗口过小"));
    await sleep(900);
    input.end();
    await running;
    expect(frames.length).toBeGreaterThanOrEqual(3); // 900ms/140ms 至少三次 tick
    expect(new Set(frames)).toEqual(new Set([0])); // 全部冻结在第 0 帧
    input.destroy();
    target.destroy();
  }, 15000);
});

describe("interactive index exit boundary (V09)", () => {
  it("process.exit is called only after the restore flush completes", async () => {
    const target = new GateTarget(120, 40, { auto: false });
    const input = fakeStdin();
    const exitCalls: number[] = [];
    const restoredAtExit: boolean[] = [];
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCalls.push(code ?? 0);
      restoredAtExit.push(target.pending.length === 0 && target.bytes.includes("\x1b[?1049l"));
      throw new Error("EXIT_NOW");
    }) as unknown as typeof process.exit);
    vi.stubEnv("TERM", "xterm-256color");
    process.argv = [process.argv[0] ?? "node", "codant"];
    Object.defineProperty(process, "stdout", {
      value: asStream(target),
      configurable: true,
    });
    Object.defineProperty(process, "stdin", { value: input, configurable: true });
    const importing = own(import("../../src/index.js"));
    const loaded = own(
      importing.then(
        () => "loaded",
        (error: unknown) =>
          `loaded-thrown: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    // 闸门目标：先开泵再等欢迎帧，否则帧字节被闸门扣住形成死锁。
    const pump = setInterval(() => target.release(), 25);
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    // 键事件逐个发送：同一 write 里的连续控制字节不会被 Ink 当作两次按键。
    input.write("\x03");
    await sleep(150);
    input.write("\x03");
    const settled = await loaded;
    clearInterval(pump);
    expect(settled).toBe("loaded"); // 模块顶层完成，未被退出挂起
    expect(exitCalls).toEqual([0]);
    expect(restoredAtExit).toEqual([true]);
    // 恢复字节在 exit 之前已写入真实目标回调并完成。
    expect(target.bytes).toContain("\x1b[?1049l");
    input.destroy();
  }, 20000);
});
