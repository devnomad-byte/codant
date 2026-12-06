import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type * as Fs from "node:fs";
import { BusStorageError } from "../src/bus/command-draft.js";
import { MemoryPipeline } from "../src/memory/pipeline.js";
import { MemoryStore, projectScope } from "../src/memory/store.js";
import type { MemoryCard } from "../src/memory/store.js";
import { ModelClient } from "../src/model/client.js";
import { HistorySource } from "../src/ant/history-source.js";
import { ModelViewFiles } from "../src/ant/model-view.js";
import type { MemoryCommitPlan, MemoryCommitSource } from "../src/memory/commit-plan.js";
import type { MemoryCommitMutation } from "../src/memory/commit-planner.js";
import type { BoundModel, NeutralResult, WireAdapter } from "../src/model/types.js";

const io = vi.hoisted(() => ({
  lstat: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  mkdir: vi.fn(),
  audit: vi.fn(),
  diff: vi.fn(),
  denied: [] as Error[],
  deny: () => {
    const error = new Error("Unexpected native IO in current pipeline fixture");
    io.denied.push(error);
    throw error;
  },
}));
vi.mock("node:fs/promises", () => ({
  lstat: io.lstat,
  readFile: io.read,
  writeFile: io.write,
  mkdir: io.mkdir,
  open: io.deny,
  realpath: io.deny,
  rename: io.deny,
  unlink: io.deny,
  rm: io.deny,
  readdir: io.deny,
  stat: io.deny,
  mkdtemp: io.deny,
  link: io.deny,
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof Fs>()),
  readFileSync: io.deny,
  existsSync: io.deny,
  mkdirSync: io.deny,
  openSync: io.deny,
  writeFileSync: io.deny,
  statSync: io.deny,
  lstatSync: io.deny,
  realpathSync: io.deny,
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
vi.mock("../src/memory/workspace.js", () => ({
  logChange: io.audit,
  generateDiffReport: io.diff,
}));
const workspaceRoot = resolve("fixture-project");
const sessionsDir = resolve("fixture-sessions");
const candidate = {
  title: "convention",
  type: "project" as const,
  importance: 7,
  content: "stable convention",
};
const bound: BoundModel = {
  alias: "fixture",
  provider: "fixture",
  wire: "openai-chat-completions",
  baseUrl: "http://unused",
  model: "fixture",
  apiKey: "fixture",
  retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
  contextWindow: 128_000,
};
function result(value: unknown): NeutralResult {
  return {
    text: JSON.stringify(value),
    toolCalls: [],
    usage: {},
    finishReason: "stop",
    model: "fixture",
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function card(id = "new", status: MemoryCard["status"] = "active"): MemoryCard {
  return {
    id,
    scope: projectScope(workspaceRoot),
    topic: "fixture",
    type: "project",
    title: "card",
    importance: 7,
    strength: 1,
    created: "2026-09-30T00:00:00.000Z",
    modified: "2026-09-30T00:00:00.000Z",
    manual: false,
    content: "known convention",
    ...(status ? { status } : {}),
  };
}
function fixture() {
  const controller = new AbortController(),
    reason = new Error("memory stopped");
  const store = {
    root: "unused-memory",
    writeEnabled: true,
    list: vi.fn().mockResolvedValue([]),
    consolidationCards: vi.fn().mockResolvedValue([card("old")]),
    validateAutomatic: vi.fn().mockResolvedValue(undefined),
    saveAutomatic: vi.fn().mockResolvedValue(card()),
    update: vi.fn().mockResolvedValue({ ...card("old"), ...candidate }),
    save: vi.fn().mockResolvedValue(card()),
    show: vi.fn().mockResolvedValue(card("old")),
    forget: vi.fn().mockResolvedValue(true),
    resolveConflict: vi.fn().mockResolvedValue(undefined),
    summaryFor: vi.fn().mockResolvedValue(undefined),
    ratchet: vi.fn().mockResolvedValue({ archived: 0, deleted: 0 }),
    listUnprocessed: vi.fn().mockResolvedValue(["session.jsonl"]),
    hasProcessed: vi.fn().mockReturnValue(false),
    markProcessed: vi.fn(),
  };
  const complete = vi.fn<WireAdapter["complete"]>().mockResolvedValue(result([candidate]));
  const model = {
    bind: vi.fn().mockResolvedValue(bound),
    adapterFor: () => ({ complete }),
  } as unknown as ModelClient;
  const pipeline = new MemoryPipeline({
    store: store as unknown as MemoryStore,
    modelClient: model,
    signal: controller.signal,
  });
  return { controller, reason, store, complete, model, pipeline };
}
beforeEach(() => {
  if (currentFailure !== undefined) throw currentFailure;
  vi.resetAllMocks();
  io.lstat.mockResolvedValue({ isFile: () => true });
  io.read.mockResolvedValue(
    [
      {
        role: "system",
        name: "codant_session_context",
        version: 1,
        workspaceRoot,
      },
      { role: "user", content: "remember the stable project convention" },
      { role: "assistant", content: "the project convention remains stable" },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n"),
  );
  for (const method of [io.write, io.mkdir, io.audit, io.diff]) method.mockResolvedValue(undefined);
});

const currentOwners: {
  pipeline: MemoryPipeline;
  model: ModelClient;
  store: MemoryStore;
  operations: Promise<unknown>[];
  responses: Response[];
  sources: { closed: boolean; closes: number }[];
  release(): void;
  reason: Error;
}[] = [];
let currentFailure: AggregateError | undefined;
let currentSequence = 0;
afterEach(async () => {
  if (currentOwners.length === 0) return;
  if (currentFailure !== undefined) throw currentFailure;
  const failures: unknown[] = [...io.denied];
  for (const f of currentOwners) {
    f.release();
    for (const result of await Promise.allSettled(f.operations))
      if (result.status === "rejected" && result.reason !== f.reason) failures.push(result.reason);
    try {
      await f.pipeline.drain();
    } catch (error) {
      failures.push(error);
    }
    try {
      f.model.close();
      await f.model.drain();
    } catch (error) {
      failures.push(error);
    }
    if (
      f.pipeline.hasActiveWork ||
      f.model.hasActiveWork ||
      f.model.capacitySnapshot().status !== "closed"
    )
      failures.push(new Error("Original pipeline/model owner is not closed"));
    if (
      f.sources.some((source) => !source.closed || source.closes !== 1) ||
      f.responses.some((response) => response.body?.locked || !response.bodyUsed)
    )
      failures.push(new Error("Original RAM source or model response is not closed"));
    try {
      await f.store.drain();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length === 0) {
      try {
        f.store.close();
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) {
    currentFailure = new AggregateError(
      failures,
      "Current pipeline fixture retains original owners",
    );
    throw currentFailure;
  }
  currentOwners.length = 0;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// Only the five maintained cases use this fixture. Storage and logical history are
// explicit RAM ports on real owners; model bind/adapter/HTTP/body/capacity stay real.
function currentFixture(reply: unknown, hold: "commit" | "http" | "ratchet") {
  const directory = resolve(
    process.env.CODANT_ACCEPTANCE_FIXTURE ?? "ram-pipeline",
    `current-${++currentSequence}`,
  );
  const configPath = resolve(directory, "config.toml");
  const controller = new AbortController();
  const reason = new Error("memory stopped");
  const operations: Promise<unknown>[] = [];
  const responses: Response[] = [];
  const sources: { closed: boolean; closes: number }[] = [];
  const httpGate = deferred<undefined>(),
    commitGate = deferred<undefined>(),
    ratchetGate = deferred<undefined>();
  const httpEntered = deferred<undefined>(),
    commitEntered = deferred<undefined>(),
    ratchetEntered = deferred<undefined>();
  const own = <T>(original: Promise<T>): Promise<T> => {
    operations.push(original);
    void original.catch(() => undefined);
    return original;
  };
  const release = () => {
    httpGate.resolve(undefined);
    commitGate.resolve(undefined);
    ratchetGate.resolve(undefined);
  };
  const config =
    'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\nbase_url="https://pipeline.fixture.invalid/v1"\nauth="none"\nrequest_max_retries=0\n[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n';
  vi.stubEnv("CODANT_DATA_DIR", directory);
  vi.stubEnv("CODANT_AUTH_FILE", resolve(directory, "auth.toml"));
  vi.stubEnv("CODANT_MEMORY", "on");
  vi.stubGlobal("fetch", io.deny);
  io.read.mockImplementation(async (path: string) => (path === configPath ? config : io.deny()));
  for (const method of [io.lstat, io.write, io.mkdir, io.audit, io.diff])
    method.mockImplementation(io.deny);
  const http = vi.fn<typeof fetch>().mockImplementation((input, init) =>
    own(
      (async () => {
        expect(input).toBe("https://pipeline.fixture.invalid/v1/chat/completions");
        expect(init?.method).toBe("POST");
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        expect(JSON.parse(String(init?.body))).not.toHaveProperty("tools");
        httpEntered.resolve(undefined);
        if (hold === "http") await httpGate.promise;
        const response = Response.json({
          model: "fixture",
          choices: [
            {
              message: { role: "assistant", content: JSON.stringify(reply) },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 8 },
        });
        responses.push(response);
        return response;
      })(),
    ),
  );
  const model = new ModelClient({
    configFile: configPath,
    authFile: resolve(directory, "auth.toml"),
    fetchImpl: http,
  });
  const store = new MemoryStore(directory);
  const pipeline = new MemoryPipeline({ store, modelClient: model, signal: controller.signal });
  currentOwners.push({ pipeline, model, store, operations, responses, sources, release, reason });
  const raw = [
    { role: "system", name: "codant_session_context", version: 1, workspaceRoot },
    { role: "user", content: "remember the stable project convention" },
    { role: "assistant", content: "the project convention remains stable" },
  ].map((record) => JSON.stringify(record) + "\n");
  const watermark = "sha256-v1:" + createHash("sha256").update(raw.join("")).digest("hex");
  const open = vi.spyOn(HistorySource, "open").mockImplementation((path, files, signal) => {
    expect(path).toBe(resolve(sessionsDir, "session.jsonl"));
    expect(files).toBeInstanceOf(ModelViewFiles);
    expect(signal).toBe(controller.signal);
    const state = { closed: false, closes: 0 };
    sources.push(state);
    const source = {
      async *lines(current?: AbortSignal) {
        for (const line of raw) {
          current?.throwIfAborted();
          yield { raw: line };
        }
      },
      close() {
        state.closes += 1;
        state.closed = true;
        return own(Promise.resolve());
      },
    };
    return own(Promise.resolve(source as unknown as HistorySource));
  });
  const existing = card("old");
  const cards = vi.spyOn(store, "consolidationCards").mockResolvedValue([existing]);
  const validate = vi
    .spyOn(store, "validateAutomatic")
    .mockImplementation(async (input, signal) => {
      void input;
      signal?.throwIfAborted();
    });
  const batches = new Map<MemoryCommitPlan, readonly MemoryCommitMutation[]>();
  const prepare = vi
    .spyOn(store, "prepareAutomatic")
    .mockImplementation((source: MemoryCommitSource, mutations, signal) => {
      signal?.throwIfAborted();
      // Opaque RAM storage token, never claimed to be a decoded durable disk plan.
      const plan = { source, mutations } as unknown as MemoryCommitPlan;
      batches.set(plan, mutations);
      return own(Promise.resolve(plan));
    });
  const commit = vi.spyOn(store, "commitAutomatic").mockImplementation((plan, control) =>
    own(
      (async () => {
        const mutations = batches.get(plan);
        if (mutations === undefined) throw new Error("Unowned RAM commit token");
        control.assertCurrent();
        await own(control.verifySource());
        commitEntered.resolve(undefined);
        if (hold === "commit") await commitGate.promise;
        return {
          plan,
          added: mutations.filter((op) => op.kind === "ADD").length,
          updated: mutations.filter((op) => op.kind === "UPDATE").length,
          deleted: mutations.filter((op) => op.kind === "DELETE").length,
        };
      })(),
    ),
  );
  const pending = vi.spyOn(store, "pendingAutomatic").mockResolvedValue([]);
  const known = vi.spyOn(store, "knownAutomatic").mockResolvedValue(undefined);
  const processed = vi.spyOn(store, "hasProcessed").mockReturnValue(false);
  const mark = vi.spyOn(store, "markProcessed").mockImplementation(() => undefined);
  const ratchet = vi.spyOn(store, "ratchet").mockImplementation(() =>
    own(
      (async () => {
        ratchetEntered.resolve(undefined);
        if (hold === "ratchet") await ratchetGate.promise;
        return { archived: 0, deleted: 0 };
      })(),
    ),
  );
  const entered = (gate: Promise<undefined>, original: Promise<unknown>) =>
    Promise.race([
      gate,
      original.then(
        (value) => {
          throw new Error("Original operation settled before entry", { cause: value });
        },
        (cause: unknown) => {
          throw cause;
        },
      ),
    ]);
  return {
    controller,
    reason,
    model,
    store,
    pipeline,
    own,
    release,
    http,
    httpEntered,
    commitEntered,
    ratchetEntered,
    entered,
    open,
    sources,
    watermark,
    cards,
    validate,
    existing,
    prepare,
    commit,
    pending,
    known,
    processed,
    mark,
    ratchet,
  };
}

describe("MemoryPipeline honors shutdown without pretending dispatched work has stopped", () => {
  it("passes the actual signal and rejects a model result arriving after shutdown", async () => {
    const f = fixture(),
      gate = deferred<NeutralResult>(),
      entered = deferred<undefined>();
    f.complete.mockImplementationOnce(async () => {
      entered.resolve(undefined);
      return gate.promise;
    });
    const outgoing = f.pipeline.extractDirect("a sufficiently long stable project conversation");
    const observed = outgoing.catch((error: unknown) => error);
    try {
      await entered.promise;
      expect(f.complete.mock.calls[0]?.[1].signal).toBe(f.controller.signal);
      f.controller.abort(f.reason);
      let done = false;
      void observed.then(() => {
        done = true;
      });
      await Promise.resolve();
      expect(done).toBe(false);
      gate.resolve(result([candidate]));
      expect(await observed).toBe(f.reason);
      expect(f.store.save).not.toHaveBeenCalled();
      expect(f.store.saveAutomatic).not.toHaveBeenCalled();
    } finally {
      gate.resolve(result([candidate]));
      await observed;
    }
  });

  it.each(["extract", "antibody", "consolidate", "process", "sweep", "pending"])(
    "rejects pre-aborted %s before admitting model or storage work",
    async (kind) => {
      const f = fixture();
      f.controller.abort(f.reason);
      const outgoing =
        kind === "extract"
          ? f.pipeline.extract("session.jsonl")
          : kind === "antibody"
            ? f.pipeline.extractAntibody({
                title: "failure",
                failure: "known error",
                workspaceRoot,
              })
            : kind === "consolidate"
              ? f.pipeline.consolidate(workspaceRoot, [candidate])
              : kind === "process"
                ? f.pipeline.processOne("session.jsonl", sessionsDir)
                : kind === "sweep"
                  ? f.pipeline.sweepSessions(sessionsDir)
                  : f.pipeline.listPending(sessionsDir);
      await expect(outgoing).rejects.toBe(f.reason);
      expect(io.read).not.toHaveBeenCalled();
      expect(io.lstat).not.toHaveBeenCalled();
      expect(f.store.list).not.toHaveBeenCalled();
      expect(f.store.consolidationCards).not.toHaveBeenCalled();
      expect(f.store.validateAutomatic).not.toHaveBeenCalled();
      expect(f.store.saveAutomatic).not.toHaveBeenCalled();
      expect(f.store.update).not.toHaveBeenCalled();
      expect(f.store.listUnprocessed).not.toHaveBeenCalled();
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.store.markProcessed).not.toHaveBeenCalled();
      expect(f.store.ratchet).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "does not turn a typed or late genuine model failure into successful fallback: %s",
    async (late) => {
      const f = fixture(),
        failure = late
          ? new Error("late model failure")
          : new BusStorageError(new Error("commit failed"));
      f.complete.mockImplementationOnce(async () => {
        if (late) f.controller.abort(f.reason);
        throw failure;
      });
      await expect(
        f.pipeline.extractDirect("a sufficiently long stable project conversation"),
      ).rejects.toBe(failure);
    },
  );

  it.each<string>(["NON_ACTIVE"])(
    "protects the %s target and does not audit success after cancellation",
    async (kind) => {
      const f = fixture(),
        gate = deferred<undefined>(),
        entered = deferred<undefined>();
      const first =
        kind === "NON_ACTIVE"
          ? { op: "UPDATE", id: "old", candidate }
          : { op: kind, id: "old", candidate };
      f.complete.mockResolvedValueOnce(result({ ops: [first, { op: "ADD", candidate }] }));
      if (kind === "NON_ACTIVE") {
        f.store.consolidationCards.mockResolvedValueOnce([card("old", "superseded")]);
        await expect(f.pipeline.consolidate(workspaceRoot, [candidate])).rejects.toThrow("非活跃");
        expect(f.store.validateAutomatic).not.toHaveBeenCalled();
        expect(f.store.saveAutomatic).not.toHaveBeenCalled();
        expect(f.store.update).not.toHaveBeenCalled();
        expect(f.store.forget).not.toHaveBeenCalled();
        expect(f.store.resolveConflict).not.toHaveBeenCalled();
        expect(io.audit).not.toHaveBeenCalled();
        expect(io.diff).not.toHaveBeenCalled();
        expect(f.store.ratchet).not.toHaveBeenCalled();
        return;
      }
      if (kind === "DELETE")
        f.store.forget.mockImplementationOnce(async () => {
          entered.resolve(undefined);
          await gate.promise;
          return true;
        });
      else if (kind === "UPDATE")
        f.store.update.mockImplementationOnce(async () => {
          entered.resolve(undefined);
          await gate.promise;
          return { ...card("old"), ...candidate };
        });
      else
        f.store.saveAutomatic.mockImplementationOnce(async () => {
          entered.resolve(undefined);
          await gate.promise;
          return card();
        });
      const outgoing = f.pipeline
        .consolidate(workspaceRoot, [candidate])
        .catch((error: unknown) => error);
      try {
        await entered.promise;
        expect(f.store.consolidationCards).toHaveBeenCalledWith(projectScope(workspaceRoot));
        f.controller.abort(f.reason);
        expect(io.audit).not.toHaveBeenCalled();
        let done = false;
        void outgoing.then(() => {
          done = true;
        });
        await Promise.resolve();
        expect(done).toBe(false);
        gate.resolve(undefined);
        expect(await outgoing).toBe(f.reason);
        expect(io.audit).not.toHaveBeenCalled();
        expect(f.store.saveAutomatic).toHaveBeenCalledTimes(kind === "ADD" ? 1 : 0);
        expect(f.store.update).toHaveBeenCalledTimes(kind === "UPDATE" ? 1 : 0);
        expect(f.store.forget).toHaveBeenCalledTimes(kind === "DELETE" ? 1 : 0);
        if (kind === "UPDATE") {
          expect(f.store.update).toHaveBeenCalledWith(card("old"), candidate, f.controller.signal);
          expect(await f.store.update.mock.results[0]?.value).toMatchObject({
            id: "old",
            title: candidate.title,
            content: candidate.content,
          });
        }
        if (kind === "DELETE")
          expect(f.store.forget).toHaveBeenCalledWith("old", card("old"), f.controller.signal);
        expect(f.store.save).not.toHaveBeenCalled();
        expect(f.store.resolveConflict).not.toHaveBeenCalled();
        expect(io.diff).not.toHaveBeenCalled();
        expect(io.write).not.toHaveBeenCalled();
        expect(f.store.ratchet).not.toHaveBeenCalled();
      } finally {
        gate.resolve(undefined);
        await outgoing;
      }
    },
  );

  it.each(["ADD", "UPDATE", "DELETE"])(
    "protects the %s target and does not audit success after cancellation",
    async (kind) => {
      const following = {
        ...candidate,
        title: "later convention",
        content: "subsequent convention",
      };
      const first = kind === "ADD" ? { op: kind, candidate } : { op: kind, id: "old", candidate };
      const f = currentFixture({ ops: [first, { op: "ADD", candidate: following }] }, "commit");
      const original = f.own(f.pipeline.consolidate(workspaceRoot, [candidate]));
      const outgoing = original.catch((error: unknown) => error);
      try {
        await f.entered(f.commitEntered.promise, original);
        expect(f.http).toHaveBeenCalledOnce();
        expect(f.cards).toHaveBeenCalledWith(projectScope(workspaceRoot));
        expect(f.validate).toHaveBeenCalledTimes(2);
        expect(f.prepare).toHaveBeenCalledExactlyOnceWith(
          {
            kind: "direct",
            scope: projectScope(workspaceRoot),
            key: expect.any(String),
            version: "request-v1",
          },
          [
            kind === "ADD"
              ? { kind: "ADD", input: { scope: projectScope(workspaceRoot), ...candidate } }
              : kind === "UPDATE"
                ? { kind: "UPDATE", before: f.existing, input: candidate }
                : { kind: "DELETE", before: f.existing },
            { kind: "ADD", input: { scope: projectScope(workspaceRoot), ...following } },
          ],
          f.controller.signal,
        );
        const plan = await f.prepare.mock.results[0]?.value;
        const control = f.commit.mock.calls[0]?.[1];
        if (control === undefined) throw new Error("Missing original commit control");
        expect(f.commit).toHaveBeenCalledExactlyOnceWith(plan, control);
        expect(control.signal).toBe(f.controller.signal);
        const commit = f.commit.mock.results[0]?.value;
        let commitDone = false,
          done = false;
        void commit?.then(
          () => {
            commitDone = true;
          },
          () => {
            commitDone = true;
          },
        );
        void outgoing.then(() => {
          done = true;
        });
        f.controller.abort(f.reason);
        await expect(f.own(control.verifySource())).rejects.toBe(f.reason);
        expect(() => control.assertCurrent()).toThrow(f.reason);
        await Promise.resolve();
        expect(commitDone).toBe(false);
        expect(done).toBe(false);
        f.release();
        expect(await outgoing).toBe(f.reason);
        await expect(commit).resolves.toMatchObject({
          added: kind === "ADD" ? 2 : 1,
          updated: kind === "UPDATE" ? 1 : 0,
          deleted: kind === "DELETE" ? 1 : 0,
        });
        expect(f.prepare).toHaveBeenCalledOnce();
        expect(f.commit).toHaveBeenCalledOnce();
        expect(f.mark).not.toHaveBeenCalled();
        expect(f.ratchet).not.toHaveBeenCalled();
        for (const method of [io.audit, io.diff, io.write]) expect(method).not.toHaveBeenCalled();
      } finally {
        f.release();
        await outgoing;
      }
    },
  );

  it("does not mark a session processed after cancelled extraction returns late", async () => {
    const f = currentFixture([candidate], "http");
    const original = f.own(f.pipeline.processOne("session.jsonl", sessionsDir));
    const outgoing = original.catch((error: unknown) => error);
    try {
      await f.entered(f.httpEntered.promise, original);
      const source = {
        kind: "session",
        scope: projectScope(workspaceRoot),
        key: "session.jsonl",
        version: f.watermark,
      };
      expect(f.open).toHaveBeenCalledTimes(2);
      expect(f.sources).toEqual([
        { closed: true, closes: 1 },
        { closed: true, closes: 1 },
      ]);
      expect(f.pending).toHaveBeenCalledExactlyOnceWith(source);
      expect(f.known).toHaveBeenCalledExactlyOnceWith(source);
      expect(f.processed).toHaveBeenCalledExactlyOnceWith("session.jsonl", f.watermark);
      expect(f.http).toHaveBeenCalledOnce();
      let done = false;
      void outgoing.then(() => {
        done = true;
      });
      f.controller.abort(f.reason);
      const signal = f.http.mock.calls[0]?.[1]?.signal;
      expect(signal?.aborted).toBe(true);
      expect(f.controller.signal.reason).toBe(f.reason);
      expect(signal?.reason).toMatchObject({ code: "TIMEOUT", message: "模型请求已中止" });
      await Promise.resolve();
      expect(done).toBe(false);
      expect(f.model.capacitySnapshot().requests).toHaveLength(1);
      expect(f.model.capacitySnapshot().bodies.count).toBe(1);
      f.release();
      expect(await outgoing).toBe(f.reason);
      expect(f.model.capacitySnapshot().requests).toEqual([]);
      expect(f.model.capacitySnapshot().bodies.count).toBe(0);
      for (const method of [f.prepare, f.commit, f.mark, f.cards, f.ratchet])
        expect(method).not.toHaveBeenCalled();
      for (const method of [io.audit, io.diff, io.write]) expect(method).not.toHaveBeenCalled();
    } finally {
      f.release();
      await outgoing;
    }
  });

  it("preserves cancellation after already dispatched maintenance finishes late", async () => {
    const f = currentFixture([], "ratchet");
    const original = f.own(f.pipeline.consolidate(workspaceRoot, []));
    const outgoing = original.catch((error: unknown) => error);
    try {
      await f.entered(f.ratchetEntered.promise, original);
      expect(f.prepare).toHaveBeenCalledExactlyOnceWith(
        {
          kind: "direct",
          scope: projectScope(workspaceRoot),
          key: expect.any(String),
          version: "request-v1",
        },
        [],
        f.controller.signal,
      );
      const plan = await f.prepare.mock.results[0]?.value;
      expect(f.commit.mock.calls[0]?.[0]).toBe(plan);
      await expect(f.commit.mock.results[0]?.value).resolves.toMatchObject({
        added: 0,
        updated: 0,
        deleted: 0,
      });
      const ratchet = f.ratchet.mock.results[0]?.value;
      let ratchetDone = false,
        done = false;
      void ratchet?.then(
        () => {
          ratchetDone = true;
        },
        () => {
          ratchetDone = true;
        },
      );
      void outgoing.then(() => {
        done = true;
      });
      f.controller.abort(f.reason);
      await Promise.resolve();
      expect(ratchetDone).toBe(false);
      expect(done).toBe(false);
      f.release();
      expect(await outgoing).toBe(f.reason);
      await expect(ratchet).resolves.toEqual({ archived: 0, deleted: 0 });
      expect(f.prepare).toHaveBeenCalledOnce();
      expect(f.commit).toHaveBeenCalledOnce();
      expect(f.ratchet).toHaveBeenCalledOnce();
      expect(f.mark).not.toHaveBeenCalled();
      expect(f.http).not.toHaveBeenCalled();
      for (const method of [io.audit, io.diff, io.write]) expect(method).not.toHaveBeenCalled();
    } finally {
      f.release();
      await outgoing;
    }
  });
});
