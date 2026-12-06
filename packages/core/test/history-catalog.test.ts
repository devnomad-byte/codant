// Original four catalogue contracts; real private FS and Manager, no task execution.
import assert from "node:assert/strict";
import type * as ChildProcess from "node:child_process";
import type { Dir } from "node:fs";
import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import type * as Fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, it, vi } from "vitest";

import { SessionManager } from "../src/ant/session.js";

const io = vi.hoisted(() => {
  const value = {
    root: undefined as string | undefined,
    preparing: false,
    verifying: false,
    calls: [] as string[],
    files: new Set<FileHandle>(),
    directories: new Set<Dir>(),
    denied: 0,
  };
  vi.stubGlobal("fetch", () => {
    value.denied++;
    throw new Error("Catalogue fixture forbids model/network calls");
  });
  return value;
});
const calls = io.calls;

vi.mock("../src/ant/worker.js", () => ({
  WorkerAnt: vi.fn(function () {
    io.denied++;
    throw new Error("Catalogue fixture forbids Worker construction");
  }),
}));
vi.mock("node:child_process", async (original) => {
  const native = await original<typeof ChildProcess>();
  const deny = () => {
    io.denied++;
    throw new Error("Catalogue fixture forbids child execution");
  };
  return {
    ...native,
    spawn: deny,
    spawnSync: deny,
    exec: deny,
    execSync: deny,
    execFile: deny,
    execFileSync: deny,
    fork: deny,
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Fs>();
  const { resolve, sep, join: joinPath } = await import("node:path");
  const { tmpdir: temporaryDirectory } = await import("node:os");
  const deny = (method: string): never => {
    io.denied++;
    throw new Error("Unreviewed catalogue IO: " + method);
  };
  const check = (method: string, name: unknown): string => {
    if (typeof name !== "string" || io.root === undefined) return deny(method);
    const absolute = resolve(name);
    if (absolute !== io.root && !absolute.startsWith(io.root + sep)) return deny(method);
    calls.push(method + ":" + name);
    return name;
  };
  const prepare = (method: string, name: unknown): string => {
    if (!io.preparing) return deny(method);
    return check(method, name);
  };
  const forbidden = Object.fromEntries(Object.keys(fs).map((name) => [name, () => deny(name)]));
  return {
    ...forbidden,
    constants: fs.constants,
    async mkdtemp(prefix: string) {
      if (!io.preparing || prefix !== joinPath(temporaryDirectory(), "codant-ddd11-catalog-"))
        return deny("mkdtemp");
      const root = await fs.mkdtemp(prefix);
      io.root = await fs.realpath(root);
      return io.root;
    },
    mkdir: (name: string) => fs.mkdir(prepare("mkdir", name)),
    utimes: (name: string, atime: number, mtime: number) =>
      fs.utimes(prepare("utimes", name), atime, mtime),
    async writeFile(name: string, raw: string, options: { flag: string }) {
      if (options.flag !== "wx") return deny("non-exclusive write");
      await fs.writeFile(prepare("writeFile", name), raw, options);
    },
    readFile: (...args: Parameters<typeof fs.readFile>) => {
      check(io.verifying ? "verifyReadFile" : "readFile", args[0]);
      return fs.readFile(...args);
    },
    lstat: (...args: Parameters<typeof fs.lstat>) => {
      check("lstat", args[0]);
      return fs.lstat(...args);
    },
    stat: (...args: Parameters<typeof fs.stat>) => {
      check("stat", args[0]);
      return fs.stat(...args);
    },
    realpath: (...args: Parameters<typeof fs.realpath>) => {
      check("realpath", args[0]);
      return fs.realpath(...args);
    },
    readdir: (...args: Parameters<typeof fs.readdir>) => {
      check("readdir", args[0]);
      return fs.readdir(...args);
    },
    async open(name: string, flags: string) {
      check("openR", name);
      if (flags !== "r") return deny("non-read open");
      const file = await fs.open(name, flags);
      io.files.add(file);
      return new Proxy(file, {
        get(target, property) {
          if (property === "then") return undefined;
          if (property === "fd") return target.fd;
          if (property === "read") return target.read.bind(target);
          if (property === "stat") return target.stat.bind(target);
          if (property === "close")
            return async () => {
              await target.close();
              io.files.delete(target);
            };
          return deny("FileHandle." + String(property));
        },
      });
    },
    async opendir(name: string) {
      check("opendir", name);
      const directory = await fs.opendir(name);
      io.directories.add(directory);
      return new Proxy(directory, {
        get(target, property) {
          if (property === "then") return undefined;
          if (property === "read") return target.read.bind(target);
          if (property === "close")
            return async () => {
              await target.close();
              io.directories.delete(target);
            };
          return deny("Dir." + String(property));
        },
      });
    },
  };
});
afterAll(() => vi.unstubAllGlobals());

interface Fixture {
  readonly root: string;
  readonly dir: string;
  readonly manager: SessionManager;
  save(id: string, raw?: string, time?: number): Promise<string>;
}
const record = (text: string): string => JSON.stringify({ role: "user", content: text }) + "\n";

async function sourceText(path: string): Promise<string> {
  io.verifying = true;
  try {
    return await readFile(path, "utf8");
  } finally {
    io.verifying = false;
  }
}

async function fixture(run: (value: Fixture) => Promise<void>): Promise<void> {
  assert.equal(io.files.size, 0, "Prior original file handles must be physically closed");
  assert.equal(
    io.directories.size,
    0,
    "Prior original directory handles must be physically closed",
  );
  assert.equal(io.denied, 0);
  const previous = process.env.CODANT_DATA_DIR;
  let root: string | undefined, manager: SessionManager | undefined;
  let failure: { error: unknown } | undefined;
  try {
    io.preparing = true;
    root = await mkdtemp(join(tmpdir(), "codant-ddd11-catalog-"));
    const dir = join(root, "sessions");
    await mkdir(dir);
    process.env.CODANT_DATA_DIR = root;
    // External dependencies are inert; no sessions/tasks are created in these read-only contracts.
    manager = new SessionManager({
      bus: {},
      modelClient: {},
      hooks: { emit: async () => undefined },
    } as unknown as ConstructorParameters<typeof SessionManager>[0]);
    io.preparing = false;
    calls.length = 0;
    const save = async (id: string, raw = record(id), time?: number): Promise<string> => {
      const path = join(dir, id + ".jsonl");
      io.preparing = true;
      try {
        await writeFile(path, raw, { flag: "wx" });
        if (time !== undefined) await utimes(path, time, time);
      } finally {
        io.preparing = false;
      }
      return path;
    };
    await run({ root, dir, manager, save });
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    io.preparing = false;
    try {
      await manager?.drain();
      assert.equal(io.files.size, 0, "Manager/catalogue confirms native file close");
      assert.equal(io.directories.size, 0, "Catalogue confirms native directory close");
      assert.equal(io.denied, 0, "No denied or out-of-bound action was attempted");
    } catch (cleanup) {
      if (failure !== undefined)
        throw new AggregateError([failure.error, cleanup], "Catalogue body and cleanup failed", {
          cause: failure.error,
        });
      throw cleanup;
    } finally {
      if (previous === undefined) delete process.env.CODANT_DATA_DIR;
      else process.env.CODANT_DATA_DIR = previous;
      // Retain evidence; this fixture never removes the original or newly prepared history.
    }
  }
}

it("large summary uses bounded source IO and an honest unknown count", async () => {
  await fixture(async ({ manager, save }) => {
    const raw = record("长消息原文".repeat(40000));
    const path = await save("large", raw);
    const [row] = await manager.listSaved();
    assert.ok(row);
    assert.equal(row.id, "large");
    assert.equal(row.messages, -1, "A bounded head cannot claim the complete large-file count");
    assert.ok(!calls.includes("readFile:" + path), "Listing must not read the full source file");
    assert.equal(row.size, Buffer.byteLength(raw));
    assert.equal(await sourceText(path), raw);
  });
});

it("older and newer catalog pages reach beyond twenty and keep stable ties", async () => {
  await fixture(async ({ dir, save }) => {
    const { readHistoryCatalog } = await import("../src/ant/history-catalog.js");
    for (let n = 0; n < 25; n++)
      await save("chat-" + String(n).padStart(2, "0"), record("问题" + n), 1000);
    await save("chat-24.arc-1", record("旧归档"), 3000);
    io.preparing = true;
    try {
      await mkdir(join(dir, "folder.jsonl"));
    } finally {
      io.preparing = false;
    }
    const first = await readHistoryCatalog(dir, { source: "sessions", limit: 20 });
    assert.ok(
      !calls.includes("openR:" + join(dir, "folder.jsonl")),
      "Confirmed directories must not be opened as history files",
    );
    assert.equal(first.rowCursors.length, first.data.length);
    assert.deepEqual(
      first.rowCursors.map((row) => row.id),
      first.data.map((row) => row.id),
    );
    assert.deepEqual(
      first.data.map((row) => row.id),
      Array.from({ length: 20 }, (_, n) => "chat-" + String(24 - n).padStart(2, "0")),
    );
    assert.ok(first.nextCursor);
    assert.equal(first.previousCursor, undefined);
    const older = await readHistoryCatalog(dir, { source: "sessions", cursor: first.nextCursor });
    assert.deepEqual(
      older.data.map((row) => row.id),
      ["chat-04", "chat-03", "chat-02", "chat-01", "chat-00"],
    );
    assert.equal(older.nextCursor, undefined);
    assert.ok(older.previousCursor);
    const newer = await readHistoryCatalog(dir, {
      source: "sessions",
      direction: "newer",
      cursor: older.previousCursor,
    });
    assert.deepEqual(newer.data, first.data);
    assert.equal(newer.previousCursor, undefined);
    const archives = await readHistoryCatalog(dir, { source: "archives" });
    assert.deepEqual(
      archives.data.map((row) => row.id),
      ["chat-24.arc-1"],
    );
    assert.equal(archives.data[0].firstUserMessage, "旧归档");
    assert.ok(
      !calls.some((call) => call.startsWith("readdir:")),
      "Catalog must iterate an owned directory handle",
    );
  });
});

it("small complete files retain accurate metadata and literal source bytes", async () => {
  await fixture(async ({ dir, save }) => {
    const { readHistoryCatalog } = await import("../src/ant/history-catalog.js");
    const raw = record("第一问\n第二行") + JSON.stringify({ role: "assistant", content: "答复" });
    const path = await save("small", raw, 2000);
    const [row] = (await readHistoryCatalog(dir, {})).data;
    assert.ok(row);
    assert.equal(row.messages, 2);
    assert.equal(row.firstUserMessage, "第一问");
    assert.equal(row.updatedAt, 2000000); // Existing core/legacy API milliseconds, not new-wire seconds.
    assert.equal(await sourceText(path), raw);
  });
});

it("direct lookup rejects unsafe IDs and archives before filesystem work", async () => {
  await fixture(async ({ dir, save }) => {
    const { findSavedSessionFile } = await import("../src/ant/history-catalog.js");
    const path = await save("old name-中文", record("兼容普通basename"));
    const found = await findSavedSessionFile(dir, "old name-中文");
    assert.ok(found);
    assert.equal(found.id, "old name-中文");
    for (const id of [
      "../outside",
      "nested\\file",
      "name:stream",
      "bad\0id",
      "old.arc-1",
      "CON",
      "NUL",
      "COM1.extra",
    ]) {
      calls.length = 0;
      await assert.rejects(findSavedSessionFile(dir, id));
      assert.deepEqual(calls, [], "Invalid lookup must not reach filesystem IO");
    }
    assert.equal(await sourceText(path), record("兼容普通basename"));
  });
});
