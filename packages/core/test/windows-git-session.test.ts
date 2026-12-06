/** RAM only: real serial controller, scopes and physical owner; no native/FS/model execution. */
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type { SandboxNativeContext, SandboxNativeControl } from "../src/sandbox/native-launch.js";
import { SandboxProcessOwner } from "../src/sandbox/sandbox-process-owner.js";
import { WindowsGitReadScope } from "../src/sandbox/windows-git-read-scope.js";
import { WindowsGitSession } from "../src/sandbox/windows-git-session.js";

const external = vi.hoisted(() => ({
  denied: vi.fn(() => {
    throw new Error("External execution/FS forbidden in serial Git RAM fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: external.denied,
  spawnSync: external.denied,
  exec: external.denied,
  execSync: external.denied,
  execFile: external.denied,
  execFileSync: external.denied,
  fork: external.denied,
}));
vi.mock("node:fs/promises", () => ({
  open: external.denied,
  readFile: external.denied,
  writeFile: external.denied,
  mkdir: external.denied,
  mkdtemp: external.denied,
  opendir: external.denied,
  readdir: external.denied,
  stat: external.denied,
  lstat: external.denied,
  realpath: external.denied,
  rm: external.denied,
  unlink: external.denied,
}));

const sentSchema = z.strictObject({
  version: z.literal(1),
  ownerId: z.string(),
  executionId: z.string(),
  seq: z.int().positive(),
  message: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("prepare"), request: z.unknown() }),
    z.strictObject({ type: z.literal("commit") }),
    z.strictObject({ type: z.literal("stop") }),
    z.strictObject({ type: z.literal("finish") }),
  ]),
});
type Sent = z.infer<typeof sentSchema>;
const workspace = "C:/ram/workspace";
const executable = "C:/ram/install/codant-windows-git-wasi.exe";
const command = [executable, "config", "--get", "core.repositoryFormatVersion"];
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
const active = new Set<Fixture>();
// Expected protocol-unknown owners remain retained; physical RAM closure never resets their cause.
const retained = new Set<Fixture>();

async function flush(): Promise<void> {
  for (let turn = 0; turn < 4; turn++) await new Promise<void>((done) => setImmediate(done));
}
function encode(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  return Buffer.concat([length, body]);
}

type Fixture = {
  first: Promise<number>;
  session: WindowsGitSession;
  owner: SandboxProcessOwner;
  control: SandboxNativeControl;
  child: EventEmitter & { stdin: Writable; stdout: PassThrough; stderr: PassThrough; pid: number };
  budget: WorkspaceDiffGitBudget;
  firstScope: WindowsGitReadScope;
  scopes: WindowsGitReadScope[];
  sent: Sent[];
  failures: Error[];
  output: Buffer[];
  state: ReturnType<typeof vi.fn>;
  inputComplete: ReturnType<typeof vi.fn>;
  artifactClose: ReturnType<typeof vi.fn>;
  scope: (index: number, outputLimit?: number) => WindowsGitReadScope;
  invoke: (scope: WindowsGitReadScope) => Promise<number>;
  frame: (messages: readonly unknown[], changes?: Record<string, unknown>) => void;
  running: () => Promise<void>;
  holdWrites: () => void;
  releaseWrites: () => Promise<void>;
  holdRaw: () => void;
  releaseRaw: () => void;
  expectUnknown?: unknown;
  closed: boolean;
  cleanup: () => Promise<void>;
};

function fixture(): Fixture {
  const budget = new WorkspaceDiffGitBudget();
  const sent: Sent[] = [],
    failures: Error[] = [],
    output: Buffer[] = [];
  const writes: (() => void)[] = [];
  let holdWrites = false,
    rawGate: Promise<void> | undefined,
    releaseRaw: (() => void) | undefined;
  let seq = 1,
    terminal = false;
  const stdin = new Writable({
    write(raw: Buffer, _encoding, callback) {
      if (!Buffer.isBuffer(raw) || raw.readUInt32LE(0) !== raw.length - 4)
        throw new Error("Original RAM control frame is incomplete");
      if (sent.length >= 16) throw new Error("RAM control frame bound exceeded");
      sent.push(sentSchema.parse(JSON.parse(raw.subarray(4).toString("utf8"))));
      if (holdWrites) writes.push(() => callback());
      else callback();
    },
  });
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 17,
  });
  const originalChild = child as unknown as ChildProcess;
  const owner = new SandboxProcessOwner({
    assertCurrent: () => budget.assertCurrent(),
    rawSink: async (_channel, bytes) => {
      await rawGate;
      budget.consume(bytes.length);
      output.push(Buffer.from(bytes));
    },
    progress: () => undefined,
  });
  const session = new WindowsGitSession({
    deadline: budget.deadline,
    outputLimit: 64,
    drainOutput: () => owner.drainNativeOutput(),
  });
  const scopes: WindowsGitReadScope[] = [];
  function scope(index: number, outputLimit = 16): WindowsGitReadScope {
    if (scopes.length >= 4) throw new Error("RAM scope bound exceeded");
    const root = `C:/ram/read-${index}`;
    const value = new WindowsGitReadScope({
      executable,
      cwd: workspace,
      environment: { HOME: "C:/ram/home", GIT_CONFIG_GLOBAL: "C:/ram/config/empty" },
      guard: () => budget.assertCurrent(),
      budget,
      bootstrap: {
        session,
        repositories: [
          {
            cwd: workspace,
            environment: { GIT_OBJECT_DIRECTORY: root },
            readRoots: [root],
            aliases: [{ logical: `${workspace}/.git/objects`, physical: root }],
            frozen: false,
          },
        ],
        input: Buffer.from(`config-${index}`),
        deadline: budget.deadline - 1000,
        outputLimit,
      },
    });
    scopes.push(value);
    value.prepare();
    return value;
  }
  const firstScope = scope(1);
  const first = session.invoke(
    firstScope,
    command,
    workspace,
    () => budget.assertCurrent(),
    budget.deadline - 1000,
  );
  void first.catch(() => undefined); // Preserve the original rejection for the test's exact-cause assertion.
  const context: SandboxNativeContext = {
    readScope: firstScope,
    command,
    workspaceRoot: workspace,
    cwd: workspace,
    mode: "read-only",
    tempDir: "C:/ram/temp",
    dataDirectory: "C:/ram/data",
    ownerId: "original-serial-owner",
    executionId: "original-serial-execution",
    env: {},
    readOnlyRoots: [],
    missingReadOnlyRoots: [],
    writableRoots: [],
  };
  const artifactClose = vi.fn(() => {
    owner.assertSettled();
    control.assertTreeSettled();
  });
  const launch = session.launch(context, {
    file: executable,
    env: {},
    assertCurrent: () => budget.assertCurrent(),
    close: artifactClose,
  });
  // The production preparation observer has framed control input, no artificial static input Buffer.
  owner.bind(originalChild, { stdin: "pipe", framed: true, stop: () => session.stop() });
  const state = vi.fn(),
    inputComplete = vi.fn();
  const control = launch.start(originalChild, {
    authorize: async () => undefined,
    state,
    inputComplete,
    output: (channel, bytes) => owner.captureNative(channel, originalChild, bytes),
    fail: (cause) => failures.push(cause),
  });
  function frame(messages: readonly unknown[], changes: Record<string, unknown> = {}): void {
    if (
      messages.some(
        (message) =>
          message !== null &&
          typeof message === "object" &&
          "type" in message &&
          message.type === "tree-settled",
      )
    )
      terminal = true;
    child.stdout.write(
      Buffer.concat(
        messages.map((message) =>
          encode({
            version: 1,
            ownerId: context.ownerId,
            executionId: context.executionId,
            seq,
            ...changes,
            message,
          }),
        ),
      ),
    );
  }
  async function releaseWrites(): Promise<void> {
    holdWrites = false;
    for (let turn = 0; turn < 8; turn++) {
      while (writes.length > 0) {
        const callback = writes.shift();
        if (callback === undefined) throw new Error("Original RAM write callback missing");
        callback();
      }
      await flush();
      if (writes.length === 0) return;
    }
    throw new Error("Original RAM write callbacks did not settle");
  }
  const value: Fixture = {
    first,
    session,
    owner,
    control,
    child,
    budget,
    firstScope,
    scopes,
    sent,
    failures,
    output,
    state,
    inputComplete,
    artifactClose,
    scope,
    frame,
    invoke(next) {
      const pending = session.invoke(
        next,
        command,
        workspace,
        () => budget.assertCurrent(),
        budget.deadline - 1000,
      );
      seq++;
      void pending.catch(() => undefined);
      return pending;
    },
    async running() {
      frame([{ type: "prepared" }]);
      await flush();
      expect(sent.at(-1)).toMatchObject({ seq, message: { type: "commit" } });
      frame([{ type: "spawned", pid: 19 }, { type: "input-complete" }]);
    },
    holdWrites: () => {
      holdWrites = true;
    },
    releaseWrites,
    holdRaw() {
      if (rawGate !== undefined) throw new Error("Original RAM raw gate already registered");
      rawGate = new Promise<void>((done) => {
        releaseRaw = done;
      });
    },
    releaseRaw: () => {
      releaseRaw?.();
    },
    closed: false,
    async cleanup() {
      if (value.closed) return;
      releaseRaw?.(); // Only this fixture's original accepted RAM raw callback is completed.
      await releaseWrites();
      if (!terminal && !child.stdout.writableEnded) {
        session.stop();
        frame([
          { type: "target-exit", code: 0 },
          { type: "tree-settled", code: 0, active: 0, stopped: true },
        ]);
        terminal = true;
      }
      await releaseWrites();
      const pipes = [stdin, child.stdout, child.stderr];
      const closes = pipes.map((pipe) =>
        pipe.closed ? Promise.resolve() : once(pipe, "close").then(() => undefined),
      );
      // These are owned RAM broker EOFs. They do not manufacture TreeSettled or clear failure.
      for (const pipe of pipes) if (!pipe.writableEnded) pipe.end();
      await Promise.all(closes);
      child.emit("close", 0, null);
      await owner.drain();
      owner.assertSettled();
      const result: unknown = await control.drain().catch((cause: unknown) => cause);
      expect(owner.snapshot).toMatchObject({
        childClosed: true,
        pipes: { stdin: true, stdout: true, stderr: true },
      });
      expect(writes).toHaveLength(0);
      value.closed = true;
      if (value.expectUnknown !== undefined) {
        expect(result).toBeInstanceOf(Error);
        expect((result as Error).cause).toBe(value.expectUnknown);
        expect(() => control.assertTreeSettled()).toThrow();
        expect(artifactClose).not.toHaveBeenCalled();
        retained.add(value);
      } else {
        expect(result).toBeUndefined();
        control.assertTreeSettled();
        launch.closeArtifact();
        expect(artifactClose).toHaveBeenCalledOnce();
        for (const original of scopes) original.close();
      }
      active.delete(value);
    },
  };
  active.add(value);
  return value;
}

beforeEach(() => {
  if (platformDescriptor === undefined) throw new Error("Original platform descriptor missing");
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(10_000);
});
afterEach(async () => {
  try {
    for (const original of active) await original.cleanup();
    for (const original of retained) {
      expect(original.closed).toBe(true);
      expect(() => original.control.assertTreeSettled()).toThrow();
      expect(original.artifactClose).not.toHaveBeenCalled();
    }
    expect(external.denied).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    // Restoration cannot change the retained original controller/owner failure facts.
    if (platformDescriptor !== undefined)
      Object.defineProperty(process, "platform", platformDescriptor);
    vi.useRealTimers();
    vi.restoreAllMocks();
    external.denied.mockClear();
  }
});

describe("DDD40 serial Windows Git session original boundaries", () => {
  it("delivers two legal sequences including code1, charges incremental Usage and retains the OS owner until Finish", async () => {
    const original = fixture();
    const before = original.budget.remainingBytes;
    expect(original.firstScope.preparationSession).toBe(original.session);
    expect(original.firstScope.remainingMs).toBe(original.budget.deadline - Date.now());
    expect(original.sent[0]).toMatchObject({
      seq: 1,
      message: {
        type: "prepare",
        request: {
          deadlineUnixMs: original.budget.deadline,
          sessionOutputLimit: 64,
          outputLimit: 16,
          input: Buffer.from("config-1").toString("base64"),
          repositories: [{ readRoots: ["C:/ram/read-1"], frozen: false }],
        },
      },
    });
    await original.running();
    original.frame([
      { type: "output", stream: "stdout", data: Buffer.from("aa").toString("base64") },
      { type: "usage", bytes: 5 },
      { type: "invocation-done", code: 1 },
    ]);
    await expect(original.first).resolves.toBe(1);
    original.firstScope.accountOutput(2);
    expect(original.budget.remainingBytes).toBe(before - 5);
    expect(original.owner.snapshot.childClosed).toBe(false);
    expect(() => original.owner.assertSettled()).toThrow();
    expect(() => original.control.assertTreeSettled()).toThrow();
    expect(original.artifactClose).not.toHaveBeenCalled();

    const nextScope = original.scope(2, 18);
    const next = original.invoke(nextScope);
    await flush();
    const prepare = original.sent.find((sent) => sent.seq === 2 && sent.message.type === "prepare");
    expect(prepare).toMatchObject({
      seq: 2,
      message: {
        request: {
          deadlineUnixMs: original.budget.deadline - 1000,
          outputLimit: 18,
          input: Buffer.from("config-2").toString("base64"),
          repositories: [
            {
              readRoots: ["C:/ram/read-2"],
              frozen: false,
              aliases: [{ logical: "C:/ram/workspace/.git/objects", physical: "C:/ram/read-2" }],
            },
          ],
        },
      },
    });
    if (prepare?.message.type !== "prepare") throw new Error("Original second Prepare missing");
    expect(prepare.message.request).not.toHaveProperty("sessionOutputLimit");
    expect(JSON.stringify(prepare.message.request)).not.toContain("C:/ram/read-1");
    await original.running();
    original.frame([
      { type: "output", stream: "stdout", data: Buffer.from("bbb").toString("base64") },
      { type: "usage", bytes: 7 },
      { type: "invocation-done", code: 0 },
    ]);
    await expect(next).resolves.toBe(0);
    nextScope.accountOutput(3);
    expect(original.budget.remainingBytes).toBe(before - 12);
    expect(Buffer.concat(original.output).toString("utf8")).toBe("aabbb");
    expect(original.inputComplete).toHaveBeenCalledTimes(2);
    expect(original.state.mock.calls).toEqual([["prepared"], ["spawned"]]);
    expect(original.failures).toEqual([]);
    expect(original.owner.snapshot.childClosed).toBe(false);
    original.session.finish();
    await flush();
    expect(original.sent.map((sent) => [sent.seq, sent.message.type])).toEqual([
      [1, "prepare"],
      [1, "commit"],
      [2, "prepare"],
      [2, "commit"],
      [2, "finish"],
    ]);
    original.frame([
      { type: "target-exit", code: 0 },
      { type: "tree-settled", code: 0, active: 0, stopped: false },
    ]);
    // The terminal receipt still cannot stand in for original pipe/child closure.
    expect(() => original.control.assertTreeSettled()).toThrow();
    await original.cleanup();
    expect(original.state.mock.calls).toEqual([["prepared"], ["spawned"], ["target-exit", 0]]);
  });

  it("withholds InvocationDone until accepted control/raw callbacks settle and permanently revokes next Prepare on Stop", async () => {
    const original = fixture();
    await flush(); // Original first Prepare write callback completes before the held Commit.
    original.holdWrites();
    original.holdRaw();
    await original.running();
    let delivered = false;
    void original.first.then(
      () => {
        delivered = true;
      },
      () => undefined,
    );
    original.frame([
      { type: "output", stream: "stdout", data: Buffer.from("raw").toString("base64") },
      { type: "usage", bytes: 3 },
      { type: "invocation-done", code: 0 },
    ]);
    await flush();
    expect(delivered).toBe(false);
    expect(original.output).toEqual([]);
    expect(() => original.session.finish()).toThrow();
    await original.releaseWrites();
    expect(delivered).toBe(false);
    expect(original.owner.snapshot.childClosed).toBe(false);
    original.releaseRaw();
    await expect(original.first).resolves.toBe(0);
    original.firstScope.accountOutput(3);
    expect(delivered).toBe(true);
    original.session.stop();
    const next = original.scope(2);
    expect(() => original.invoke(next)).toThrow();
    await flush();
    expect(original.sent.filter((sent) => sent.message.type === "prepare")).toHaveLength(1);
    expect(original.sent.filter((sent) => sent.message.type === "stop")).toHaveLength(1);
    expect(next.hasActiveWork).toBe(false);
    expect(original.artifactClose).not.toHaveBeenCalled();
    await original.cleanup();
    expect(original.failures).toEqual([]);
  });

  it("retains original identity, seq, order, Usage and truncated EOF failures despite physical RAM closure", async () => {
    for (const kind of [
      "owner",
      "execution",
      "seq",
      "order",
      "usage",
      "under-usage",
      "eof",
    ] as const) {
      const original = fixture();
      await flush();
      if (kind === "owner") original.frame([{ type: "prepared" }], { ownerId: "different-owner" });
      else if (kind === "execution")
        original.frame([{ type: "prepared" }], { executionId: "different-execution" });
      else if (kind === "seq") original.frame([{ type: "prepared" }], { seq: 2 });
      else if (kind === "order") original.frame([{ type: "input-complete" }]);
      else if (kind === "usage") {
        await original.running();
        original.frame([{ type: "usage", bytes: 65 }]);
      } else if (kind === "under-usage") {
        await original.running();
        original.frame([
          { type: "output", stream: "stdout", data: Buffer.from("ab").toString("base64") },
          { type: "usage", bytes: 1 },
        ]);
      } else {
        original.child.stdout.write(Buffer.from([2, 0]));
        original.child.stdout.end(); // Real incomplete output EOF, never a synthetic close receipt.
      }
      await flush();
      const cause = original.failures[0];
      expect(cause, kind).toBeInstanceOf(Error);
      if (cause === undefined) throw new Error(`Original ${kind} failure missing`);
      original.expectUnknown = cause;
      await expect(original.first).rejects.toBe(cause);
      expect(() => original.invoke(original.scope(2))).toThrow();
      expect(() => original.control.assertTreeSettled()).toThrow();
      expect(original.owner.snapshot.childClosed).toBe(false);
      await original.cleanup();
      expect(original.failures[0]).toBe(cause);
    }
  });
});
