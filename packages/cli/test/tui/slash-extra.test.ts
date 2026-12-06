/**
 * DDD30 B/E：/init 前置拦截与提示词、/usage 累计、exec resume CLI——纯函数与常量层测试。
 * （TUI 交互链由既有 view/root 快照测试族覆盖渲染；此处锁行为契约。）
 */
import type * as FileApi from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ExecApi from "@codant/api/exec";

import { INIT_PROMPT } from "../../src/tui/init-prompt.js";
import { ExecCliError, runExecResumeCli } from "../../src/exec.js";
import * as Input from "../../src/exec-input.js";
import * as Output from "../../src/exec-output.js";
import { StandardTarget } from "./streams.js";

type Connection = Awaited<ReturnType<typeof ExecApi.connectExecClient>>;
const io = vi.hoisted(() => ({
  failures: [] as unknown[],
  deny: vi.fn((): never => {
    const error = new Error("Unexpected IO in empty exec resume fixture");
    io.failures.push(error);
    throw error;
  }),
  connect: vi.fn<typeof ExecApi.connectExecClient>(),
  run: vi.fn<Connection["client"]["run"]>(),
  close: vi.fn<Connection["close"]>(),
}));
vi.mock("@codant/api/exec", async (original) => ({
  ...(await original<typeof ExecApi>()),
  connectExecClient: io.connect,
}));
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: io.deny }));
vi.mock("node:net", () => ({ createConnection: io.deny, connect: io.deny }));
vi.mock("node:child_process", () => ({
  spawn: io.deny,
  spawnSync: io.deny,
  exec: io.deny,
  execSync: io.deny,
  execFile: io.deny,
  execFileSync: io.deny,
  fork: io.deny,
}));
vi.mock("node:fs", async (original) => ({
  constants: (await original<typeof FileApi>()).constants,
  realpath: Object.assign(() => io.deny(), { native: io.deny }),
  mkdtempSync: io.deny,
  rmSync: io.deny,
  writeFileSync: io.deny,
  mkdirSync: io.deny,
}));
vi.mock("node:fs/promises", () => ({
  open: io.deny,
  mkdir: io.deny,
  readFile: io.deny,
  writeFile: io.deny,
}));

const operations = new Map<Promise<unknown>, { outcome?: PromiseSettledResult<unknown> }>();
const closes = new Map<
  PassThrough | StandardTarget,
  { original: Promise<void>; closed: boolean }
>();
let emptySelected = false,
  cleanupInProgress: Error | undefined,
  retained: AggregateError | undefined;
let expected: { original: Promise<unknown>; reason: unknown } | undefined;
let streams: { input: PassThrough; output: StandardTarget; diagnostic: StandardTarget } | undefined;
let signals: NodeJS.SignalsListener[] = [];
const actualRead = Input.readExecStdin,
  actualImages = Input.readExecImages;
const actualWrite = Output.writeExecOutput;
function own<T>(original: Promise<T>): Promise<T> {
  const row: { outcome?: PromiseSettledResult<unknown> } = {};
  operations.set(original, row);
  void original.then(
    (value) => {
      row.outcome = { status: "fulfilled", value };
    },
    (reason: unknown) => {
      row.outcome = { status: "rejected", reason };
    },
  );
  return original;
}
function observeClose(stream: PassThrough | StandardTarget): void {
  const row = { original: Promise.resolve(), closed: false };
  row.original = new Promise<void>((done) => {
    stream.once("close", () => {
      row.closed = stream.closed;
      done();
    });
  });
  stream.on("error", (error: unknown) => io.failures.push(error));
  closes.set(stream, row);
}
function emptyStreams(dataDir: string) {
  emptySelected = true;
  const input = Object.assign(new PassThrough(), { isTTY: false });
  const output = new StandardTarget(),
    diagnostic = new StandardTarget();
  streams = { input, output, diagnostic };
  for (const stream of [input, output, diagnostic]) observeClose(stream);
  signals = process.listeners("SIGINT");
  vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(output as unknown as typeof process.stdout);
  vi.spyOn(process, "stderr", "get").mockReturnValue(
    diagnostic as unknown as typeof process.stderr,
  );
  for (const name of ["CODANT_DATA_DIR", "TEMP", "TMP"]) vi.stubEnv(name, dataDir);
  vi.stubEnv("CODANT_CONFIG_FILE", join(dataDir, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(dataDir, "auth.json"));
  return streams;
}
beforeEach(() => {
  if (cleanupInProgress !== undefined)
    retained ??= new AggregateError([cleanupInProgress], "Original empty exec cleanup is unknown");
  if (retained !== undefined) throw retained;
  expect(operations.size + closes.size).toBe(0);
  expect(streams).toBeUndefined();
  expect(io.failures).toHaveLength(0);
  emptySelected = false;
  expected = undefined;
  io.connect.mockReset().mockImplementation(io.deny);
  io.run.mockReset().mockImplementation(io.deny);
  io.close.mockReset().mockImplementation(io.deny);
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(Input, "readExecStdin").mockImplementation((...args) => own(actualRead(...args)));
  vi.spyOn(Input, "readExecImages").mockImplementation((...args) => own(actualImages(...args)));
  vi.spyOn(Output, "writeExecOutput").mockImplementation((...args) => own(actualWrite(...args)));
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  if (cleanupInProgress !== undefined) throw cleanupInProgress;
  if (emptySelected) {
    cleanupInProgress = new Error("Original empty exec cleanup is still in progress");
    try {
      const originals = [...operations.keys()];
      const settled = await Promise.allSettled(originals);
      let expectedConsumed = false;
      for (const [index, result] of settled.entries()) {
        if (result.status !== "rejected") continue;
        if (
          expectedConsumed ||
          expected === undefined ||
          originals[index] !== expected.original ||
          result.reason !== expected.reason
        )
          throw result.reason;
        expectedConsumed = true;
      }
      if (!expectedConsumed)
        throw new Error("Expected original empty exec rejection was not consumed");
      if ([...operations.values()].some(({ outcome }) => outcome === undefined))
        throw new Error("Original empty exec operation is not settled");
      expect(process.listeners("SIGINT")).toEqual(signals);
      if (streams !== undefined) {
        if (!streams.input.destroyed) streams.input.destroy();
        streams.output.end();
        streams.diagnostic.end();
      }
      await Promise.all([...closes.values()].map(({ original }) => original));
      for (const [stream, row] of closes)
        if (!row.closed || !stream.closed || !stream.destroyed)
          throw new Error("Original empty exec stream first-close is not confirmed");
      if (io.failures.length) throw new AggregateError(io.failures, "Unexpected empty exec IO");
      expect(io.connect).not.toHaveBeenCalled();
      expect(io.run).not.toHaveBeenCalled();
      expect(io.close).not.toHaveBeenCalled();
    } catch (cause) {
      retained = new AggregateError([cause], "Empty exec fixture retains original owners", {
        cause,
      });
      throw retained;
    }
    operations.clear();
    closes.clear();
    streams = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    cleanupInProgress = undefined;
    return;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("DDD30 B：/init 提示词契约", () => {
  it("含不覆盖检查、侦查要求、字数与章节结构、write_file 落盘指令", () => {
    expect(INIT_PROMPT).toContain("已有则不覆盖");
    expect(INIT_PROMPT).toContain("侦查仓库");
    expect(INIT_PROMPT).toContain("300-600 字");
    expect(INIT_PROMPT).toContain("提交与 PR 规范");
    expect(INIT_PROMPT).toContain('调用 write_file，将 path 设为 "AGENTS.md"');
    expect(INIT_PROMPT).not.toContain("./AGENTS.md");
  });
});

describe("DDD30 F：exec resume CLI", () => {
  it("空提示词 → 用法报错退出 1（缺提示词同分支）", async () => {
    emptySelected = true;
    // A path label only: empty input must fail before any filesystem or connection access.
    const dataDir = join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "codant-exrc30c-ram");
    const { input, output, diagnostic } = emptyStreams(dataDir);
    const eof = vi.spyOn(input, "end");
    expect(input.readableEnded).toBe(false);
    const running = own(
      runExecResumeCli(
        {
          command: "resume",
          stdin: false,
          images: [],
          json: false,
          mode: "auto",
          ephemeral: false,
          skipGitRepoCheck: false,
          prompt: "   ",
        },
        dataDir,
      ),
    );
    input.end();
    const error: unknown = await running.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ExecCliError);
    if (!(error instanceof ExecCliError)) throw new Error("Expected original exec CLI error");
    expect(error.exitCode).toBe(1);
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.cause).toMatchObject({ message: "codant exec：需要提示词、stdin或合法图片。" });
    const outcome = operations.get(running)?.outcome;
    if (outcome?.status !== "rejected") throw new Error("Original exec rejection was not observed");
    expect(error).toBe(outcome.reason);
    expect(error.receipt).toBeUndefined();
    expect(error.acquired).toBeUndefined();
    expect(eof).toHaveBeenCalledTimes(1);
    expect(input.readableEnded).toBe(true);
    expect(Input.readExecStdin).toHaveBeenCalledExactlyOnceWith(
      input,
      false,
      expect.any(AbortSignal),
    );
    await expect(vi.mocked(Input.readExecStdin).mock.results[0]?.value).resolves.toBe("");
    expect(Input.readExecImages).toHaveBeenCalledExactlyOnceWith(
      [],
      dataDir,
      expect.any(AbortSignal),
    );
    expect(Output.writeExecOutput).toHaveBeenCalledTimes(1);
    expect(output.bytes).toBe("");
    const status: unknown = JSON.parse(diagnostic.bytes);
    expect(status).toMatchObject({
      exec: "not_submitted",
      taskId: null,
      answerCompleted: null,
      taskValidation: null,
      physicalClosed: null,
      connectionClosed: false,
      fileRequested: false,
      fileSaved: false,
      exitCode: 1,
    });
    expect(io.connect).not.toHaveBeenCalled();
    expect(io.run).not.toHaveBeenCalled();
    expect(io.close).not.toHaveBeenCalled();
    expect(process.listeners("SIGINT")).toEqual(signals);
    expect(io.failures).toHaveLength(0);
    for (const stream of [input, output, diagnostic]) {
      for (const event of ["data", "end", "drain"]) expect(stream.listenerCount(event)).toBe(0);
      expect(stream.listenerCount("close")).toBe(closes.get(stream)?.closed ? 0 : 1);
      expect(stream.listenerCount("error")).toBe(1);
    }
    expected = { original: running, reason: error };
  });
});
