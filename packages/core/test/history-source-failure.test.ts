import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, it, vi } from "vitest";

import {
  HistorySource,
  HistorySourceIdentityError,
  historyLogicalInfo,
  historySegmentsDirectory,
} from "../src/ant/history-source.js";
import type { HistorySourceFiles } from "../src/ant/history-source.js";

interface HandleState {
  readonly native: FileHandle;
  targeted: boolean;
  closeAttempts: number;
}
interface Fixture {
  readonly path: string;
  readonly files: HistorySourceFiles;
  readonly faults: { read: boolean; hash: boolean; close: boolean };
  readonly primary: Error;
  readonly closeFailure: Error;
  readonly records: HandleState[];
  readonly pending: Map<FileHandle, HandleState>;
  readonly sources: Set<HistorySource>;
  source(): Promise<HistorySource>;
}

async function fixture(run: (value: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "codant-history-source-failure-"));
  const path = join(root, "session.jsonl"),
    directory = historySegmentsDirectory(path);
  await mkdir(directory, { recursive: true });
  const raw = Buffer.from(JSON.stringify({ role: "user", content: "分段原文🙂" }) + "\n");
  await writeFile(path, raw, { flag: "wx" });
  const info = await stat(path, { bigint: true });
  const index = join(directory, "index.jsonl");
  const indexBytes = Buffer.from(
    JSON.stringify({
      version: 1,
      kind: "segment",
      sequence: 0,
      day: new Date(Number(info.mtimeMs)).toISOString().slice(0, 10),
      offset: 0,
      bytes: raw.length,
      dev: String(info.dev),
      ino: String(info.ino),
      sha256: createHash("sha256").update(raw).digest("hex"),
    }) + "\n",
  );
  await writeFile(index, indexBytes, { flag: "wx" });
  const hexOffset = indexBytes.indexOf('"sha256":"') + '"sha256":"'.length;
  assert.ok(hexOffset > 10);
  const allowed = new Set([resolve(path), resolve(index)]);
  const faults = { read: false, hash: false, close: false };
  const primary = Object.assign(new Error("fixture index read"), { code: "EACCES" });
  const closeFailure = Object.assign(new Error("fixture index close"), { code: "EIO" });
  const records: HandleState[] = [],
    pending = new Map<FileHandle, HandleState>();
  const sources = new Set<HistorySource>();
  const files: HistorySourceFiles = {
    async open(name, mode) {
      assert.equal(mode, "r");
      assert.ok(allowed.has(resolve(name)), "Only this fixture's base/index can be opened");
      const native = await open(name, mode);
      const state = { native, targeted: false, closeAttempts: 0 };
      const file = new Proxy(native, {
        get(target, property) {
          if (property === "then") return undefined;
          if (property === "fd") return target.fd;
          if (property === "stat") return target.stat.bind(target);
          if (property === "read") {
            return async (buffer: Uint8Array, offset: number, length: number, position: number) => {
              if (name === index && (faults.read || faults.hash || faults.close)) {
                state.targeted = true;
                if (faults.read) throw primary;
              }
              const result = await target.read(buffer, offset, length, position);
              if (
                name === index &&
                faults.hash &&
                hexOffset >= position &&
                hexOffset < position + result.bytesRead
              ) {
                const at = offset + hexOffset - position;
                // Alter a returned copy only; the original index remains untouched.
                buffer[at] = buffer[at] === 97 ? 98 : 97;
              }
              return result;
            };
          }
          throw new Error("Unreviewed file operation: " + String(property));
        },
      });
      records.push(state);
      pending.set(file, state);
      return file;
    },
    async close(file) {
      const state = pending.get(file);
      assert.ok(state, "Close must use the original FileHandle object");
      state.closeAttempts++;
      await state.native.close();
      if (faults.close && state.targeted) throw closeFailure;
      pending.delete(file);
    },
  };
  let failure: { error: unknown } | undefined;
  try {
    await run({
      path,
      files,
      faults,
      primary,
      closeFailure,
      records,
      pending,
      sources,
      async source() {
        const source = await HistorySource.open(path, files);
        sources.add(source);
        return source;
      },
    });
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    faults.read = faults.hash = faults.close = false;
    try {
      for (const source of sources) await source.close();
      assert.equal(pending.size, 0, "Original source must confirm every retained handle");
      assert.ok(records.every(({ native }) => native.fd === -1));
      assert.deepEqual(await readFile(path), raw);
      assert.deepEqual(await readFile(index), indexBytes);
    } catch (cleanup) {
      if (failure !== undefined)
        throw new AggregateError([failure.error, cleanup], "Fixture and release failed", {
          cause: failure.error,
        });
      throw cleanup;
    }
  }
}

describe("DDD11 segmented index and logical source double failures", () => {
  it.each(["read", "hash"] as const)(
    "retains original %s failure and failed-close ownership",
    async (kind) => {
      await fixture(async (f) => {
        const source = await f.source();
        f.faults[kind] = f.faults.close = true;
        await assert.rejects(
          async () => {
            for await (const row of source.segments()) void row;
          },
          (error: unknown) => {
            assert.ok(error instanceof AggregateError);
            const causes = error.errors as unknown[];
            assert.equal(causes.length, 2);
            if (kind === "read") assert.equal(causes[0], f.primary);
            else {
              assert.ok(causes[0] instanceof HistorySourceIdentityError);
              assert.match(causes[0].message, /索引捕获前缀变化/);
            }
            assert.equal(causes[1], f.closeFailure);
            assert.equal(error.cause, causes[0]);
            return true;
          },
        );
        const selected = f.records.filter((state) => state.targeted);
        assert.equal(selected.length, 1);
        assert.equal(f.pending.size, 1, "Post-close error remains logically unconfirmed");
        assert.equal(selected[0]?.native.fd, -1, "Injected error follows actual physical close");
        assert.equal(selected[0]?.closeAttempts, 1);
        const opened = f.records.length;
        f.faults.read = f.faults.hash = f.faults.close = false;
        await source.close();
        assert.equal(f.pending.size, 0);
        assert.equal(f.records.length, opened, "Confirmation must not reopen the source");
        assert.equal(selected[0]?.closeAttempts, 2);
      });
    },
  );

  it("keeps success, read-only failure and close-only failure distinct", async () => {
    for (const mode of ["success", "read", "close"] as const) {
      await fixture(async (f) => {
        const source = await f.source();
        if (mode !== "success") f.faults[mode] = true;
        const collect = async () => {
          const rows = [];
          for await (const row of source.segments()) rows.push(row);
          return rows;
        };
        if (mode === "success") {
          const rows = await collect();
          assert.equal(rows.length, 1);
          assert.equal(rows[0]?.sequence, 0);
        } else {
          const expected = mode === "read" ? f.primary : f.closeFailure;
          await assert.rejects(collect, (error: unknown) => error === expected);
        }
        f.faults.read = f.faults.close = false;
        const opened = f.records.length;
        await source.close();
        assert.equal(f.records.length, opened);
        assert.equal(f.pending.size, 0);
      });
    }
  });

  it("retains nullish stat causes and the same logical-info release callback", async () => {
    for (const primary of [new Error("fixture logical stat"), null, undefined]) {
      await fixture(async (f) => {
        const closeOriginal = HistorySource.prototype.close;
        const receivers: HistorySource[] = [];
        let rejectClose = true;
        let retained: { release: () => Promise<void>; failure: unknown } | undefined;
        const statSpy = vi.spyOn(HistorySource.prototype, "stat").mockRejectedValue(primary);
        const closeSpy = vi
          .spyOn(HistorySource.prototype, "close")
          .mockImplementation(async function (this: HistorySource) {
            receivers.push(this);
            f.sources.add(this);
            await closeOriginal.call(this);
            if (rejectClose) throw f.closeFailure;
          });
        try {
          let rejected = false,
            failure: unknown;
          try {
            await historyLogicalInfo(
              f.path,
              undefined,
              (release, error) => {
                assert.equal(retained, undefined);
                retained = { release, failure: error };
              },
              f.files,
            );
          } catch (error) {
            rejected = true;
            failure = error;
          }
          assert.equal(rejected, true, "Thrown undefined/null are still actual failures");
          assert.ok(failure instanceof AggregateError);
          const causes = failure.errors as unknown[];
          assert.equal(causes.length, 2);
          assert.equal(causes[0], primary);
          assert.equal(causes[1], f.closeFailure);
          assert.equal(failure.cause, primary);
          assert.ok(retained);
          assert.equal(retained.failure, failure);
          assert.equal(statSpy.mock.calls.length, 1);
          const opened = f.records.length;
          rejectClose = false;
          await retained.release();
          assert.equal(receivers.length, 2);
          assert.equal(receivers[0], receivers[1]);
          assert.equal(receivers[0], statSpy.mock.contexts[0]);
          assert.equal(f.records.length, opened);
          assert.equal(f.pending.size, 0);
        } finally {
          rejectClose = false;
          statSpy.mockRestore();
          closeSpy.mockRestore();
        }
      });
    }
  });
});
