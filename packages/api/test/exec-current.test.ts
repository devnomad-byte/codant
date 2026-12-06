import { randomUUID } from "node:crypto";
import * as files from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type * as nodeModule from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type * as sqliteModule from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AntRegistry,
  DEFAULT_SCHEDULER_CONFIG,
  LogicalHistorySource,
  SessionHistoryWriter,
  TaskChangeStore,
  WorkerAnt,
} from "@codant/core/ant";
import { PheromoneBus, systemClock, TaskStore } from "@codant/core/bus";
import { HookEngine } from "@codant/core/hooks";
import { ConfigError, ModelClient, ModelFailure } from "@codant/core/model";
import type { SessionEventWire } from "../src/session-event-protocol.js";
import type { SessionTaskAcceptedNotification } from "../src/submission-protocol.js";
import { ExecRuntime } from "../src/exec-runtime.js";
import { ExecCompletion } from "../src/exec-completion.js";
import { createExecClient, ExecClientError, ExecNotSubmittedError } from "../src/exec-client.js";
import type { ExecRequest } from "../src/exec-protocol.js";
import { ScoutRuntime } from "../src/scout.js";
import { SessionEventRouter } from "../src/session-events.js";

const io = vi.hoisted(() => ({
  check: (_path: unknown): void => {
    void _path;
    throw new Error("Fixture file boundary not installed");
  },
  opened: (_file: FileHandle): void => {
    void _file;
    throw new Error("Original file owner not registered");
  },
  database: (_db: DatabaseSync): void => {
    void _db;
    throw new Error("Original SQLite owner not registered");
  },
  denied: vi.fn((): never => {
    throw new Error("External execution forbidden");
  }),
  git: vi.fn(async () => undefined),
}));
// The six exec contracts do not execute Git; preserve all other core consumers.
vi.mock("../../core/dist/ant/git-info.js", () => ({ collectGitInfo: io.git }));
vi.mock("node:child_process", () => ({
  spawn: io.denied,
  spawnSync: io.denied,
  exec: io.denied,
  execSync: io.denied,
  execFile: io.denied,
  execFileSync: io.denied,
  fork: io.denied,
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof files>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      io.check(args[0]);
      const file = await fs.open(...args);
      io.opened(file);
      return file;
    },
    readFile: (...args: Parameters<typeof fs.readFile>) => {
      io.check(args[0]);
      return fs.readFile(...args);
    },
    writeFile: (...args: Parameters<typeof fs.writeFile>) => {
      io.check(args[0]);
      return fs.writeFile(...args);
    },
    mkdir: (...args: Parameters<typeof fs.mkdir>) => {
      io.check(args[0]);
      return fs.mkdir(...args);
    },
    stat: (...args: Parameters<typeof fs.stat>) => {
      io.check(args[0]);
      return fs.stat(...args);
    },
    lstat: (...args: Parameters<typeof fs.lstat>) => {
      io.check(args[0]);
      return fs.lstat(...args);
    },
    readdir: (...args: Parameters<typeof fs.readdir>) => {
      io.check(args[0]);
      return fs.readdir(...args);
    },
    realpath: async (...args: Parameters<typeof fs.realpath>) => {
      io.check(args[0]);
      const result = await fs.realpath(...args);
      io.check(result);
      return result;
    },
    rename: (...args: Parameters<typeof fs.rename>) => {
      io.check(args[0]);
      io.check(args[1]);
      return fs.rename(...args);
    },
    unlink: io.denied,
    rm: io.denied,
    rmdir: io.denied,
    copyFile: io.denied,
    cp: io.denied,
  };
});
// Observe native SQLite owners while retaining the Windows store's real path-attribute checks.
vi.mock("node:module", async (original) => {
  const module = await original<typeof nodeModule>();
  return {
    ...module,
    createRequire: (...args: Parameters<typeof module.createRequire>) => {
      const require = module.createRequire(...args);
      return Object.assign((name: string): unknown => {
        if (name === "koffi" && process.platform === "win32") return require(name);
        if (name !== "node:sqlite") return io.denied();
        const sqlite = require(name) as typeof sqliteModule;
        return {
          ...sqlite,
          DatabaseSync: new Proxy(sqlite.DatabaseSync, {
            construct(target, values) {
              if (values[0] !== ":memory:") io.check(values[0]);
              const database = Reflect.construct(target, values) as DatabaseSync;
              io.database(database);
              return database;
            },
          }),
        };
      }, require);
    },
  };
});

const evidence = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
const owners = new Set<ReturnType<typeof assembled>>();
const execOwners = new Set<ExecRuntime>(),
  runtimes = new Set<ScoutRuntime>();
const models = new Set<ModelClient>(),
  hookOwners = new Set<HookEngine>(),
  stores = new Set<TaskStore>();
const descriptors = new Set<FileHandle>();
const databases = new Set<DatabaseSync>();
const firstCloses = new Map<FileHandle, Promise<void>>();
const sources = new Set<LogicalHistorySource>();
const sourceCloses = new Map<LogicalHistorySource, Promise<void>>();
const seededWriters = new Set<SessionHistoryWriter>();
const unknownReads: { close: () => Promise<void>; cause: unknown }[] = [];
const operations = new Set<Promise<unknown>>();
const expectedNegatives = new Map<Promise<unknown>, unknown>();
const unconfirmed: unknown[] = [];
const fatal: unknown[] = [];
const workerOutcomes: {
  worker: WorkerAnt;
  promise: Promise<unknown>;
  value?: unknown;
  cause?: unknown;
}[] = [];
let root: string, retained: AggregateError | undefined;

function own<T>(promise: Promise<T>): Promise<T> {
  operations.add(promise);
  void promise.then(
    () => undefined,
    () => undefined,
  );
  return promise;
}

function ownRun(promise: ReturnType<ExecRuntime["run"]>) {
  void promise.then(
    (outcome) => {
      if (!outcome.result.physicalClosed) unconfirmed.push(outcome);
    },
    () => undefined,
  );
  return own(promise);
}

beforeEach(async ({ task }) => {
  if (retained !== undefined) throw retained;
  expect(
    owners.size +
      execOwners.size +
      runtimes.size +
      models.size +
      hookOwners.size +
      stores.size +
      descriptors.size +
      databases.size +
      sources.size +
      operations.size +
      expectedNegatives.size,
  ).toBe(0);
  const native = await vi.importActual<typeof files>("node:fs/promises");
  await native.mkdir(join(evidence, "temp"), { recursive: true });
  root = await native.mkdtemp(join(evidence, "temp", "exec-"));
  io.denied.mockClear();
  io.check = (value) => {
    const path = typeof value === "string" ? value : Buffer.isBuffer(value) ? value.toString() : "";
    const child = relative(root, resolve(path));
    if (
      !isAbsolute(path) ||
      child === ".." ||
      child.startsWith("..\\") ||
      child.startsWith("../") ||
      isAbsolute(child)
    ) {
      io.denied();
    }
  };
  io.opened = (file) => {
    descriptors.add(file);
    const close = file.close.bind(file);
    vi.spyOn(file, "close").mockImplementation(() => {
      const promise = close();
      if (!firstCloses.has(file)) firstCloses.set(file, promise);
      void promise.then(
        () => undefined,
        () => undefined,
      );
      return promise;
    });
  };
  io.database = (database) => {
    databases.add(database);
  };
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_MEMORY", "off");
  vi.stubGlobal("fetch", io.denied);
  await files.mkdir(join(root, "workspace"));
  if (task.name !== "无会话目录 → 明确报错退出 1") await files.mkdir(join(root, "sessions"));
  await files.mkdir(join(root, "exec-audit"));
  // These are fixture inputs; no provider credentials or user project discovery.
  await files.writeFile(
    join(root, "workspace", "AGENTS.md"),
    "Only answer the current request.\n",
    { flag: "wx" },
  );
  await files.mkdir(join(root, "workspace", ".git"));
  await files.writeFile(join(root, "workspace", "input.txt"), "owned finite read\n", {
    flag: "wx",
  });
  await files.writeFile(
    join(root, "config.toml"),
    [
      'default_model="fixture"',
      "[providers.fixture]",
      'type="openai-chat-completions"',
      'base_url="https://exec.fixture.invalid/v1"',
      'auth="none"',
      "request_max_retries=0",
      "[models.fixture]",
      'provider="fixture"',
      'model="fixture-model"',
      "context_window=131072",
      "max_output_tokens=2048",
      'capabilities=["tool_use","streaming"]',
      "[scheduler]",
      "enabled=false",
    ].join("\n"),
    { flag: "wx" },
  );
  const original = WorkerAnt.prototype.runMessage;
  vi.spyOn(WorkerAnt.prototype, "runMessage").mockImplementation(function (
    this: WorkerAnt,
    ...args
  ) {
    const promise = original.apply(this, args);
    const record = { worker: this, promise } as (typeof workerOutcomes)[number];
    workerOutcomes.push(record);
    void promise.then(
      (value) => {
        record.value = value;
      },
      (cause: unknown) => {
        record.cause = cause;
      },
    );
    return promise;
  });
});

type RequestBody = { messages: { role: string; content: unknown }[]; [key: string]: unknown };
type ModelReply =
  | { text: string }
  | { read: true }
  | { write: true }
  | { invalidPatch: true; withHooks: boolean }
  | { missingWriteArguments: true }
  | { failure: Error };

function assembled(withToolHooks: boolean) {
  const requests: RequestBody[] = [],
    responses = new Set<Response>(),
    script: ModelReply[] = [];
  // Exercise the real enabled-engine consumer without dispatching a hook command.
  const hooks = new HookEngine(
    withToolHooks
      ? { pre_tool_use: [{ command: ["fixture-hook-never-executed"], matcher: "^__unmatched__$" }] }
      : undefined,
  );
  if (withToolHooks) {
    expect(hooks.enabled).toBe(true);
    expect(hooks.matching("pre_tool_use", "read_file")).toEqual([]);
  }
  hookOwners.add(hooks);
  const hooksClose = vi.spyOn(hooks, "close"),
    hooksDrain = vi.spyOn(hooks, "drain");
  const hooksEmit = vi.spyOn(hooks, "emit");
  const hooksPreTool = vi.spyOn(hooks, "preToolUse");
  const fetchImpl: typeof fetch = async (url, init) => {
    expect(url).toBe("https://exec.fixture.invalid/v1/chat/completions");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    expect(typeof init?.body).toBe("string");
    init?.signal?.throwIfAborted();
    const request = JSON.parse(init?.body as string) as RequestBody;
    requests.push(request);
    const next = script.shift();
    if (next === undefined) return io.denied();
    if ("failure" in next) throw next.failure;
    const tool =
      "read" in next
        ? "read_file"
        : "invalidPatch" in next
          ? "apply_patch"
          : "write" in next || "missingWriteArguments" in next
            ? "write_file"
            : undefined;
    const delta =
      tool !== undefined
        ? {
            tool_calls: [
              {
                index: 0,
                id: `${tool === "read_file" ? "read" : tool === "apply_patch" ? "patch" : "write"}-${requests.length}`,
                type: "function",
                function: {
                  name: tool,
                  arguments: JSON.stringify(
                    tool === "read_file"
                      ? { path: join(root, "workspace", "input.txt") }
                      : tool === "apply_patch"
                        ? {
                            patch:
                              "*** Begin Patch\n*** Update File: input.txt\n@@\n*** End Patch\n",
                          }
                        : "missingWriteArguments" in next
                          ? { path: "input.txt" }
                          : { path: "result.txt", content: "owned fixture output" },
                  ),
                },
              },
            ],
          }
        : { content: "text" in next ? next.text : "" };
    const chunk = {
      id: `ram-${requests.length}`,
      model: "fixture-model",
      usage: { prompt_tokens: 1000, completion_tokens: 20 },
    };
    const response =
      request.stream === true
        ? new Response(
            `data: ${JSON.stringify({
              ...chunk,
              choices: [
                { index: 0, delta, finish_reason: tool === undefined ? "stop" : "tool_calls" },
              ],
            })}\n\ndata: [DONE]\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          )
        : new Response(
            JSON.stringify({
              ...chunk,
              choices: [
                { index: 0, message: { role: "assistant", ...delta }, finish_reason: "stop" },
              ],
            }),
            { headers: { "content-type": "application/json" } },
          );
    responses.add(response);
    return response;
  };
  // Omitting capacityStatePath selects ModelClient's existing in-memory owner;
  // it does not initialize or rewrite a production daemon's persistent capacity.
  const model = new ModelClient({
    configFile: join(root, "config.toml"),
    authFile: join(root, "auth.json"),
    fetchImpl,
  });
  models.add(model);
  const store = new TaskStore(join(root, "task-state.sqlite"));
  stores.add(store);
  const bus = new PheromoneBus(systemClock(), { store });
  const registry = new AntRegistry(),
    events = new SessionEventRouter();
  const changes = new TaskChangeStore(root);
  const runtime = new ScoutRuntime({
    bus,
    modelClient: model,
    registry,
    hooks,
    changes,
    dataDir: root,
    taskStorePath: join(root, "task-state.sqlite"),
    createSink: (id) => events.sinkFor(id),
    schedulerConfig: { ...DEFAULT_SCHEDULER_CONFIG, enabled: false },
    onFatal: (cause) => {
      fatal.push(cause);
    },
  });
  runtimes.add(runtime);
  const approvalOwnerId = randomUUID();
  runtime.approvals.connect(approvalOwnerId, io.denied);
  const exec = new ExecRuntime({ runtime, bus, modelClient: model, registry, events, store, root });
  execOwners.add(exec);
  return {
    hooks,
    hooksClose,
    hooksDrain,
    hooksEmit,
    hooksPreTool,
    model,
    store,
    changes,
    bus,
    registry,
    runtime,
    approvalOwnerId,
    exec,
    requests,
    responses,
    script,
    receipts: [] as SessionTaskAcceptedNotification[],
    events: [] as SessionEventWire[],
  };
}

function setup(...script: ModelReply[]) {
  const owner = assembled(
    script.some((step) => "read" in step || ("invalidPatch" in step && step.withHooks)),
  );
  owners.add(owner);
  owner.script.push(...script);
  const run = (text: string, options: Partial<ExecRequest> = {}) =>
    ownRun(
      owner.runtime.approvals.runNonInteractive(owner.approvalOwnerId, () =>
        owner.exec.run(
          {
            submissionId: randomUUID(),
            cwd: join(root, "workspace"),
            text,
            mode: "confirm",
            ephemeral: true,
            resumeLast: false,
            skipGitRepoCheck: true,
            ...options,
          },
          {
            onAccepted: (receipt) => {
              owner.receipts.push(receipt);
            },
            onEvent: (event) => {
              owner.events.push(event);
            },
            alive: () => true,
            backlogged: () => false,
          },
        ),
      ),
    );
  return Object.assign(owner, { run });
}

async function readHistory(sessionId: string) {
  const source = await LogicalHistorySource.open(
    join(root, "sessions", `${sessionId}.jsonl`),
    undefined,
    undefined,
    (close, cause) => {
      unknownReads.push({ close, cause });
    },
  );
  sources.add(source);
  const rows: Record<string, unknown>[] = [];
  let original: unknown;
  try {
    for await (const line of source.lines())
      rows.push(JSON.parse(line.raw) as Record<string, unknown>);
    return { rows, digest: await source.hash(), bytes: (await source.stat({ bigint: true })).size };
  } catch (cause) {
    original = cause;
    throw cause;
  } finally {
    const closing = source.close();
    sourceCloses.set(source, closing);
    try {
      await closing;
      sources.delete(source);
    } catch (close) {
      throw new AggregateError(
        original === undefined ? [close] : [original, close],
        "Original exec history read retained",
        { cause: original ?? close },
      );
    }
  }
}

it("exec current completes the original accepted task with its full answer and physical close", async () => {
  const f = setup({ text: "complete original answer\nsecond line" });
  const outcome = await f.run("Answer only this finite request.");
  expect(outcome.reply).toBe("complete original answer\nsecond line");
  expect(outcome.result).toMatchObject({
    status: "completed",
    answerCompleted: true,
    taskValidation: "not_applicable",
    physicalClosed: true,
  });
  expect(outcome.result.error).toBeUndefined();
  expect(f.receipts).toEqual([outcome.result.receipt]);
  const receipt = outcome.result.receipt,
    task = f.bus.taskGet(receipt.taskId).task;
  expect(task.status).toBe("completed");
  expect(f.bus.sessionSubmissionForTask(receipt.taskId)).toMatchObject({
    sessionId: receipt.sessionId,
    submissionId: receipt.submissionId,
  });
  expect(f.runtime.sessions.get(receipt.sessionId)).toBeUndefined();
  expect(f.registry.list()).toEqual([]);
  expect(f.requests).toHaveLength(1);
  expect(workerOutcomes).toHaveLength(1);
  expect(workerOutcomes[0]?.worker).toBeInstanceOf(WorkerAnt);
  await expect(workerOutcomes[0]?.promise).resolves.toMatchObject({ reply: outcome.reply });
});

it("exec current rejects a whitespace stop answer through the original Worker and completion gate", async () => {
  const f = setup({ text: " \t\n " });
  const outcome = await f.run("Return a complete finite answer, without tools.");
  expect(outcome.result).toMatchObject({
    status: "failed",
    answerCompleted: false,
    taskValidation: "unverified",
    physicalClosed: true,
  });
  expect(outcome.result.error).toBeTruthy();
  expect(f.requests).toHaveLength(1);
  expect(f.receipts).toEqual([outcome.result.receipt]);
  expect(workerOutcomes).toHaveLength(1);
  expect(workerOutcomes[0]?.worker).toBeInstanceOf(WorkerAnt);
  expect(f.bus.taskGet(outcome.result.receipt.taskId).task.status).toBe("failed");
  expect(f.events.some((event) => event.type === "tool/started")).toBe(false);
  expect(f.runtime.sessions.get(outcome.result.receipt.sessionId)).toBeUndefined();
});

it.each([
  { withHooks: false, anotherUnclassifiedCall: false },
  { withHooks: true, anotherUnclassifiedCall: false },
  { withHooks: true, anotherUnclassifiedCall: true },
])(
  "exec explains a rejected patch before dispatch ($withHooks, $anotherUnclassifiedCall)",
  async ({ withHooks, anotherUnclassifiedCall }) => {
    const f = setup(
      { invalidPatch: true, withHooks },
      ...(anotherUnclassifiedCall ? [{ missingWriteArguments: true } as const] : []),
      { text: "Original answer after the tool refusal." },
    );
    const workspace = join(root, "workspace");
    const originalEntries = (await files.readdir(workspace)).sort();
    const complete = vi.spyOn(ExecCompletion.prototype, "beforeComplete");
    const outcome = await f.run(
      "Report the result of the invalid patch. No file changes are expected.",
    );
    expect(f.hooks.enabled).toBe(withHooks);
    expect(f.hooksPreTool).not.toHaveBeenCalled();
    expect(outcome.result).toMatchObject({
      status: "failed",
      answerCompleted: true,
      taskValidation: "unverified",
      physicalClosed: true,
    });
    expect(outcome.reply).toBe("Original answer after the tool refusal.");
    expect(outcome.result.error).toContain("补丁语法校验未通过，相关文件动作未派发");
    expect(outcome.result.error?.includes("工具调用的影响未能确认")).toBe(anotherUnclassifiedCall);
    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0]?.[0].execution.activity).toMatchObject({
      unclassifiedCalls: anotherUnclassifiedCall ? 2 : 1,
      rejectedPatchCalls: 1,
      effects: [],
      failedEffects: 0,
      unknownEffects: 0,
      approvalDenied: false,
    });
    expect(
      f.requests
        .at(-1)
        ?.messages.some(
          (message) =>
            message.role === "tool" &&
            typeof message.content === "string" &&
            message.content.includes("第 3 行"),
        ),
    ).toBe(true);
    expect(f.bus.taskGet(outcome.result.receipt.taskId).task).toMatchObject({
      status: "failed",
      acceptanceMet: false,
    });
    expect((await files.readdir(workspace)).sort()).toEqual(originalEntries);
    expect(await files.readFile(join(workspace, "input.txt"), "utf8")).toBe(
      "owned finite read\n",
    );
  },
);

it("exec current explains missing trusted evidence after a real fixture write and review", async () => {
  const f = setup(
    { write: true },
    { text: "File created" },
    { text: '{"verdict":"pass","findings":[]}' },
  );
  const outcome = await f.run("Create the specified fixture result.", { mode: "auto" });
  expect(outcome.result).toMatchObject({
    status: "failed",
    answerCompleted: true,
    taskValidation: "unverified",
    physicalClosed: true,
  });
  expect(outcome.result.error).toContain("未取得与原任务和成果版本匹配的可信验收凭据");
  expect(outcome.reply).toBe("File created");
  expect(await files.readFile(join(root, "workspace", "result.txt"), "utf8")).toBe(
    "owned fixture output",
  );
  expect(f.requests).toHaveLength(3);
  expect(
    f.requests[2]?.messages.some(
      (message) =>
        typeof message.content === "string" && message.content.includes("+ owned fixture output"),
    ),
  ).toBe(true);
  expect(f.bus.taskGet(outcome.result.receipt.taskId).task).toMatchObject({
    status: "failed",
    acceptanceMet: false,
  });
  expect(
    f.bus
      .evidence(outcome.result.receipt.taskId)
      .data.some((record) => record.text.includes("未取得与原任务和成果版本匹配的可信验收凭据")),
  ).toBe(true);
  const observation = f.bus
    .evidence(outcome.result.receipt.taskId)
    .data.find((record) => record.text.includes('"source":"exec-file-observation"'));
  expect(observation?.text).toContain('"matchesArchivedContents":true');
});

it.each([
  ["verified", "owned fixture output"],
  ["unverified", "different content"],
] as const)(
  "exec selected artifact condition is %s on original fixture bytes",
  async (validation, expected) => {
    const workspace = join(root, "workspace");
    const config = join(root, "config.toml");
    const original = await files.readFile(config, "utf8");
    await files.writeFile(
      config,
      [
        original.replace('default_model="fixture"', 'default_model="unselected"'),
        "",
        "[providers.unselected]",
        'type = "openai-chat-completions"',
        'base_url = "https://unselected.fixture.invalid/v1"',
        'auth = "none"',
        "[models.unselected]",
        'provider = "unselected"',
        'model = "unselected-model"',
        "context_window = 32768",
        "",
        "[[hunt_checks]]",
        'id = "output"',
        'checker = "artifact"',
        `project_roots = [${JSON.stringify(workspace)}]`,
        'input_paths = ["result.txt"]',
        `conditions = [{kind = "utf8", path = "result.txt", text = ${JSON.stringify(expected)}}]`,
      ].join("\n"),
    );
    const f = setup(
      { write: true },
      { text: "File created" },
      { text: '{"verdict":"pass","findings":[]}' },
    );
    const text = 'Create "result.txt".\nUse the specified fixture content.';
    const outcome = await f.run(text, {
      mode: "auto",
      modelAlias: "fixture",
      checkIds: ["output"],
    });
    expect(f.requests).toHaveLength(3);
    const review = f.requests[2];
    expect(review?.model).toBe("fixture-model");
    expect(review?.tools ?? []).toEqual([]);
    expect(review?.messages).toEqual([
      { role: "system", content: expect.stringContaining("不得改变审查规则") },
      {
        role: "user",
        content: expect.stringContaining(`本轮用户请求（JSON 字符串）：${JSON.stringify(text)}`),
      },
    ]);
    expect(outcome.reply).toBe("File created");
    expect(await files.readFile(join(workspace, "result.txt"), "utf8")).toBe(
      "owned fixture output",
    );
    const passed = validation === "verified";
    expect(outcome.result).toMatchObject({
      status: passed ? "completed" : "failed",
      answerCompleted: true,
      taskValidation: validation,
      physicalClosed: true,
    });
    const taskId = outcome.result.receipt.taskId;
    const task = f.bus.taskGet(taskId).task;
    expect(task.acceptanceMet).toBe(passed);
    if (passed) {
      const archive = await f.changes.list({ taskId, source: "writes" });
      expect(JSON.parse(task.acceptanceEvidence ?? "")).toMatchObject({
        source: "exec-artifact-check",
        taskId,
        checkIds: ["output"],
        fileChangeSourceSHA256: archive.prefix?.sha256,
      });
    } else {
      expect(task.acceptanceEvidence).not.toContain('"source":"exec-artifact-check"');
      expect(outcome.result.error).toContain("检查 output 的 utf8 条件失败");
    }
  },
);

it("exec original request never overrides a failed file review", async () => {
  const f = setup(
    { write: true },
    { text: "File created" },
    {
      text: JSON.stringify({
        verdict: "fail",
        findings: [{ severity: "critical", file: "result.txt", description: "Fixture finding" }],
      }),
    },
  );
  const outcome = await f.run('Create "result.txt".', { mode: "auto" });
  expect(f.requests).toHaveLength(3);
  expect(outcome.result).toMatchObject({
    status: "failed",
    answerCompleted: true,
    taskValidation: "unverified",
    physicalClosed: true,
  });
  expect(outcome.result.error).toContain("兵蚁审查阻断：fail");
  expect(await files.readFile(join(root, "workspace", "result.txt"), "utf8")).toBe(
    "owned fixture output",
  );
});

it("exec refuses file review when its accepted submission no longer matches", async () => {
  const f = setup({ write: true }, { text: "File created" });
  const beforeComplete = ExecCompletion.prototype.beforeComplete;
  vi.spyOn(ExecCompletion.prototype, "beforeComplete").mockImplementationOnce(async function (
    this: ExecCompletion,
    context,
  ) {
    const submission = f.bus.sessionSubmissionForTask(context.task.id);
    if (submission === undefined) throw new Error("Expected the original accepted submission");
    vi.spyOn(f.bus, "sessionSubmissionForTask").mockReturnValueOnce({
      ...submission,
      submissionId: randomUUID(),
    });
    return beforeComplete.call(this, context);
  });
  const outcome = await f.run('Create "result.txt".', { mode: "auto" });
  expect(f.requests).toHaveLength(2);
  expect(outcome.result).toMatchObject({
    status: "failed",
    answerCompleted: true,
    taskValidation: "unverified",
    physicalClosed: true,
  });
  expect(outcome.result.error).toContain("无法确认本轮原用户请求及模型");
  expect(await files.readFile(join(root, "workspace", "result.txt"), "utf8")).toBe(
    "owned fixture output",
  );
});

it("exec selected artifact rejects an older daemon before uploading the prompt", async () => {
  const call = vi.fn(async (method: string): Promise<never> => {
    throw new Error(`Unknown RPC method ${method}`);
  });
  const client = createExecClient({ call, observe: () => () => {}, isCurrent: () => true }, true);
  await expect(
    client.run({
      submissionId: randomUUID(),
      cwd: root,
      text: "Never upload",
      checkIds: ["output"],
    }),
  ).rejects.toThrow("未确认 daemon 支持 exec 文件成果检查");
  expect(call).toHaveBeenCalledExactlyOnceWith("exec/checks/capability", {});
});

it("exec selected artifact propagates the original pre-admission check rejection", async () => {
  const submissionId = randomUUID();
  const transferId = randomUUID();
  const reason = "用户配置中没有可信检查 output，请核对 [[hunt_checks]]。";
  const client = createExecClient(
    {
      async call(method, params) {
        switch (method) {
          case "exec/checks/capability":
            return { artifact: true };
          case "exec/input/open":
            return { transferId, offset: 0 };
          case "exec/input/append":
            return { transferId, offset: Buffer.from(String(params.dataB64), "base64").length };
          case "exec/run":
            throw Object.assign(new Error(reason), {
              code: -32022,
              data: { submissionId, stage: "check-selection" },
            });
          default:
            throw new Error(`Unexpected fixture RPC ${method}`);
        }
      },
      observe: () => () => {},
      isCurrent: () => true,
    },
    true,
  );
  await expect(
    client.run({ submissionId, cwd: root, text: "Fixture prompt", checkIds: ["output"] }),
  ).rejects.toThrow(reason);
});

it.each([
  "matched",
  "different submission",
  "missing stage",
  "accepted",
  "stale connection",
  "observer error",
])(
  "exec model-selection rejection only proves non-submission for the original request (%s)",
  async (caseName) => {
    const submissionId = randomUUID();
    const transferId = randomUUID();
    const taskId = randomUUID();
    const receipt = {
      version: 1,
      status: "accepted",
      sessionId: "session",
      submissionId,
      taskId,
      rootTaskId: taskId,
      createdAt: 1,
    };
    let current = true;
    let observe: (method: string, params: unknown) => void = () => undefined;
    const client = createExecClient(
      {
        async call(method, params) {
          switch (method) {
            case "exec/input/open":
              return { transferId, offset: 0 };
            case "exec/input/append":
              return { transferId, offset: Buffer.from(String(params.dataB64), "base64").length };
            case "exec/run":
              if (caseName === "accepted" || caseName === "observer error")
                observe("exec/taskAccepted", receipt);
              if (caseName === "observer error")
                return {
                  receipt,
                  status: "completed",
                  answerCompleted: true,
                  taskValidation: "not_applicable",
                  physicalClosed: true,
                  reply: null,
                };
              if (caseName === "stale connection") current = false;
              throw Object.assign(new Error("internal model configuration"), {
                code: -32022,
                data: {
                  submissionId: caseName === "different submission" ? randomUUID() : submissionId,
                  ...(caseName === "missing stage" ? {} : { stage: "model-selection" }),
                },
              });
            default:
              throw new Error(`Unexpected fixture RPC ${method}`);
          }
        },
        observe(listener) {
          observe = listener;
          return () => undefined;
        },
        isCurrent: () => current,
      },
      true,
    );
    const error = await client
      .run(
        { submissionId, cwd: root, text: "Fixture prompt", modelAlias: "missing" },
        {
          onAccepted() {
            if (caseName === "observer error") throw new ExecNotSubmittedError("observer failure");
          },
        },
      )
      .catch((failure: unknown) => failure);
    if (caseName === "matched") {
      expect(error).toBeInstanceOf(ExecNotSubmittedError);
      expect(error).toMatchObject({ message: expect.stringContaining("任务未提交") });
      expect(error).not.toMatchObject({ message: expect.stringContaining("internal model") });
    } else {
      expect(error).toBeInstanceOf(ExecClientError);
      if (caseName === "accepted") expect(error).toMatchObject({ receipt: { taskId } });
      if (caseName === "observer error")
        expect(error).toMatchObject({
          receipt: { taskId },
          acquired: { result: { status: "completed", physicalClosed: true } },
        });
    }
  },
);

it("exec reviews the original archive when the workspace file changes after the task write", async () => {
  const f = setup(
    { write: true },
    { text: "File created" },
    { text: '{"verdict":"pass","findings":[]}' },
  );
  const path = join(root, "workspace", "result.txt");
  const original = ExecCompletion.prototype.beforeComplete;
  vi.spyOn(ExecCompletion.prototype, "beforeComplete").mockImplementationOnce(async function (
    this: ExecCompletion,
    context,
  ) {
    expect(await files.readFile(path, "utf8")).toBe("owned fixture output");
    await files.writeFile(path, "independent edit");
    return original.call(this, context);
  });
  const outcome = await f.run("Create the specified fixture result.", { mode: "auto" });
  expect(outcome.result).toMatchObject({ taskValidation: "unverified", physicalClosed: true });
  expect(outcome.result.error).toContain("部分工作区文件与本次写入归档不一致");
  expect(outcome.result.error).not.toContain("可信验收凭据");
  expect(outcome.reply).toBe("File created");
  expect(await files.readFile(path, "utf8")).toBe("independent edit");
  expect(f.requests).toHaveLength(3);
  const request = JSON.stringify(f.requests[2]);
  expect(request).toContain("+ owned fixture output");
  expect(request).not.toContain("independent edit");
  const taskId = outcome.result.receipt.taskId;
  const archive = await f.changes.list({ taskId, source: "writes" });
  const entryId = archive.data[0]?.entryId;
  expect(archive.data).toHaveLength(1);
  expect(archive.data[0]?.state).toBe("confirmed");
  const review = f.bus
    .evidence(taskId)
    .data.find((record) => record.text.includes('"source":"soldier-review"'));
  expect(review?.text).toContain('"coverage":"file-tools-only"');
  expect(review?.text).toContain(
    '"fileChangeSourceSHA256":' + JSON.stringify(archive.prefix?.sha256),
  );
  expect(review?.text).toContain('"fileChangeEntryIds":' + JSON.stringify([entryId]));
  const observation = f.bus
    .evidence(taskId)
    .data.find((record) => record.text.includes('"source":"exec-file-observation"'));
  expect(observation?.text).toContain('"matchesArchivedContents":false');
  expect(observation?.text).toContain(
    '"fileChangeSourceSHA256":' + JSON.stringify(archive.prefix?.sha256),
  );
});

it("exec preserves the file and skips soldier review when its archive was not confirmed", async () => {
  const f = setup({ write: true }, { text: "File created" });
  vi.spyOn(f.changes, "confirm").mockRejectedValueOnce(
    new Error("Test archive confirmation failed"),
  );
  const outcome = await f.run("Create the specified fixture result.", { mode: "auto" });
  expect(outcome.result).toMatchObject({ taskValidation: "unverified", physicalClosed: true });
  expect(outcome.result.error).toContain("原文件动作缺完整、已确认的成果归档");
  expect(outcome.reply).toBe("File created");
  expect(await files.readFile(join(root, "workspace", "result.txt"), "utf8")).toBe(
    "owned fixture output",
  );
  expect(f.requests).toHaveLength(2);
});

it("exec current reports an approval refusal without claiming a file write", async () => {
  const f = setup({ write: true }, { text: "Write not approved" });
  const notice = vi.fn(),
    closed = vi.fn();
  f.runtime.approvals.disconnect(f.approvalOwnerId);
  f.runtime.approvals.connect(f.approvalOwnerId, notice, undefined, undefined, closed);
  const outcome = await f.run("Create the specified fixture result.");
  expect(outcome.result).toMatchObject({
    status: "failed",
    answerCompleted: true,
    taskValidation: "unverified",
    physicalClosed: true,
  });
  expect(outcome.result.error).toContain("至少一个动作未获批准");
  expect(outcome.result.error).not.toContain("可信验收凭据");
  expect(notice).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      tool: "write_file",
      path: "result.txt",
      executionIdentity: expect.objectContaining({ taskId: outcome.result.receipt.taskId }),
    }),
  );
  expect(closed).toHaveBeenCalledExactlyOnceWith({
    approvalId: notice.mock.calls[0]?.[0]?.approvalId,
    status: "settled",
    decision: "denied",
  });
  await expect(files.lstat(join(root, "workspace", "result.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(f.requests).toHaveLength(2);
});

it("exec current restores paired legacy tool and search history without charging its activity to the new answer", async () => {
  const completion = vi.spyOn(ExecCompletion.prototype, "beforeComplete"),
    f = setup({ text: "new answer from the resumed original session" });
  const sessionId = "legacy-" + randomUUID(),
    oldSearch = [
      {
        callId: "old-search",
        wire: "openai-chat-completions",
        status: "completed",
        action: { type: "search", query: "historical fixture query" },
        results: [
          {
            url: "https://past.fixture.invalid/result",
            title: "old result",
            snippet: "old snippet",
          },
        ],
      },
    ],
    oldCalls = [
      {
        callId: "old-read",
        name: "read_file",
        arguments: JSON.stringify({ path: join(root, "workspace", "input.txt") }),
      },
    ];
  const rows = [
    { source: "exec", role: "user", content: "old request" },
    {
      role: "assistant",
      content: "old tool and search",
      toolCalls: oldCalls,
      searchCalls: oldSearch,
    },
    { role: "tool", toolCallId: "old-read", name: "read_file", content: "old saved tool result" },
    { role: "assistant", content: "old complete answer" },
  ];
  const writer = new SessionHistoryWriter(join(root, "sessions"), sessionId, { segmented: true });
  seededWriters.add(writer);
  await own(writer.append(rows.map((row) => JSON.stringify(row) + "\n").join("")));
  await own(writer.drain());
  expect(writer.hasUnconfirmedWork).toBe(false);
  const before = await readHistory(sessionId);
  expect(before.rows).toEqual(rows);
  const outcome = await f.run("Answer only this new finite question; do not run tools or search.", {
    resumeLast: true,
    ephemeral: false,
  });
  expect(outcome.result).toMatchObject({
    status: "completed",
    answerCompleted: true,
    taskValidation: "not_applicable",
    physicalClosed: true,
  });
  expect(outcome.result.receipt.sessionId).toBe(sessionId);
  expect(outcome.reply).toBe("new answer from the resumed original session");
  expect(f.requests).toHaveLength(1);
  expect(completion).toHaveBeenCalledOnce();
  const current = completion.mock.calls[0]?.[0];
  expect(current?.task.id).toBe(outcome.result.receipt.taskId);
  expect(current?.execution.activity).toMatchObject({
    effects: [],
    unclassifiedCalls: 0,
    failedEffects: 0,
    unknownEffects: 0,
    approvalDenied: false,
  });
  expect(f.requests[0]?.messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: "assistant",
        tool_calls: [
          expect.objectContaining({
            id: "old-read",
            function: { name: "read_file", arguments: oldCalls[0]?.arguments },
          }),
        ],
      }),
      expect.objectContaining({
        role: "tool",
        tool_call_id: "old-read",
        content: "old saved tool result",
      }),
    ]),
  );
  expect(f.events.some((event) => event.type === "tool/started")).toBe(false);
  const after = await readHistory(sessionId);
  expect(after.rows.slice(0, rows.length)).toEqual(rows);
  expect(after.rows.find((row) => row.content === "old tool and search")).toMatchObject({
    toolCalls: oldCalls,
    searchCalls: oldSearch,
  });
  expect(after.rows.at(-1)).toMatchObject({ role: "assistant", content: outcome.reply });
  expect(f.bus.taskGet(outcome.result.receipt.taskId).task.status).toBe("completed");
});

it("exec current exhausts the actual message tool limit with a finite script and no extra read", async () => {
  // Session invokes runMessage: maxToolRounds=10, then one final tool-free request.
  const f = setup(...Array.from({ length: 11 }, (): ModelReply => ({ read: true })));
  const outcome = await f.run("Read only the owned fixture input; do not mutate it.");
  expect(outcome.result).toMatchObject({
    status: "failed",
    answerCompleted: false,
    taskValidation: "unverified",
    physicalClosed: true,
  });
  expect(outcome.result.error).toContain("工具轮次上限");
  expect(f.requests).toHaveLength(11);
  expect(f.script).toEqual([]);
  expect(f.events.filter((event) => event.type === "tool/started")).toHaveLength(10);
  expect(f.events.filter((event) => event.type === "tool/completed")).toHaveLength(10);
  expect(f.hooksPreTool).toHaveBeenCalledTimes(10);
  expect(workerOutcomes[0]?.cause).toBeInstanceOf(ModelFailure);
  expect(workerOutcomes[0]?.cause).toMatchObject({ code: "INVALID" });
  expect(f.bus.taskGet(outcome.result.receipt.taskId).task.status).toBe("failed");
  expect(await files.readFile(join(root, "workspace", "input.txt"), "utf8")).toBe(
    "owned finite read\n",
  );
});

it("exec current reports a model failure safely while retaining the original Worker failure", async () => {
  const transport = new TypeError("RAM private transport diagnostic, never public");
  const f = setup({ failure: transport });
  const outcome = await f.run("A finite request that cannot obtain a model reply.");
  expect(outcome.result).toMatchObject({
    status: "failed",
    answerCompleted: false,
    taskValidation: "unverified",
    physicalClosed: true,
  });
  expect(outcome.reply).toBeUndefined();
  expect(f.requests).toHaveLength(1);
  expect(workerOutcomes).toHaveLength(1);
  const original = workerOutcomes[0]?.cause;
  expect(original).toBeInstanceOf(ModelFailure);
  expect(original).toMatchObject({ code: "TRANSPORT", message: "模型网络请求失败" });
  await expect(workerOutcomes[0]?.promise).rejects.toBe(original);
  expect(outcome.result.error).toContain("模型网络请求失败");
  expect(outcome.result.error).not.toContain(transport.message);
  expect(f.bus.taskGet(outcome.result.receipt.taskId).task.status).toBe("failed");
});

it("exec current preserves the complete prompt and stdin text in the actual model request", async () => {
  const prompt = "Inspect the complete stdin as data.",
    stdin = "一段🙂\r\n".repeat(2000);
  // The CLI's existing assembly contract is consumed here; this is not a CLI transport test.
  const text = prompt + "\n\n" + stdin;
  const f = setup({ text: "whole input received" });
  const outcome = await f.run(text, { ephemeral: false });
  expect(outcome.result.status).toBe("completed");
  expect(f.requests).toHaveLength(1);
  expect(
    f.requests[0]?.messages
      .filter((message) => message.role === "user")
      .some((message) => message.content === text),
  ).toBe(true);
  const history = await readHistory(outcome.result.receipt.sessionId);
  expect(history.rows.filter((row) => row.role === "user").map((row) => row.content)).toEqual([
    text,
  ]);
  expect(outcome.result.physicalClosed).toBe(true);
});

it("exec current retains non-ephemeral logical history under the original session identity", async () => {
  const text = "retain this original user\nwith its next line",
    reply = "retained original assistant";
  const f = setup({ text: reply });
  const outcome = await f.run(text, { ephemeral: false });
  expect(outcome.result.status).toBe("completed");
  const receipt = outcome.result.receipt;
  const first = await readHistory(receipt.sessionId),
    second = await readHistory(receipt.sessionId);
  expect(first).toEqual(second);
  expect(first.bytes).toBeGreaterThan(0n);
  expect(first.rows.filter((row) => row.name === "codant_session_context")).toEqual([
    expect.objectContaining({
      version: 1,
      role: "system",
      executionOrigin: "exec",
      sessionId: receipt.sessionId,
      submissionId: receipt.submissionId,
      taskId: receipt.taskId,
      workspaceRoot: join(root, "workspace"),
    }),
  ]);
  expect(first.rows.filter((row) => row.role === "user")).toEqual([
    expect.objectContaining({
      content: text,
      executionOrigin: "exec",
      sessionId: receipt.sessionId,
    }),
  ]);
  expect(first.rows.filter((row) => row.role === "assistant")).toEqual([
    expect.objectContaining({
      content: reply,
      executionOrigin: "exec",
      sessionId: receipt.sessionId,
    }),
  ]);
  expect(outcome.result.physicalClosed).toBe(true);
});

it("exec memory schedules only after the original persistent session has closed", async () => {
  const f = setup({ text: "original reply" });
  const schedule = vi
    .spyOn(f.runtime, "scheduleExecConsolidation")
    .mockImplementation(async (id, workspace) => {
      expect(f.runtime.sessions.get(id)).toBeUndefined();
      expect(workspace).toBe(join(root, "workspace"));
      expect((await readHistory(id)).rows.at(-1)).toMatchObject({
        role: "assistant",
        content: "original reply",
      });
    });
  const outcome = await f.run("Keep this useful project convention.", { ephemeral: false });
  expect(outcome.result).toMatchObject({ status: "completed", physicalClosed: true });
  expect(schedule).toHaveBeenCalledExactlyOnceWith(
    outcome.result.receipt.sessionId,
    join(root, "workspace"),
  );
  expect(outcome.reply).toBe("original reply");
});

it("exec memory does not schedule ephemeral audit", async () => {
  const f = setup({ text: "temporary reply" });
  const schedule = vi.spyOn(f.runtime, "scheduleExecConsolidation");
  const outcome = await f.run("Answer this temporary question.");
  expect(outcome.result).toMatchObject({ status: "completed", physicalClosed: true });
  expect(schedule).not.toHaveBeenCalled();
});

it("exec memory does not schedule before a failed session close is confirmed", async () => {
  const f = setup({ text: "answer before close failure" });
  const schedule = vi.spyOn(f.runtime, "scheduleExecConsolidation");
  const close = vi
    .spyOn(f.runtime.sessions, "exit")
    .mockRejectedValueOnce(new Error("fixture close failed"));
  const outcome = await f.run("Give a finite answer.", { ephemeral: false });
  expect(outcome.result).toMatchObject({ status: "unconfirmed", physicalClosed: false });
  expect(schedule).not.toHaveBeenCalled();
  close.mockRestore();
  await f.runtime.sessions.exit(outcome.result.receipt.sessionId);
  await f.exec.drain();
  expect(f.exec.status(outcome.result.receipt.submissionId).physicalClosed).toBe(true);
  expect(schedule).not.toHaveBeenCalled();
  const index = unconfirmed.indexOf(outcome);
  expect(index).toBeGreaterThanOrEqual(0);
  unconfirmed.splice(index, 1);
});

it("exec memory failure preserves the completed original task, reply and physical close", async () => {
  const f = setup({ text: "original successful answer" });
  const schedule = vi
    .spyOn(f.runtime, "scheduleExecConsolidation")
    .mockRejectedValue(new Error("fixture queue failed"));
  const outcome = await f.run("Give a finite answer.", { ephemeral: false });
  expect(outcome.result).toMatchObject({
    status: "completed",
    answerCompleted: true,
    physicalClosed: true,
  });
  expect(outcome.result.error).toContain("记忆受理或结算未确认");
  expect(outcome.result.error).toContain("勿重发");
  expect(outcome.reply).toBe("original successful answer");
  expect(f.bus.taskGet(outcome.result.receipt.taskId).task.status).toBe("completed");
  expect(schedule).toHaveBeenCalledTimes(1);
  expect(f.requests).toHaveLength(1);
});

it("exec current borrows the host HookEngine through the actual Worker without closing it", async () => {
  const f = setup({ read: true }, { text: "owned read finished" });
  const outcome = await f.run("Read the fixture input once, then answer.");
  expect(outcome.result.status).toBe("completed");
  expect(outcome.result.physicalClosed).toBe(true);
  expect(f.requests).toHaveLength(2);
  expect(workerOutcomes[0]?.worker).toBeInstanceOf(WorkerAnt);
  expect(f.hooksPreTool).toHaveBeenCalledTimes(1);
  expect(f.hooksPreTool.mock.contexts[0]).toBe(f.hooks);
  expect(f.hooksPreTool.mock.calls[0]?.[0]).toMatchObject({
    hook_event_name: "pre_tool_use",
    session_id: outcome.result.receipt.sessionId,
    tool_name: "read_file",
    cwd: join(root, "workspace"),
  });
  expect(f.hooksClose).not.toHaveBeenCalled();
  expect(f.hooksDrain).not.toHaveBeenCalled();
  expect(f.hooks.snapshot()).toMatchObject({ active: 0, unknown: 0 });
  // afterEach is the original host: it closes/drains this exact borrowed engine last.
});

describe("DDD30 F：exec resume CLI", () => {
  it("无会话目录 → 明确报错退出 1", async () => {
    const sessions = join(root, "sessions");
    await expect(files.lstat(sessions)).rejects.toMatchObject({ code: "ENOENT" });
    await files.writeFile(
      join(root, "workspace", ".git", "config"),
      "[core]\nrepositoryformatversion = 0\nbare = false\n",
      { flag: "wx" },
    );
    const f = setup();
    const executing = vi.spyOn(f.exec, "run");
    const recovering = vi.spyOn(f.runtime.sessions, "recoverHeadlessHistory");
    const resuming = vi.spyOn(f.runtime.sessions, "resumeHeadless");
    const starting = vi.spyOn(f.runtime.sessions, "startHeadless");
    const submitting = vi.spyOn(f.runtime.sessions, "sendSubmission");
    const directory = vi.spyOn(files, "opendir");
    const pending = f.run("继续", {
      mode: "auto",
      ephemeral: false,
      resumeLast: true,
      skipGitRepoCheck: false,
    });
    let failure: unknown;
    try {
      await pending;
    } catch (cause) {
      failure = cause;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error("Original exec rejection missing");
    expect(failure.message).toBe("exec受理前失败，原来源和关闭原因保留");
    expect(failure.errors).toHaveLength(1);
    const cause: unknown = failure.errors[0];
    expect(cause).toBeInstanceOf(ConfigError);
    if (!(cause instanceof ConfigError)) throw new Error("Original archive cause missing");
    expect(cause.message).toBe("尚无默认归档的可恢复exec会话；ephemeral审计不在候选中。");
    expect(failure.cause).toBe(cause);
    await expect(pending).rejects.toBe(failure);
    expect(executing).toHaveBeenCalledTimes(1);
    expect(executing.mock.results[0]?.value).toBe(pending);
    expect(executing.mock.calls[0]?.[0]).toMatchObject({
      cwd: join(root, "workspace"),
      text: "继续",
      mode: "auto",
      ephemeral: false,
      resumeLast: true,
      skipGitRepoCheck: false,
    });
    expect(recovering).toHaveBeenCalledExactlyOnceWith(sessions);
    expect(directory).toHaveBeenCalledExactlyOnceWith(sessions);
    await expect(files.lstat(sessions)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.receipts).toEqual([]);
    expect(f.events).toEqual([]);
    expect(f.bus.taskList()).toEqual({ data: [] });
    expect(f.store.scanProjections("task", 0, 1)).toEqual([]);
    expect(resuming).not.toHaveBeenCalled();
    expect(starting).not.toHaveBeenCalled();
    expect(submitting).not.toHaveBeenCalled();
    expect(f.runtime.sessions.list()).toEqual([]);
    expect(f.registry.list()).toEqual([]);
    expect(workerOutcomes).toEqual([]);
    expect(f.requests).toEqual([]);
    expect(f.script).toEqual([]);
    expect(f.exec.hasActiveWork).toBe(false);
    expect(f.runtime.hasActiveWork()).toBe(false);
    expect(f.model.hasActiveWork).toBe(false);
    expect(io.denied).not.toHaveBeenCalled();
    expectedNegatives.set(pending, failure);
  });

  it("旧版无 source 标记的记录不可恢复（诚实降级）", async () => {
    const sessions = join(root, "sessions"),
      path = join(sessions, "old.jsonl");
    const raw = Buffer.from(
      `${JSON.stringify({ ts: 1, role: "user", content: "旧版两行" })}\n`,
      "utf8",
    );
    await files.writeFile(path, raw, { flag: "wx" });
    expect(await files.readFile(path)).toEqual(raw);
    await files.writeFile(
      join(root, "workspace", ".git", "config"),
      "[core]\nrepositoryformatversion = 0\nbare = false\n",
      { flag: "wx" },
    );
    const f = setup();
    const executing = vi.spyOn(f.exec, "run");
    const recovering = vi.spyOn(f.runtime.sessions, "recoverHeadlessHistory");
    const resuming = vi.spyOn(f.runtime.sessions, "resumeHeadless");
    const starting = vi.spyOn(f.runtime.sessions, "startHeadless");
    const submitting = vi.spyOn(f.runtime.sessions, "sendSubmission");
    const originalOpen = LogicalHistorySource.open;
    const opening = vi.spyOn(LogicalHistorySource, "open").mockImplementation((...args) => {
      const promise = originalOpen(...args);
      own(promise);
      void promise.then(
        (source) => {
          sources.add(source);
        },
        () => undefined,
      );
      return promise;
    });
    const originalRead = LogicalHistorySource.prototype.read;
    const reading = vi.spyOn(LogicalHistorySource.prototype, "read").mockImplementation(function (
      this: LogicalHistorySource,
      ...args
    ) {
      return own(originalRead.apply(this, args));
    });
    const originalClose = LogicalHistorySource.prototype.close;
    const closing = vi.spyOn(LogicalHistorySource.prototype, "close").mockImplementation(function (
      this: LogicalHistorySource,
    ) {
      const promise = originalClose.call(this);
      if (!sourceCloses.has(this)) sourceCloses.set(this, promise);
      return own(promise);
    });
    const pending = f.run("继续", {
      mode: "auto",
      ephemeral: false,
      resumeLast: true,
      skipGitRepoCheck: false,
    });
    let failure: unknown;
    try {
      await pending;
    } catch (cause) {
      failure = cause;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError)) throw new Error("Original exec rejection missing");
    expect(failure.message).toBe("exec受理前失败，原来源和关闭原因保留");
    expect(failure.errors).toHaveLength(1);
    const cause: unknown = failure.errors[0];
    expect(cause).toBeInstanceOf(ConfigError);
    if (!(cause instanceof ConfigError)) throw new Error("Original archive cause missing");
    expect(cause.message).toBe("尚无默认归档的可恢复exec会话；ephemeral审计不在候选中。");
    expect(failure.cause).toBe(cause);
    await expect(pending).rejects.toBe(failure);
    expect(executing).toHaveBeenCalledTimes(1);
    expect(executing.mock.results[0]?.value).toBe(pending);
    expect(executing.mock.calls[0]?.[0]).toMatchObject({
      cwd: join(root, "workspace"),
      text: "继续",
      mode: "auto",
      ephemeral: false,
      resumeLast: true,
      skipGitRepoCheck: false,
    });
    expect(recovering).toHaveBeenCalledExactlyOnceWith(sessions);
    // Catalogue summary and #header each read the original row; metadata captures also open it.
    expect(reading).toHaveBeenCalledTimes(2);
    expect(new Set(reading.mock.contexts).size).toBe(2);
    for (const [buffer, offset, length, position] of reading.mock.calls) {
      expect(offset).toBe(0);
      expect(length).toBe(raw.length);
      expect(position).toBe(0);
      expect(Buffer.from(buffer.subarray(offset, offset + length))).toEqual(raw);
    }
    for (const [index, result] of reading.mock.results.entries()) {
      if (result.type !== "return") throw new Error("Original logical read did not return");
      const call = reading.mock.calls[index];
      if (call === undefined) throw new Error("Original logical read call missing");
      const value: unknown = await result.value;
      expect(value).toEqual({ bytesRead: raw.length, buffer: call[0] });
      if (typeof value !== "object" || value === null || !("buffer" in value))
        throw new Error("Original logical read buffer missing");
      expect(value.buffer).toBe(call[0]);
    }
    expect(opening.mock.calls.every(([file]) => file === path)).toBe(true);
    expect(sources.size).toBe(opening.mock.calls.length);
    expect(sourceCloses.size).toBe(sources.size);
    expect(closing.mock.calls.length).toBe(sources.size);
    expect(new Set(closing.mock.contexts).size).toBe(sources.size);
    for (const source of sources) {
      expect(source.path).toBe(path);
      expect(sourceCloses.has(source)).toBe(true);
      await expect(sourceCloses.get(source)).resolves.toBeUndefined();
    }
    for (const source of reading.mock.contexts) {
      expect(source).toBeInstanceOf(LogicalHistorySource);
      if (!(source instanceof LogicalHistorySource))
        throw new Error("Original logical read source missing");
      expect(sources.has(source)).toBe(true);
    }
    expect(await files.readFile(path)).toEqual(raw);
    expect(await files.readdir(sessions)).toEqual(["old.jsonl"]);
    expect(f.receipts).toEqual([]);
    expect(f.events).toEqual([]);
    expect(f.bus.taskList()).toEqual({ data: [] });
    expect(f.store.scanProjections("task", 0, 1)).toEqual([]);
    expect(resuming).not.toHaveBeenCalled();
    expect(starting).not.toHaveBeenCalled();
    expect(submitting).not.toHaveBeenCalled();
    expect(f.runtime.sessions.list()).toEqual([]);
    expect(f.registry.list()).toEqual([]);
    expect(workerOutcomes).toEqual([]);
    expect(f.requests).toEqual([]);
    expect(f.script).toEqual([]);
    expect(f.exec.hasActiveWork).toBe(false);
    expect(f.runtime.hasActiveWork()).toBe(false);
    expect(f.model.hasActiveWork).toBe(false);
    expect(io.denied).not.toHaveBeenCalled();
    expectedNegatives.set(pending, failure);
  });
});

afterEach(async () => {
  const failures: unknown[] = [...fatal];
  const attempt = async (operation: () => unknown) => {
    try {
      await operation();
    } catch (cause) {
      failures.push(cause);
    }
  };
  // Seal admission first, then observe exactly the original business promises.
  for (const exec of execOwners) await attempt(() => exec.stop());
  for (const runtime of runtimes) await attempt(() => runtime.stop());
  const originals = [...operations];
  const accounted = new Set<Promise<unknown>>();
  const outcomes = await Promise.allSettled(originals);
  for (const [index, result] of outcomes.entries()) {
    const original = originals[index];
    if (result.status !== "rejected") continue;
    if (
      original !== undefined &&
      expectedNegatives.has(original) &&
      expectedNegatives.get(original) === result.reason
    )
      accounted.add(original);
    else failures.push(result.reason);
  }
  for (const [original, reason] of expectedNegatives)
    if (!accounted.has(original))
      failures.push(
        new Error("Expected original exec rejection was not observed", { cause: reason }),
      );
  failures.push(
    ...unconfirmed.map(
      (outcome) => new Error("Original exec close unconfirmed", { cause: outcome }),
    ),
  );
  const runtimeResults = await Promise.allSettled([...runtimes].map((runtime) => runtime.drain()));
  for (const result of runtimeResults)
    if (result.status === "rejected") failures.push(result.reason);
  // Exec.drain can revisit retained Sessions; never retry a failed original drain.
  if (unconfirmed.length === 0 && runtimeResults.every((result) => result.status === "fulfilled"))
    for (const exec of execOwners) await attempt(() => exec.drain());
  for (const owner of owners) {
    await attempt(() => owner.changes.drain());
    await attempt(() => {
      expect(owner.exec.hasActiveWork).toBe(false);
      expect(owner.runtime.hasActiveWork()).toBe(false);
      expect(owner.registry.list()).toEqual([]);
    });
    await attempt(() => {
      for (const response of owner.responses) {
        expect(response.bodyUsed).toBe(true);
        expect(response.body?.locked).toBe(false);
      }
    });
  }
  for (const model of models) {
    model.close();
    await attempt(() => model.drain());
    await attempt(() => {
      expect(model.hasActiveWork).toBe(false);
    });
  }
  for (const hooks of hookOwners) {
    hooks.close();
    await attempt(() => hooks.drain());
    await attempt(() => {
      expect(hooks.hasActiveWork).toBe(false);
    });
  }
  failures.push(...unknownReads.map((entry) => entry.cause));
  for (const writer of seededWriters)
    if (writer.hasUnconfirmedWork)
      failures.push(new Error("Original seeded history writer retained", { cause: writer }));
  for (const closing of sourceCloses.values()) await attempt(() => closing);
  for (const [file, firstClose] of firstCloses) {
    await attempt(() => firstClose);
    await attempt(() => {
      expect(file.fd).toBe(-1);
    });
  }
  // A database still backing an unknown original owner must stay live with it.
  if (failures.length === 0) for (const store of stores) await attempt(() => store.close());
  await attempt(() => {
    expect(firstCloses.size).toBe(descriptors.size);
    for (const database of databases) expect(database.isOpen).toBe(false);
    expect(io.denied).not.toHaveBeenCalled();
  });
  if (failures.length) {
    retained = new AggregateError(failures, "Original exec fixture owners retained", {
      cause: failures[0],
    });
    throw retained;
  }
  owners.clear();
  execOwners.clear();
  runtimes.clear();
  models.clear();
  hookOwners.clear();
  stores.clear();
  descriptors.clear();
  databases.clear();
  firstCloses.clear();
  sources.clear();
  sourceCloses.clear();
  seededWriters.clear();
  operations.clear();
  expectedNegatives.clear();
  fatal.length = 0;
  workerOutcomes.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  // Preserve the original DB, segmented history and this test's bounded D fixture.
});
