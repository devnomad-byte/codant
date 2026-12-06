import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as ExecApi from "@codant/api/exec";
import { ExecClientError, ExecNotSubmittedError } from "@codant/api/exec";
import type * as Input from "../src/exec-input.js";
import type * as Output from "../src/exec-output.js";
import type { ensureDaemon, EnsureDaemonResult } from "../src/daemon-spawn.js";
import { ExecCliError, execErrorText, runExecCli, runExecResumeCli } from "../src/exec.js";
import { parseExecArgs } from "../src/exec-arguments.js";

type Connection = Awaited<ReturnType<typeof ExecApi.connectExecClient>>;
type Acquired = Awaited<ReturnType<Connection["client"]["run"]>>;
const ram = vi.hoisted(() => ({
  ensure: vi.fn<typeof ensureDaemon>(),
  connect: vi.fn<typeof ExecApi.connectExecClient>(),
  close: vi.fn<Connection["close"]>(),
  run: vi.fn<Connection["client"]["run"]>(),
  cancel: vi.fn<Connection["client"]["cancel"]>(),
  stdin: vi.fn<typeof Input.readExecStdin>(),
  images: vi.fn<typeof Input.readExecImages>(),
  output: vi.fn<typeof Output.writeExecOutput>(),
  observeCapacity: vi.fn(),
  forbidden: vi.fn((): never => {
    throw new Error("exec fixture forbids external I/O");
  }),
}));
// Keep the real API error identity; replace only the acquired connection and I/O ports.
vi.mock("@codant/api/exec", async (original) => ({
  ...(await original<typeof ExecApi>()),
  connectExecClient: ram.connect,
}));
vi.mock("../src/daemon-spawn.js", () => ({ ensureDaemon: ram.ensure }));
vi.mock("../src/exec-input.js", () => ({ readExecStdin: ram.stdin, readExecImages: ram.images }));
vi.mock("../src/exec-output.js", () => ({
  writeExecOutput: ram.output,
  writeExecOutputFile: ram.forbidden,
}));
vi.mock("../src/exec-capacity.js", () => ({ observeExecCapacity: ram.observeCapacity }));
vi.mock("node:net", () => ({ createConnection: ram.forbidden }));
vi.mock("node:child_process", () => ({
  spawn: ram.forbidden,
  exec: ram.forbidden,
  execFile: ram.forbidden,
}));
vi.mock("node:fs/promises", () => ({
  open: ram.forbidden,
  mkdir: ram.forbidden,
  readFile: ram.forbidden,
  writeFile: ram.forbidden,
}));

const original = {
  client: { run: ram.run, cancel: ram.cancel, status: ram.forbidden },
  close: ram.close,
};
let ownSignals: ReturnType<typeof process.listeners> = [];
const existingListener = vi.fn();
const args = parseExecArgs([
  "original prompt",
  "--json",
  "--ephemeral",
  "--skip-git-repo-check",
  "--model",
  "configured-alias",
]);

function acquired(submissionId: string): Acquired {
  const reply = "完整答复😀\n";
  return {
    reply,
    result: {
      receipt: {
        version: 1,
        status: "accepted",
        sessionId: "session",
        submissionId,
        taskId: "task",
        rootTaskId: "task",
        createdAt: 1,
      },
      status: "completed",
      answerCompleted: true,
      taskValidation: "not_applicable",
      physicalClosed: true,
      reply: {
        token: "10000000-0000-4000-8000-000000000001",
        bytes: Buffer.byteLength(reply),
        sha256: createHash("sha256").update(reply).digest("hex"),
      },
    },
  };
}
const finals = (): unknown[] =>
  ram.output.mock.calls
    .filter(([stream, text]) => stream === process.stdout && text.includes('"type":"exec/result"'))
    .map(([, text]) => JSON.parse(text) as unknown);

beforeEach(() => {
  process.on("SIGINT", existingListener);
  ownSignals = process.listeners("SIGINT");
  existingListener.mockClear();
  ram.forbidden.mockClear();
  ram.ensure.mockReset().mockResolvedValue("existing");
  ram.connect.mockReset().mockResolvedValue(original);
  ram.close.mockReset().mockResolvedValue();
  ram.stdin.mockReset().mockResolvedValue(undefined);
  ram.images.mockReset().mockResolvedValue([]);
  ram.output.mockReset().mockResolvedValue();
  ram.observeCapacity.mockReset().mockReturnValue(() => undefined);
  ram.cancel.mockReset().mockResolvedValue({ ok: true, status: "cancel_requested" });
  ram.run.mockReset().mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    return value;
  });
});
afterEach(() => {
  try {
    expect(process.listeners("SIGINT")).toEqual(ownSignals);
    expect(existingListener).not.toHaveBeenCalled();
    expect(ram.forbidden).not.toHaveBeenCalled();
  } finally {
    // Only this fixture's sentinel; the real CLI must remove its own listener.
    process.removeListener("SIGINT", existingListener);
    vi.restoreAllMocks();
  }
});

it("projects only an identity-matched acquired exec status in diagnostics", () => {
  const original = acquired("submission");
  const cause = new Error("original output failure");
  for (const [status, physicalClosed, label] of [
    ["interrupted", true, "已中断；原 exec 会话已确认关闭"],
    ["completed", false, "已完成；原 exec 会话关闭未确认"],
    ["failed", true, "已失败；原 exec 会话已确认关闭"],
  ] as const) {
    const value: Acquired = {
      ...original,
      result: { ...original.result, status, physicalClosed },
    };
    const error = new ExecClientError("submission", value.result.receipt, cause, value);
    const displayed = JSON.parse(execErrorText(error)) as string;
    expect(displayed).toContain(label);
    expect(displayed).toContain("任务ID task");
    expect(displayed).toContain("错误详情未展示");
    expect(displayed).not.toContain("original output failure");
    expect(displayed).not.toContain("结果未确认");
    expect(error.message).toContain("结果未确认");
    expect(error.cause).toBe(cause);
    if (status === "interrupted") {
      expect(displayed).toMatchInlineSnapshot(
        `"后台返回 exec 状态：已中断；原 exec 会话已确认关闭。提交ID submission，任务ID task；请核对本次结果，勿自动重复提交。；错误详情未展示。"`,
      );
    }
  }
  const unknown: Acquired = {
    ...original,
    result: { ...original.result, status: "unconfirmed" },
  };
  const unmatched = { ...original.result.receipt, taskId: "other" };
  for (const error of [
    new ExecClientError("submission", original.result.receipt, cause),
    new ExecClientError("submission", unknown.result.receipt, cause, unknown),
    new ExecClientError("submission", unmatched, cause, original),
    new ExecClientError("different-submission", original.result.receipt, cause, original),
  ]) {
    expect(JSON.parse(execErrorText(error)) as string).toContain("结果未确认");
  }
  const missingReply = { ...original, reply: undefined };
  const outputFailure = new ExecClientError(
    "submission",
    missingReply.result.receipt,
    cause,
    missingReply,
  );
  expect(JSON.parse(execErrorText(outputFailure)) as string).toContain("完整答复未取得");
});

it("reports a known completed result without claiming a failed reply read was delivered", async () => {
  const cause = new Error("原答复读取失败");
  let original: Acquired | undefined;
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    original = { ...value, reply: undefined };
    callbacks?.onAccepted?.(value.result.receipt);
    throw new ExecClientError(request.submissionId, value.result.receipt, cause, original);
  });
  const error: unknown = await runExecCli(args, "fixture").catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ExecCliError);
  if (!(error instanceof ExecCliError)) throw new Error("Expected original CLI ownership error");
  const displayed = JSON.parse(execErrorText(error)) as string;
  expect(displayed).toContain("后台返回 exec 状态：已完成");
  expect(displayed).toContain("完整答复未取得");
  expect(displayed).toContain("错误详情未展示");
  expect(displayed).not.toContain("结果未确认");
  expect(error.acquired).toBe(original);
  expect(finals()[0]).toMatchObject({ outcome: "result", replyIncluded: false, exitCode: 1 });
});

it("redacts diagnostic credentials and keeps nested unknown errors private", async () => {
  const credential = "synthetic-bearer-secret";
  const token = "synthetic-query-secret";
  const unlabelled = "synthetic-unlabelled-secret";
  const cause = new Error(
    `Authorization: Bearer ${credential} https://example.test/?token=${token} ${unlabelled}\u009b\u202e`,
  );
  let original: ExecClientError | undefined;
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    original = new ExecClientError(request.submissionId, value.result.receipt, cause, value);
    throw original;
  });
  const error: unknown = await runExecCli(args, "fixture").catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ExecCliError);
  if (!(error instanceof ExecCliError)) throw new Error("Expected original CLI ownership error");
  const displayed = execErrorText(error) + JSON.stringify(finals());
  for (const value of [credential, token, unlabelled, "\u009b", "\u202e"])
    expect(displayed).not.toContain(value);
  expect(error.cause).toBe(original);
  expect(original?.cause).toBe(cause);

  const oneLevel = JSON.parse(execErrorText(new Error("安全诊断", { cause }))) as string;
  expect(oneLevel).not.toContain(credential);
  expect(oneLevel).not.toContain(token);
  expect(oneLevel).toContain("\\u{9b}");
  expect(oneLevel).toContain("\\u{202e}");
  const oversized = JSON.parse(
    execErrorText(new Error("提交ID fixture", { cause: new Error("x".repeat(17_000)) })),
  ) as string;
  expect(oversized).toContain("提交ID fixture");
  expect(oversized).toContain("错误详情过长，未展示");
  expect(oversized).not.toContain("x".repeat(100));
});

it.each([
  ["run", runExecCli],
  ["resume", runExecResumeCli],
] as const)(
  "actual %s CLI waits for the original API close before final output",
  async (command, entry) => {
    const closed = Promise.withResolvers<undefined>();
    ram.close.mockReturnValueOnce(closed.promise);
    const running = entry(args, "fixture-workspace");
    let exitCode: number | undefined;
    try {
      await vi.waitFor(() => expect(ram.close).toHaveBeenCalledOnce());
      expect(ram.connect).toHaveBeenCalledOnce();
      expect(ram.run.mock.calls[0]?.[0]).toMatchObject({
        cwd: "fixture-workspace",
        text: "original prompt",
        mode: "confirm",
        modelAlias: "configured-alias",
        ephemeral: true,
        skipGitRepoCheck: true,
        resumeLast: command === "resume",
      });
      expect(finals()).toEqual([]);
      expect(process.listeners("SIGINT")).toHaveLength(ownSignals.length + 1);
    } finally {
      closed.resolve(undefined);
      exitCode = await running;
    }
    expect(exitCode).toBe(0);
    expect(finals()).toHaveLength(1);
    expect(finals()[0]).toMatchObject({
      type: "exec/result",
      reply: "完整答复😀\n",
      connectionClosed: true,
      exitCode: 0,
    });
  },
);

it("preserves acquired results and execution/close causes, retrying only the original close owner", async () => {
  const primary = new Error("original execution"),
    closeFailure = new Error("original close");
  let execution: ExecClientError | undefined;
  let result: Acquired | undefined;
  ram.run.mockImplementation(async (request, callbacks) => {
    result = acquired(request.submissionId);
    callbacks?.onAccepted?.(result.result.receipt);
    execution = new ExecClientError(request.submissionId, result.result.receipt, primary, result);
    throw execution;
  });
  ram.close.mockRejectedValueOnce(closeFailure);
  const error: unknown = await runExecCli(args, "fixture").catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ExecCliError);
  if (!(error instanceof ExecCliError)) throw new Error("Expected original CLI ownership error");
  expect(error.acquired).toBe(result);
  expect(error.cause).toBeInstanceOf(AggregateError);
  expect(error.cause).toMatchObject({ cause: execution, errors: [execution, closeFailure] });
  expect(execution?.cause).toBe(primary);
  expect(finals()[0]).toMatchObject({
    connectionClosed: false,
    exitCode: 1,
    reply: "完整答复😀\n",
  });
  const displayed = finals()[0] as { errors: string[] };
  expect(displayed.errors.join(" ")).toContain("后台返回 exec 状态：已完成");
  expect(displayed.errors.join(" ")).not.toContain("结果未确认");
  await error.confirmClose();
  expect(ram.close).toHaveBeenCalledTimes(2);
  expect(ram.connect).toHaveBeenCalledOnce();
  expect(ram.run).toHaveBeenCalledOnce();
});

it("routes only this invocation's SIGINT to its accepted submission and reports 130", async () => {
  const done = Promise.withResolvers<Acquired>();
  let result: Acquired | undefined;
  ram.run.mockImplementation((request, callbacks) => {
    result = acquired(request.submissionId);
    callbacks?.onAccepted?.(result.result.receipt);
    return done.promise;
  });
  const outcome = runExecCli(args, "fixture").catch((reason: unknown) => reason);
  try {
    await vi.waitFor(() => expect(ram.run).toHaveBeenCalledOnce());
    const handler = process.listeners("SIGINT").find((listener) => !ownSignals.includes(listener));
    if (!handler || !result) throw new Error("This invocation has no original signal/receipt");
    handler();
    handler();
    expect(ram.cancel).toHaveBeenCalledExactlyOnceWith(
      result.result.receipt.submissionId,
      "CLI SIGINT",
    );
    done.resolve({
      ...result,
      result: { ...result.result, status: "interrupted", answerCompleted: false },
    });
    const error = await outcome;
    expect(error).toBeInstanceOf(ExecCliError);
    expect(error).toMatchObject({ exitCode: 130 });
    expect(JSON.parse(execErrorText(error)) as string).toContain("后台返回 exec 状态：已中断");
    expect(JSON.parse(execErrorText(error)) as string).not.toContain("结果未确认");
    expect(finals()[0]).toMatchObject({
      exitCode: 130,
      cancelRequested: true,
      cancelAcknowledgment: "cancel_requested",
      connectionClosed: true,
    });
  } finally {
    if (result) done.resolve(result);
    await outcome;
  }
});

it("reports a completed result accurately when SIGINT races with completion", async () => {
  const done = Promise.withResolvers<Acquired>();
  let result: Acquired | undefined;
  const closeFailure = new Error("connection close failed");
  ram.close.mockRejectedValueOnce(closeFailure);
  ram.run.mockImplementation((request, callbacks) => {
    result = acquired(request.submissionId);
    callbacks?.onAccepted?.(result.result.receipt);
    return done.promise;
  });
  const outcome = runExecCli(args, "fixture").catch((reason: unknown) => reason);
  try {
    await vi.waitFor(() => expect(ram.run).toHaveBeenCalledOnce());
    const handler = process.listeners("SIGINT").find((listener) => !ownSignals.includes(listener));
    if (!handler || !result) throw new Error("This invocation has no original signal/receipt");
    handler();
    done.resolve(result);
    const error = await outcome;
    expect(error).toBeInstanceOf(ExecCliError);
    if (!(error instanceof ExecCliError)) throw new Error("Expected original CLI ownership error");
    expect(error.exitCode).toBe(130);
    const displayed = JSON.parse(execErrorText(error)) as string;
    expect(displayed).toContain("后台返回 exec 状态：已完成");
    expect(displayed).toContain("错误详情未展示");
    expect(error.cause).toBe(closeFailure);
    expect(displayed).not.toContain("已中断");
    await error.confirmClose();
    expect(ram.close).toHaveBeenCalledTimes(2);
  } finally {
    if (result) done.resolve(result);
    await outcome;
  }
});

it("rejects empty input before any API connection and restores the original listeners", async () => {
  const error: unknown = await runExecCli(parseExecArgs(["--json"]), "fixture").catch(
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ExecCliError);
  expect(error).toMatchObject({ exitCode: 1 });
  expect(ram.ensure).not.toHaveBeenCalled();
  expect(ram.connect).not.toHaveBeenCalled();
  expect(ram.run).not.toHaveBeenCalled();
  expect(ram.close).not.toHaveBeenCalled();
  expect(finals()[0]).toMatchObject({ outcome: "not_submitted", receipt: null, exitCode: 1 });
});

it("exec startup waits for the daemon before opening one business connection", async () => {
  const ready = Promise.withResolvers<EnsureDaemonResult>();
  ram.ensure.mockReturnValueOnce(ready.promise);
  const outcome = runExecCli(args, "fixture").catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(ram.ensure).toHaveBeenCalledOnce());
    expect(ram.connect).not.toHaveBeenCalled();
  } finally {
    ready.resolve("spawned");
    await outcome;
  }
  expect(await outcome).toBe(0);
  expect(ram.connect).toHaveBeenCalledOnce();
  expect(ram.run).toHaveBeenCalledOnce();
  expect(ram.close).toHaveBeenCalledOnce();
});

it("exec startup failure reports the diagnostic without dispatching", async () => {
  ram.ensure.mockImplementationOnce(async (options) => {
    options?.onStartupNotice?.("测试后台未启动，请运行 codant ping。");
    return "failed";
  });
  const outcome = await runExecCli(args, "fixture").catch((error: unknown) => error);
  expect(outcome).toMatchObject({ exitCode: 1 });
  expect(ram.connect).not.toHaveBeenCalled();
  expect(ram.run).not.toHaveBeenCalled();
  expect(finals()).toEqual([
    expect.objectContaining({
      outcome: "not_submitted",
      receipt: null,
      errors: [expect.stringContaining("请运行 codant ping")],
    }),
  ]);
});

it("exec reports model-selection rejection as not submitted while closing its connection", async () => {
  const reason = "无法选择模型。请检查模型别名和当前配置。任务未提交。";
  ram.run.mockRejectedValueOnce(new ExecNotSubmittedError(reason));
  const outcome = await runExecCli(args, "fixture").catch((error: unknown) => error);
  expect(outcome).toMatchObject({ exitCode: 1 });
  expect(ram.close).toHaveBeenCalledOnce();
  expect(ram.cancel).not.toHaveBeenCalled();
  expect(finals()).toEqual([
    expect.objectContaining({
      outcome: "not_submitted",
      receipt: null,
      connectionClosed: true,
      errors: [expect.stringContaining(reason)],
    }),
  ]);
});

it("exec startup interrupted before readiness stops this invocation without dispatching", async () => {
  const ready = Promise.withResolvers<EnsureDaemonResult>();
  ram.ensure.mockReturnValueOnce(ready.promise);
  const outcome = runExecCli(args, "fixture").catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(ram.ensure).toHaveBeenCalledOnce());
    const interrupt = process
      .listeners("SIGINT")
      .find((listener) => !ownSignals.includes(listener));
    if (!interrupt) throw new Error("Missing the original exec signal listener");
    interrupt();
    expect(ram.ensure.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
  } finally {
    ready.resolve("spawned");
    await outcome;
  }
  expect(await outcome).toMatchObject({ exitCode: 130 });
  expect(ram.connect).not.toHaveBeenCalled();
  expect(ram.run).not.toHaveBeenCalled();
  expect(ram.cancel).not.toHaveBeenCalled();
});

type OutputFrame = {
  type: string;
  progress?: string;
  submissionId?: string;
  sessionId?: string;
  taskId?: string;
  observedAt?: number;
  notice?: string;
  event?: { seq: number; type?: string; tool?: string; searchStatus?: string; error?: string };
  displayDropped?: number;
};

function parseOutputFrames(text: string): OutputFrame[] {
  if (!text.endsWith("\n")) throw new Error("output is not complete JSONL");
  return text
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as OutputFrame);
}

const outputFrames = (): OutputFrame[] =>
  ram.output.mock.calls
    .filter(([stream]) => stream === process.stdout)
    .flatMap(([, text]) => parseOutputFrames(text));

function event(submissionId: string, seq: number, delta = "x"): ExecApi.ExecEvent {
  return {
    submissionId,
    event: {
      sessionId: "session",
      turnId: "turn",
      seq,
      at: 1,
      type: "model/reasoning-delta",
      delta,
    },
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function eventLine(value: ExecApi.ExecEvent): string {
  return JSON.stringify({ type: "exec/event", ...value }) + "\n";
}

function planEvent(
  submissionId: string,
  seq: number,
  explanationLength: number,
): ExecApi.ExecEvent {
  const source = event(submissionId, seq);
  return {
    ...source,
    event: {
      ...source.event,
      type: "plan/updated",
      delta: undefined,
      plan: [{ step: "检查结果", status: "in_progress" }],
      planExplanation: "x".repeat(explanationLength),
    },
  };
}

it("writes original JSONL in FIFO batches bounded by both lines and UTF-8 bytes", async () => {
  const releaseReceipt = Promise.withResolvers<undefined>();
  const queued = Promise.withResolvers<undefined>();
  const sent: ExecApi.ExecEvent[] = [];
  ram.output.mockImplementation(async (_stream, text) => {
    if (parseOutputFrames(text)[0]?.type === "exec/receipt") await releaseReceipt.promise;
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    for (let seq = 1; seq <= 35; seq += 1) {
      const source = event(request.submissionId, seq, `甲😀${seq}`);
      sent.push({
        ...source,
        event: {
          ...source.event,
          type: seq % 2 === 0 ? "model/text-delta" : "model/reasoning-delta",
        },
      });
    }
    sent.push(planEvent(request.submissionId, 36, 0));
    for (let seq = 37; seq <= 44; seq += 1)
      sent.push(event(request.submissionId, seq, "中".repeat(600)));
    sent.push(planEvent(request.submissionId, 45, 0));
    for (const item of sent) callbacks?.onEvent?.(item);
    queued.resolve(undefined);
    return value;
  });
  const running = runExecCli(args, "fixture");
  try {
    await queued.promise;
    releaseReceipt.resolve(undefined);
    expect(await running).toBe(0);
    const writes = ram.output.mock.calls
      .filter(([stream]) => stream === process.stdout)
      .map(([, text]) => text);
    const eventWrites = writes.filter((text) => parseOutputFrames(text)[0]?.type === "exec/event");
    expect(
      eventWrites.flatMap((text) =>
        text
          .slice(0, -1)
          .split("\n")
          .map((line) => line + "\n"),
      ),
    ).toEqual(sent.map(eventLine));
    const batches = eventWrites.map((text) => ({ text, frames: parseOutputFrames(text) }));
    expect(batches.some(({ frames }) => frames.length === 16)).toBe(true);
    expect(batches.some(({ frames }) => frames.length > 1 && frames[0]?.event?.seq === 37)).toBe(
      true,
    );
    for (const { text, frames } of batches) {
      expect(frames.length).toBeLessThanOrEqual(16);
      if (frames.length > 1) {
        expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(8 * 1024);
        expect(
          frames.every(
            (frame) =>
              frame.event?.type === "model/text-delta" ||
              frame.event?.type === "model/reasoning-delta",
          ),
        ).toBe(true);
      }
    }
    expect(outputFrames().at(-1)).toMatchObject({ type: "exec/result", displayDropped: 0 });
  } finally {
    releaseReceipt.resolve(undefined);
    await running.catch(() => undefined);
  }
});

it("shares one batch's count allowance across important events but not deltas", async () => {
  const releaseReceipt = Promise.withResolvers<undefined>();
  const releaseBatch = Promise.withResolvers<undefined>();
  const batchStarted = Promise.withResolvers<OutputFrame[]>();
  const queued = Promise.withResolvers<undefined>();
  ram.output.mockImplementation(async (_stream, text) => {
    const frames = parseOutputFrames(text);
    if (frames[0]?.type === "exec/receipt") await releaseReceipt.promise;
    if (frames[0]?.event?.seq === 1) {
      batchStarted.resolve(frames);
      await releaseBatch.promise;
    }
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    for (let seq = 1; seq <= 16; seq += 1) callbacks?.onEvent?.(event(request.submissionId, seq));
    await batchStarted.promise;
    for (let seq = 17; seq <= 143; seq += 1) {
      const source = event(request.submissionId, seq);
      callbacks?.onEvent?.({
        ...source,
        event: { ...source.event, type: "tool/started", delta: undefined, tool: "read_file" },
      });
    }
    callbacks?.onEvent?.(event(request.submissionId, 144));
    queued.resolve(undefined);
    return value;
  });
  const running = runExecCli(args, "fixture");
  try {
    await vi.waitFor(() => expect(ram.output).toHaveBeenCalled());
    releaseReceipt.resolve(undefined);
    const batch = await batchStarted.promise;
    expect(batch).toHaveLength(16);
    await queued.promise;
    releaseBatch.resolve(undefined);
    expect(await running).toBe(0);
    const frames = outputFrames();
    expect(frames.flatMap((frame) => (frame.event ? [frame.event.seq] : []))).toEqual(
      Array.from({ length: 142 }, (_, index) => index + 1),
    );
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 2 });
  } finally {
    releaseReceipt.resolve(undefined);
    batchStarted.resolve([]);
    releaseBatch.resolve(undefined);
    await running.catch(() => undefined);
  }
});

it("preserves a noninteractive approval denial notice while deltas and hints cannot borrow", async () => {
  const releaseReceipt = Promise.withResolvers<undefined>();
  const releaseBatch = Promise.withResolvers<undefined>();
  const batchStarted = Promise.withResolvers<OutputFrame[]>();
  const queued = Promise.withResolvers<undefined>();
  let approval: ((notice: ExecApi.ExecApprovalNotice) => void) | undefined;
  ram.connect.mockImplementation(async (options) => {
    approval = options?.onApproval;
    return original;
  });
  ram.output.mockImplementation(async (_stream, text) => {
    const frames = parseOutputFrames(text);
    if (frames[0]?.type === "exec/receipt") await releaseReceipt.promise;
    if (frames[0]?.event?.seq === 1) {
      batchStarted.resolve(frames);
      await releaseBatch.promise;
    }
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    for (let seq = 1; seq <= 16; seq += 1) callbacks?.onEvent?.(event(request.submissionId, seq));
    await batchStarted.promise;
    for (let seq = 17; seq <= 126; seq += 1) {
      const source = event(request.submissionId, seq);
      callbacks?.onEvent?.({
        ...source,
        event: { ...source.event, type: "tool/started", delta: undefined, tool: "read_file" },
      });
    }
    const search = event(request.submissionId, 127);
    callbacks?.onEvent?.({
      ...search,
      event: {
        ...search.event,
        type: "search/completed",
        delta: undefined,
        searchStatus: "failed",
      },
    });
    if (approval === undefined) throw new Error("The original approval notice owner is absent");
    approval({ tool: "bash", path: "fixture" });
    callbacks?.onEvent?.(event(request.submissionId, 128));
    queued.resolve(undefined);
    return value;
  });
  const running = runExecCli(args, "fixture");
  try {
    await vi.waitFor(() => expect(ram.output).toHaveBeenCalled());
    releaseReceipt.resolve(undefined);
    expect(await batchStarted.promise).toHaveLength(16);
    await queued.promise;
    releaseBatch.resolve(undefined);
    expect(await running).toBe(0);
    const stderr = ram.output.mock.calls
      .filter(([stream]) => stream === process.stderr)
      .flatMap(([, text]) => parseOutputFrames(text));
    expect(stderr).toEqual([
      expect.objectContaining({ approval: "denial_requested", tool: "bash" }),
    ]);
    const frames = outputFrames();
    expect(frames.flatMap((frame) => (frame.event ? [frame.event.seq] : []))).toEqual(
      Array.from({ length: 127 }, (_, index) => index + 1),
    );
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 1 });
  } finally {
    releaseReceipt.resolve(undefined);
    batchStarted.resolve([]);
    releaseBatch.resolve(undefined);
    await running.catch(() => undefined);
  }
});

it("keeps pending deltas when the shared UTF-8 allowance cannot fit an important event", async () => {
  const releaseReceipt = Promise.withResolvers<undefined>();
  const releaseBatch = Promise.withResolvers<undefined>();
  const batchStarted = Promise.withResolvers<OutputFrame[]>();
  const queued = Promise.withResolvers<undefined>();
  ram.output.mockImplementation(async (_stream, text) => {
    const frames = parseOutputFrames(text);
    if (frames[0]?.type === "exec/receipt") await releaseReceipt.promise;
    if (frames[0]?.event?.seq === 1) {
      batchStarted.resolve(frames);
      await releaseBatch.promise;
    }
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    const initial = Array.from({ length: 4 }, (_, index) =>
      event(request.submissionId, index + 1, "中".repeat(500)),
    );
    for (const item of initial) callbacks?.onEvent?.(item);
    await batchStarted.promise;
    const waiting = event(request.submissionId, 5, "文".repeat(400));
    const initialBytes = initial.map((item) => Buffer.byteLength(eventLine(item), "utf8"));
    const waitingBytes = Buffer.byteLength(eventLine(waiting), "utf8");
    const fillerBase = Buffer.byteLength(eventLine(planEvent(request.submissionId, 6, 0)), "utf8");
    const fillerLength =
      56 * 1024 - initialBytes.reduce((sum, size) => sum + size, 0) - waitingBytes - fillerBase;
    if (fillerLength < 0) throw new Error("fixture cannot fill the original byte budget");
    const allowance = initialBytes.slice(1).reduce((sum, size) => sum + size, 0);
    const rejectedBase = Buffer.byteLength(
      eventLine(planEvent(request.submissionId, 7, 0)),
      "utf8",
    );
    const rejectedLength = waitingBytes + allowance + 1 - rejectedBase;
    if (rejectedLength < 0) throw new Error("fixture cannot exceed the compensation budget");
    callbacks?.onEvent?.(waiting);
    callbacks?.onEvent?.(planEvent(request.submissionId, 6, fillerLength));
    callbacks?.onEvent?.(planEvent(request.submissionId, 7, rejectedLength));
    callbacks?.onEvent?.(event(request.submissionId, 8));
    queued.resolve(undefined);
    return value;
  });
  const running = runExecCli(args, "fixture");
  try {
    await vi.waitFor(() => expect(ram.output).toHaveBeenCalled());
    releaseReceipt.resolve(undefined);
    expect(await batchStarted.promise).toHaveLength(4);
    await queued.promise;
    releaseBatch.resolve(undefined);
    expect(await running).toBe(0);
    const frames = outputFrames();
    expect(frames.flatMap((frame) => (frame.event ? [frame.event.seq] : []))).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 2 });
  } finally {
    releaseReceipt.resolve(undefined);
    batchStarted.resolve([]);
    releaseBatch.resolve(undefined);
    await running.catch(() => undefined);
  }
});

it("does not replay an unconfirmed batch or count it as definitely dropped", async () => {
  const releaseReceipt = Promise.withResolvers<undefined>();
  const failedBatch = Promise.withResolvers<undefined>();
  const batchStarted = Promise.withResolvers<OutputFrame[]>();
  const queued = Promise.withResolvers<undefined>();
  const continueRun = Promise.withResolvers<undefined>();
  const failure = new Error("original batch write unconfirmed");
  ram.output.mockImplementation(async (_stream, text) => {
    const frames = parseOutputFrames(text);
    if (frames[0]?.type === "exec/receipt") await releaseReceipt.promise;
    if (frames[0]?.event?.seq === 1) {
      batchStarted.resolve(frames);
      await failedBatch.promise;
    }
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    for (let seq = 1; seq <= 6; seq += 1) callbacks?.onEvent?.(event(request.submissionId, seq));
    await batchStarted.promise;
    callbacks?.onEvent?.(planEvent(request.submissionId, 7, 0));
    callbacks?.onEvent?.(event(request.submissionId, 8));
    queued.resolve(undefined);
    await continueRun.promise;
    callbacks?.onEvent?.(event(request.submissionId, 9));
    return value;
  });
  const outcome = runExecCli(args, "fixture").catch((reason: unknown) => reason);
  try {
    await vi.waitFor(() => expect(ram.output).toHaveBeenCalled());
    releaseReceipt.resolve(undefined);
    expect(await batchStarted.promise).toHaveLength(6);
    await queued.promise;
    failedBatch.reject(failure);
    await tick();
    continueRun.resolve(undefined);
    const error: unknown = await outcome;
    expect(error).toBeInstanceOf(ExecCliError);
    expect(error).toMatchObject({ cause: failure, exitCode: 1 });
    const frames = outputFrames();
    expect(frames.flatMap((frame) => (frame.event ? [frame.event.seq] : []))).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 3 });
  } finally {
    releaseReceipt.resolve(undefined);
    batchStarted.resolve([]);
    failedBatch.resolve(undefined);
    continueRun.resolve(undefined);
    await outcome;
  }
});

it.each([false, true])(
  "projects an old or confirmed exec search failure accurately (support=%s)",
  async (supported) => {
    ram.connect.mockResolvedValue({
      ...original,
      client: { ...original.client, supportsSearchStatusEvents: supported },
    });
    let sent: ExecApi.ExecEvent | undefined;
    ram.run.mockImplementation(async (request, callbacks) => {
      const value = acquired(request.submissionId);
      callbacks?.onAccepted?.(value.result.receipt);
      const base = event(request.submissionId, 1);
      sent = {
        ...base,
        event: {
          ...base.event,
          type: "search/completed",
          searchStatus: "failed",
          error: "上游错误",
        },
      };
      callbacks?.onEvent?.(sent);
      return value;
    });
    expect(await runExecCli(args, "fixture")).toBe(0);
    const projected = outputFrames().find((frame) => frame.type === "exec/event")?.event;
    expect(sent?.event.searchStatus).toBe("failed");
    expect(projected).toMatchObject({ searchStatus: "failed", error: "上游错误" });
    const warning = ram.output.mock.calls.find(
      ([stream, text]) => stream === process.stderr && text.includes("失败或状态未确认"),
    );
    if (supported) expect(warning).toBeUndefined();
    else expect(warning?.[1]).toContain('"seq":1');
  },
);

it("explains an unconfirmed exec search in non-JSON progress", async () => {
  ram.connect.mockResolvedValue({
    ...original,
    client: { ...original.client, supportsSearchStatusEvents: true },
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    const base = event(request.submissionId, 1);
    callbacks?.onEvent?.({
      ...base,
      event: { ...base.event, type: "search/completed", error: "远端未确认" },
    });
    return value;
  });
  expect(await runExecCli({ ...args, json: false }, "fixture")).toBe(0);
  expect(
    ram.output.mock.calls.some(
      ([stream, text]) => stream === process.stderr && text.includes("搜索状态未确认"),
    ),
  ).toBe(true);
});

it("does not lose the original JSON event when the optional legacy diagnostic cannot be written", async () => {
  let warningAttempted = false;
  ram.output.mockImplementation(async (stream, text) => {
    if (stream === process.stderr && text.includes("失败或状态未确认")) {
      warningAttempted = true;
      throw new Error("stderr closed");
    }
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    const base = event(request.submissionId, 1);
    callbacks?.onEvent?.({
      ...base,
      event: { ...base.event, type: "search/completed", searchStatus: "failed", error: "上游错误" },
    });
    return value;
  });
  expect(await runExecCli(args, "fixture")).toBe(0);
  expect(warningAttempted).toBe(true);
  expect(outputFrames().find((frame) => frame.type === "exec/event")?.event).toMatchObject({
    searchStatus: "failed",
    error: "上游错误",
  });
  expect(finals()).toHaveLength(1);
});

it("shows a neutral wait before and after acceptance without replaying the task", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
  vi.useFakeTimers();
  const finish = Promise.withResolvers<Acquired>();
  let pending:
    { value: Acquired; callbacks: Parameters<Connection["client"]["run"]>[1] } | undefined;
  try {
    ram.run.mockImplementation((request, callbacks) => {
      pending = { value: acquired(request.submissionId), callbacks };
      return finish.promise;
    });
    const running = runExecCli({ ...args, json: false }, "fixture");
    await vi.advanceTimersByTimeAsync(15000);
    expect(
      ram.output.mock.calls.some(
        ([stream, text]) => stream === process.stderr && text.includes("等待受理回执"),
      ),
    ).toBe(true);
    if (pending === undefined) throw new Error("exec was not submitted");
    pending.callbacks?.onAccepted?.(pending.value.result.receipt);
    await vi.advanceTimersByTimeAsync(15000);
    expect(
      ram.output.mock.calls.some(
        ([stream, text]) => stream === process.stderr && text.includes("已受理，暂未收到"),
      ),
    ).toBe(true);
    finish.resolve(pending.value);
    expect(await running).toBe(0);
    expect(ram.run).toHaveBeenCalledOnce();
  } finally {
    if (pending !== undefined) finish.resolve(pending.value);
    vi.useRealTimers();
    if (descriptor === undefined) Reflect.deleteProperty(process.stderr, "isTTY");
    else Object.defineProperty(process.stderr, "isTTY", descriptor);
  }
});

it("isolates a terminal hint failure in the output replacement", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
  const stop = vi.fn();
  try {
    ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
    ram.observeCapacity.mockImplementation(
      (_instance, _receipt, notify: (value: unknown, at: number) => void) => {
        notify({ sessionId: "session", taskId: "task", phase: "queued", untilAt: null }, 1);
        return stop;
      },
    );
    ram.output.mockImplementation(async (stream, text) => {
      if (stream === process.stderr && text.includes('"model/capacity"'))
        throw new Error("stderr closed");
    });
    ram.run.mockImplementation(async (request, callbacks) => {
      const value = acquired(request.submissionId);
      callbacks?.onAccepted?.(value.result.receipt);
      await tick();
      return value;
    });
    expect(await runExecCli({ ...args, json: false }, "fixture")).toBe(0);
    expect(
      ram.output.mock.calls.some(
        ([stream, text]) => stream === process.stdout && text === "完整答复😀\n",
      ),
    ).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(process.stderr, "isTTY");
    else Object.defineProperty(process.stderr, "isTTY", descriptor);
  }
});

it("renders the observed capacity wait for a terminal user", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
  try {
    ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
    ram.observeCapacity.mockImplementation(
      (_instance, _receipt, notify: (value: unknown, at: number) => void) => {
        notify({ sessionId: "session", taskId: "task", phase: "queued", untilAt: 160 }, 100);
        return () => undefined;
      },
    );
    ram.run.mockImplementation(async (request, callbacks) => {
      const value = acquired(request.submissionId);
      callbacks?.onAccepted?.(value.result.receipt);
      await tick();
      return value;
    });
    expect(await runExecCli({ ...args, json: false }, "fixture")).toBe(0);
    const frame = ram.output.mock.calls.find(
      ([stream, text]) => stream === process.stderr && text.includes('"model/capacity"'),
    );
    expect(JSON.parse(frame?.[1] ?? "{}").notice).toMatchInlineSnapshot(
      `"待发·启动保护（排队请求，预计至 1970-01-01T00:02:40.000Z；结束后仍可能等待） · 任务 "task"（观察于 1970-01-01T00:01:40.000Z，状态可能已变化）"`,
    );
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(process.stderr, "isTTY");
    else Object.defineProperty(process.stderr, "isTTY", descriptor);
  }
});

it("discards a stale queued capacity hint without counting a dropped business event", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
  const release = Promise.withResolvers<undefined>();
  try {
    ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
    ram.observeCapacity.mockImplementation(
      (_instance, _receipt, notify: (value: unknown, at: number) => void) => {
        notify({ sessionId: "session", taskId: "task", phase: "queued", untilAt: null }, 1);
        return () => undefined;
      },
    );
    ram.output.mockImplementation(async (stream, text) => {
      if (stream === process.stderr && text.includes('"exec/receipt"')) await release.promise;
    });
    ram.run.mockImplementation(async (request, callbacks) => {
      const value = acquired(request.submissionId);
      callbacks?.onAccepted?.(value.result.receipt);
      callbacks?.onEvent?.(event(request.submissionId, 1));
      release.resolve(undefined);
      return value;
    });
    expect(await runExecCli({ ...args, json: false }, "fixture")).toBe(0);
    expect(
      ram.output.mock.calls.some(
        ([stream, text]) => stream === process.stderr && text.includes('"model/capacity"'),
      ),
    ).toBe(false);
    const final = ram.output.mock.calls.find(
      ([stream, text]) => stream === process.stderr && text.includes('"exec":"completed"'),
    );
    expect(final).toBeDefined();
    expect(JSON.parse(final?.[1] ?? "{}")).toMatchObject({ displayDropped: 0 });
  } finally {
    release.resolve(undefined);
    if (descriptor === undefined) Reflect.deleteProperty(process.stderr, "isTTY");
    else Object.defineProperty(process.stderr, "isTTY", descriptor);
  }
});

it("keeps JSON execution on the original output path without a capacity observer", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
  try {
    ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
    expect(await runExecCli(args, "fixture")).toBe(0);
    expect(ram.observeCapacity).not.toHaveBeenCalled();
    expect(outputFrames().map((frame) => frame.type)).toEqual(["exec/receipt", "exec/result"]);
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(process.stderr, "isTTY");
    else Object.defineProperty(process.stderr, "isTTY", descriptor);
  }
});

it("continues displaying events after more than one queue budget has drained", async () => {
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    await tick();
    for (let seq = 1; seq <= 180; seq += 1) {
      callbacks?.onEvent?.(event(request.submissionId, seq, "中".repeat(320)));
      await tick();
    }
    const last = event(request.submissionId, 181);
    callbacks?.onEvent?.({
      ...last,
      event: { ...last.event, type: "tool/started", tool: "read_file" },
    });
    await tick();
    return value;
  });

  expect(await runExecCli(args, "fixture")).toBe(0);
  const frames = outputFrames();
  const events = frames.filter((frame) => frame.type === "exec/event");
  expect(events.map((frame) => frame.event?.seq)).toEqual(
    Array.from({ length: 181 }, (_, index) => index + 1),
  );
  expect(events.at(-1)?.event?.tool).toBe("read_file");
  expect(frames.filter((frame) => frame.type === "exec/receipt")).toHaveLength(1);
  expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 0 });
});

it("keeps tool and terminal events visible when model deltas saturate a slow output", async () => {
  const release = Promise.withResolvers<undefined>();
  const queued = Promise.withResolvers<undefined>();
  ram.output.mockImplementation(async (_stream, text) => {
    if (parseOutputFrames(text).some((frame) => frame.event?.seq === 1)) await release.promise;
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    await tick();
    for (let seq = 1; seq <= 127; seq += 1) callbacks?.onEvent?.(event(request.submissionId, seq));
    for (const [seq, type] of [
      [128, "tool/started"],
      [129, "tool/completed"],
      [130, "turn/completed"],
    ] as const) {
      const originalEvent = event(request.submissionId, seq);
      callbacks?.onEvent?.({
        ...originalEvent,
        event: { ...originalEvent.event, type, delta: undefined, tool: "read_file" },
      });
    }
    queued.resolve(undefined);
    return value;
  });
  const running = runExecCli(args, "fixture");
  try {
    await queued.promise;
    release.resolve(undefined);
    expect(await running).toBe(0);
    const frames = outputFrames();
    const events = frames.filter((frame) => frame.type === "exec/event");
    expect(events.map((frame) => frame.event?.seq)).toEqual([
      ...Array.from({ length: 124 }, (_, index) => index + 1),
      128,
      129,
      130,
    ]);
    expect(events.slice(-3).map((frame) => frame.event?.type)).toEqual([
      "tool/started",
      "tool/completed",
      "turn/completed",
    ]);
    expect(frames.filter((frame) => frame.type === "exec/receipt")).toHaveLength(1);
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 3 });
  } finally {
    release.resolve(undefined);
    await running.catch(() => undefined);
  }
});

it("preserves an important event by releasing enough queued UTF-8 bytes", async () => {
  const release = Promise.withResolvers<undefined>();
  const queued = Promise.withResolvers<undefined>();
  ram.output.mockImplementation(async (_stream, text) => {
    if (parseOutputFrames(text).some((frame) => frame.event?.seq === 1)) await release.promise;
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    await tick();
    for (let seq = 1; seq <= 6; seq += 1)
      callbacks?.onEvent?.(event(request.submissionId, seq, "中".repeat(2730)));
    const plan = event(request.submissionId, 7);
    callbacks?.onEvent?.({
      ...plan,
      event: {
        ...plan.event,
        type: "plan/updated",
        delta: undefined,
        plan: [{ step: "检查结果", status: "in_progress" }],
        planExplanation: "文".repeat(7000),
      },
    });
    queued.resolve(undefined);
    return value;
  });
  const running = runExecCli(args, "fixture");
  try {
    await queued.promise;
    release.resolve(undefined);
    expect(await running).toBe(0);
    const frames = outputFrames();
    const events = frames.filter((frame) => frame.type === "exec/event");
    expect(events.map((frame) => frame.event?.seq)).toEqual([1, 2, 3, 4, 7]);
    expect(events.at(-1)?.event?.type).toBe("plan/updated");
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 2 });
  } finally {
    release.resolve(undefined);
    await running.catch(() => undefined);
  }
});

it("does not evict queued deltas for an oversized important event", async () => {
  const release = Promise.withResolvers<undefined>();
  const queued = Promise.withResolvers<undefined>();
  ram.output.mockImplementation(async (_stream, text) => {
    if (parseOutputFrames(text).some((frame) => frame.event?.seq === 1)) await release.promise;
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    await tick();
    for (let seq = 1; seq <= 3; seq += 1)
      callbacks?.onEvent?.(event(request.submissionId, seq, "中".repeat(1000)));
    const plan = event(request.submissionId, 4);
    callbacks?.onEvent?.({
      ...plan,
      event: {
        ...plan.event,
        type: "plan/updated",
        delta: undefined,
        plan: [{ step: "检查结果", status: "in_progress" }],
        planExplanation: "文".repeat(20_000),
      },
    });
    queued.resolve(undefined);
    return value;
  });
  const running = runExecCli(args, "fixture");
  try {
    await queued.promise;
    release.resolve(undefined);
    expect(await running).toBe(0);
    const frames = outputFrames();
    expect(frames.flatMap((frame) => (frame.event ? [frame.event.seq] : []))).toEqual([1, 2, 3]);
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 1 });
  } finally {
    release.resolve(undefined);
    await running.catch(() => undefined);
  }
});

it("keeps queued deltas when an in-flight event leaves too little room", async () => {
  const release = Promise.withResolvers<undefined>();
  const queued = Promise.withResolvers<undefined>();
  ram.output.mockImplementation(async (_stream, text) => {
    if (parseOutputFrames(text).some((frame) => frame.event?.seq === 1)) await release.promise;
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    await tick();
    for (const [seq, length] of [
      [1, 50 * 1024],
      [3, 8 * 1024],
    ] as const) {
      if (seq === 3) callbacks?.onEvent?.(event(request.submissionId, 2, "x".repeat(4000)));
      const plan = event(request.submissionId, seq);
      callbacks?.onEvent?.({
        ...plan,
        event: {
          ...plan.event,
          type: "plan/updated",
          delta: undefined,
          plan: [{ step: "检查结果", status: "in_progress" }],
          planExplanation: "x".repeat(length),
        },
      });
    }
    queued.resolve(undefined);
    return value;
  });
  const running = runExecCli(args, "fixture");
  try {
    await queued.promise;
    release.resolve(undefined);
    expect(await running).toBe(0);
    const frames = outputFrames();
    expect(frames.flatMap((frame) => (frame.event ? [frame.event.seq] : []))).toEqual([1, 2]);
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 1 });
  } finally {
    release.resolve(undefined);
    await running.catch(() => undefined);
  }
});

it("bounds pending events and bytes, reserves the receipt, and accepts events after drain", async () => {
  const firstRelease = Promise.withResolvers<undefined>();
  const largeRelease = Promise.withResolvers<undefined>();
  const firstQueued = Promise.withResolvers<undefined>();
  const largeQueued = Promise.withResolvers<undefined>();
  const continueLarge = Promise.withResolvers<undefined>();
  const continueFinal = Promise.withResolvers<undefined>();
  ram.output.mockImplementation(async (_stream, text) => {
    const frames = parseOutputFrames(text);
    if (frames.some((frame) => frame.event?.seq === 1)) await firstRelease.promise;
    if (frames.some((frame) => frame.event?.seq === 201)) await largeRelease.promise;
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    for (let seq = 1; seq <= 160; seq += 1) callbacks?.onEvent?.(event(request.submissionId, seq));
    callbacks?.onAccepted?.(value.result.receipt);
    firstQueued.resolve(undefined);
    await continueLarge.promise;
    callbacks?.onEvent?.(event(request.submissionId, 201, "a".repeat(50 * 1024)));
    callbacks?.onEvent?.(event(request.submissionId, 202, "b".repeat(8 * 1024)));
    largeQueued.resolve(undefined);
    await continueFinal.promise;
    callbacks?.onEvent?.(event(request.submissionId, 203));
    await tick();
    return value;
  });
  const running = runExecCli(args, "fixture");
  try {
    await firstQueued.promise;
    expect(ram.output).toHaveBeenCalledTimes(1);
    expect(finals()).toEqual([]);
    firstRelease.resolve(undefined);
    await vi.waitFor(() =>
      expect(outputFrames().filter((frame) => frame.type === "exec/receipt")).toHaveLength(1),
    );
    await tick();
    continueLarge.resolve(undefined);
    await largeQueued.promise;
    expect(outputFrames().some((frame) => frame.event?.seq === 202)).toBe(false);
    largeRelease.resolve(undefined);
    await tick();
    continueFinal.resolve(undefined);
    expect(await running).toBe(0);
    const frames = outputFrames();
    const sequences = frames.flatMap((frame) => (frame.event ? [frame.event.seq] : []));
    expect(sequences).toEqual([...Array.from({ length: 127 }, (_, index) => index + 1), 201, 203]);
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 34 });
  } finally {
    firstRelease.resolve(undefined);
    largeRelease.resolve(undefined);
    continueLarge.resolve(undefined);
    continueFinal.resolve(undefined);
    await running.catch(() => undefined);
  }
});

it("retains the original output failure without replaying queued events", async () => {
  const failure = new Error("original display failure");
  ram.output.mockImplementation(async (_stream, text) => {
    if (parseOutputFrames(text).some((frame) => frame.event?.seq === 1)) throw failure;
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    const value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    await tick();
    callbacks?.onEvent?.(event(request.submissionId, 1));
    callbacks?.onEvent?.(event(request.submissionId, 2));
    await tick();
    callbacks?.onEvent?.(event(request.submissionId, 3));
    return value;
  });

  const error: unknown = await runExecCli(args, "fixture").catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ExecCliError);
  expect(error).toMatchObject({ cause: failure, exitCode: 1 });
  const frames = outputFrames();
  expect(frames.filter((frame) => frame.type === "exec/receipt")).toHaveLength(1);
  expect(frames.flatMap((frame) => (frame.event ? [frame.event.seq] : []))).toEqual([1]);
  expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 2 });
});

it("emits opt-in JSON waiting observations with the original accepted identity", async () => {
  vi.useFakeTimers();
  const done = Promise.withResolvers<Acquired>();
  const stop = vi.fn();
  let pending:
    { value: Acquired; callbacks: Parameters<Connection["client"]["run"]>[1] } | undefined;
  let notifyCapacity: ((value: unknown, observedAt: number) => void) | undefined;
  ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
  ram.observeCapacity.mockImplementation(
    (_instance, _receipt, notify: (value: unknown, observedAt: number) => void) => {
      notifyCapacity = notify;
      return stop;
    },
  );
  ram.run.mockImplementation((request, callbacks) => {
    pending = { value: acquired(request.submissionId), callbacks };
    return done.promise;
  });
  const running = runExecCli(parseExecArgs(["question", "--json", "--progress"]), "fixture");
  try {
    await vi.advanceTimersByTimeAsync(15_000);
    if (pending === undefined) throw new Error("The original submission did not start");
    const submissionId = pending.value.result.receipt.submissionId;
    const before = outputFrames().find((frame) => frame.type === "exec/progress");
    expect(before).toMatchObject({
      type: "exec/progress",
      progress: "waiting",
      submissionId,
      observedAt: expect.any(Number),
      notice: expect.stringContaining("等待受理回执"),
    });
    expect(before).not.toHaveProperty("sessionId");
    expect(before).not.toHaveProperty("taskId");

    pending.callbacks?.onAccepted?.(pending.value.result.receipt);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(outputFrames()).toContainEqual(
      expect.objectContaining({
        type: "exec/progress",
        progress: "waiting",
        submissionId,
        sessionId: "session",
        taskId: "task",
        notice: expect.stringContaining("已受理"),
      }),
    );
    if (notifyCapacity === undefined) throw new Error("The original capacity observer is absent");
    notifyCapacity({ sessionId: "session", taskId: "task", phase: "queued", untilAt: 160 }, 100);
    await vi.advanceTimersByTimeAsync(0);
    expect(outputFrames()).toContainEqual(
      expect.objectContaining({
        type: "exec/progress",
        progress: "model/capacity",
        submissionId,
        sessionId: "session",
        taskId: "task",
        observedAt: 100,
        notice: expect.stringContaining("启动保护"),
      }),
    );
    done.resolve(pending.value);
    expect(await running).toBe(0);
    const frames = outputFrames();
    expect(frames.filter((frame) => frame.type === "exec/receipt")).toHaveLength(1);
    expect(frames.filter((frame) => frame.type === "exec/result")).toHaveLength(1);
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", submissionId });
    expect(ram.run).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    done.resolve(pending?.value ?? acquired("10000000-0000-4000-8000-000000000001"));
    await running.catch(() => undefined);
    vi.useRealTimers();
  }
});

it("shows explicit progress on redirected stderr without changing the ordinary answer", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: false });
  const stop = vi.fn();
  try {
    ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
    ram.observeCapacity.mockImplementation(
      (_instance, _receipt, notify: (value: unknown, observedAt: number) => void) => {
        notify({ sessionId: "session", taskId: "task", phase: "queued", untilAt: 160 }, 100);
        return stop;
      },
    );
    ram.run.mockImplementation(async (request, callbacks) => {
      const value = acquired(request.submissionId);
      callbacks?.onAccepted?.(value.result.receipt);
      await tick();
      return value;
    });
    expect(await runExecCli(parseExecArgs(["question", "--progress"]), "fixture")).toBe(0);
    const stderr = ram.output.mock.calls
      .filter(([stream]) => stream === process.stderr)
      .map(([, text]) => JSON.parse(text) as { progress?: string; notice?: string });
    expect(stderr).toContainEqual(
      expect.objectContaining({
        progress: "model/capacity",
        notice: expect.stringContaining("启动保护"),
      }),
    );
    expect(
      ram.output.mock.calls.filter(([stream]) => stream === process.stdout).map(([, text]) => text),
    ).toEqual(["完整答复😀\n"]);
    expect(ram.observeCapacity).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    if (descriptor === undefined) Reflect.deleteProperty(process.stderr, "isTTY");
    else Object.defineProperty(process.stderr, "isTTY", descriptor);
  }
});

it("keeps the original silent redirected behavior without the progress option", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: false });
  vi.useFakeTimers();
  const done = Promise.withResolvers<Acquired>();
  let value: Acquired | undefined;
  try {
    ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
    ram.run.mockImplementation((request, callbacks) => {
      value = acquired(request.submissionId);
      callbacks?.onAccepted?.(value.result.receipt);
      return done.promise;
    });
    const running = runExecCli(parseExecArgs(["question"]), "fixture");
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(ram.observeCapacity).not.toHaveBeenCalled();
      expect(ram.output.mock.calls.some(([, text]) => text.includes('"progress":"waiting"'))).toBe(
        false,
      );
      if (value === undefined) throw new Error("The original submission did not start");
      done.resolve(value);
      expect(await running).toBe(0);
    } finally {
      done.resolve(value ?? acquired("10000000-0000-4000-8000-000000000001"));
      await running.catch(() => undefined);
    }
  } finally {
    vi.useRealTimers();
    if (descriptor === undefined) Reflect.deleteProperty(process.stderr, "isTTY");
    else Object.defineProperty(process.stderr, "isTTY", descriptor);
  }
});

it("keeps the full business queue while a progress write is in flight", async () => {
  const release = Promise.withResolvers<undefined>();
  const done = Promise.withResolvers<Acquired>();
  let pending:
    { value: Acquired; callbacks: Parameters<Connection["client"]["run"]>[1] } | undefined;
  let notifyCapacity: ((value: unknown, observedAt: number) => void) | undefined;
  ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
  ram.observeCapacity.mockImplementation(
    (_instance, _receipt, notify: (value: unknown, observedAt: number) => void) => {
      notifyCapacity = notify;
      notify({ sessionId: "session", taskId: "task", phase: "queued", untilAt: 160 }, 100);
      return () => undefined;
    },
  );
  ram.output.mockImplementation(async (stream, text) => {
    if (
      stream === process.stdout &&
      parseOutputFrames(text).some((frame) => frame.type === "exec/progress")
    )
      await release.promise;
  });
  ram.run.mockImplementation((request, callbacks) => {
    pending = { value: acquired(request.submissionId), callbacks };
    callbacks?.onAccepted?.(pending.value.result.receipt);
    return done.promise;
  });
  const running = runExecCli(parseExecArgs(["question", "--json", "--progress"]), "fixture");
  try {
    await vi.waitFor(() =>
      expect(outputFrames().some((frame) => frame.type === "exec/progress")).toBe(true),
    );
    if (pending === undefined || notifyCapacity === undefined)
      throw new Error("The original progress owner is absent");
    notifyCapacity(
      {
        sessionId: "session",
        taskId: "task",
        phase: "cooling",
        reason: "rate-limit",
        untilAt: 170,
      },
      101,
    );
    notifyCapacity({ sessionId: "session", taskId: "task", phase: "queued", untilAt: null }, 102);
    for (let seq = 1; seq <= 127; seq += 1) {
      const source = event(pending.value.result.receipt.submissionId, seq);
      pending.callbacks?.onEvent?.({
        ...source,
        event: { ...source.event, type: "tool/started", delta: undefined, tool: "read_file" },
      });
    }
    done.resolve(pending.value);
    release.resolve(undefined);
    expect(await running).toBe(0);
    const frames = outputFrames();
    expect(frames.filter((frame) => frame.type === "exec/progress")).toHaveLength(1);
    expect(frames.filter((frame) => frame.type === "exec/event")).toHaveLength(127);
    expect(frames.at(-1)).toMatchObject({ type: "exec/result", displayDropped: 0 });
  } finally {
    release.resolve(undefined);
    done.resolve(pending?.value ?? acquired("10000000-0000-4000-8000-000000000001"));
    await running.catch(() => undefined);
  }
});

it.each(["complete", "interrupt"] as const)(
  "discards a pending progress frame when the original task will %s",
  async (ending) => {
    const release = Promise.withResolvers<undefined>();
    const done = Promise.withResolvers<Acquired>();
    let value: Acquired | undefined;
    ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
    ram.observeCapacity.mockImplementation(
      (_instance, _receipt, notify: (value: unknown, observedAt: number) => void) => {
        notify({ sessionId: "session", taskId: "task", phase: "queued", untilAt: 160 }, 100);
        return () => undefined;
      },
    );
    ram.output.mockImplementation(async (stream, text) => {
      if (
        stream === process.stdout &&
        parseOutputFrames(text).some((frame) => frame.type === "exec/receipt")
      )
        await release.promise;
    });
    ram.run.mockImplementation((request, callbacks) => {
      value = acquired(request.submissionId);
      callbacks?.onAccepted?.(value.result.receipt);
      return done.promise;
    });
    const outcome = runExecCli(
      parseExecArgs(["question", "--json", "--progress"]),
      "fixture",
    ).catch((reason: unknown) => reason);
    try {
      await vi.waitFor(() => expect(ram.observeCapacity).toHaveBeenCalledOnce());
      if (value === undefined) throw new Error("The original accepted task is absent");
      if (ending === "interrupt") {
        const handler = process
          .listeners("SIGINT")
          .find((listener) => !ownSignals.includes(listener));
        if (handler === undefined) throw new Error("This invocation has no interrupt handler");
        handler();
        done.resolve({
          ...value,
          result: { ...value.result, status: "interrupted", answerCompleted: false },
        });
      } else done.resolve(value);
      await vi.waitFor(() => expect(ram.close).toHaveBeenCalledOnce());
      release.resolve(undefined);
      const result: unknown = await outcome;
      if (ending === "interrupt") expect(result).toMatchObject({ exitCode: 130 });
      else expect(result).toBe(0);
      expect(outputFrames().map((frame) => frame.type)).toEqual(["exec/receipt", "exec/result"]);
    } finally {
      release.resolve(undefined);
      done.resolve(value ?? acquired("10000000-0000-4000-8000-000000000001"));
      await outcome;
    }
  },
);

it("retains the accepted task and stops JSON output after an unconfirmed progress write", async () => {
  const failure = new Error("original progress write unconfirmed");
  const stop = vi.fn();
  let value: Acquired | undefined;
  ram.connect.mockResolvedValue({ ...original, instanceId: "daemon" });
  ram.observeCapacity.mockImplementation(
    (_instance, _receipt, notify: (value: unknown, observedAt: number) => void) => {
      notify({ sessionId: "session", taskId: "task", phase: "queued", untilAt: 160 }, 100);
      return stop;
    },
  );
  ram.output.mockImplementation(async (stream, text) => {
    if (
      stream === process.stdout &&
      parseOutputFrames(text).some((frame) => frame.type === "exec/progress")
    )
      throw failure;
  });
  ram.run.mockImplementation(async (request, callbacks) => {
    value = acquired(request.submissionId);
    callbacks?.onAccepted?.(value.result.receipt);
    await tick();
    callbacks?.onEvent?.(event(request.submissionId, 1));
    return value;
  });
  const error: unknown = await runExecCli(
    parseExecArgs(["question", "--json", "--progress"]),
    "fixture",
  ).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(ExecCliError);
  if (!(error instanceof ExecCliError) || value === undefined)
    throw new Error("The original accepted task was not retained");
  expect(error).toMatchObject({
    exitCode: 1,
    cause: failure,
    receipt: value.result.receipt,
    acquired: value,
  });
  expect(outputFrames().map((frame) => frame.type)).toEqual(["exec/receipt", "exec/progress"]);
  expect(ram.close).toHaveBeenCalledOnce();
  expect(ram.run).toHaveBeenCalledOnce();
  expect(ram.cancel).not.toHaveBeenCalled();
  expect(stop).toHaveBeenCalledOnce();
});
