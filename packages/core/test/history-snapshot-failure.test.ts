import assert from "node:assert/strict";
import type { BigIntStats } from "node:fs";
import type * as Files from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { it, vi } from "vitest";

import { snapshotHistory } from "../src/ant/history-snapshot.js";
import { HistorySource, historySegmentsDirectory } from "../src/ant/history-source.js";
import { ModelViewFiles } from "../src/ant/model-view.js";
import { ConfigError } from "../src/model/types.js";

interface RamHandle {
  readonly file: FileHandle;
  attempts: number;
  confirmed: boolean;
}
interface RamIndex {
  append(payload: string): Promise<void>;
  drain(): Promise<void>;
}
interface Fixture {
  readonly dir: string;
  readonly id: string;
  readonly target: string;
  readonly views: ModelViewFiles;
  readonly source: RamHandle;
  readonly output: RamHandle;
  readonly info: BigIntStats;
  readonly original: unknown;
  readonly sourceFailure: Error;
  readonly outputFailure: Error;
  readonly faults: { append: boolean; sourceClose: boolean; outputClose: boolean };
  readonly opens: string[];
  readonly appends: string[];
  index: RamIndex | undefined;
  indexDrains: number;
  sourceOpens: number;
  sourceCloses: number;
}
const io = vi.hoisted(() => ({
  active: undefined as Fixture | undefined,
  denied: [] as unknown[],
  deny(): never {
    const cause = new Error("Snapshot failure fixture forbids external IO");
    io.denied.push(cause);
    throw cause;
  },
  block(source: Record<string, unknown>): Record<string, unknown> {
    const result = Object.fromEntries(
      Object.entries(source).map(([key, value]) => [
        key,
        typeof value === "function" ? io.deny : value,
      ]),
    );
    if ("promises" in source)
      result.promises = io.block(source.promises as Record<string, unknown>);
    if ("realpath" in result) Object.assign(result.realpath as object, { native: io.deny });
    return { ...result, default: result };
  },
}));
vi.mock("node:fs", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("node:fs/promises", async (original) => ({
  ...io.block(await original<typeof Files>()),
  async open(path: string, mode: string, permissions?: number) {
    const f = io.active;
    if (!f) return io.deny();
    f.opens.push(path);
    if (path === join(f.dir, f.id + ".jsonl") && mode === "r") {
      assert.equal(permissions, undefined);
      return f.source.file;
    }
    if (path === f.target && mode === "wx") {
      assert.equal(permissions, 0o600);
      return f.output.file;
    }
    return io.deny();
  },
  async readdir(path: string) {
    assert.equal(path, io.active?.dir);
    return [];
  },
  async mkdir(path: string, options: unknown) {
    assert.ok(io.active);
    assert.equal(path, historySegmentsDirectory(io.active.target));
    assert.deepEqual(options, { recursive: true });
  },
  async lstat(path: string) {
    const f = io.active;
    if (!f) return io.deny();
    if (path === f.target) return f.info;
    if ([join(f.dir, ".segments"), historySegmentsDirectory(f.target)].includes(path))
      return { isDirectory: () => true, isSymbolicLink: () => false };
    return io.deny();
  },
}));
vi.mock("node:child_process", async (original) =>
  io.block(await original<Record<string, unknown>>()),
);
vi.mock("node:net", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("node:http", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("node:https", async (original) => io.block(await original<Record<string, unknown>>()));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: io.deny }));
vi.mock("../src/ant/history-append-file.js", () => ({
  HistoryAppendFile: class implements RamIndex {
    readonly fixture: Fixture;
    constructor(dir: string, id: string) {
      assert.ok(io.active);
      this.fixture = io.active;
      assert.equal(dir, historySegmentsDirectory(this.fixture.target));
      assert.equal(id, "index");
      assert.equal(this.fixture.index, undefined);
      this.fixture.index = this;
    }
    async append(payload: string) {
      this.fixture.appends.push(payload);
      if (this.fixture.faults.append) throw this.fixture.original;
    }
    async drain() {
      this.fixture.indexDrains++;
    }
  },
}));

async function fixture(
  original: unknown,
  mode: "combined" | "operation" | "close",
  run: (f: Fixture, error: unknown) => void,
): Promise<void> {
  assert.equal(io.active, undefined);
  const faults = {
    append: mode !== "close",
    sourceClose: mode !== "operation",
    outputClose: mode === "combined",
  };
  const sourceFailure = new Error("RAM source close"),
    outputFailure = new Error("RAM output close");
  // These handles never reach the host filesystem. The real ModelViewFiles owns both.
  const handle = (kind: "sourceClose" | "outputClose", failure: Error): RamHandle => {
    const state: RamHandle = {
      attempts: 0,
      confirmed: false,
      file: {
        stat: async () => info,
        sync: async () => undefined,
        writeFile: io.deny,
        close: async () => {
          state.attempts++;
          if (faults[kind]) throw failure;
          state.confirmed = true;
        },
      } as unknown as FileHandle,
    };
    return state;
  };
  const info = {
    size: 0n,
    dev: 1n,
    ino: 2n,
    mtimeNs: 3n,
    ctimeNs: 3n,
    isFile: () => true,
    isSymbolicLink: () => false,
  } as BigIntStats;
  const dir = resolve("ram-snapshot-only"),
    id = "original-session",
    views = new ModelViewFiles();
  const f: Fixture = {
    dir,
    id,
    target: join(dir, id + ".arc-1.jsonl"),
    views,
    source: handle("sourceClose", sourceFailure),
    output: handle("outputClose", outputFailure),
    info,
    original,
    sourceFailure,
    outputFailure,
    faults,
    opens: [],
    appends: [],
    index: undefined,
    indexDrains: 0,
    sourceOpens: 0,
    sourceCloses: 0,
  };
  io.active = f;
  vi.stubGlobal("fetch", io.deny);
  const source = {
    stat: () => f.source.file.stat({ bigint: true }),
    close: () => {
      f.sourceCloses++;
      return views.close(f.source.file);
    },
  };
  const open = vi.spyOn(HistorySource, "open").mockImplementation(async (path, owner) => {
    f.sourceOpens++;
    assert.equal(owner, views);
    assert.equal(await owner.open(path, "r", id), f.source.file);
    return source as unknown as HistorySource;
  });
  const retain = vi.spyOn(views, "retainHistorySettlement");
  let operation: { cause: unknown } | undefined;
  try {
    let caught: { cause: unknown } | undefined;
    try {
      await snapshotHistory(dir, id, views);
    } catch (cause) {
      caught = { cause };
    }
    assert.ok(caught, "The original snapshot promise must reject");
    assert.ok(f.index, "Inject only after the original output and index exist");
    assert.equal(f.sourceOpens, 1);
    assert.equal(f.sourceCloses, 1);
    assert.deepEqual(f.opens, [join(dir, id + ".jsonl"), f.target]);
    assert.equal(f.source.attempts, 1);
    assert.equal(f.output.attempts, 1);
    assert.equal(views.hasUnconfirmedClose, true);
    assert.equal(views.hasUnconfirmedCloseFor(id), true);
    if (mode !== "close") {
      assert.deepEqual(retain.mock.calls, [[f.index, id]]);
      assert.equal(f.indexDrains, 0);
    } else {
      assert.equal(retain.mock.calls.length, 0);
      assert.equal(f.indexDrains, 1);
    }
    run(f, caught.cause);
  } catch (cause) {
    operation = { cause };
    throw cause;
  } finally {
    faults.append = faults.sourceClose = faults.outputClose = false;
    try {
      assert.deepEqual(await views.drain(), []);
      await source.close();
      assert.equal(f.source.confirmed, true);
      assert.equal(f.output.confirmed, true);
      assert.equal(f.source.attempts, mode === "operation" ? 1 : 2);
      assert.equal(f.output.attempts, mode === "combined" ? 2 : 1);
      assert.equal(f.sourceOpens, 1, "Explicit confirmation must not reopen the original source");
      assert.equal(f.opens.length, 2, "No replacement handle may conceal the original close");
      assert.equal(f.indexDrains, 1, "The same original index is settled once");
      assert.equal(views.hasUnconfirmedClose, false);
      assert.deepEqual(io.denied, []);
    } catch (cleanup) {
      if (operation !== undefined)
        throw new AggregateError([operation.cause, cleanup], "Snapshot fixture cleanup failed", {
          cause: operation.cause,
        });
      throw cleanup;
    } finally {
      open.mockRestore();
      retain.mockRestore();
      vi.unstubAllGlobals();
      io.active = undefined;
    }
  }
}

it.each([new Error("RAM original index append"), null, undefined])(
  "preserves primary %s together with both original close failures",
  async (original) => {
    await fixture(original, "combined", (f, error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 3);
      const primary: unknown = error.errors[0];
      assert.ok(primary instanceof ConfigError);
      assert.equal(error.cause, primary);
      assert.equal(primary.cause, original);
      assert.equal(Object.hasOwn(primary, "cause"), true);
      assert.equal(error.errors[1], f.sourceFailure);
      assert.equal(error.errors[2], f.outputFailure);
      for (const value of [error, primary]) {
        assert.equal(Reflect.get(value, "modelViewFiles"), f.views);
        assert.equal(Reflect.get(value, "historySnapshotWriter"), f.index);
      }
    });
  },
);

it("preserves the operation-only wrapper when original closes succeed", async () => {
  const original = new Error("RAM append only");
  await fixture(original, "operation", (f, error) => {
    assert.ok(error instanceof ConfigError);
    assert.equal(error instanceof AggregateError, false);
    assert.equal(error.cause, original);
    assert.equal(Reflect.get(error, "modelViewFiles"), f.views);
    assert.equal(Reflect.get(error, "historySnapshotWriter"), f.index);
  });
});

it("keeps close-only failure distinct after a successful sealed snapshot", async () => {
  await fixture(undefined, "close", (f, error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [f.sourceFailure]);
    assert.equal(Object.hasOwn(error, "cause"), false);
    assert.equal(Reflect.get(error, "modelViewFiles"), f.views);
    assert.equal(Reflect.get(error, "historySnapshotWriter"), f.index);
    assert.equal(f.appends.length, 2);
    assert.equal(JSON.parse(f.appends[1] ?? "null").kind, "sealed");
  });
});
