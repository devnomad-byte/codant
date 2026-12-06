import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Net from "node:net";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnSentinel, ioFailures, deny, clipboardClose } = vi.hoisted(() => ({
  ioFailures: [] as unknown[],
  deny: (): never => {
    const error = new Error("External altscreen fixture IO or process control forbidden");
    ioFailures.push(error);
    throw error;
  },
  clipboardClose: vi.fn(() => own(Promise.resolve(undefined))),
  spawnSentinel: vi.fn(() => {
    throw new Error("Real daemon startup forbidden in TUI tests");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: deny,
  spawnSync: deny,
  exec: deny,
  execSync: deny,
  execFile: deny,
  execFileSync: deny,
  fork: deny,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: deny,
  connect: deny,
  createServer: deny,
}));
vi.mock("@codant/api/local-clipboard", () => ({
  LocalClipboard: class {
    copy = deny;
    close = clipboardClose;
  },
}));
vi.mock("../../src/tui/useDaemon.js", async () => ({
  useDaemon: (await import("./daemon-fixture.js")).offlineDaemon,
}));
vi.mock("../../dist/tui/useDaemon.js", async () => ({
  useDaemon: (await import("./daemon-fixture.js")).offlineDaemon,
}));
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: spawnSentinel }));
vi.mock("../../dist/daemon-spawn.js", () => ({ ensureDaemon: spawnSentinel }));
afterEach(() => expect(spawnSentinel).not.toHaveBeenCalled());

vi.mock("@codant/api/client", () => ({
  daemonEndpoint: vi.fn(() => "/codant-tui-test-absent-endpoint"),
  pingDaemon: vi.fn(() =>
    own(Promise.resolve({ instanceId: "00000000-1111-2222-3333-444444444444" })),
  ),
}));

import { Box, render, Text } from "ink";

import { SafeAltStdout, startSession } from "../../src/tui/session.js";
import { ImageDraft } from "../../src/tui/image-draft.js";
import { WorkspaceDiffBrowser } from "../../src/tui/workspace-diff-browser.js";
import { fakeStdin, GateTarget, StandardTarget } from "./streams.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function asStream(target: GateTarget | StandardTarget): NodeJS.WriteStream {
  return target as unknown as NodeJS.WriteStream;
}

function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = (): void => {
      if (predicate()) resolve();
      else if (Date.now() - started > timeoutMs) reject(new Error("waitFor timeout"));
      else setTimeout(check, 20);
    };
    check();
  });
}

const operations = new Map<
  Promise<unknown>,
  { settled: boolean; rejected: boolean; reason: unknown }
>();
const failures: unknown[] = [];
let pendingFixture: Record<string, unknown> | undefined;
let retained: AggregateError | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  if (operations.has(original)) return original;
  const state = { settled: false, rejected: false, reason: undefined as unknown };
  operations.set(original, state);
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
});
afterEach(() => {
  if (pendingFixture === undefined) return;
  retained ??= new AggregateError(
    [
      ...failures,
      ...ioFailures,
      ...[...operations.values()].filter((state) => state.rejected).map((state) => state.reason),
    ],
    "Original altscreen fixture retained; no second cleanup",
    { cause: pendingFixture },
  );
  throw retained;
});
async function mountedSession() {
  if (retained !== undefined) throw retained;
  expect(pendingFixture).toBeUndefined();
  expect(operations.size + failures.length + ioFailures.length).toBe(0);
  const graph: Record<string, unknown> = { operations, failures, ioFailures };
  pendingFixture = graph;
  const fixtureRoot = await own(
    mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "altscreen-")),
  );
  graph.fixtureRoot = fixtureRoot;
  for (const key of ["TEMP", "TMP", "CODANT_DATA_DIR"]) vi.stubEnv(key, fixtureRoot);
  vi.stubEnv("CODANT_CONFIG_FILE", join(fixtureRoot, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(fixtureRoot, "auth.toml"));
  vi.stubGlobal("fetch", deny);
  vi.spyOn(process, "kill").mockImplementation(deny);
  vi.spyOn(process, "exit").mockImplementation(deny);
  clipboardClose.mockClear();
  const intervals = vi.spyOn(globalThis, "setInterval");
  const clears = vi.spyOn(globalThis, "clearInterval");
  const target = new StandardTarget(120, 40);
  const input = fakeStdin();
  const closes: {
    stream: NodeJS.ReadStream | StandardTarget | SafeAltStdout;
    original: Promise<undefined>;
    closed: boolean;
  }[] = [];
  const observeClose = (stream: NodeJS.ReadStream | StandardTarget | SafeAltStdout): void => {
    const state = { stream, closed: false };
    const original = new Promise<undefined>((resolve) => {
      stream.once("close", () => {
        state.closed = true;
        resolve(undefined);
      });
    });
    closes.push(Object.assign(state, { original }));
    stream.on("error", (reason: unknown) => failures.push(reason));
  };
  observeClose(input);
  observeClose(target);
  const rawMode = vi.spyOn(input, "setRawMode");
  const adapter = new SafeAltStdout(asStream(target));
  observeClose(adapter);
  graph.input = input;
  graph.target = target;
  graph.adapter = adapter;
  graph.closes = closes;
  expect(intervals.mock.calls[0]?.[1]).toBe(500);
  const poll = intervals.mock.results[0];
  if (poll?.type !== "return") throw new Error("Original adapter poll missing");
  graph.poll = poll.value;
  const originalDrain = ImageDraft.prototype.drain;
  vi.spyOn(ImageDraft.prototype, "drain").mockImplementation(function (this: ImageDraft) {
    return own(originalDrain.call(this));
  });
  const originalDispose = WorkspaceDiffBrowser.prototype.dispose;
  vi.spyOn(WorkspaceDiffBrowser.prototype, "dispose").mockImplementation(function (
    this: WorkspaceDiffBrowser,
  ) {
    return own(originalDispose.call(this));
  });
  const closing = { current: false };
  const requested: number[] = [];
  const handle = startSession({
    stdout: adapter as unknown as NodeJS.WriteStream,
    stdin: input,
    options: { animation: false, ascii: false },
    version: "0.0.1",
    closing,
    cwd: () => fixtureRoot,
    onExit: (code) => requested.push(code),
    onFatal: (reason) => failures.push(reason),
  });
  const exit = own(handle.waitUntilExit());
  graph.handle = handle;
  graph.exit = exit;
  graph.closing = closing;
  graph.requested = requested;
  const healthy = (): void => {
    if (failures.length) throw failures[0];
    if (ioFailures.length) throw ioFailures[0];
    for (const state of operations.values()) if (state.rejected) throw state.reason;
  };
  const visible = (from = 0): string => stripVTControlCharacters(target.bytes.slice(from));
  const until = (predicate: () => boolean): Promise<undefined> =>
    own(
      new Promise<undefined>((resolve, reject) => {
        const started = Date.now();
        const check = (): void => {
          try {
            healthy();
            if (predicate()) resolve(undefined);
            else if (operations.get(exit)?.settled)
              reject(new Error("Original Ink exit preceded frame", { cause: exit }));
            else if (Date.now() - started > 3000) reject(new Error("waitFor timeout"));
            else setTimeout(check, 20);
          } catch (cause) {
            reject(cause);
          }
        };
        check();
      }),
    );
  const key = (bytes: string): Promise<undefined> =>
    own(
      new Promise<undefined>((resolve, reject) => {
        try {
          input.write(bytes, (error) => (error ? reject(error) : resolve(undefined)));
        } catch (cause) {
          reject(cause);
        }
      }),
    );
  const barrier = (): Promise<undefined> =>
    own(
      new Promise<undefined>((resolve, reject) => {
        adapter.write("", (error) => (error ? reject(error) : resolve(undefined)));
      }),
    );
  let finishStarted = false;
  const finish = async (): Promise<void> => {
    if (finishStarted) throw new Error("Original altscreen cleanup already started");
    finishStarted = true;
    healthy();
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((code) => code === 0)).toBe(true);
    closing.current = true;
    const resources = own(handle.closeResources());
    graph.resources = resources;
    await resources;
    handle.unmount();
    await exit;
    await barrier();
    // These are the original promises created by Root's unmount effects, not repeated cleanup.
    await Promise.all(operations.keys());
    healthy();
    // Root onExitSafe and session.closeResources each reach the same idempotent copy owner.
    expect(clipboardClose).toHaveBeenCalledTimes(2);
    expect(target.bytes).toContain("\x1b[?1049h");
    expect(target.bytes).toContain("\x1b[?1049l");
    expect(target.bytes.includes("\x1b[3J")).toBe(false);
    expect(rawMode.mock.calls.at(-1)).toEqual([false]);
    adapter.release();
    expect(clears.mock.calls.filter(([timer]) => timer === poll.value)).toHaveLength(1);
    expect(target.listenerCount("resize")).toBe(0);
    for (const { stream } of closes) if (!stream.destroyed) stream.destroy();
    for (const record of closes) {
      await record.original;
      expect(record.closed).toBe(true);
      expect(record.stream.closed).toBe(true);
    }
    for (const [original, state] of operations) {
      if (!state.settled) throw new Error("Original altscreen work pending", { cause: original });
      if (state.rejected) throw state.reason;
    }
    healthy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    operations.clear();
    pendingFixture = undefined;
  };
  return { input, target, adapter, visible, until, key, barrier, healthy, finish };
}

describe("SafeAltStdout byte filtering (H01)", () => {
  async function drain(inputs: readonly string[], target: GateTarget): Promise<string> {
    const adapter = new SafeAltStdout(asStream(target));
    for (const input of inputs) {
      await new Promise<void>((resolve, reject) => {
        adapter.write(Buffer.from(input, "latin1"), (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
    adapter.release();
    await sleep(10);
    return Buffer.concat(target.chunks).toString("latin1");
  }

  it("removes only complete ESC[3J wherever it appears and keeps every other byte", async () => {
    const target = new GateTarget();
    const inputs = [
      "\x1b[3JABC",
      "AB\x1b[3JCD",
      "CD\x1b[3J",
      "\x1b[3J\x1b[3JEF\x1b[3J\x1b[3J",
      "\x1b[2J\x1b[H\x1b[?1049h\x1b[?2026h\x1b[1;2H\x1b[38;2;15;118;110m\x1b[?25l",
    ];
    const output = await drain(inputs, target);
    const expected = inputs.join("").split("\x1b[3J").join("");
    expect(output).toBe(expected);
    expect(output).toContain("\x1b[?1049h");
    expect(output).toContain("\x1b[38;2;15;118;110m");
  });

  it("preserves multi-byte UTF-8 byte-for-byte", async () => {
    const target = new GateTarget();
    const payload = Buffer.from("中文🎉文本 with emoji 👨‍👩‍👧", "utf8");
    const adapter = new SafeAltStdout(asStream(target));
    await new Promise<void>((resolve, reject) => {
      adapter.write(payload, (error) => (error ? reject(error) : resolve()));
    });
    adapter.release();
    await sleep(10);
    expect(Buffer.concat(target.chunks).equals(payload)).toBe(true);
  });

  it("preserves a UTF-8 character split across two writes (V09)", async () => {
    const target = new GateTarget();
    const whole = Buffer.from("中", "utf8");
    const adapter = new SafeAltStdout(asStream(target));
    await new Promise<void>((resolve, reject) => {
      adapter.write(whole.subarray(0, 1), (error) => (error ? reject(error) : resolve()));
    });
    await new Promise<void>((resolve, reject) => {
      adapter.write(whole.subarray(1), (error) => (error ? reject(error) : resolve()));
    });
    adapter.release();
    await sleep(10);
    expect(Buffer.concat(target.chunks).equals(whole)).toBe(true);
  });

  it("keeps a CSI 3J split across two writes (documented boundary, N02)", async () => {
    const target = new GateTarget();
    const output = await drain(["\x1b[", "3J"], target);
    expect(output).toBe("\x1b[3J");
  });

  it("propagates target write errors through the standard callback and only once", async () => {
    const target = new GateTarget();
    target.failMessage = "target boom";
    const adapter = new SafeAltStdout(asStream(target));
    const failures: string[] = [];
    adapter.on("error", (error: Error) => failures.push(error.message));
    await new Promise<void>((resolve) => {
      adapter.write(Buffer.from("x"), () => resolve());
    });
    expect(failures).toEqual(["target boom"]);
    adapter.release();
  });

  it("forwards backpressure=false targets without losing ordering or completion", async () => {
    const target = new GateTarget(120, 40, { auto: false, alwaysBackpressure: true });
    const adapter = new SafeAltStdout(asStream(target));
    const done = new Promise<void>((resolve) => adapter.write(Buffer.from("one"), () => resolve()));
    target.release();
    await done;
    adapter.release();
    expect(Buffer.concat(target.chunks).toString("utf8")).toBe("one");
    expect(target.writable).toBe(true);
  });

  it("keeps a queued shrink clear off the primary screen after alternate exit", async () => {
    const target = new GateTarget(120, 40, { auto: false, alwaysBackpressure: true });
    const adapter = new SafeAltStdout(asStream(target));
    const enter = "\x1b[?1049h";
    const leave = "\x1b[?1049l";
    try {
      target.resize(110, 40);
      expect(target.bytes).toBe("");
      adapter.write(enter);
      target.resize(80, 40);
      adapter.write(leave.slice(0, -1));
      target.resize(60, 40);
      adapter.write(leave.slice(-1));
      target.resize(40, 40);
      target.resize(90, 30);
      const done = new Promise<void>((resolve) => adapter.write("prompt", () => resolve()));
      expect(target.bytes).toBe(enter);

      target.auto = true;
      target.release();
      await done;
      expect(target.bytes).toBe(`${enter}\x1b[2J\x1b[H${leave}prompt`);
    } finally {
      target.release();
      adapter.release();
    }
  });

  it("queues one visible shrink clear when a resize notification is missing", async () => {
    const target = new GateTarget();
    const adapter = new SafeAltStdout(asStream(target));
    const enter = "\x1b[?1049h";
    try {
      adapter.write(enter);
      target.columns = 40;
      await waitFor(() => target.bytes.includes("\x1b[2J\x1b[H"));
      target.resize(40, 18);
      expect([adapter.columns, adapter.rows]).toEqual([40, 18]);
      expect(target.bytes).toBe(`${enter}\x1b[2J\x1b[H`);
    } finally {
      adapter.release();
      target.destroy();
    }
  });
});

describe("real Ink rendering through the adapter (H02)", () => {
  it("clears the visible alternate screen before Ink repaints a narrower partial frame", async () => {
    const target = new GateTarget(120, 38);
    const adapter = new SafeAltStdout(asStream(target));
    const input = fakeStdin();
    const prefix = "Saved task catalog";
    const instance = render(
      <Box flexDirection="column">
        <Text>{`${prefix} ${"a long previous row ".repeat(4)}`}</Text>
      </Box>,
      {
        stdout: adapter as unknown as typeof process.stdout,
        stdin: input as unknown as typeof process.stdin,
        interactive: true,
        alternateScreen: true,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    try {
      await waitFor(() => target.bytes.includes(prefix));
      const before = target.bytes.length;
      target.resize(40, 18);
      await waitFor(() => target.bytes.slice(before).includes(prefix));
      const resized = target.bytes.slice(before);
      expect(resized.startsWith("\x1b[2J\x1b[H")).toBe(true);
      expect(resized).not.toContain("\x1b[3J");
      expect(resized).toContain(prefix);
    } finally {
      instance.unmount();
      await instance.waitUntilExit().catch(() => undefined);
      adapter.release();
      input.destroy();
      target.destroy();
    }
  });

  it("positive control: unwrapped stdout shows CSI 3J on shrink (test can observe it)", async () => {
    const target = new GateTarget(100, 30);
    const input = fakeStdin();
    const rows = Array.from({ length: 20 }, (_, i) => <Text key={i}>control row {i + 1}</Text>);
    const instance = render(<Box flexDirection="column">{rows}</Box>, {
      stdout: asStream(target) as unknown as typeof process.stdout,
      stdin: input as unknown as typeof process.stdin,
      alternateScreen: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    await waitFor(() => target.bytes.includes("control row 20"));
    target.resize(60, 8);
    await sleep(250);
    instance.unmount();
    await instance.waitUntilExit().catch(() => undefined);
    expect(target.bytes.includes("\x1b[3J")).toBe(true);
    input.destroy();
    target.destroy();
  }, 10000);

  it("wrapped session emits zero CSI 3J across fullscreen refresh, shrink, restore and exit", async () => {
    try {
      const ui = await mountedSession();
      const { target, adapter } = ui;
      await ui.until(() => ui.visible().includes("码蚁 / codant"));
      await ui.key("hi");
      await ui.until(() => ui.visible().includes("hi"));
      // Original event-driven shrink/restore and critical round trip, with fresh writes each time.
      for (const [columns, rows] of [
        [40, 12],
        [120, 40],
        [20, 8],
        [120, 40],
      ] as const) {
        await ui.barrier();
        const from = target.bytes.length;
        target.resize(columns, rows);
        await own(sleep(250));
        ui.healthy();
        expect([adapter.columns, adapter.rows]).toEqual([columns, rows]);
        expect(target.bytes.length).toBeGreaterThan(from);
        if (columns === 20) expect(ui.visible(from)).toContain("窗口过小");
        if (columns === 120) expect(ui.visible(from)).toContain("码蚁 / codant");
      }
      await ui.key("\x03");
      await own(sleep(150));
      ui.healthy();
      await ui.key("\x03");
      await own(sleep(150));
      await ui.finish();
      const bytes = target.bytes;
      expect(bytes).toContain("\x1b[?1049h");
      expect(bytes).toContain("\x1b[?1049l");
      expect(bytes.includes("\x1b[3J")).toBe(false);
    } catch (cause) {
      failures.push(cause);
      throw cause;
    }
  }, 15000);
});

describe("resize poll fallback (DDD10 真机验收：事件不投递也能自适应)", () => {
  it("adapts when target size changes without emitting resize", async () => {
    try {
      const ui = await mountedSession();
      const { target, adapter } = ui;
      const targetEvents = vi.spyOn(target, "emit");
      await ui.until(() => ui.visible().includes("码蚁 / codant"));
      expect(target.bytes.includes("窗口过小")).toBe(false);
      await ui.barrier();
      let from = target.bytes.length;
      // No resize event: the real 500ms adapter poll must discover both size changes.
      target.columns = 20;
      target.rows = 8;
      await own(sleep(900));
      ui.healthy();
      expect([adapter.columns, adapter.rows]).toEqual([20, 8]);
      expect(ui.visible(from)).toContain("窗口过小");
      await ui.barrier();
      from = target.bytes.length;
      target.columns = 120;
      target.rows = 40;
      await own(sleep(900));
      ui.healthy();
      expect([adapter.columns, adapter.rows]).toEqual([120, 40]);
      expect(ui.visible(from)).toContain("码蚁 / codant");
      expect(targetEvents.mock.calls.some(([event]) => event === "resize")).toBe(false);
      await ui.key("\x03");
      await own(sleep(150));
      ui.healthy();
      await ui.key("\x03");
      await own(sleep(150));
      await ui.finish();
    } catch (cause) {
      failures.push(cause);
      throw cause;
    }
  }, 10000);
});
