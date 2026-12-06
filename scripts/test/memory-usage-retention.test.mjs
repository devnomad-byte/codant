import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync as NativeDatabase } from "node:sqlite";
import test from "node:test";

import { install } from "./fixtures/memory-usage-retention-loader.mjs";
import { install as installRender } from "./fixtures/context-metering-loader.mjs";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const fail = (code) => Object.assign(new Error(`Virtual filesystem ${code}`), { code });

// This fixture has no native file handles. Moving means transferring one Map entry.
class VirtualFiles {
  files = new Map();
  dirs = new Set();
  calls = [];
  serial = 0;
  afterRead;
  renameError;
  constructor(root) {
    this.root = root;
    this.dirs.add(root);
  }
  path(value) {
    const path = resolve(String(value));
    const part = relative(this.root, path);
    assert.ok(part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part));
    return path;
  }
  exists(value) {
    const path = this.path(value);
    return this.files.has(path) || this.dirs.has(path);
  }
  mkdir(value) {
    let path = this.path(value);
    while (!this.dirs.has(path)) {
      this.dirs.add(path);
      path = dirname(path);
    }
  }
  mkdtemp(prefix) {
    this.path(prefix);
    const path = `${prefix}${++this.serial}`;
    assert.ok(!this.exists(path));
    this.mkdir(path);
    return Promise.resolve(path);
  }
  put(value, bytes) {
    const path = this.path(value);
    this.mkdir(dirname(path));
    this.files.set(path, { bytes: Buffer.from(bytes), ino: ++this.serial, mtimeMs: this.serial });
    return path;
  }
  stat(value) {
    const path = this.path(value),
      entry = this.files.get(path);
    if (!entry && !this.dirs.has(path)) return Promise.reject(fail("ENOENT"));
    return Promise.resolve({
      dev: 1,
      ino: entry?.ino ?? 0,
      size: entry?.bytes.length ?? 0,
      mtimeMs: entry?.mtimeMs ?? 0,
      isFile: () => Boolean(entry),
      isDirectory: () => !entry,
      isSymbolicLink: () => false,
    });
  }
  realpath(value) {
    const path = this.path(value);
    return this.exists(path) ? Promise.resolve(path) : Promise.reject(fail("ENOENT"));
  }
  readdir(value) {
    const path = this.path(value);
    if (!this.dirs.has(path)) return Promise.reject(fail("ENOENT"));
    return Promise.resolve([
      ...new Set(
        [...this.dirs, ...this.files.keys()]
          .filter((name) => name !== path && dirname(name) === path)
          .map((name) => basename(name)),
      ),
    ]);
  }
  readSync(value, encoding) {
    const path = this.path(value),
      entry = this.files.get(path);
    if (!entry) throw fail("ENOENT");
    return encoding ? entry.bytes.toString(encoding) : Buffer.from(entry.bytes);
  }
  async readFile(value, encoding) {
    const path = this.path(value),
      bytes = this.readSync(path, encoding);
    this.calls.push(["readFile", path]);
    await this.afterRead?.(path);
    return bytes;
  }
  async writeFile(value, bytes, options) {
    const path = this.path(value);
    if (options?.flag === "wx" && this.exists(path)) throw fail("EEXIST");
    this.calls.push(["writeFile", path]);
    this.put(path, bytes);
  }
  async rename(from, to) {
    const source = this.path(from),
      destination = this.path(to);
    const settings =
      basename(source).startsWith("settings-") && basename(destination) === "settings.json";
    const archive =
      dirname(source).endsWith(sep + "topics") &&
      destination.includes(sep + "archive" + sep + "card-");
    assert.ok(settings || archive, "Only settings publication or card archival is virtualized");
    assert.ok(this.dirs.has(dirname(destination)));
    if (!settings)
      assert.ok(!this.exists(destination), "Archive never overwrites an existing entry");
    const entry = this.files.get(source);
    if (!entry) throw fail("ENOENT");
    this.calls.push(["rename", source, destination]);
    if (archive && this.renameError) throw this.renameError;
    this.files.set(destination, entry);
    this.files.delete(source);
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function entered(gate, work) {
  let timer;
  try {
    await Promise.race([
      gate.promise,
      work.then(() => {
        throw new Error("Tick completed before its read gate");
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Read gate timed out")), 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("DDD14 usage retention: real scheduler/store with virtual IO and one rendered frame", async (t) => {
  // Refuse to enter the former destructive path, even with a rejecting rm substitute.
  const source = new URL("../../packages/core/src/memory/store.ts", import.meta.url);
  const raw = await readFile(source, "utf8");
  const prune = raw.slice(raw.indexOf("async pruneByUsage("), raw.indexOf("async forget("));
  assert.match(prune, /#archiveWeak/);
  assert.doesNotMatch(prune, /\b(?:forget|rm|unlink|copyFile)\s*\(/);
  const now = Date.now,
    memoryEnv = process.env.CODANT_MEMORY;
  const state = { loaded: new Set(), databases: new Set(), denied: 0, fs: undefined };
  state.DatabaseSync = class {
    constructor(path) {
      assert.equal(path, join(state.fs.root, "memory.db"));
      const db = new NativeDatabase(":memory:");
      state.databases.add(db);
      return db;
    }
  };
  const loader = install(state);
  let fixtureNumber = 0;
  let successDetail;
  try {
    Date.now = () => NOW;
    delete process.env.CODANT_MEMORY;
    const { MemoryStore } = await import(source);
    const { MemoryScheduler } = await import(new URL("memory/scheduler.ts", loader.core));
    async function fresh(body) {
      state.fs = new VirtualFiles(resolve(`codant-usage-virtual-${++fixtureNumber}`));
      const fs = state.fs,
        store = new MemoryStore(fs.root),
        owned = [],
        gates = [],
        details = [],
        registry = [];
      store.forget = () => {
        state.denied++;
        throw new Error("forget must never be reached");
      };
      const deny = () => {
        state.denied++;
        throw new Error("Job/model work is outside this fixture");
      };
      const scheduler = new MemoryScheduler({
        store,
        queue: { claim: () => null, enqueue: deny, complete: deny, fail: deny },
        processor: { listPending: async () => [], processOne: deny, runForSession: deny },
        registry: {
          register: (caste) => {
            registry.push(["register", caste]);
            return { id: "nurse" };
          },
          setStatus: (id, status) => registry.push(["status", id, status]),
          setDetail: (id, text) => {
            assert.equal(id, "nurse");
            details.push(text);
          },
          unregister: (id, reason) => registry.push(["unregister", id, reason]),
        },
      });
      const tick = () => {
        const work = scheduler.tick(join(fs.root, "sessions"));
        owned.push(work);
        return work;
      };
      async function seed(title, idleDays, manual = false, uses = 0) {
        const card = await store.save({
          scope: "user",
          type: "reference",
          title,
          content: `保留原内容 ${title} 😀`,
          manual,
        });
        const db = [...state.databases].find((database) => database.isOpen);
        db.prepare("UPDATE cards SET last_used = ?, usage_count = ? WHERE id = ?").run(
          NOW - idleDays * DAY,
          uses,
          card.id,
        );
        const row = db.prepare("SELECT * FROM cards WHERE id = ?").get(card.id);
        return { card, path: row.path, db };
      }
      try {
        await body({ fs, store, seed, tick, gates, details, registry });
      } finally {
        for (const gate of gates) gate.resolve();
        await Promise.allSettled(owned);
        fs.afterRead = undefined;
        const errors = [];
        try {
          store.close();
        } catch (error) {
          errors.push(error);
        }
        for (const db of state.databases) {
          try {
            if (db.isOpen) db.close();
          } catch (error) {
            errors.push(error);
          }
        }
        state.databases.clear();
        delete process.env.CODANT_MEMORY;
        if (errors.length) throw new AggregateError(errors, "Usage fixture close failed");
      }
    }

    await t.test(
      "archives unused cards without losing bytes and preserves ineligible cards",
      async () => {
        await fresh(async ({ fs, seed, tick, details, registry }) => {
          const old = await seed("三十天之外", 30 + 1 / DAY),
            ancient = await seed("四百天", 400);
          const boundary = await seed("刚满三十天", 30),
            manual = await seed("手写卡", 400, true);
          const recent = await seed("近期", 2),
            used = await seed("已有使用", 400, false, 1);
          const protectedCards = [boundary, manual, recent, used];
          for (const item of [old, ancient])
            fs.put(
              item.path,
              Buffer.from("\uFEFF" + fs.readSync(item.path, "utf8").replaceAll("\n", "\r\n")),
            );
          const originals = new Map(
            [old, ancient, ...protectedCards].map(({ path }) => [path, fs.readSync(path)]),
          );
          const archive = fs.put(
            join(fs.root, "memory", "user", "archive", "card-existing", "prior.md"),
            "既有归档原文\r\n",
          );
          const audit = fs.put(
            join(fs.root, "sessions", "chat-original.jsonl"),
            '{"role":"user","content":"原始对话"}\r\n',
          );
          const arc = fs.put(
            join(fs.root, "sessions", "chat-original.arc-1.jsonl"),
            fs.readSync(audit),
          );
          const preserved = new Map([archive, audit, arc].map((path) => [path, fs.readSync(path)]));
          fs.calls.length = 0;
          assert.deepEqual(await tick(), { enqueued: 0, done: 0, failed: 0, pruned: 2 });
          assert.equal(details.at(-1), "整理完成（巩固 0/失败 0/归档 2）");
          successDetail = details.at(-1);
          assert.deepEqual(registry.at(-1), ["unregister", "nurse", "completed"]);
          for (const item of [old, ancient]) {
            const move = fs.calls.find(
              ([method, from]) => method === "rename" && from === item.path,
            );
            assert.ok(move && !fs.files.has(item.path));
            assert.deepEqual(fs.readSync(move[2]), originals.get(item.path));
            assert.equal(
              item.db.prepare("SELECT id FROM cards WHERE id = ?").get(item.card.id),
              undefined,
            );
            assert.equal(
              item.db.prepare("SELECT id FROM cards_search WHERE id = ?").get(item.card.id),
              undefined,
            );
          }
          for (const item of protectedCards) {
            assert.deepEqual(fs.readSync(item.path), originals.get(item.path));
            assert.ok(
              item.db.prepare("SELECT id FROM cards_search WHERE id = ?").get(item.card.id),
            );
          }
          for (const [path, bytes] of preserved) assert.deepEqual(fs.readSync(path), bytes);
          assert.equal(fs.calls.filter(([method]) => method === "rename").length, 2);
        });
      },
    );

    await t.test(
      "rechecks usage/write gates and does not report failed archival as success",
      async () => {
        for (const mode of ["mark-used", "write-off-early", "write-off-late", "rename-failure"]) {
          await fresh(async ({ fs, store, seed, tick, gates, details, registry }) => {
            const { card, path, db } = await seed(mode, 400),
              bytes = fs.readSync(path);
            if (mode === "write-off-early") await store.setEnabled(false);
            if (mode === "rename-failure") fs.renameError = fail("EACCES");
            const reached = deferred(),
              release = deferred();
            gates.push(release);
            if (mode === "mark-used" || mode === "write-off-late")
              fs.afterRead = async (file) => {
                if (file !== path) return;
                fs.afterRead = undefined;
                reached.resolve();
                await release.promise;
              };
            fs.calls.length = 0;
            const work = tick();
            if (mode === "mark-used" || mode === "write-off-late") {
              await entered(reached, work);
              if (mode === "mark-used") store.markUsed(card.id);
              else process.env.CODANT_MEMORY = "off";
              release.resolve();
            }
            assert.equal((await work).pruned, 0, mode);
            assert.deepEqual(fs.readSync(path), bytes, mode);
            const row = db.prepare("SELECT * FROM cards WHERE id = ?").get(card.id);
            assert.ok(row && db.prepare("SELECT id FROM cards_search WHERE id = ?").get(card.id));
            assert.equal(row.usage_count, mode === "mark-used" ? 1 : 0);
            if (mode === "mark-used") assert.equal(row.last_used, NOW);
            assert.equal(
              fs.calls.filter(([method]) => method === "rename").length,
              mode === "rename-failure" ? 1 : 0,
            );
            if (mode === "write-off-early") assert.equal(fs.calls.length, 0);
            assert.equal(details.at(-1), "整理完成（巩固 0/失败 0/归档 0）");
            assert.deepEqual(registry.at(-1), ["unregister", "nurse", "completed"]);
          });
        }
      },
    );
    await t.test("actual View/Ink shows the scheduler's archival completion text", async () => {
      assert.equal(typeof successDetail, "string");
      const previousDev = process.env.DEV,
        previousColor = process.env.NO_COLOR;
      const renderState = { loaded: new Set(), denied: 0 };
      let renderLoader;
      try {
        process.env.DEV = "false";
        process.env.NO_COLOR = "1";
        renderLoader = installRender(renderState);
        const tui = new URL("cli/src/tui/", renderLoader.packages);
        const { fitScreenModel, TuiView } = await import(new URL("view.tsx", tui));
        const { computeLayout } = await import(new URL("layout.ts", tui));
        const { createElement } = await import("react"),
          { renderToString } = await import("ink");
        const model = fitScreenModel({
          layout: computeLayout({ columns: 100, rows: 28, hasMessages: false }),
          ascii: true,
          accent: undefined,
          brandFrame: 0,
          cwd: "fixture",
          version: "fixture",
          probe: { status: "ok", instanceId: "fixture" },
          messages: [],
          messageScroll: 0,
          draftLines: [{ text: "" }],
          cursorVisual: { row: 0, column: 0 },
          pasteMode: false,
          mentionPanel: undefined,
          approval: undefined,
          helpOpen: false,
          helpScroll: 0,
          statusOpen: false,
          contextOpen: false,
          compactCount: 0,
          contextData: undefined,
          memoryOpen: false,
          sessionsOpen: false,
          sessionList: [],
          sessionCursor: 0,
          swarmOpen: true,
          swarm: {
            loaded: true,
            tasks: [],
            pheromones: [],
            ants: [
              {
                id: "nurse",
                caste: "nurse",
                status: "running",
                depth: 0,
                detail: successDetail,
                lastActiveAt: NOW,
              },
            ],
          },
          exitConfirm: false,
          screenReader: false,
        });
        // Ink releases its offscreen React/Yoga root synchronously; no terminal is mounted.
        const text = renderToString(createElement(TuiView, { model }), { columns: 100 });
        assert.ok(text.includes("归档 2"));
        assert.ok(!text.includes("清理"));
        assert.equal(renderState.denied, 0);
        assert.ok(
          [...renderState.loaded].every((url) => url.startsWith(tui.href)),
          "No core/API render imports",
        );
        const frames = await mkdtemp(join(tmpdir(), "codant-ddd14-usage-frames-"));
        const path = join(frames, "archived.txt");
        await writeFile(path, text, { flag: "wx" });
        t.diagnostic("Retained archival frame: " + path);
        t.diagnostic(
          "Actual UI sources: " +
            [...renderState.loaded]
              .map((url) => url.slice(tui.href.length))
              .sort()
              .join(", "),
        );
      } finally {
        renderLoader?.restore();
        if (previousDev === undefined) delete process.env.DEV;
        else process.env.DEV = previousDev;
        if (previousColor === undefined) delete process.env.NO_COLOR;
        else process.env.NO_COLOR = previousColor;
      }
    });
    assert.deepEqual([...state.loaded].sort(), [...loader.allowed].sort());
    assert.equal(state.denied, 0);
  } finally {
    try {
      for (const db of state.databases) if (db.isOpen) db.close();
    } finally {
      Date.now = now;
      if (memoryEnv === undefined) delete process.env.CODANT_MEMORY;
      else process.env.CODANT_MEMORY = memoryEnv;
      loader.restore();
    }
  }
});
