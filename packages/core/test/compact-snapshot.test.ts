import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type * as Files from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";

import { snapshotSession } from "../src/ant/compact-session.js";
import type * as CompactModule from "../src/ant/compact-enhanced.js";
import { HistorySource, readHistoryExact } from "../src/ant/history-source.js";
import { envelope } from "../src/ant/history-manager.js";
import { ModelViewFiles } from "../src/ant/model-view.js";
import { SessionCompaction } from "../src/ant/session-compaction.js";
import { SessionHistoryWriter } from "../src/ant/session-history-writer.js";
import type { SessionEntry, SessionManagerDeps } from "../src/ant/session-types.js";
import type { SessionEvent } from "../src/ant/events.js";
import { HookEngine } from "../src/hooks.js";
import { ConfigError } from "../src/model/types.js";
import type { BoundModel, NeutralMessage } from "../src/model/types.js";
import { modelViewReferenceSchema } from "../src/context/model-view-schema.js";
import { CompactionAudit, runMigrations, TRACE_MAX_CHARS } from "../src/memory/jobs.js";

type Execute = typeof CompactModule.executeCompact;
interface Fixture {
  root: string;
  dir: string;
  id: string;
  raw: Buffer;
  views: ModelViewFiles;
  seeds: Map<string, Buffer>;
  attempts: string[];
  readCount: number;
  extraNames: string[];
  readFault?: Error;
  writeFault?: Error;
  beforeCreate?: (name: string) => Promise<void>;
  lastCollision?: unknown;
  execute?: Execute;
  executed: number;
  writers: SessionHistoryWriter[];
  sources: HistorySource[];
  controller?: SessionCompaction;
  adopted?: true;
}
const io = vi.hoisted(() => ({
  current: undefined as Fixture | undefined,
  roots: [] as string[],
  handles: [] as { native: FileHandle; closed: boolean; closes: Promise<void>[] }[],
  denied: [] as unknown[],
  closeFailures: [] as unknown[],
  deny(): never {
    const cause = new Error("Compact snapshot fixture external IO forbidden");
    io.denied.push(cause);
    throw cause;
  },
  block(source: Record<string, unknown>): Record<string, unknown> {
    const value = Object.fromEntries(
      Object.entries(source).map(([key, item]) => [
        key,
        typeof item === "function" ? io.deny : item,
      ]),
    );
    if ("promises" in source) value.promises = io.block(source.promises as Record<string, unknown>);
    if ("realpath" in value) Object.assign(value.realpath as object, { native: io.deny });
    return { ...value, default: value };
  },
}));
vi.mock("node:fs", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Files>();
  const path = await import("node:path");
  const inside = (root: string, value: string) => {
    const part = path.relative(root, path.resolve(value));
    return !path.isAbsolute(part) && part !== ".." && !part.startsWith(".." + path.sep);
  };
  async function guard(value: unknown): Promise<string> {
    if (typeof value !== "string") return io.deny();
    const root = io.roots.find((item) => inside(item, value));
    if (!root) return io.deny();
    let current = path.resolve(value);
    for (;;) {
      try {
        const info = await fs.lstat(current);
        if (info.isSymbolicLink() || !inside(root, await fs.realpath(current))) return io.deny();
        return value;
      } catch (cause) {
        if (!(cause instanceof Error) || Reflect.get(cause, "code") !== "ENOENT") throw cause;
        if (current === root) throw cause;
        current = path.dirname(current);
      }
    }
  }
  const result = io.block(fs);
  for (const name of [
    "mkdir",
    "readFile",
    "writeFile",
    "lstat",
    "stat",
    "realpath",
    "access",
  ] as const)
    result[name] = async (...args: unknown[]) => {
      await guard(args[0]);
      return Reflect.apply(fs[name], fs, args);
    };
  result.mkdtemp = async (prefix: string) => {
    const os = await import("node:os");
    const base = process.env.CODANT_ACCEPTANCE_FIXTURE ?? os.tmpdir();
    assert.equal(prefix, path.join(base, "codant-compact-snapshot-"));
    const canonical = await fs.realpath(base);
    const root = await fs.realpath(await fs.mkdtemp(prefix));
    assert.equal(path.dirname(root), canonical);
    io.roots.push(root);
    return root;
  };
  result.readdir = async (...args: unknown[]) => {
    await guard(args[0]);
    const f = io.current;
    if (f && args[0] === f.dir) {
      f.readCount++;
      if (f.readFault) throw f.readFault;
      const names = await fs.readdir(f.dir);
      return [...names, ...f.extraNames];
    }
    return Reflect.apply(fs.readdir, fs, args);
  };
  result.open = async (...args: Parameters<typeof fs.open>) => {
    const name = await guard(args[0]);
    const f = io.current;
    const snapshot =
      !!f &&
      args[1] === "wx" &&
      path.dirname(name) === f.dir &&
      path.basename(name).startsWith(f.id + ".arc-");
    if (snapshot && f) {
      f.attempts.push(path.basename(name));
      await f.beforeCreate?.(path.basename(name));
    }
    let native: FileHandle;
    try {
      native = await fs.open(...args);
    } catch (cause) {
      if (snapshot && f) f.lastCollision = cause;
      throw cause;
    }
    const state = { native, closed: false, closes: [] as Promise<void>[] };
    io.handles.push(state);
    const close = native.close.bind(native);
    const mutations = new Set(["write", "writev", "writeFile", "appendFile", "sync", "datasync"]);
    return new Proxy(native, {
      get(target, key) {
        if (key === "then") return undefined;
        if (key === "close")
          return () => {
            const original = close();
            state.closes.push(original);
            void original.then(
              () => {
                state.closed = true;
              },
              (cause: unknown) => {
                io.closeFailures.push(cause);
              },
            );
            return original;
          };
        if (["truncate", "chmod", "chown", "utimes"].includes(String(key))) return io.deny;
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (mutations.has(String(key)))
          return async (...values: unknown[]) => {
            await guard(name);
            if (snapshot && key === "writeFile" && f?.writeFault) throw f.writeFault;
            return Reflect.apply(value, target, values);
          };
        return value.bind(target);
      },
    });
  };
  return result;
});
vi.mock("node:child_process", async (original) =>
  io.block(await original<Record<string, unknown>>()),
);
vi.mock("node:net", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("node:http", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("node:https", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: io.deny }));
vi.mock("../src/ant/compact-enhanced.js", async (original) => ({
  ...(await original<typeof CompactModule>()),
  executeCompact: (...args: Parameters<Execute>) => {
    const f = io.current;
    if (!f?.execute) return io.deny();
    f.executed++;
    return f.execute(...args);
  },
}));

const original = Buffer.from('\uFEFF{"role":"user","content":"keep 原文🙂"}\r\n');
async function fixture(run: (f: Fixture) => Promise<void>, raw = original): Promise<void> {
  assert.equal(io.current, undefined);
  const root = await mkdtemp(
    join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "codant-compact-snapshot-"),
  );
  const f: Fixture = {
    root,
    dir: join(root, "sessions"),
    id: "session.[1]",
    raw,
    views: new ModelViewFiles(),
    seeds: new Map(),
    attempts: [],
    readCount: 0,
    extraNames: [],
    executed: 0,
    writers: [],
    sources: [],
  };
  io.current = f;
  vi.stubGlobal("fetch", io.deny);
  let failure: { cause: unknown } | undefined;
  try {
    await mkdir(f.dir);
    await writeFile(join(f.dir, f.id + ".jsonl"), raw, { flag: "wx" });
    await run(f);
  } catch (cause) {
    failure = { cause };
    throw cause;
  } finally {
    delete f.readFault;
    delete f.writeFault;
    delete f.beforeCreate;
    try {
      for (const source of f.sources) await source.close();
      for (const writer of f.writers) {
        await writer.drain();
        assert.equal(writer.hasUnconfirmedWork, false);
      }
      assert.deepEqual(await f.views.drain(), []);
      assert.equal(f.views.hasUnconfirmedClose, false);
      if (f.controller) assert.deepEqual(await f.controller.drain(), []);
      for (const state of io.handles) {
        await Promise.all(state.closes);
        assert.ok(state.closed && state.native.fd === -1, "Original native FD must be closed");
      }
      await unchanged(f);
      assert.deepEqual(io.denied, []);
      assert.deepEqual(io.closeFailures, []);
    } catch (cleanup) {
      if (failure)
        throw new AggregateError([failure.cause, cleanup], "Snapshot fixture release failed", {
          cause: failure.cause,
        });
      throw cleanup;
    } finally {
      vi.unstubAllGlobals();
      io.current = undefined;
    }
  }
}
async function seed(f: Fixture, names: string[]): Promise<void> {
  for (const name of names) {
    const bytes = Buffer.from(`retained ${name}\r\n`);
    await writeFile(join(f.dir, name), bytes, { flag: "wx" });
    f.seeds.set(name, bytes);
  }
}
async function unchanged(f: Fixture): Promise<void> {
  const raw = await readFile(join(f.dir, f.id + ".jsonl"));
  assert.deepEqual(f.adopted ? raw.subarray(0, f.raw.length) : raw, f.raw);
  for (const [name, bytes] of f.seeds) assert.deepEqual(await readFile(join(f.dir, name)), bytes);
}
async function bytes(f: Fixture, name: string): Promise<Buffer> {
  const source = await HistorySource.open(join(f.dir, name), f.views);
  f.sources.push(source);
  try {
    return await readHistoryExact(source, 0, Number((await source.stat({ bigint: true })).size));
  } finally {
    await source.close();
  }
}
async function failed(f: Fixture, action: Promise<unknown>, cause: unknown): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.equal(error.cause, cause);
    assert.equal(Reflect.get(error, "modelViewFiles"), f.views);
    return true;
  });
  await unchanged(f);
}

it("retains special-basename bytes and uses the numeric maximum with a complete sealed snapshot", async () => {
  await fixture(async (f) => {
    await seed(
      f,
      [1, 3]
        .map((n) => `${f.id}.arc-${n}.jsonl`)
        .concat([
          `${f.id}-other.arc-999.jsonl`,
          `${f.id}.arc-999.jsonl.backup`,
          `${f.id}.arc--999.jsonl`,
          `${f.id}.arc-nine.jsonl`,
        ]),
    );
    const result = await snapshotSession(f.dir, f.id, f.views);
    assert.equal(result, join(f.dir, `${f.id}.arc-4.jsonl`));
    assert.deepEqual(f.attempts, [`${f.id}.arc-4.jsonl`]);
    assert.deepEqual(await bytes(f, basename(result)), original);
    assert.deepEqual(await readFile(join(f.dir, f.id + ".jsonl")), original);
  });
});

it("protects competing snapshots and bounds exclusive collisions to three total attempts", async () => {
  for (const persistent of [false, true])
    await fixture(async (f) => {
      await seed(f, [`${f.id}.arc-1.jsonl`]);
      f.beforeCreate = async (name) => {
        if (persistent || f.attempts.length === 1) {
          const competitor = Buffer.from("other writer's existing snapshot\r\n");
          await writeFile(join(f.dir, name), competitor, { flag: "wx" });
          f.seeds.set(name, competitor);
        }
      };
      if (persistent) {
        await assert.rejects(snapshotSession(f.dir, f.id, f.views), (error: unknown) => {
          assert.ok(error instanceof ConfigError);
          assert.equal(error.cause, f.lastCollision);
          assert.equal(Reflect.get(error.cause as object, "code"), "EEXIST");
          return true;
        });
        assert.deepEqual(
          f.attempts,
          [2, 3, 4].map((n) => `${f.id}.arc-${n}.jsonl`),
        );
      } else {
        const result = await snapshotSession(f.dir, f.id, f.views);
        assert.deepEqual(
          f.attempts,
          [2, 3].map((n) => `${f.id}.arc-${n}.jsonl`),
        );
        assert.deepEqual(await bytes(f, basename(result)), original);
      }
      assert.equal(f.readCount, 1, "Current implementation captures the maximum once");
    });
});

it("accepts the maximum safe sequence and rejects overflow before creating output", async () => {
  await fixture(async (f) => {
    await seed(f, [`${f.id}.arc-${Number.MAX_SAFE_INTEGER - 1}.jsonl`]);
    await snapshotSession(f.dir, f.id, f.views);
    assert.deepEqual(f.attempts, [`${f.id}.arc-${Number.MAX_SAFE_INTEGER}.jsonl`]);
    assert.deepEqual(await bytes(f, f.attempts[0] ?? ""), original);
  });
  for (const value of [String(Number.MAX_SAFE_INTEGER), "9007199254740992", "9".repeat(310)])
    await fixture(async (f) => {
      const name = `${f.id}.arc-${value}.jsonl`;
      if (value.length === 310)
        f.extraNames.push(name); // Impossible NTFS filename: listing port only.
      else await seed(f, [name]);
      await assert.rejects(snapshotSession(f.dir, f.id, f.views), (error: unknown) => {
        assert.ok(error instanceof ConfigError && error.cause instanceof ConfigError);
        assert.match(error.cause.message, /安全范围/);
        return true;
      });
      assert.deepEqual(f.attempts, []);
    });
});

it("preserves original causes and bytes for directory and output-write failures", async () => {
  for (const stage of ["readdir", "write"])
    await fixture(async (f) => {
      await seed(f, [`${f.id}.arc-1.jsonl`]);
      const cause = Object.assign(new Error(`controlled ${stage}`), {
        code: stage === "readdir" ? "EACCES" : "EIO",
      });
      if (stage === "readdir") f.readFault = cause;
      else f.writeFault = cause;
      await failed(f, snapshotSession(f.dir, f.id, f.views), cause);
      assert.equal(f.readCount, 1);
      assert.equal(f.attempts.length, stage === "write" ? 1 : 0);
      if (stage === "write") {
        delete f.writeFault;
        await assert.rejects(
          HistorySource.open(join(f.dir, f.attempts[0] ?? ""), f.views),
          /未封口/,
        );
      }
    });
});

it("gates the actual controller on empty/failed snapshots and adopts only after a sealed source", async () => {
  const history: NeutralMessage[] = [
    { role: "user", content: "retain this turn" },
    { role: "assistant", content: "original answer" },
  ];
  const raw = Buffer.from(history.map((m) => JSON.stringify(m) + "\n").join(""));
  await fixture(async (f) => {
    const events: SessionEvent[] = [],
      downstream: string[] = [];
    const writer = new SessionHistoryWriter(f.dir, f.id);
    f.writers.push(writer);
    await writer.recover();
    const entry = {
      session: {
        id: f.id,
        workspaceRoot: f.root,
        historyDirectory: f.dir,
        history,
        lastUsage: { inputTokens: 8000, outputTokens: 1000, contextWindow: 128000 },
        lastUsageMessageCount: 2,
      },
      scout: { readFileState: { recent: () => [] } },
      historyWriter: writer,
      persistedMessages: 2,
      persistedContext: true,
      retainedContext: {},
      confirmedCompactCount: 0,
    } as unknown as SessionEntry;
    const audit: unknown[] = [],
      onCompacted: unknown[][] = [];
    const controller = (f.controller = new SessionCompaction(
      {
        modelClient: { bind: io.deny, adapterFor: io.deny },
        createSink: () => ({ emit: (event: SessionEvent) => events.push(event) }),
        compactionHooks: [
          {
            onPreCompact: io.deny,
            onPostCompact: async () => {
              downstream.push("post");
            },
          },
        ],
        onCompacted: async (...args: unknown[]) => {
          onCompacted.push(args);
          downstream.push("onCompacted");
        },
        compactionAudit: {
          count: io.deny,
          adopt: (ref: unknown) => {
            audit.push(ref);
            downstream.push("adopt");
          },
        },
      } as unknown as SessionManagerDeps,
      (id) => {
        assert.equal(id, f.id);
        return entry;
      },
      new AbortController().signal,
      () => undefined,
      f.views,
      new HookEngine(undefined, { log: io.deny }),
    ));
    const bound = { contextWindow: 128000 } as BoundModel;
    const compact = () => controller.compact(f.id, undefined, { boundModel: bound });
    const handlesBeforeEmpty = io.handles.length;
    entry.session.history = [];
    for (let i = 0; i < 4; i++)
      assert.deepEqual(await compact(), { compacted: false, warning: "尚无可压缩的历史" });
    assert.deepEqual([events, downstream, f.attempts], [[], [], []]);
    assert.equal(f.readCount, 0);
    assert.equal(io.handles.length, handlesBeforeEmpty);
    entry.session.history = history;
    await seed(f, [`${f.id}.arc-1.jsonl`]);
    for (const [index, stage] of ["readdir", "write"].entries()) {
      const cause = Object.assign(new Error(stage), {
        code: stage === "readdir" ? "EACCES" : "EIO",
      });
      if (stage === "readdir") f.readFault = cause;
      else f.writeFault = cause;
      const before = JSON.stringify(entry.session);
      await failed(f, compact(), cause);
      assert.equal(JSON.stringify(entry.session), before);
      assert.equal(entry.session.history, history);
      assert.equal(entry.persistedMessages, 2);
      assert.equal(entry.historyWriter, writer);
      assert.equal(entry.pendingCompaction, undefined);
      assert.equal(f.executed, 0);
      assert.deepEqual(downstream, []);
      assert.deepEqual(
        events.map((e) => e.type),
        ["compact/started", "compact/failed"],
      );
      assert.equal(Reflect.get(events[1] as object, "consecutiveFailures"), index + 1);
      assert.equal(
        Reflect.get(events[1] as object, "error"),
        "完整原始快照未确认，已创建文件保留且未采用",
      );
      events.length = 0;
      delete f.readFault;
      delete f.writeFault;
    }
    const tail: NeutralMessage = { role: "user", content: "latest turn" };
    f.execute = async (deps, request) => {
      assert.equal(deps.strategy.name, "local-llm");
      assert.equal(request.sessionId, f.id);
      assert.deepEqual(
        request.history.map((item) => item.message),
        history,
      );
      assert.deepEqual(await bytes(f, `${f.id}.arc-3.jsonl`), raw);
      assert.deepEqual(downstream, []);
      return {
        summary: "controlled summary",
        newHistory: [
          envelope({ role: "user", content: "controlled summary" }, "compaction-summary"),
          envelope(tail, "user"),
        ],
        originalTokens: 9000,
        compactedTokens: 20,
        summaryTokens: 10,
        protectedUserTokens: 0,
      };
    };
    assert.deepEqual(await compact(), { compacted: true });
    f.adopted = true;
    assert.equal(f.executed, 1);
    assert.deepEqual(f.attempts, [`${f.id}.arc-2.jsonl`, `${f.id}.arc-3.jsonl`]);
    assert.deepEqual(
      events.map((e) => e.type),
      ["compact/started", "compact/completed"],
    );
    assert.deepEqual(downstream, ["adopt", "post", "onCompacted"]);
    assert.deepEqual(entry.session.history, [
      { role: "user", content: "controlled summary" },
      tail,
    ]);
    assert.equal(entry.session.lastUsage, undefined);
    assert.equal(entry.session.lastUsageMessageCount, 0);
    assert.equal(entry.persistedMessages, 2);
    assert.equal(entry.pendingCompaction, undefined);
    const stored = await readFile(join(f.dir, f.id + ".jsonl"));
    assert.deepEqual(stored.subarray(0, raw.length), raw);
    const rows = stored
      .subarray(raw.length)
      .toString()
      .trim()
      .split(/\r?\n/)
      .map((x) => JSON.parse(x) as Record<string, unknown>);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.name, "codant_model_view");
    const { ts: timestamp, role, name, ...payload } = rows[0] ?? {};
    assert.equal(typeof timestamp, "number");
    assert.equal(role, "system");
    assert.equal(name, "codant_model_view");
    const ref = modelViewReferenceSchema.parse(payload);
    assert.equal(ref.version, 2);
    if (ref.version !== 2) throw new Error("Actual V2 adoption missing");
    assert.deepEqual(audit, [ref]);
    assert.equal(ref.adoption.checkpoint.originalMessages, 2);
    assert.equal(ref.adoption.checkpoint.compactedMessages, 2);
    assert.equal(ref.adoption.sourceSnapshot, `${f.id}.arc-3.jsonl`);
    assert.equal(JSON.parse(ref.adoption.trace.input).kind, "diagnostic-preview");
    assert.equal(JSON.parse(ref.adoption.trace.replacement).kind, "diagnostic-preview");
    const saved = JSON.parse((await readFile(join(f.dir, "views", ref.file))).toString()) as {
      history: { message: NeutralMessage }[];
    };
    assert.deepEqual(
      saved.history.map((item) => item.message),
      entry.session.history,
    );
    assert.deepEqual(onCompacted, [
      ["controlled summary", f.root, join(f.dir, `${f.id}.arc-3.jsonl`)],
    ]);
  }, raw);
});

it("WIKI-048 #4564 adopts bounded diagnostic traces and retains opaque legacy SQLite rows", async () => {
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const privateData = {
    image: png,
    search: "private-search",
    args: "private-args",
    tool: "private-result",
  };
  const boundary = "a".repeat(1999);
  const sample: NeutralMessage[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "visible" },
        { type: "image", mime: "image/png", dataB64: png },
      ],
    },
    {
      role: "assistant",
      content: "answer",
      toolCalls: [
        {
          callId: "call",
          name: "read_file",
          arguments: JSON.stringify({ path: privateData.args }),
        },
      ],
      searchCalls: [
        {
          callId: "search",
          wire: "anthropic-messages",
          status: "completed",
          action: { type: "search" },
          results: [
            {
              url: "https://example.invalid/trace",
              title: "fixture",
              encryptedContent: privateData.search,
            },
          ],
        },
      ],
    },
    { role: "tool", content: privateData.tool, toolCallId: "call", name: "read_file" },
    { role: "user", content: boundary + "🙂" },
  ];
  const projected = [
    { role: "user", content: "visible\n[图片已省略：image/png]" },
    { role: "assistant", content: "answer", toolCalls: [{ callId: "call", name: "read_file" }] },
    { role: "tool", toolCallId: "call", name: "read_file" },
    { role: "user", content: boundary },
  ];
  const prose = '"\\\n🙂'.repeat(600);
  const tail = Array.from({ length: 120 }, (): NeutralMessage => ({
    role: "user",
    content: prose,
  }));
  const projectedTail = tail.map(() => ({ role: "user", content: prose.slice(0, 2000) }));
  const history = [...sample, ...tail];
  const summary = { role: "user", content: "controlled summary" } as const;
  const replacement = [summary, ...sample, ...tail.slice(0, 100)];
  const raw = Buffer.from(history.map((row) => JSON.stringify(row) + "\r\n").join(""));
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const db = new DatabaseSync(":memory:");
  const audit = new CompactionAudit(db);
  try {
    runMigrations(db);
    db.prepare(
      "INSERT INTO compaction_trace (session_id,input_history,replacement_history,created_at) VALUES ('old',?,?,4)",
    ).run('{"old":', "opaque trace");
    const old = db.prepare("SELECT * FROM compaction_trace WHERE session_id='old'").get();
    await fixture(async (f) => {
      const writer = new SessionHistoryWriter(f.dir, f.id);
      f.writers.push(writer);
      await writer.recover();
      const entry = {
        session: {
          id: f.id,
          workspaceRoot: f.root,
          historyDirectory: f.dir,
          history,
          lastUsageMessageCount: 0,
        },
        scout: { readFileState: { recent: () => [] } },
        historyWriter: writer,
        persistedMessages: history.length,
        persistedContext: true,
        retainedContext: {},
        confirmedCompactCount: 0,
      } as unknown as SessionEntry;
      f.execute = async (_deps, input) => {
        assert.deepEqual(
          input.history.map(({ message }) => message),
          history,
        );
        return {
          summary: summary.content,
          newHistory: replacement.map((message, index) =>
            envelope(message, index === 0 ? "compaction-summary" : message.role),
          ),
          originalTokens: 600_000,
          compactedTokens: 500_000,
          summaryTokens: 5,
          protectedUserTokens: 0,
        };
      };
      const controller = (f.controller = new SessionCompaction(
        {
          modelClient: { bind: io.deny, adapterFor: io.deny },
          compactionAudit: audit,
        } as unknown as SessionManagerDeps,
        () => entry,
        new AbortController().signal,
        (cause) => {
          throw cause;
        },
        f.views,
        new HookEngine(undefined, { log: io.deny }),
      ));
      const result = await controller.compact(f.id, "trace fixture", {
        boundModel: { contextWindow: 4_000_000 } as BoundModel,
        manual: true,
      });
      if (result.compacted) f.adopted = true;
      assert.deepEqual(result, { compacted: true });
      assert.equal(f.executed, 1);
      assert.deepEqual(entry.session.history, replacement);
      const stored = await readFile(join(f.dir, f.id + ".jsonl"));
      const { ts, role, name, ...payload } = JSON.parse(
        stored.subarray(raw.length).toString(),
      ) as Record<string, unknown>;
      assert.equal(typeof ts, "number");
      assert.deepEqual([role, name], ["system", "codant_model_view"]);
      const ref = modelViewReferenceSchema.parse(payload);
      assert.equal(ref.version, 2);
      if (ref.version !== 2) throw new Error("V2 adoption missing");
      const { trace, sourceSnapshot } = ref.adoption;
      assert.equal(sourceSnapshot, f.id + ".arc-1.jsonl");
      assert.deepEqual(await bytes(f, sourceSnapshot), raw);
      const row = db
        .prepare(
          "SELECT input_history,replacement_history FROM compaction_trace WHERE session_id=?",
        )
        .get(f.id);
      assert.deepEqual(
        { ...row },
        { input_history: trace.input, replacement_history: trace.replacement },
      );
      assert.equal(audit.count(f.id), 1);
      const sides = [
        {
          encoded: trace.input,
          ir: history,
          preview: [...projected, ...projectedTail],
          truncatedText: 121,
        },
        {
          encoded: trace.replacement,
          ir: replacement,
          preview: [summary, ...projected, ...projectedTail.slice(0, 100)],
          truncatedText: 101,
        },
      ];
      for (const side of sides) {
        const full = JSON.stringify(side.preview);
        const { preview, ...metadata } = JSON.parse(side.encoded) as { preview: string };
        assert.ok(side.encoded.length <= TRACE_MAX_CHARS);
        assert.deepEqual(metadata, {
          version: 1,
          kind: "diagnostic-preview",
          replayable: false,
          previewFormat: "json-prefix",
          previewOriginalChars: full.length,
          sourceSnapshot,
          view: {
            algorithm: "sha256-json-v1",
            hash: hash(JSON.stringify(side.ir)),
            messageCount: side.ir.length,
          },
          fieldOmissions: {
            truncatedText: side.truncatedText,
            imageParts: 1,
            searchCalls: 1,
            toolArguments: 1,
            toolResults: 1,
          },
          storageTruncated: true,
        });
        assert.ok(preview.startsWith(JSON.stringify(side.preview.slice(0, 5)).slice(0, -1)));
        assert.ok(
          preview.isWellFormed() && full.startsWith(preview) && preview.length < full.length,
        );
        for (const secret of Object.values(privateData)) assert.ok(!side.encoded.includes(secret));
      }
    }, raw);

    const legacy = "🙂".repeat(105_000);
    audit.trace({
      sessionId: "legacy",
      inputHistory: legacy,
      replacementHistory: "opaque replacement",
    });
    const legacyRow = db
      .prepare(
        "SELECT input_history,replacement_history FROM compaction_trace WHERE session_id='legacy'",
      )
      .get();
    for (const [column, text] of [
      ["input_history", legacy],
      ["replacement_history", "opaque replacement"],
    ] as const) {
      const value = legacyRow?.[column];
      assert.equal(typeof value, "string");
      assert.ok(typeof value === "string" && value.length <= TRACE_MAX_CHARS);
      const { preview, ...metadata } = JSON.parse(value) as { preview: string };
      assert.deepEqual(metadata, {
        version: 1,
        kind: "legacy-preview",
        replayable: false,
        previewFormat: "text-prefix",
        previewOriginalChars: text.length,
        view: { algorithm: "sha256-text-v1", hash: hash(text) },
        fieldOmissions: "unknown",
        storageTruncated: preview.length < text.length,
      });
      assert.ok(text.startsWith(preview) && preview.isWellFormed());
      assert.equal(preview.length < text.length, column === "input_history");
    }
    const prepare = vi.spyOn(db, "prepare");
    try {
      const zero = {
        viewHash: hash("[]"),
        messageCount: 0,
        omissions: {
          truncatedText: 0,
          imageParts: 0,
          searchCalls: 0,
          toolArguments: 0,
          toolResults: 0,
        },
      };
      const oversized = { ...zero, viewHash: "f".repeat(TRACE_MAX_CHARS) };
      for (const side of ["input", "replacement"] as const) {
        assert.throws(
          () =>
            audit.trace({
              sessionId: "oversized",
              inputHistory: "",
              replacementHistory: "",
              diagnostic: {
                sourceSnapshot: "fixture.arc",
                input: zero,
                replacement: zero,
                [side]: oversized,
              },
            }),
          /元信息超保存上限/,
        );
      }
      assert.equal(prepare.mock.calls.length, 0);
    } finally {
      prepare.mockRestore();
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM compaction_trace").get()?.n, 3);
    assert.deepEqual(
      db.prepare("SELECT * FROM compaction_trace WHERE session_id='old'").get(),
      old,
    );
  } finally {
    audit.close();
    db.close();
  }
});
