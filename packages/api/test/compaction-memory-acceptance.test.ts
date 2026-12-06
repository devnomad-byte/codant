import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { SessionEvent } from "@codant/core/ant";
import { AntRegistry, LogicalHistorySource } from "@codant/core/ant";
import { BusStorageError, FakeClock, PheromoneBus } from "@codant/core/bus";
import { HookEngine } from "@codant/core/hooks";
import {
  CompactionAudit,
  JobQueue,
  MemoryPipeline,
  MemoryStore,
  runMigrations,
} from "@codant/core/memory";
import { ModelClient } from "@codant/core/model";
import { ScoutMemory } from "../src/scout-memory.js";
import { ScoutRuntime } from "../src/scout.js";

const deny = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error("External execution is forbidden in the compact acceptance test");
  }),
);
vi.mock("node:child_process", () => ({
  spawn: deny,
  spawnSync: deny,
  exec: deny,
  execSync: deny,
  execFile: deny,
  execFileSync: deny,
  fork: deny,
}));

const summary = ["任务意图", "生效约束", "已完成", "未知与风险", "下一步计划"]
  .map((title) => `## ${title}\n这里保留本次任务的关键上下文与已验证结论。`)
  .join("\n");
const evidenceName = "必须保留的原始任务事实";
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}

function onlyOriginalFailure(error: unknown, original: BusStorageError): boolean {
  if (error === original) return true;
  if (error instanceof AggregateError)
    return (
      error.errors.length > 0 &&
      error.errors.every((nested) => onlyOriginalFailure(nested, original)) &&
      (error.cause === undefined || onlyOriginalFailure(error.cause, original))
    );
  return error instanceof BusStorageError && onlyOriginalFailure(error.cause, original);
}

async function waitForEntry(entry: Promise<void>, operation: Promise<unknown>, label: string) {
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      entry,
      operation.then((value) => {
        throw new Error(`${label} settled before entering`, { cause: value });
      }),
      new Promise<never>((_, reject) => {
        handle = setTimeout(() => reject(new Error(`${label} did not enter`)), 3_000);
      }),
    ]);
  } finally {
    if (handle !== undefined) clearTimeout(handle);
  }
}

// Real ScoutRuntime, SessionManager, adoption audit, scheduler and in-memory SQLite. Only
// external model response, project Git commands and the background processor are isolated.
async function usingFixture(
  operation: (fixture: ReturnType<typeof createFixture>) => Promise<void>,
  registry?: AntRegistry,
) {
  const root = await mkdtemp(join(tmpdir(), "codant-compact-memory-"));
  const workspace = join(root, "workspace"),
    configFile = join(root, "config.toml");
  await mkdir(join(workspace, ".git"), { recursive: true });
  await writeFile(
    configFile,
    [
      'default_model="fixture"',
      "[providers.fixture]",
      'type="openai-chat-completions"',
      'base_url="http://127.0.0.1:11434/v1"',
      'auth="none"',
      "request_max_retries=0",
      "[models.fixture]",
      'provider="fixture"',
      'model="fixture"',
      "context_window=128000",
    ].join("\n"),
    { flag: "wx" },
  );
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", configFile);
  vi.stubEnv("CODANT_MEMORY", "on");
  vi.stubGlobal("fetch", deny);
  deny.mockClear();
  try {
    const fixture = createFixture(root, workspace, configFile, registry);
    try {
      await operation(fixture);
    } finally {
      await fixture.close();
      expect(deny).not.toHaveBeenCalled();
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}

function createFixture(
  root: string,
  workspace: string,
  configFile: string,
  registry?: AntRegistry,
) {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  const queue = new JobQueue(db),
    audit = new CompactionAudit(db);
  const memory = new MemoryStore(root),
    hooks = new HookEngine(undefined);
  const settings = gate(),
    settingsEntered = gate(),
    background = gate();
  const callbackEntered = gate();
  const modelEntered = gate();
  const modelResponse = gate();
  const owned: Promise<unknown>[] = [],
    events: SessionEvent[] = [],
    admissionFailures: unknown[] = [];
  const observe = <T>(work: Promise<T>): Promise<T> => {
    owned.push(work);
    void work.catch(() => undefined);
    return work;
  };
  const post = ScoutMemory.prototype.onCompacted;
  const admissions = vi.spyOn(ScoutMemory.prototype, "onCompacted").mockImplementation(function (
    this: ScoutMemory,
    ...args
  ) {
    const operation = observe(post.apply(this, args));
    void operation.catch((error: unknown) => admissionFailures.push(error));
    callbackEntered.release();
    return operation;
  });
  const storeSettings = memory.setEnabled.bind(memory);
  vi.spyOn(memory, "setEnabled").mockImplementation(async (...args) => {
    settingsEntered.release();
    await settings.promise;
    await storeSettings(...args);
  });
  vi.spyOn(MemoryPipeline.prototype, "listPending").mockResolvedValue([]);
  const processor = vi
    .spyOn(MemoryPipeline.prototype, "runForSession")
    .mockImplementation(async () => {
      await background.promise;
    });
  const fetchImpl = vi.fn<typeof fetch>(async (url, request) => {
    expect(String(url)).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(request?.method).toBe("POST");
    modelEntered.release();
    await modelResponse.promise;
    return Response.json({
      model: "fixture",
      choices: [{ message: { role: "assistant", content: summary }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 },
    });
  });
  const modelClient = new ModelClient({
    configFile,
    authFile: join(root, "auth-missing.toml"),
    fetchImpl,
  });
  const fatal = vi.fn();
  const runtime = new ScoutRuntime({
    dataDir: root,
    bus: new PheromoneBus(new FakeClock()),
    ...(registry === undefined ? {} : { registry }),
    modelClient,
    memory,
    jobQueue: queue,
    compactionAudit: audit,
    hooks,
    onFatal: fatal,
    createSink: () => ({ emit: (event) => events.push(event) }),
  });
  const jobs = () => db.prepare("SELECT kind, job_key, status FROM jobs ORDER BY job_key").all();
  const sessions = join(root, "sessions");
  const start = async () => {
    const session = await runtime.sessions.start(workspace, "plan");
    session.history.push(
      { role: "user", content: evidenceName },
      { role: "assistant", content: "保留原回答" },
      { role: "user", content: "继续任务" },
    );
    return session;
  };
  const compact = (id: string) =>
    observe(runtime.sessions.compact(id, undefined, { manual: true }));
  const archived = async (id: string) => {
    const files = (await readdir(sessions)).filter((file) => file.startsWith(id + ".arc-"));
    expect(files).toHaveLength(1);
    const name = files[0];
    if (name === undefined) throw new Error("Expected an original archive file");
    const bytes = await readFile(join(sessions, name));
    expect(bytes.toString("utf8")).toContain(evidenceName);
    return { name, bytes };
  };
  const modelViews = async (id: string) => {
    const source = await LogicalHistorySource.open(join(sessions, `${id}.jsonl`));
    try {
      let views = 0;
      for await (const line of source.lines()) {
        const row = JSON.parse(line.raw) as { name?: string };
        if (row.name === "codant_model_view") views++;
      }
      return views;
    } finally {
      await source.close();
    }
  };
  let failingInsert: BusStorageError | undefined;
  const close = async () => {
    modelResponse.release();
    settings.release();
    background.release();
    await Promise.allSettled(owned);
    runtime.stop();
    try {
      await runtime.drain();
    } catch (error) {
      if (failingInsert === undefined) throw error;
      expect(onlyOriginalFailure(error, failingInsert)).toBe(true);
    }
    expect(runtime.hasActiveWork()).toBe(false);
    await modelClient.drain();
    expect(modelClient.hasActiveWork).toBe(false);
    audit.close();
    queue.close();
    db.close();
    expect(db.isOpen).toBe(false);
  };
  return {
    workspace,
    sessions,
    audit,
    jobs,
    start,
    compact,
    archived,
    modelViews,
    close,
    events,
    fatal,
    settings,
    settingsEntered,
    background,
    processor,
    callbackEntered,
    modelEntered,
    modelResponse,
    admissions,
    admissionFailures,
    fetchImpl,
    setEnabled: () => observe(runtime.setMemoryEnabled(true, false)),
    confirmPost: (id: string) => runtime.sessions.autoManageBeforeTurn(id, 128_000),
    assertTaskAdmission: () => runtime.assertTaskAdmission(),
    failQueueInsert: (error?: BusStorageError) => {
      failingInsert = error;
      if (error === undefined)
        db.exec(`CREATE TRIGGER reject_original_archive BEFORE INSERT ON jobs
          BEGIN SELECT RAISE(ABORT, 'Original archive SQL acceptance denied'); END;`);
      const prepare = db.prepare.bind(db);
      return vi.spyOn(db, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        if (error !== undefined && sql.startsWith("INSERT OR REPLACE INTO jobs ")) {
          vi.spyOn(statement, "run").mockImplementationOnce(() => {
            throw error;
          });
        }
        return statement;
      });
    },
  };
}

it("adopts compact once and waits for the original archive's queue acceptance, then returns before background work", async () => {
  await usingFixture(async (f) => {
    const session = await f.start();
    const compact = f.compact(session.id);
    await waitForEntry(f.modelEntered.promise, compact, "Compaction summary request");
    const setting = f.setEnabled();
    await waitForEntry(f.settingsEntered.promise, setting, "Memory settings");
    f.modelResponse.release();
    let returned = false;
    void compact.then(
      () => {
        returned = true;
      },
      () => undefined,
    );
    await waitForEntry(f.callbackEntered.promise, compact, "Compaction memory callback");
    const original = await f.archived(session.id);
    expect(f.audit.count(session.id)).toBe(1);
    expect(await f.modelViews(session.id)).toBe(1);
    expect(f.jobs()).toEqual([]);
    expect(f.processor).not.toHaveBeenCalled();
    expect(returned).toBe(false);
    f.settings.release();
    await setting;
    const result = await compact;
    const admitted = f.jobs();
    expect(result).toEqual({ compacted: true });
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toMatchObject({ kind: "memory-session-exit" });
    expect(["pending", "running"]).toContain(admitted[0]?.status);
    await vi.waitFor(() => expect(f.processor).toHaveBeenCalledOnce());
    expect(f.admissions).toHaveBeenCalledExactlyOnceWith(
      summary,
      f.workspace,
      join(f.sessions, original.name),
    );
    expect(f.fetchImpl).toHaveBeenCalledOnce();
    expect(f.fatal).not.toHaveBeenCalled();
    expect(f.processor).toHaveBeenCalledOnce();
    const [job] = f.jobs();
    expect(job).toMatchObject({ kind: "memory-session-exit", status: "running" });
    expect(f.jobs()).toHaveLength(1);
    const source = JSON.parse(String(admitted[0]?.job_key)) as object;
    expect(source).toMatchObject({ version: 1, name: original.name, workspaceRoot: f.workspace });
    expect(Object.keys(source).sort()).toEqual(["name", "requestId", "version", "workspaceRoot"]);
    expect(f.processor.mock.calls[0]?.[0]).toBe(join(f.sessions, original.name));
    f.background.release();
    await vi.waitFor(() => expect(f.jobs()[0]?.status).toBe("done"));
    expect((await f.archived(session.id)).bytes).toEqual(original.bytes);
  }, new AntRegistry());
});

it.each([false, true])(
  "preserves adoption and the original queue failure without replaying work (fatal=%s)",
  async (fatal) => {
    await usingFixture(async (f) => {
      const session = await f.start();
      const cause = new Error("Owned durable queue acceptance failure");
      const failure = fatal ? new BusStorageError(cause) : undefined;
      const sql = f.failQueueInsert(failure);
      f.modelResponse.release();
      const result = await f.compact(session.id);
      expect(result.compacted).toBe(true);
      expect(result.warning).toContain("压缩已采用，后置阶段未确认");
      expect(result.warning).toContain(
        failure === undefined ? "Original archive SQL acceptance denied" : String(failure),
      );
      const original = await f.archived(session.id);
      expect(f.audit.count(session.id)).toBe(1);
      expect(await f.modelViews(session.id)).toBe(1);
      expect(session.history[0]?.content).toMatch(/^\[上下文压缩\]/u);
      if (failure === undefined) {
        expect(await f.confirmPost(session.id)).toBe(result.warning);
        expect(f.fatal).not.toHaveBeenCalled();
      } else {
        expect(f.fatal).toHaveBeenCalledExactlyOnceWith(failure);
        expect(f.fatal.mock.calls[0]?.[0].cause).toBe(cause);
        expect(f.admissionFailures).toEqual([failure]);
        expect(f.assertTaskAdmission).toThrow(failure);
      }
      expect(f.audit.count(session.id)).toBe(1);
      expect(await f.modelViews(session.id)).toBe(1);
      expect((await f.archived(session.id)).bytes).toEqual(original.bytes);
      expect(
        sql.mock.calls.filter(([statement]) =>
          statement.startsWith("INSERT OR REPLACE INTO jobs "),
        ),
      ).toHaveLength(1);
      expect(f.events.filter((event) => event.type === "compact/failed")).toHaveLength(0);
      expect(f.processor).not.toHaveBeenCalled();
      expect(f.jobs()).toEqual([]);
      expect(f.admissions).toHaveBeenCalledOnce();
      expect(f.fetchImpl).toHaveBeenCalledOnce();
    });
  },
);
