import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type * as Files from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelClient } from "../src/model/client.js";
import { ConfigError } from "../src/model/types.js";
import {
  loadModelHistory,
  envelope,
  appendModelViewReference,
} from "../src/ant/history-manager.js";
import { snapshotHistory } from "../src/ant/history-snapshot.js";
import { ModelViewFiles, saveModelView } from "../src/ant/model-view.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import { encodeSessionModelRecord } from "../src/ant/session-model-history.js";
import { turnInterruptionRecord } from "../src/ant/turn-interruption-history.js";
import {
  createTurnInterruption,
  readTurnInterruption,
  TURN_INTERRUPTION_NOTICE,
} from "../src/context/turn-interruption.js";

const io = vi.hoisted(() => ({
  roots: [] as string[],
  failures: [] as unknown[],
  handles: [] as { file: FileHandle; closed: boolean; original?: Promise<void> }[],
  deny: vi.fn((): never => {
    const error = new Error("External session-model history IO forbidden");
    io.failures.push(error);
    throw error;
  }),
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Files>();
  return {
    ...fs,
    open: (...args: Parameters<typeof fs.open>) => {
      if (
        typeof args[0] !== "string" ||
        !io.roots.some((root) => {
          const part = relative(root, resolve(String(args[0])));
          return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
        })
      )
        return io.deny();
      return fs.open(...args).then((file) => {
        const state: { file: FileHandle; closed: boolean; original?: Promise<void> } = {
          file,
          closed: false,
        };
        const close = file.close.bind(file);
        vi.spyOn(file, "close").mockImplementation(() => {
          const original = close();
          state.original ??= original;
          void original.then(
            () => {
              state.closed = true;
            },
            (error: unknown) => io.failures.push(error),
          );
          return original;
        });
        io.handles.push(state);
        return file;
      });
    },
  };
});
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
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: io.deny }));
const jobs: {
  original: Promise<unknown>;
  settled: boolean;
  reason?: unknown;
  rejected: boolean;
}[] = [];
const expected = new Map<Promise<unknown>, unknown>();
const owners: { client: ModelClient; views: ModelViewFiles; writers: SessionHistoryWriter[] }[] =
  [];
let retained: AggregateError | undefined;
function own<T>(original: Promise<T>): Promise<T> {
  const record = { original, settled: false, rejected: false, reason: undefined as unknown };
  jobs.push(record);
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
async function fixture() {
  const root = await own(
    mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "session-model-history-")),
  );
  io.roots.push(root);
  for (const key of ["TEMP", "TMP", "CODANT_DATA_DIR"]) vi.stubEnv(key, root);
  const dir = join(root, "sessions");
  await own(mkdir(dir));
  const configFile = join(root, "config.toml");
  await own(
    writeFile(
      configFile,
      '[providers.fixture]\ntype="openai-chat-completions"\nbase_url="https://fixture.invalid/v1"\nauth="none"\n[models.a]\nprovider="fixture"\nmodel="model-a"\n',
      { flag: "wx" },
    ),
  );
  const client = new ModelClient({
    configFile,
    authFile: join(root, "auth.toml"),
    fetchImpl: io.deny,
  });
  const views = new ModelViewFiles(),
    writers: SessionHistoryWriter[] = [];
  owners.push({ client, views, writers });
  const target = await own(client.readTarget("a"));
  const id = "chat-selection";
  const request = {
    role: "system",
    name: "codant_session_model",
    version: 1,
    sessionId: id,
    selectionId: "selection-a",
    previousSelectionId: null,
    phase: "requested",
    choice: { kind: "alias", alias: "a", sourceIdentity: target },
    ts: 1,
  } as const;
  const writer = (session = id): SessionHistoryWriter => {
    const result = new SessionHistoryWriter(dir, session);
    writers.push(result);
    return result;
  };
  return { root, dir, id, request, views, writer };
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(process, "kill").mockImplementation(io.deny);
  vi.spyOn(process, "exit").mockImplementation(io.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures = [...io.failures];
  for (const job of jobs)
    if (
      !job.settled ||
      (job.rejected && (!expected.has(job.original) || expected.get(job.original) !== job.reason))
    )
      failures.push(job.reason ?? new Error("Original history work pending"));
  if (!failures.length) {
    for (const owner of owners) {
      for (const writer of owner.writers) {
        try {
          await own(writer.drain());
        } catch (cause) {
          failures.push(cause);
        }
      }
      try {
        failures.push(...(await own(owner.views.drain())));
        await own(owner.client.drain());
      } catch (cause) {
        failures.push(cause);
      }
      if (
        owner.views.hasUnconfirmedClose ||
        owner.client.hasActiveWork ||
        owner.writers.some((writer) => writer.hasUnconfirmedWork)
      )
        failures.push(new Error("Original history owner still active"));
    }
    for (const state of io.handles)
      if (!state.closed || state.file.fd !== -1)
        failures.push(new Error("Original history first-close unconfirmed", { cause: state }));
  }
  if (failures.length) {
    retained = new AggregateError(failures, "Original session-model history graph retained", {
      cause: { jobs, owners, handles: io.handles, roots: io.roots },
    });
    throw retained;
  }
  jobs.length = 0;
  owners.length = 0;
  expected.clear();
  io.handles.length = 0;
  io.roots.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("S1b actual session model history recovery", () => {
  it.each(["view", "original"] as const)(
    "rejects duplicate %s interruption identities without rewriting history",
    async (duplicate) => {
      const f = await fixture(),
        writer = f.writer();
      const marker = envelope(
        createTurnInterruption({
          sessionId: f.id,
          taskId: "task-fixture",
          generation: 1,
          agentId: "worker-fixture",
          caste: "worker",
        }),
        "system",
      );
      const raw = `${JSON.stringify(turnInterruptionRecord(marker.message, f.id, marker))}\n`;
      await own(writer.append(duplicate === "original" ? raw + raw : raw));
      await own(writer.recover());
      const arc = await own(snapshotHistory(f.dir, f.id, f.views));
      const reference = await own(
        saveModelView(
          f.dir,
          f.id,
          arc,
          [marker.message],
          [marker, ...(duplicate === "view" ? [marker] : [])],
          f.views,
        ),
      );
      await own(appendModelViewReference(f.dir, f.id, reference, writer));
      const original = await own(readFile(join(f.dir, `${f.id}.jsonl`)));
      const recovery = own(loadModelHistory(f.dir, f.id, f.views, writer));
      const cause = await recovery.then(
        () => undefined,
        (error: unknown) => error,
      );
      expected.set(recovery, cause);
      expect(cause).toBeInstanceOf(ConfigError);
      expect(String(cause)).toContain("中断事实");
      expect(await own(readFile(join(f.dir, `${f.id}.jsonl`)))).toEqual(original);
    },
  );

  it("preserves a legacy tool result whose name matches the interruption record", async () => {
    const f = await fixture(),
      writer = f.writer();
    await own(
      writer.append(
        '{"role":"tool","name":"codant_turn_interrupted","toolCallId":"call-1","content":"old result"}\n' +
          '{"role":"tool","name":"codant_turn_interrupted","content":"partial\n',
      ),
    );
    const recovered = await own(loadModelHistory(f.dir, f.id, f.views, writer));
    expect(recovered.items).toHaveLength(1);
    const first = recovered.items[0];
    if (first === undefined) throw new Error("Legacy tool result missing");
    expect(first.message).toEqual({
      role: "tool",
      name: "codant_turn_interrupted",
      toolCallId: "call-1",
      content: "old result",
    });
  });

  it("keeps a malformed named interruption record instead of silently restoring without it", async () => {
    const f = await fixture(),
      writer = f.writer();
    await own(
      writer.append('{"role":"system","name":"codant_turn_interrupted","recordId":"invalid"}\n'),
    );
    const recovery = own(loadModelHistory(f.dir, f.id, f.views, writer));
    const cause = await recovery.then(
      () => undefined,
      (error: unknown) => error,
    );
    expected.set(recovery, cause);
    expect(cause).toBeInstanceOf(ConfigError);
    expect(String(cause)).toContain("中断事实");
  });

  it("recovers a view interruption only from its original pre-adoption fact", async () => {
    const f = await fixture(),
      writer = f.writer();
    const fact = {
      sessionId: f.id,
      taskId: "task-fixture",
      generation: 1,
      agentId: "worker-fixture",
      caste: "worker" as const,
    };
    const marker = envelope(createTurnInterruption(fact), "system");
    const lookalike = envelope({ role: "system", content: TURN_INTERRUPTION_NOTICE }, "system");
    const laterFact = { ...fact, taskId: "later-task" };
    const later = envelope(createTurnInterruption(laterFact), "system");
    await own(
      writer.append(`${JSON.stringify(turnInterruptionRecord(marker.message, f.id, marker))}\n`),
    );
    await own(writer.recover());
    const arc = await own(snapshotHistory(f.dir, f.id, f.views));
    const reference = await own(
      saveModelView(
        f.dir,
        f.id,
        arc,
        [marker.message],
        [marker, lookalike, later, envelope({ role: "user", content: "continue" }, "user")],
        f.views,
      ),
    );
    await own(appendModelViewReference(f.dir, f.id, reference, writer));
    await own(
      writer.append(`${JSON.stringify(turnInterruptionRecord(later.message, f.id, later))}\n`),
    );
    const recovered = await own(loadModelHistory(f.dir, f.id, f.views, writer));
    expect(recovered.persistentView).toBe(true);
    expect(recovered.items.map((item) => item.id)).toEqual([
      marker.id,
      lookalike.id,
      later.id,
      expect.any(String),
      later.id,
    ]);
    const [original, unconfirmed, premature, , appended] = recovered.items;
    if (
      original === undefined ||
      unconfirmed === undefined ||
      premature === undefined ||
      appended === undefined
    )
      throw new Error("Recovered view entries missing");
    expect(readTurnInterruption(original.message)).toEqual(fact);
    expect(readTurnInterruption(unconfirmed.message)).toBeUndefined();
    expect(readTurnInterruption(premature.message)).toBeUndefined();
    expect(readTurnInterruption(appended.message)).toEqual(laterFact);
  });

  it("recovers controls across the actual adopted model view without changing raw history or replaying pending work", async () => {
    const f = await fixture(),
      writer = f.writer();
    const applied = { ...f.request, phase: "applied", ts: 2 } as const;
    const rejected = {
      ...f.request,
      selectionId: "selection-b",
      previousSelectionId: "selection-a",
      ts: 3,
    } as const;
    const old =
      '{"role":"user","content":"old question"}\n' +
      encodeSessionModelRecord(f.request) +
      encodeSessionModelRecord(applied) +
      encodeSessionModelRecord(rejected) +
      encodeSessionModelRecord({ ...rejected, phase: "failed", failureCode: "changed", ts: 4 });
    await own(writer.append(old));
    await own(writer.recover());
    const arc = await own(snapshotHistory(f.dir, f.id, f.views));
    const arcBytes = await own(readFile(arc));
    const reference = await own(
      saveModelView(
        f.dir,
        f.id,
        arc,
        [{ role: "user", content: "old question" }],
        [envelope({ role: "user", content: "kept summary" }, "compaction-summary")],
        f.views,
      ),
    );
    await own(appendModelViewReference(f.dir, f.id, reference, writer));
    await own(writer.append('{"role":"user","content":"new tail"}\n'));
    const recovered = await own(loadModelHistory(f.dir, f.id, f.views, writer));
    expect(recovered.persistentView).toBe(true);
    expect(recovered.items.map((item) => item.message.content)).toEqual([
      "kept summary",
      "new tail",
    ]);
    expect(recovered.modelSelection?.current?.selectionId).toBe("selection-a");
    expect(recovered.modelSelection?.failure?.selectionId).toBe("selection-b");
    expect(recovered.modelSelection?.requests.size).toBe(2);
    expect(recovered.modelSelection?.requests.get("selection-a")).toEqual({
      request: f.request,
      terminal: applied,
    });
    expect(recovered.modelSelection?.requests.get("selection-a")?.terminal).toBe(
      recovered.modelSelection?.current,
    );
    expect(recovered.modelSelection?.requests.get("selection-b")).toEqual({
      request: rejected,
      terminal: { ...rejected, phase: "failed", failureCode: "changed", ts: 4 },
    });
    expect(recovered.modelSelection?.requests.get("selection-b")?.terminal).toBe(
      recovered.modelSelection?.failure,
    );
    const pending = { ...rejected, selectionId: "selection-c", ts: 5 } as const;
    await own(writer.append(encodeSessionModelRecord(pending)));
    const resumed = await own(loadModelHistory(f.dir, f.id, f.views, writer));
    expect(resumed.modelSelection?.pending).toEqual({ status: "unconfirmed", record: pending });
    expect(resumed.modelSelection?.current?.selectionId).toBe("selection-a");
    expect(resumed.modelSelection?.requests.size).toBe(3);
    expect(resumed.modelSelection?.requests.get("selection-a")?.request).toEqual(f.request);
    expect(resumed.modelSelection?.requests.get("selection-c")).toEqual({
      request: pending,
      terminal: "pending",
    });
    expect(resumed.modelSelection?.requests.get("selection-c")?.request).toBe(
      resumed.modelSelection?.pending?.record,
    );
    expect(recovered.modelSelection?.requests.size).toBe(2);
    expect(resumed.items.map((item) => item.message.content)).toEqual(["kept summary", "new tail"]);
    const bytes = await own(readFile(join(f.dir, f.id + ".jsonl")));
    expect(bytes.subarray(0, Buffer.byteLength(old)).toString()).toBe(old);
    expect(await own(readFile(arc))).toEqual(arcBytes);
    expect(JSON.stringify(resumed.modelSelection)).not.toContain("apiKey");
    expect(io.deny).not.toHaveBeenCalled();
  });

  it("keeps legacy history compatible and stores inherit without a fabricated default target", async () => {
    const f = await fixture(),
      writer = f.writer();
    await own(writer.append('{"role":"user","content":"legacy"}\n{"ordinary broken line":\n'));
    const before = await own(loadModelHistory(f.dir, f.id, f.views, writer));
    expect(before.items.map((item) => item.message.content)).toEqual(["legacy"]);
    expect(Object.hasOwn(before, "modelSelection")).toBe(false);
    const inherit = { ...f.request, choice: { kind: "inherit" } } as const;
    await own(
      writer.append(
        encodeSessionModelRecord(inherit) +
          encodeSessionModelRecord({ ...inherit, phase: "applied", ts: 2 }),
      ),
    );
    const after = await own(loadModelHistory(f.dir, f.id, f.views, writer));
    expect(after.items.map((item) => item.message.content)).toEqual(["legacy"]);
    expect(after.modelSelection?.current?.choice).toEqual({ kind: "inherit" });
    const configSource = sep === "\\" ? "/foreign/config.toml" : "Z:\\foreign\\config.toml";
    const foreign = {
      ...f.request,
      selectionId: "foreign-source-selection",
      previousSelectionId: inherit.selectionId,
      choice: {
        ...f.request.choice,
        sourceIdentity: { ...f.request.choice.sourceIdentity, configSource },
      },
      ts: 3,
    } as const;
    await own(
      writer.append(
        encodeSessionModelRecord(foreign) +
          encodeSessionModelRecord({ ...foreign, phase: "applied", ts: 4 }),
      ),
    );
    const portable = await own(loadModelHistory(f.dir, f.id, f.views, writer));
    expect(portable.items.map((item) => item.message.content)).toEqual(["legacy"]);
    expect(portable.modelSelection?.current?.choice).toEqual(foreign.choice);
    expect(portable.modelSelection?.requests.get(inherit.selectionId)?.request).toEqual(inherit);
    expect(portable.modelSelection?.requests.get(foreign.selectionId)?.request).toEqual(foreign);
    expect(io.deny).not.toHaveBeenCalled();
  });

  it("refuses reserved corruption, wrong sources, secret fields and invalid control order through the real reader", async () => {
    const f = await fixture();
    for (let index = 0; index < 10; index++) {
      const id = f.id + "-bad-" + index,
        writer = f.writer(id);
      const req = { ...f.request, sessionId: id };
      const applied = { ...req, phase: "applied", ts: 2 };
      const cases = [
        '{"role":"system","name":"codant_session_model",',
        JSON.stringify({ ...req, sessionId: "foreign-session" }),
        JSON.stringify({ ...req, role: "assistant" }),
        JSON.stringify({
          ...req,
          choice: {
            ...req.choice,
            sourceIdentity: { ...req.choice.sourceIdentity, apiKey: "RAM-secret-must-not-leak" },
          },
        }),
        JSON.stringify({ ...req, choice: { ...req.choice, alias: "wrong-alias" } }),
        JSON.stringify(applied),
        JSON.stringify(req) + "\n" + JSON.stringify({ ...applied, choice: { kind: "inherit" } }),
        JSON.stringify(req) + "\n" + JSON.stringify({ ...req, selectionId: "second-pending" }),
        JSON.stringify({ ...req, previousSelectionId: "foreign-current" }),
        JSON.stringify(req) +
          "\n" +
          JSON.stringify(applied) +
          "\n" +
          JSON.stringify({ ...req, previousSelectionId: req.selectionId }),
      ];
      await own(writer.append('{"role":"user","content":"retained"}\n' + cases[index] + "\n"));
      const original = own(loadModelHistory(f.dir, id, f.views, writer));
      let reason: unknown;
      let recovered: Awaited<ReturnType<typeof loadModelHistory>> | undefined;
      try {
        recovered = await original;
      } catch (cause) {
        reason = cause;
      }
      expect(recovered).toBeUndefined();
      expect(reason).toBeInstanceOf(ConfigError);
      if (!(reason instanceof ConfigError)) throw new Error("Original selection failure missing");
      expect(reason.message).toBe(
        "原会话模型选择记录损坏、顺序或来源不符；原历史保留，未恢复选择。",
      );
      expect(reason.stack).not.toContain("RAM-secret-must-not-leak");
      expect(io.handles.every((state) => state.closed && state.file.fd === -1)).toBe(true);
      expected.set(original, reason);
    }
    expect(io.deny).not.toHaveBeenCalled();
  });
});
