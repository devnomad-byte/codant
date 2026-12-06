import { join, relative, resolve } from "node:path";
import type { Stats } from "node:fs";
import type * as Fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutomaticMemoryMutations } from "../src/memory/automatic-mutations.js";
import type { AutomaticMemoryOwner } from "../src/memory/automatic-mutations.js";
import { cardFromFile, readMemorySource } from "../src/memory/card-file.js";
import { MemoryCommitJournal } from "../src/memory/commit-journal.js";
import { MemoryCommitCards } from "../src/memory/commit-cards.js";
import { MemoryCommitEngine } from "../src/memory/commit-engine.js";
import { MemorySearchIndex } from "../src/memory/search-index.js";
import { runMigrations } from "../src/memory/jobs.js";
import type { MemoryRow } from "../src/memory/card-file.js";
import type { MemoryCard } from "../src/memory/store.js";

const ram = vi.hoisted(() => ({
  files: new Map<string, { raw: Buffer; ino: number; kind: string }>(),
  directories: new Map<string, string>(),
  reads: new Map<string, number>(),
  removed: [] as { path: string; options: unknown }[],
  beforeRead: undefined as ((path: string, count: number) => void) | undefined,
  rmFailure: undefined as Error | undefined,
  outside: [] as Error[],
  deny: () => {
    const cause = new Error("Native IO forbidden in memory source fixture");
    ram.outside.push(cause);
    throw cause;
  },
  missing: () => Object.assign(new Error("RAM source missing"), { code: "ENOENT" }),
}));
vi.mock("node:fs/promises", () => ({
  async realpath(path: string) {
    const actual = ram.directories.get(path);
    if (actual === undefined) throw ram.missing();
    return actual;
  },
  async lstat(path: string) {
    const file = ram.files.get(path);
    if (file === undefined) throw ram.missing();
    return {
      dev: 1,
      ino: file.ino,
      size: file.raw.length,
      mtimeMs: 7,
      isFile: () => file.kind === "file",
      isSymbolicLink: () => file.kind === "link",
    } as Stats;
  },
  async readFile(path: string) {
    const count = (ram.reads.get(path) ?? 0) + 1;
    ram.reads.set(path, count);
    ram.beforeRead?.(path, count);
    const file = ram.files.get(path);
    if (file === undefined) throw ram.missing();
    return Buffer.from(file.raw);
  },
  async rm(path: string, options: unknown) {
    ram.removed.push({ path, options });
    if (ram.rmFailure !== undefined) throw ram.rmFailure;
    if (!ram.files.delete(path)) throw ram.missing();
  },
  mkdir: ram.deny,
  mkdtemp: ram.deny,
  readdir: ram.deny,
  rename: ram.deny,
  writeFile: ram.deny,
  open: ram.deny,
  unlink: ram.deny,
  link: ram.deny,
  stat: ram.deny,
  copyFile: ram.deny,
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof Fs>()),
  existsSync: ram.deny,
  mkdirSync: ram.deny,
  readFileSync: ram.deny,
  writeFileSync: ram.deny,
  openSync: ram.deny,
  statSync: ram.deny,
  lstatSync: ram.deny,
  realpathSync: ram.deny,
  rmSync: ram.deny,
}));
vi.mock("node:child_process", () => ({
  spawn: ram.deny,
  spawnSync: ram.deny,
  exec: ram.deny,
  execSync: ram.deny,
  execFile: ram.deny,
  execFileSync: ram.deny,
  fork: ram.deny,
}));

const databases = new Set<DatabaseSync>();
const owners: {
  db: DatabaseSync;
  journal: MemoryCommitJournal;
  cards: MemoryCommitCards;
  engine: MemoryCommitEngine;
  pending: Promise<unknown>[];
  expected: Set<unknown>;
}[] = [];
let retained: AggregateError | undefined;
let sequence = 0;
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(databases.size + owners.length + ram.outside.length).toBe(0);
  vi.stubGlobal("fetch", ram.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [...ram.outside];
  const blocked = new Set<DatabaseSync>();
  for (const owner of owners) {
    const local: unknown[] = [];
    for (const result of await Promise.allSettled(owner.pending))
      if (result.status === "rejected" && !owner.expected.has(result.reason))
        local.push(result.reason);
    for (const result of await Promise.allSettled([
      owner.engine.drain(),
      owner.cards.drain(),
      owner.journal.drain(),
    ]))
      if (result.status === "rejected") local.push(result.reason);
    if (owner.engine.hasResources || owner.cards.hasResources || owner.journal.hasResources)
      local.push(new Error("Original memory component resources retained"));
    if (local.length > 0) blocked.add(owner.db);
    failures.push(...local);
  }
  for (const db of databases) {
    if (blocked.has(db)) continue;
    try {
      db.close();
      if (db.isOpen) throw new Error("Original SQLite close unconfirmed");
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Memory source fixture retains original owners");
    throw retained;
  }
  databases.clear();
  owners.length = 0;
  ram.files.clear();
  ram.directories.clear();
  ram.reads.clear();
  ram.removed.length = 0;
  ram.beforeRead = undefined;
  ram.rmFailure = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Real SQL/FTS and commit owners; only filesystem facts and refresh publication are RAM ports.
function fixture(scope = "user", relativePath = false, manual = true) {
  const root = resolve("ram-memory-forget", String(++sequence));
  const directory = scope === "user" ? join(root, "user") : join(root, "projects", scope);
  const path = join(directory, "topics", "legacy.md");
  for (const name of [root, join(root, "projects"), directory, join(directory, "topics")])
    ram.directories.set(name, name);
  const raw = Buffer.from(
    `---\nid: old complete ID\ntitle: Original card\n${manual ? "origin: manual\n" : ""}---\n\nKeep original bytes.\n`,
  );
  ram.files.set(path, { raw, ino: sequence, kind: "file" });
  const db = new DatabaseSync(":memory:");
  databases.add(db);
  runMigrations(db);
  const index = new MemorySearchIndex(db);
  const journal = new MemoryCommitJournal(root, () => db);
  const cards = new MemoryCommitCards(journal.files);
  const state = { write: false };
  const guard = vi.fn((signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (!state.write) throw new Error("Original write guard disabled");
  });
  const refreshIndex = vi.fn(async () => undefined);
  const core = { db: () => db, index: () => index, guard, refreshIndex };
  const engine = new MemoryCommitEngine(journal, cards, core);
  const owner: AutomaticMemoryOwner = {
    ...core,
    root,
    journal,
    engine,
    sources: new WeakMap(),
    types: ["reference"],
    cardId: ram.deny,
    redact: (value) => value,
    row: (id) => db.prepare("SELECT * FROM cards WHERE id = ?").get(id) as MemoryRow | undefined,
    card: async () => ram.deny(),
    save: async () => ram.deny(),
    scopeDir: (value) => (value === "user" ? join(root, "user") : join(root, "projects", value)),
  };
  const rowPath = relativePath ? relative(process.cwd(), path) : path;
  const card: MemoryCard = {
    id: "old complete ID",
    scope,
    topic: "legacy",
    type: "reference",
    title: "Original card",
    importance: 5,
    strength: 3,
    created: "original",
    modified: "original",
    manual,
    content: "Keep original bytes.",
  };
  index.index(card, rowPath, 0);
  const mutations = new AutomaticMemoryMutations(owner);
  const pending: Promise<unknown>[] = [];
  const expected = new Set<unknown>();
  owners.push({ db, journal, cards, engine, pending, expected });
  const forget = (before?: MemoryCard, signal?: AbortSignal) => {
    const original = mutations.forget(card.id, before, signal);
    pending.push(original);
    void original.catch(() => undefined);
    return original;
  };
  return {
    root,
    directory,
    path,
    raw,
    db,
    owner,
    card,
    forget,
    pending,
    expected,
    guard,
    state,
    refreshIndex,
  };
}

it("forgets verified manual user and legacy relative cards while writes are disabled", async () => {
  for (const [scope, relativePath] of [
    ["user", false],
    ["old-project-1234", true],
  ] as const) {
    const f = fixture(scope, relativePath);
    await expect(f.forget()).resolves.toBe(true);
    expect(f.guard).not.toHaveBeenCalled();
    expect(ram.removed.at(-1)).toEqual({ path: f.path, options: { force: false } });
    expect(ram.files.has(f.path)).toBe(false);
    expect(f.owner.row(f.card.id)).toBeUndefined();
    expect(f.db.prepare("SELECT * FROM cards_search WHERE id = ?").get(f.card.id)).toBeUndefined();
    expect(f.refreshIndex).toHaveBeenCalledExactlyOnceWith(scope);
  }
});

it("rejects bad scopes, outside or adjacent sources and linked or non-file identities before deletion", async () => {
  for (const kind of [
    "scope",
    "scope-directory",
    "outside",
    "id",
    "parent-link",
    "link",
    "directory",
  ]) {
    const f = fixture();
    if (kind === "scope") f.db.prepare("UPDATE cards SET scope = ?").run("../escape");
    if (kind === "scope-directory") f.owner.scopeDir = () => join(f.root, "foreign");
    if (kind === "outside") f.db.prepare("UPDATE cards SET path = ?").run(join(f.root, "other.md"));
    if (kind === "id")
      ram.files.set(f.path, {
        raw: Buffer.from("---\nid: neighbor\ntitle: Other\n---\n"),
        ino: 99,
        kind: "file",
      });
    if (kind === "parent-link") ram.directories.set(f.directory, join(f.root, "other"));
    if (kind === "link" || kind === "directory")
      ram.files.set(f.path, { raw: f.raw, ino: 99, kind });
    const row = f.owner.row(f.card.id);
    const file = ram.files.get(f.path);
    const count = ram.removed.length;
    const cause: unknown = await f.forget().catch((error: unknown) => error);
    f.expected.add(cause);
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toMatch(/记忆|身份/);
    expect(ram.removed).toHaveLength(count);
    expect(f.owner.row(f.card.id)).toEqual(row);
    expect(ram.files.get(f.path)).toBe(file);
    expect(f.db.prepare("SELECT id FROM cards_search WHERE id = ?").get(f.card.id)).toBeDefined();
    expect(f.refreshIndex).not.toHaveBeenCalled();
    if (kind === "scope" || kind === "scope-directory" || kind === "outside")
      expect(ram.reads.has(f.path)).toBe(false);
  }
});

it("preserves source and rows on races, missing files, cancellation and deletion failure with automatic guards intact", async () => {
  for (const kind of ["bytes", "row", "missing", "abort", "rm"]) {
    const f = fixture();
    const controller = new AbortController();
    const original = new Error(`Original ${kind} failure`);
    const initialRow = f.owner.row(f.card.id);
    if (kind === "missing") ram.files.delete(f.path);
    if (kind === "rm") ram.rmFailure = original;
    ram.beforeRead = (path, count) => {
      if (path !== f.path || count !== 2) return;
      if (kind === "bytes") {
        const file = ram.files.get(path);
        if (file === undefined) throw new Error("Missing RAM fixture");
        file.raw = Buffer.from(file.raw);
        file.raw[file.raw.length - 2] = 88;
      }
      if (kind === "row") f.db.prepare("UPDATE cards SET modified = ?").run("changed");
      if (kind === "abort") controller.abort(original);
    };
    const count = ram.removed.length;
    const cause: unknown = await f
      .forget(undefined, controller.signal)
      .catch((error: unknown) => error);
    f.expected.add(cause);
    expect(cause).toBeInstanceOf(Error);
    if (kind === "rm" || kind === "abort") expect(cause).toBe(original);
    else if (kind === "missing") expect(cause).toMatchObject({ code: "ENOENT" });
    else expect((cause as Error).message).toMatch(/变化/);
    expect(ram.removed).toHaveLength(count + (kind === "rm" ? 1 : 0));
    expect(f.owner.row(f.card.id)).toEqual({
      ...initialRow,
      ...(kind === "row" ? { modified: "changed" } : {}),
    });
    expect(f.db.prepare("SELECT id FROM cards_search WHERE id = ?").get(f.card.id)).toBeDefined();
    expect(ram.files.has(f.path)).toBe(kind !== "missing");
    expect(f.refreshIndex).not.toHaveBeenCalled();
    ram.beforeRead = undefined;
    ram.rmFailure = undefined;
  }
  const f = fixture("user", false, false);
  const capture = readMemorySource(f.root, f.directory, f.path);
  f.pending.push(capture);
  const source = await capture;
  const row = f.owner.row(f.card.id);
  if (row === undefined) throw new Error("Missing original row");
  const before = cardFromFile(row, source.raw.toString("utf8"), f.owner.types);
  f.owner.sources.set(before, source);
  for (const kind of ["write", "manual", "status"]) {
    f.state.write = kind !== "write";
    f.db
      .prepare("UPDATE cards SET manual = ?, status = ?")
      .run(kind === "manual" ? 1 : 0, kind === "status" ? "merged" : "active");
    const count = ram.removed.length;
    const cause: unknown = await f.forget(before).catch((error: unknown) => error);
    f.expected.add(cause);
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toMatch(/guard|手编|非活跃/);
    expect(ram.removed).toHaveLength(count);
    expect(ram.files.get(f.path)?.raw.equals(f.raw)).toBe(true);
  }
  f.db.prepare("UPDATE cards SET manual = 0, status = 'active'").run();
  await expect(f.forget(before)).resolves.toBe(true);
  expect(f.guard).toHaveBeenCalled();
});
