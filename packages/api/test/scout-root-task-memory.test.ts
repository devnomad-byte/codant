import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  AntRegistry,
  ExecutionLease,
  LogicalHistorySource,
  SessionHistoryWriter,
  WorkerAnt,
} from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import {
  JobQueue,
  MemoryPipeline,
  MemoryStore,
  ProjectMemoryEvidence,
  projectMemoryScopes,
} from "@codant/core/memory";
import { ModelClient } from "@codant/core/model";
import { HuntAcceptedTaskPlan } from "../src/hunt-accepted-task-plan.js";
import { ScoutRootDispatch } from "../src/scout-root-dispatch.js";
import { ScoutExecution } from "../src/scout-execution.js";
import { ScoutMemory } from "../src/scout-memory.js";
import type { ScoutPreparation } from "../src/scout-preparation.js";
import { ScoutTaskHistory } from "../src/scout-task-history.js";
import { ScoutTaskOwner } from "../src/scout-task-owner.js";

const blocked = vi.hoisted(() => () => {
  throw new Error("Unexpected subprocess or network call in root memory fixture");
});
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: blocked,
  spawnSync: blocked,
  exec: blocked,
  execSync: blocked,
  execFile: blocked,
  execFileSync: blocked,
  fork: blocked,
}));
vi.mock("../../core/dist/ant/git-info.js", () => ({ collectGitInfo: async () => undefined }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const title = "FixtureSelection project convention";
const marker = "FixtureSelection exact-bucket warning";
const learned = {
  title: "Dedicated fixture folder for named tests",
  content: "Keep named project test inputs in a dedicated fixture folder.",
  type: "project" as const,
  importance: 8,
};

it.runIf(process.platform === "win32").for(["fresh", "antibody", "legacy", "accepted"] as const)(
  "uses the original project scope through root admission and task memory with %s inputs",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "codant-root-task-memory-"));
    const workspace = join(root, "workspace");
    const data = join(root, "data");
    await mkdir(workspace);
    await mkdir(data);
    vi.stubEnv("CODANT_DATA_DIR", data);
    vi.stubEnv("CODANT_MEMORY", "on");
    vi.stubGlobal("fetch", blocked);
    const [shared, exact] = projectMemoryScopes(workspace);
    if (exact === undefined) throw new Error("Expected a verified local Windows directory");
    const config = join(root, "config.toml");
    await writeFile(
      config,
      'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\n' +
        'base_url="http://127.0.0.1:1/v1"\nauth="none"\nrequest_max_retries=0\n' +
        '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n',
      { flag: "wx" },
    );
    let synthesis = 0;
    const modelRequests: string[] = [];
    const modelClient = new ModelClient({
      configFile: config,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          stream: boolean;
          messages: { content: string }[];
        };
        const automatic = body.messages.some(
          ({ content }) =>
            typeof content === "string" && content.startsWith("你是蚁群的保育蚁（记忆巩固器）"),
        );
        if (automatic) {
          synthesis++;
          const value = body.messages[1]?.content?.startsWith("会话记录：\n")
            ? [learned]
            : { ops: [{ op: "ADD", candidate: learned }] };
          return Response.json({
            model: "fixture",
            choices: [
              {
                message: { role: "assistant", content: JSON.stringify(value) },
                finish_reason: "stop",
              },
            ],
          });
        }
        modelRequests.push(JSON.stringify(body.messages));
        const content = "Keep named project test inputs in the dedicated fixture folder.";
        if (!body.stream)
          return Response.json({
            model: "fixture",
            choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
          });
        const chunk = JSON.stringify({
          model: "fixture",
          choices: [
            {
              delta: { content },
              finish_reason: "stop",
            },
          ],
        });
        return new Response("data: " + chunk + "\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const bus = new PheromoneBus(new FakeClock());
    const history = new ScoutTaskHistory(bus, undefined, data);
    const store = new MemoryStore(data);
    const pipeline = new MemoryPipeline({ modelClient, store });
    vi.spyOn(store, "ratchet").mockResolvedValue({ archived: 0, deleted: 0 });
    const task = bus.submit({ title, acceptance: "Share the known test fixture convention." });
    let execution: ExecutionLease | undefined;
    let generation = 0;
    let knownScope = false;
    type Run = ScoutExecution["run"];
    const run: Run = async (id, executionRoot, worker, prepared, _publish, mail, evidence) => {
      expect(executionRoot).toBe(workspace);
      knownScope = evidence !== undefined;
      const options = history.begin(
        id,
        executionRoot,
        prepared.execution,
        worker.id,
        generation,
        mail,
        evidence,
      );
      const result = await worker.runTask(id, true, { execution: prepared.execution, ...options });
      expect(result.kind).toBe("answer");
      await history.close(id);
      bus.setAcceptance(id, worker.id, generation);
      bus.complete(id, worker.id, generation);
      history.release(id);
    };
    const deps = {
      shutdown: new AbortController().signal,
      bus,
      memories: { recordAntibodyTask: async () => true },
      registration: { register: () => undefined },
      cancellation: { revoked: () => false },
      roots: new Map(),
      getMode: () => "plan",
      execution: { run },
      publish: blocked,
      createWorker: (_id: string, workspaceRoot: string, signal: AbortSignal, id: string) =>
        new WorkerAnt({
          id,
          bus,
          modelClient,
          workspaceRoot,
          signal,
          memory: store,
          getMode: () => "plan",
          imageFiles: history.imageFiles,
        }),
    } as unknown as ConstructorParameters<typeof ScoutRootDispatch>[0];
    const dispatch = new ScoutRootDispatch(deps);
    try {
      if (kind === "antibody")
        await store.save({ scope: exact, type: "antibody", title, content: marker, manual: true });
      const plan =
        kind === "legacy"
          ? undefined
          : HuntAcceptedTaskPlan.accept({
              real: true,
              title,
              cwd: workspace,
              deliverable: "answer",
            });
      await dispatch.run(
        task.id,
        workspace,
        deps.shutdown,
        "worker",
        (agentId, signal) => {
          generation = bus.claim(task.id, agentId).generation;
          execution = new ExecutionLease({ bus, taskId: task.id, agentId, generation, signal });
          return {
            execution,
            prepareArtifact: async () => undefined,
            describeExecution: () => ({ executionRoot: workspace, semanticRoot: workspace }),
            assertExecution: () => execution?.assertCurrent(),
          } as unknown as ScoutPreparation;
        },
        plan,
      );
      expect(knownScope).toBe(kind !== "legacy");
      expect(modelRequests.some((request) => request.includes(marker))).toBe(kind === "antibody");
      expect(bus.taskGet(task.id).task.status).toBe("completed");
      const taskDir = join(data, "task-history");
      const source = await pipeline.taskSource(taskDir, {
        version: 1,
        taskId: task.id,
        rootTaskId: task.id,
        workspaceRoot: workspace,
        status: "completed",
        title,
        generation,
      });
      if (kind === "accepted") {
        const original = await store.prepareAutomatic(
          { kind: "task", scope: exact, key: task.id, version: source.watermark },
          [{ kind: "ADD", input: { ...learned, scope: exact } }],
        );
        let checks = 0;
        await expect(
          store.commitAutomatic(original, {
            assertCurrent() {},
            async verifySource() {
              if (++checks === 3) throw new Error("fixture stopped after acceptance");
            },
          }),
        ).rejects.toThrow("fixture stopped after acceptance");
      }
      let recorded: string | undefined;
      await pipeline.runForTask(taskDir, source, {
        signal: deps.shutdown,
        assertCurrent() {},
        recordWatermark: (value) => {
          recorded = value;
        },
      });
      expect(recorded).toBe(source.watermark);
      expect(synthesis).toBe(kind === "accepted" ? 0 : 2);
      expect(
        (await store.list(kind === "fresh" ? shared : exact)).some(
          (card) => card.title === learned.title,
        ),
      ).toBe(true);
      expect(await store.list(kind === "fresh" ? exact : shared)).toEqual([]);
    } finally {
      execution?.close();
      await history.drain();
      await pipeline.drain();
      await store.drain();
      store.close();
    }
  },
);

it.runIf(process.platform === "win32").for(["exhausted", "cleanup", "receipt I/O"] as const)(
  "stores a failure antibody with the proven scope after %s",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "codant-task-failure-memory-"));
    const workspace = join(root, "workspace");
    const data = join(root, "data");
    await mkdir(workspace);
    await mkdir(join(data, "sessions"), { recursive: true });
    vi.stubEnv("CODANT_DATA_DIR", data);
    vi.stubEnv("CODANT_MEMORY", "on");
    vi.stubGlobal("fetch", blocked);
    const [shared, exact] = projectMemoryScopes(workspace);
    if (exact === undefined) throw new Error("Expected a verified local Windows directory");
    const config = join(root, "config.toml");
    await writeFile(
      config,
      'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\n' +
        'base_url="http://127.0.0.1:1/v1"\nauth="none"\nrequest_max_retries=0\n' +
        '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n',
      { flag: "wx" },
    );
    const antibody = {
      title: "Fixture Worker reached its turn limit",
      content: "症状：任务达到轮次上限。\n原因：未确认。\n解法：建议重新审阅范围，未验证。",
      importance: 8,
    };
    const antibodyRequests: string[] = [];
    const modelClient = new ModelClient({
      configFile: config,
      fetchImpl: async (_url, init) => {
        const { messages } = JSON.parse(String(init?.body)) as {
          messages: { role: string; content: string }[];
        };
        const system = messages.find(({ role }) => role === "system")?.content;
        const immunize = system?.startsWith("你是蚁群的免疫记忆器");
        const extract = system?.startsWith("你是蚁群的保育蚁（记忆巩固器）");
        if (immunize) antibodyRequests.push(messages[1]?.content ?? "");
        const message =
          immunize || extract
            ? { role: "assistant", content: JSON.stringify(immunize ? [antibody] : []) }
            : {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "fixture-memory-read",
                    type: "function",
                    function: { name: "memory_list", arguments: "{}" },
                  },
                ],
              };
        return Response.json({
          model: "fixture",
          choices: [{ message, finish_reason: immunize || extract ? "stop" : "tool_calls" }],
        });
      },
    });
    const bus = new PheromoneBus(new FakeClock());
    const history = new ScoutTaskHistory(bus, undefined, data);
    const observedErrors: unknown[] = [];
    const tasks = new ScoutTaskOwner(
      (error) => observedErrors.push(error),
      (id) => history.release(id),
    );
    const store = new MemoryStore(data);
    const queue = JobQueue.open(data);
    const memory = new ScoutMemory({
      bus,
      modelClient,
      memory: store,
      jobQueue: queue,
      registry: new AntRegistry(),
    });
    const ratchet = vi.spyOn(store, "ratchet").mockResolvedValue({ archived: 0, deleted: 0 });
    const originalAppend = SessionHistoryWriter.prototype.append;
    let failedReceipt = false;
    const append = vi.spyOn(SessionHistoryWriter.prototype, "append").mockImplementation(function (
      this: SessionHistoryWriter,
      payload,
    ) {
      if (kind === "receipt I/O" && !failedReceipt && payload.includes('"sharedMemoryFailure":')) {
        failedReceipt = true;
        return Promise.reject(new Error("fixture unconfirmed receipt I/O"));
      }
      return originalAppend.call(this, payload);
    });
    const supervisor = new ScoutExecution({
      bus,
      history,
      tasks,
      memories: memory,
      subtasks: {
        closeDescendants: async () => undefined,
        assertDescendantsSettled() {},
        descendants: () => [],
      },
      lifecycle: { bind: () => () => undefined, async run() {}, assertSettled() {} },
      onFatal: (error: unknown) => {
        observedErrors.push(error);
      },
    } as unknown as ConstructorParameters<typeof ScoutExecution>[0]);
    const task = bus.submit({ title, acceptance: "Find the project convention." });
    let generation: number | undefined;
    try {
      await memory.recordAntibodyTask(task.id, workspace, { version: 1, kind: "task" });
      const done = tasks.start(task.id, async (signal) => {
        const worker = new WorkerAnt({
          bus,
          modelClient,
          signal,
          workspaceRoot: workspace,
          memory: store,
          getMode: () => "plan",
          limits: { maxTurns: 1, maxToolRounds: 1, idleTimeoutS: 600, trailAmount: 1 },
        });
        generation = bus.claim(task.id, worker.id).generation;
        const execution = new ExecutionLease({
          bus,
          taskId: task.id,
          agentId: worker.id,
          generation,
          signal,
        });
        tasks.bindLease(task.id, { agentId: worker.id, generation });
        tasks.holdExecution(task.id, execution);
        tasks.bindResources(task.id, () => history.assertSettled(task.id));
        const preparation = {
          execution,
          describeExecution: () => ({ executionRoot: workspace, semanticRoot: workspace }),
          assertExecution: () => execution.assertCurrent(),
          consumeWorker() {},
          async freezeChecks() {},
          async finishChecks() {
            if (kind === "cleanup") throw new Error("fixture check cleanup failure");
          },
          async finishArtifact() {},
        } as unknown as ScoutPreparation;
        await supervisor.run(
          task.id,
          workspace,
          worker,
          preparation,
          undefined,
          undefined,
          ProjectMemoryEvidence.begin(workspace),
        );
      });
      await tasks.drainBusiness();
      if (kind === "receipt I/O") {
        expect(failedReceipt).toBe(true);
        expect(bus.taskGet(task.id).task.status).toBe("claimed");
        await history.drain();
        tasks.settleResources();
      }
      await done;
      const terminal = bus.taskGet(task.id).task;
      expect(terminal.status).toBe("failed");
      expect(terminal.failure).toContain("超过最大轮次 1");
      expect(bus.failedTaskGeneration(task.id)).toBe(generation);
      expect(observedErrors.length).toBeGreaterThan(0);
      if (kind === "cleanup") expect(terminal.failure).toContain("fixture check cleanup failure");
      if (kind === "receipt I/O")
        expect(terminal.failure).toContain("fixture unconfirmed receipt I/O");
      const raw = await LogicalHistorySource.open(join(data, "task-history", `${task.id}.jsonl`));
      try {
        let hasReceipt = false;
        for await (const line of raw.lines()) {
          if (line.raw.includes('"sharedMemoryFailure":')) hasReceipt = true;
        }
        expect(hasReceipt).toBe(kind !== "cleanup");
      } finally {
        await raw.close();
      }
      const publicHistory = await history.readHistory({
        taskId: task.id,
        rootTaskId: task.id,
        source: "raw",
        kind: "all",
      });
      const systemFragments = publicHistory.data.filter(({ role }) => role === "system");
      expect(systemFragments.filter(({ field }) => field === "record")).toHaveLength(1);
      expect(
        systemFragments.filter(({ field }) => field === "content").map(({ text }) => text),
      ).toEqual(["执行未完成：Error: 超过最大轮次 1"]);
      await memory.sweepMemories(join(data, "sessions"), false);
      expect(antibodyRequests).toHaveLength(1);
      expect(
        (await store.list(kind === "exhausted" ? shared : exact)).map(({ title }) => title),
      ).toEqual([antibody.title]);
      expect(await store.list(kind === "exhausted" ? exact : shared)).toEqual([]);
    } finally {
      try {
        await history.drain();
        tasks.settleResources();
        await memory.drain();
      } finally {
        append.mockRestore();
        ratchet.mockRestore();
        queue.close();
        store.close();
      }
    }
  },
);
