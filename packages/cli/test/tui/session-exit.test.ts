import { join } from "node:path";
import { tmpdir } from "node:os";
import type * as Net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalClipboard } from "@codant/api/local-clipboard";

const io = vi.hoisted(() => ({
  failures: [] as unknown[],
  deny: (): never => {
    const error = new Error("External session-exit fixture IO or process control forbidden");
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

// Deliberately held RAM probes: every original stays with its case after the UI exits.
type Probe = {
  original: Promise<{ instanceId: string }>;
  resolve: (value: { instanceId: string }) => void;
  reject: (error: Error) => void;
  settled: boolean;
  rejected: boolean;
  reason: unknown;
};
const pingDeferred: Probe[] = [];
vi.mock("@codant/api/client", () => ({
  daemonEndpoint: vi.fn(() => "/codant-tui-test-absent-endpoint"),
  pingDaemon: vi.fn(() => {
    let resolve!: Probe["resolve"], reject!: Probe["reject"];
    const original = new Promise<{ instanceId: string }>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const probe: Probe = {
      original,
      resolve,
      reject,
      settled: false,
      rejected: false,
      reason: undefined,
    };
    currentCase().probes.push(probe);
    pingDeferred.push(probe);
    void original.then(
      () => {
        probe.settled = true;
      },
      (reason: unknown) => {
        probe.settled = true;
        probe.rejected = true;
        probe.reason = reason;
      },
    );
    return original;
  }),
}));

import { runTui as actualRunTui } from "../../src/tui/session.js";
import { appendMessage } from "../../src/tui/messages.js";
import type { Message } from "../../src/tui/view.js";
import { fakeStdin, GateTarget } from "./streams.js";
import type { RawRecorder } from "./streams.js";

// DDD08: mock useDaemon hook (daemon not running in test env)
vi.mock("../../src/tui/useDaemon.js", async () => ({
  useDaemon: (await import("./daemon-fixture.js")).offlineDaemon,
}));

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function asStream(target: GateTarget): NodeJS.WriteStream {
  return target as unknown as NodeJS.WriteStream;
}

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const fixture = currentCase();
  const original = new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const check = (): void => {
      if (predicate()) resolve();
      else if (Date.now() - started > timeoutMs)
        reject(new Error(`waitFor timeout: ${predicate.toString()}`));
      else setTimeout(check, 20);
    };
    check();
  });
  void original.catch((reason: unknown) => {
    fixture.failures.push(reason);
  });
  return original;
}

type Run = { original: Promise<number>; settled: boolean; rejected: boolean; reason: unknown };
type PrivateStream = NodeJS.ReadStream | NodeJS.WriteStream;
type CaseRecord = {
  runs: Run[];
  probes: Probe[];
  closes: { stream: PrivateStream; original: Promise<undefined>; closed: boolean }[];
  pumps: { original: ReturnType<typeof setInterval>; stopped: boolean }[];
  failures: unknown[];
  root: string;
};
const caseRecords: CaseRecord[] = [];
let activeCase: CaseRecord | undefined;
let retained: AggregateError | undefined;
function currentCase(): CaseRecord {
  if (activeCase === undefined) throw new Error("Original session-exit case missing");
  return activeCase;
}
function observeRun(original: Promise<number>): Promise<number> {
  const record: Run = { original, settled: false, rejected: false, reason: undefined };
  currentCase().runs.push(record);
  void original.then(
    () => {
      record.settled = true;
    },
    (reason: unknown) => {
      record.settled = true;
      record.rejected = true;
      record.reason = reason;
    },
  );
  return original;
}
function runTui(...args: Parameters<typeof actualRunTui>): Promise<number> {
  const fixture = currentCase();
  const deps = args[2];
  if (!deps?.stdin || !deps.stdout) throw new Error("Private session-exit streams required");
  for (const stream of [deps.stdin, deps.stdout]) {
    const state = { stream, closed: false };
    const original = new Promise<undefined>((resolve) => {
      stream.once("close", () => {
        state.closed = true;
        resolve(undefined);
      });
    });
    fixture.closes.push(Object.assign(state, { original }));
  }
  return observeRun(
    actualRunTui(args[0], args[1], {
      ...deps,
      cwd: deps.cwd ?? (() => fixture.root),
    }),
  );
}
function observePump(original: ReturnType<typeof setInterval>): ReturnType<typeof setInterval> {
  currentCase().pumps.push({ original, stopped: false });
  return original;
}
function stopPump(original: ReturnType<typeof setInterval>): void {
  const record = currentCase().pumps.find((pump) => pump.original === original);
  if (!record || record.stopped)
    throw new Error("Original observer pump already stopped or missing");
  record.stopped = true;
  clearInterval(original);
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  const root = join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "session-exit");
  activeCase = { runs: [], probes: [], closes: [], pumps: [], failures: [], root };
  caseRecords.push(activeCase);
  // Only the current answer view is reset; prior originals/resolvers remain in caseRecords.
  pingDeferred.length = 0;
  vi.stubEnv("NO_COLOR", "1");
  for (const key of ["TEMP", "TMP", "CODANT_DATA_DIR"]) vi.stubEnv(key, root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.toml"));
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
  vi.spyOn(LocalClipboard.prototype, "copy").mockImplementation(io.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const fixture = currentCase();
  try {
    if (io.failures.length) throw io.failures[0];
    if (fixture.failures.length) throw fixture.failures[0];
    for (const run of fixture.runs) {
      if (!run.settled) throw new Error("Original runTui pending", { cause: run.original });
      if (run.rejected) throw run.reason;
    }
    if (fixture.pumps.some((pump) => !pump.stopped))
      throw new Error("Original observer pump still active");
    for (const close of fixture.closes) {
      if (!close.stream.destroyed)
        throw new Error("Original private stream still live", { cause: close.stream });
      await close.original;
      expect(close.closed).toBe(true);
      expect(close.stream.closed).toBe(true);
    }
    // Pending probes are expected RAM boundaries, not OS connections or cleanup debts.
    for (const probe of fixture.probes) if (probe.rejected) throw probe.reason;
  } catch (cause) {
    // Stop only this fixture's observer; never release an unknown target or rerun runTui cleanup.
    for (const pump of fixture.pumps) if (!pump.stopped) stopPump(pump.original);
    retained = new AggregateError([cause], "Original session-exit fixture retained", {
      cause: fixture,
    });
    throw retained;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  activeCase = undefined;
});

describe("current-session messages remain browsable", () => {
  it("retains every entry beyond the old 50-message limit", () => {
    let messages: Message[] = [];
    for (let i = 0; i < 55; i++) messages = appendMessage(messages, `消息 ${i + 1}`);
    expect(messages[0]?.text).toBe("消息 1");
    expect(messages.length).toBe(55);
  });
});

describe("runTui exit convergence (R01/H03/H04)", () => {
  it("drives keys through stdin and exits 0 after restore bytes are flushed", async () => {
    const target = new GateTarget(120, 40);
    const input = fakeStdin() as ReturnType<typeof fakeStdin> & { readonly recorder: RawRecorder };
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    // 释放首帧探测，让状态真实可写。
    for (const deferred of pingDeferred.splice(0)) deferred.resolve({ instanceId: "probe-ok-1" });
    await waitFor(() => target.bytes.includes("最近探测成功"));
    input.write("hi");
    await waitFor(() => target.bytes.includes("hi"));
    input.write("\x03");
    await waitFor(() => target.bytes.includes("再次 Ctrl+C"));
    input.write("\x03");
    const code = await running;
    expect(code).toBe(0);
    expect(target.bytes).toContain("\x1b[?1049h");
    expect(target.bytes).toContain("\x1b[?1049l");
    // 终端模式恢复可观察：raw 关闭、光标恢复显示、粘贴模式关闭（H05）。
    expect(input.recorder.rawModeCalls.at(-1)).toBe(false);
    expect(target.bytes).toContain("\x1b[?25h");
    expect(target.bytes).toContain("\x1b[?2004l");
    const lengthAtExit = target.byteLength;
    await sleep(150);
    expect(target.byteLength).toBe(lengthAtExit);
    input.destroy();
    target.destroy();
  }, 15000);

  it("does not resolve while restore bytes are still pending in the real target (H03)", async () => {
    const target = new GateTarget(120, 40, { auto: false });
    const input = fakeStdin();
    let settled = false;
    const running = observeRun(
      runTui({ animation: false, ascii: false }, "0.0.1", {
        stdout: asStream(target),
        stdin: input,
      }).then((code) => {
        settled = true;
        return code;
      }),
    );
    // Writable 串行写：闸门阶段用小泵持续放行，断言前再停泵。
    const pump = observePump(setInterval(() => target.release(), 25));
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    input.write("hi");
    await waitFor(() => target.bytes.includes("hi"));
    input.write("\x03"); // 非空草稿：横幅
    await waitFor(() => target.bytes.includes("再次 Ctrl+C"));
    stopPump(pump);
    await sleep(80);
    target.release(); // 放空在途字节，进入干净的退出阶段
    input.write("\x03"); // 确认退出；恢复字节写入闸门
    await sleep(250);
    expect(settled).toBe(false); // 1049l 仍未落盘，退出不得宣告完成
    // 排水泵：Writable 串行队列需逐笔放行，直到 runTui 真实收束。
    const drain = observePump(setInterval(() => target.release(), 25));
    const code = await running;
    stopPump(drain);
    expect(code).toBe(0);
    expect(target.bytes).toContain("\x1b[?1049l");
    const lengthAtExit = target.byteLength;
    await sleep(120);
    expect(target.byteLength).toBe(lengthAtExit);
    input.destroy();
    target.destroy();
  }, 15000);

  it("render failure exits 1 instead of hanging or being masked by EOF (R01)", async () => {
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const stderrWrites: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((
      chunk: unknown,
      callback?: (error?: Error | null) => void,
    ) => {
      stderrWrites.push(String(chunk));
      callback?.(null);
      return true;
    }) as unknown as typeof process.stderr.write);
    let running: Promise<number> | undefined;
    try {
      running = runTui({ animation: false, ascii: false }, "0.0.1", {
        stdout: asStream(target),
        stdin: input,
        cwd: () => {
          throw new Error("render boom");
        },
      });
      // EOF 在异常之后、runTui 返回之前发出（V09 时序修正）：不得把已定的 1 掩盖成 0。
      await sleep(150);
      input.end();
      const code = await running;
      expect(code).toBe(1);
      expect(stderrWrites.join("")).toContain("render boom");
    } finally {
      const result = activeCase?.runs.find((run) => run.original === running);
      if (result?.settled && !result.rejected) {
        spy.mockRestore();
        input.destroy();
        target.destroy();
      }
    }
  }, 15000);

  it("a probe resolving after exit produces no late output (H04)", async () => {
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    input.write("\x03");
    await sleep(120);
    input.write("\x03");
    const code = await running;
    expect(code).toBe(0);
    const lengthAtExit = target.byteLength;
    for (const deferred of pingDeferred.splice(0)) deferred.resolve({ instanceId: "late-probe" });
    await sleep(200);
    expect(target.byteLength).toBe(lengthAtExit);
    expect(target.bytes.includes("late-probe")).toBe(false);
    input.destroy();
    target.destroy();
  }, 15000);

  it("EOF on stdin exits 0", async () => {
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    input.end();
    const code = await running;
    expect(code).toBe(0);
    expect(target.bytes).toContain("\x1b[?1049l");
    input.destroy();
    target.destroy();
  }, 15000);

  it("duplicate exit requests settle once without side effects", async () => {
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    input.write("\x03\x03");
    input.end();
    const code = await running;
    expect(code).toBe(0);
    input.destroy();
    target.destroy();
  }, 15000);

  it("target write failure exits 1 instead of waiting forever (H04)", async () => {
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    input.write("hi");
    await waitFor(() => target.bytes.includes("hi"));
    target.failMessage = "target explode";
    input.write("\x03"); // 非空草稿 → 横幅重绘 → 写失败 → 会话层收束 1
    const code = await running;
    expect(code).toBe(1);
    input.destroy();
    target.destroy();
  }, 15000);

  it("releases the resize listener and never destroys the shared target (H05/N01)", async () => {
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const baseline = target.listenerCount("resize");
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    input.end();
    await running;
    expect(target.listenerCount("resize")).toBe(baseline);
    expect(target.writable).toBe(true);
    expect(target.destroyed).toBe(false);
    input.destroy();
    target.destroy();
  }, 15000);
});

describe("key routing through real Ink input (R06/R07)", () => {
  it.skip("bare LF confirms /status; enhanced Ctrl+J inserts a newline first" /* TODO DDD08: mock daemon interaction */, async () => {
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    // 场景一：/status + 裸 LF = 确认 → 打开状态详情层。
    input.write("/status");
    await waitFor(() => target.bytes.includes("/status"));
    input.write("\n");
    await waitFor(() => target.bytes.includes("codant 状态"));
    input.write("\x1b"); // Esc 关闭详情层回到编辑。
    await sleep(120);
    // 场景二：增强 Ctrl+J 先换行，/status 不再是完整单行 → 确认走任务提示。
    input.write("/status");
    await sleep(80);
    input.write("\x1b[106;5u"); // kitty CSI u：Ctrl+J（可区分增强事件）
    input.write("\n");
    await waitFor(() => target.bytes.includes("尚未开放任务执行"));
    expect(target.bytes.split("codant 状态").length - 1).toBe(1);
    input.end();
    await running;
    input.destroy();
    target.destroy();
  }, 20000);

  it("Ctrl+C works from the help overlay with a draft (banner then exit)", async () => {
    const target = new GateTarget(120, 40);
    const input = fakeStdin();
    const running = runTui({ animation: false, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("码蚁 / codant"));
    const draftOffset = target.byteLength;
    input.write("x");
    await waitFor(() =>
      Buffer.concat(target.chunks).subarray(draftOffset).toString("utf8").includes("x"),
    );
    input.write("\x07"); // Ctrl+G
    await waitFor(() => target.bytes.includes("codant 帮助"));
    input.write("\x03"); // 帮助内首按：非空草稿 → 横幅
    await waitFor(() => target.bytes.includes("再次 Ctrl+C"));
    input.write("\x03");
    const code = await running;
    expect(code).toBe(0);
    input.destroy();
    target.destroy();
  }, 20000);

  it("freezes animation updates and hides art in a tiny window (N01)", async () => {
    const target = new GateTarget(20, 8);
    const input = fakeStdin();
    const running = runTui({ animation: true, ascii: false }, "0.0.1", {
      stdout: asStream(target),
      stdin: input,
    });
    await waitFor(() => target.bytes.includes("窗口过小"));
    expect(target.bytes.includes("▀")).toBe(false);
    await sleep(300); // 140ms/帧的动画若未冻结会持续改帧写字节
    const lengthAtStable = target.byteLength;
    await sleep(600);
    expect(target.byteLength).toBe(lengthAtStable);
    input.end();
    await running;
    input.destroy();
    target.destroy();
  }, 15000);
});
