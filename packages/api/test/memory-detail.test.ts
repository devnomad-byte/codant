import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import type * as ChildProcess from "node:child_process";
import type * as Net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LogReadCloseError, requestMemoryDetail } from "../src/log-query.js";
import { LogReader } from "../src/log-reader.js";
import { DefaultSwarmOwner } from "../src/default-swarm-owner.js";
import { MemoryDetailReader } from "../src/memory-detail-reader.js";
import { memoryDetailRecordSchema } from "../src/memory-detail-schema.js";
import { RuntimeLogs } from "../src/runtime-logs.js";

const blocked = vi.hoisted(() => () => {
  throw new Error("Network and subprocesses are forbidden in this fixture");
});
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createConnection: blocked,
  connect: blocked,
}));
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

// One fresh fixture per test. Preserve the entire directory on any assertion or
// close failure; otherwise remove only this exact child after every owner closes.
async function withFixture(run: (root: string) => Promise<void>): Promise<void> {
  const parent = realpathSync(resolve(tmpdir()));
  if (process.platform === "win32") {
    const required = process.env.CODANT_TEST_FIXTURE_ROOT;
    if (
      required === undefined ||
      !isAbsolute(required) ||
      parent === parse(parent).root ||
      parent.toLowerCase() !== resolve(required).toLowerCase()
    )
      throw new Error("Set TEMP, TMP and CODANT_TEST_FIXTURE_ROOT to the same dedicated directory");
  }
  const root = mkdtempSync(join(parent, "codant-memory-detail-"));
  if (process.platform !== "win32") chmodSync(root, 0o700);
  let finished = false;
  try {
    await run(root);
    finished = true;
  } finally {
    if (finished) {
      const actual = realpathSync(root);
      const key = (path: string): string =>
        process.platform === "win32" ? path.toLowerCase() : path;
      if (key(actual) !== key(root) || key(dirname(actual)) !== key(realpathSync(parent)))
        throw new Error("Refusing to clean a memory detail fixture outside its original parent");
      rmSync(actual, { recursive: true, force: false });
    }
  }
}

function file(root: string, runId: string): string {
  return join(root, "logs", "memory-details", runId.slice(0, 2), `${runId}.jsonl`);
}

function detail(runId: string) {
  return {
    kind: "memory-phase1" as const,
    jobId: "sha256-v1:" + "a".repeat(64),
    runId,
    phase: "extract" as const,
    reason: "extract_response_invalid" as const,
    finishReason: "length" as const,
    observedToolCalls: null,
  };
}

/** A failed read must not hide an unconfirmed original file close. */
async function rejectedRead(operation: Promise<unknown>): Promise<Error> {
  let caught: unknown;
  try {
    await operation;
  } catch (error) {
    caught = error;
  }
  if (caught instanceof LogReadCloseError) throw caught;
  if (!(caught instanceof Error)) throw new Error("Expected a failed fixture read");
  return caught;
}

beforeEach(() => {
  vi.stubGlobal("fetch", blocked);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("memory detail durable local reader", () => {
  it("persists the owner's safe model detail beside the unchanged legacy diagnostic", async () => {
    await withFixture(async (root) => {
      const logs = new RuntimeLogs(root);
      const fatal = vi.fn();
      const owner = new DefaultSwarmOwner(fatal, logs);
      const runId = randomUUID();
      const jobId = "sha256-v1:" + "b".repeat(64);
      const secret = "fixture-private-cause-not-for-output";
      try {
        owner.handleMemoryDegraded({
          reason: "job_failed",
          message: "fixture memory failure",
          cause: new Error(secret),
          failure: {
            kind: "memory-task",
            jobId,
            runId,
            reason: "consolidate_response_invalid",
            modelDetail: { phase: "consolidate", finishReason: "length", observedToolCalls: null },
          },
        });
        await logs.drain();
        expect(logs.status()).toMatchObject({
          state: "ready",
          confirmed: 2,
          pending: 0,
          unconfirmed: 0,
        });
        expect(await requestMemoryDetail(runId, root)).toMatchObject({
          kind: "memory-task",
          jobId,
          runId,
          phase: "consolidate",
          reason: "consolidate_response_invalid",
          finishReason: "length",
          observedToolCalls: null,
        });
        const page = await logs.list({ kind: "daemon", limit: 16 });
        expect(page.data).toHaveLength(1);
        expect(page.data[0]?.record).toMatchObject({
          source: "daemon",
          code: "diagnostic",
          diagnostic: {
            component: "memory",
            reason: "job_failed",
            failure: { kind: "memory-task", jobId, runId, reason: "consolidate_response_invalid" },
          },
        });
        expect(JSON.stringify(page.data)).not.toContain("modelDetail");
        expect(JSON.stringify(page.data)).not.toContain(secret);
        expect(readFileSync(file(root, runId), "utf8")).not.toContain(secret);
        expect(fatal).not.toHaveBeenCalled();
      } finally {
        await owner.close();
        if (!owner.resourcesConfirmed) throw new Error("Original owner close was not confirmed");
        await logs.close();
      }
      expect(logs.physicallyClosed).toBe(true);
    });
  }, 20_000);

  it("writes bounded safe details on a fresh root while old daemon logs remain readable", async () => {
    await withFixture(async (root) => {
      const logs = new RuntimeLogs(root);
      try {
        const first = randomUUID(),
          second = randomUUID(),
          third = randomUUID();
        const firstDetail = detail(first);
        // This is deliberately first: the production writer must create every level.
        logs.memoryDetail(firstDetail);
        logs.memoryDetail({ ...detail(second), finishReason: "tool_use", observedToolCalls: true });
        logs.memoryDetail({ ...detail(third), finishReason: null, observedToolCalls: null });
        const secret = "fixture-private-token-not-for-output";
        const rejected = randomUUID();
        logs.memoryDetail({ ...detail(rejected), secret });
        logs.daemon("ready");
        logs.memoryDiagnostic({
          component: "memory",
          reason: "job_failed",
          failure: {
            kind: firstDetail.kind,
            jobId: firstDetail.jobId,
            runId: firstDetail.runId,
            reason: firstDetail.reason,
          },
        });
        await logs.drain();
        expect(logs.status()).toMatchObject({
          state: "failed",
          reason: "invalid_record",
          confirmed: 5,
          dropped: 1,
          pending: 0,
          unconfirmed: 0,
        });

        const a = await requestMemoryDetail(first.toUpperCase(), root);
        expect(a).toMatchObject({ ...firstDetail, source: "memory-detail", version: 1 });
        const b = await requestMemoryDetail(second, root);
        expect(b).toMatchObject({ finishReason: "tool_use", observedToolCalls: true });
        const c = await requestMemoryDetail(third, root);
        expect(c).toMatchObject({ finishReason: null, observedToolCalls: null });
        expect(await requestMemoryDetail(rejected, root)).toBeNull();
        for (const id of [first, second, third]) {
          const bytes = readFileSync(file(root, id), "utf8");
          expect(bytes.endsWith("\n")).toBe(true);
          expect(bytes.indexOf("\n")).toBe(bytes.length - 1);
          expect(bytes).not.toContain(secret);
          expect(memoryDetailRecordSchema.parse(JSON.parse(bytes))).toMatchObject({ runId: id });
        }
        expect(existsSync(file(root, rejected))).toBe(false);

        const legacy = new LogReader(root);
        try {
          const page = await legacy.list({ kind: "daemon", limit: 16 });
          expect(page.data).toHaveLength(2);
          expect(page.data.map(({ record }) => record.source)).toEqual(["daemon", "daemon"]);
          const fileId = page.data[0]?.fileId;
          if (fileId === undefined) throw new Error("Expected original daemon log");
          const read = await legacy.read({ fileId });
          expect(read.content).toContain(first);
          expect(read.content).not.toContain(secret);
          expect(read.content).not.toContain("memory-detail");
        } finally {
          await legacy.close();
        }
      } finally {
        await logs.close();
      }
      expect(logs.physicallyClosed).toBe(true);
    });
  }, 20_000);

  it("distinguishes missing details from incomplete and non-whitelisted files", async () => {
    await withFixture(async (root) => {
      const logs = new RuntimeLogs(root);
      const good = randomUUID();
      try {
        logs.memoryDetail(detail(good));
        await logs.drain();
        expect(logs.status()).toMatchObject({ state: "ready", confirmed: 1, unconfirmed: 0 });
      } finally {
        await logs.close();
      }
      expect(logs.physicallyClosed).toBe(true);
      const missing = good.slice(0, -1) + (good.endsWith("0") ? "1" : "0");
      expect(await requestMemoryDetail(missing, root)).toBeNull();

      const partial = randomUUID(),
        corrupt = randomUUID();
      for (const id of [partial, corrupt]) {
        const folder = dirname(file(root, id));
        mkdirSync(folder, { recursive: true, mode: 0o700 });
      }
      writeFileSync(file(root, partial), '{"version":1', { flag: "wx", mode: 0o600 });
      const observed = await requestMemoryDetail(good, root);
      if (observed === null) throw new Error("Expected confirmed fixture detail");
      const sentinel = "fixture-private-token-not-for-output";
      writeFileSync(
        file(root, corrupt),
        JSON.stringify({ ...observed, runId: corrupt, sentinel }) + "\n",
        {
          flag: "wx",
          mode: 0o600,
        },
      );
      const incomplete = await rejectedRead(requestMemoryDetail(partial, root));
      expect(incomplete.message).toContain("未确认");
      const invalid = await rejectedRead(requestMemoryDetail(corrupt, root));
      expect(invalid.message).toContain("白名单");
      expect(invalid.message).not.toContain(sentinel);
      const reader = new MemoryDetailReader(root);
      try {
        await expect(reader.read("../invalid")).rejects.toThrow("UUID");
      } finally {
        await reader.close();
      }
    });
  }, 20_000);

  it("preserves an existing run on collision and continues writing old daemon logs", async () => {
    await withFixture(async (root) => {
      const logs = new RuntimeLogs(root);
      const runId = randomUUID();
      try {
        logs.memoryDetail(detail(runId));
        await logs.drain();
        const original = readFileSync(file(root, runId));
        logs.memoryDetail({ ...detail(runId), finishReason: "pause" });
        await logs.drain();
        expect(logs.status()).toMatchObject({
          state: "failed",
          reason: "io_failed",
          dropped: 1,
          unconfirmed: 0,
        });
        const other = randomUUID();
        logs.memoryDetail({ ...detail(other), finishReason: "pause", observedToolCalls: false });
        await logs.drain();
        expect(await requestMemoryDetail(other, root)).toMatchObject({
          finishReason: "pause",
          observedToolCalls: false,
        });
        logs.daemon("ready");
        await logs.drain();
        expect(readFileSync(file(root, runId))).toEqual(original);
        expect(await requestMemoryDetail(runId, root)).toMatchObject({ finishReason: "length" });
        const page = await logs.list({ kind: "daemon", limit: 16 });
        expect(page.data).toHaveLength(1);
        expect(page.data[0]?.record).toMatchObject({ source: "daemon", code: "ready" });
        expect(logs.status()).toMatchObject({
          state: "failed",
          reason: "io_failed",
          confirmed: 3,
          dropped: 1,
          unconfirmed: 0,
        });
      } finally {
        await logs.close();
      }
      expect(logs.physicallyClosed).toBe(true);
    });
  }, 20_000);
});
