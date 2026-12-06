/** Actual owner, daemon, log writer and public offline reader; resources/net are finite RAM.
 * File IO is restricted to the caller-provided acceptance fixture. No model, native helper,
 * external connection or command runs; daemon removes only its own new lock on confirmed close.
 */
import { EventEmitter } from "node:events";
import type * as Net from "node:net";
import type * as ChildProcess from "node:child_process";
import { lstat, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BusStorageError } from "@codant/core/bus";
import type { SandboxRuntime } from "@codant/core/sandbox";
import { DaemonCloseError, startDaemon } from "../src/daemon.js";
import type { Daemon } from "../src/daemon.js";
import { DefaultSwarmOwner } from "../src/default-swarm-owner.js";
import { requestLogQuery } from "../src/log-query.js";
import { RuntimeLogs } from "../src/runtime-logs.js";
import type { LogRecord } from "../src/log-protocol.js";

const ram = vi.hoisted(() => ({
  ready: false,
  failure: new Error("synthetic-private-shutdown-content"),
  owner: undefined as DefaultSwarmOwner | undefined,
  logs: undefined as RuntimeLogs | undefined,
  unexpected: [] as Error[],
  deny(): never {
    const failure = new Error("External operation denied in shutdown diagnostics fixture");
    this.unexpected.push(failure);
    throw failure;
  },
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  createServer: () => {
    const server = new EventEmitter();
    return Object.assign(server, {
      listen: (_endpoint: string, ready: () => void) => ready(),
      close: (done: (error?: Error) => void) => {
        server.emit("close");
        done();
      },
    });
  },
  connect: () => ram.deny(),
  createConnection: () => ram.deny(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: () => ram.deny(),
  spawnSync: () => ram.deny(),
  exec: () => ram.deny(),
  execSync: () => ram.deny(),
  execFile: () => ram.deny(),
  execFileSync: () => ram.deny(),
  fork: () => ram.deny(),
}));
vi.mock("../src/connection.js", () => ({ acceptConnection: () => ram.deny() }));
vi.mock("../src/default-swarm.js", () => ({
  createDefaultSwarm: async (
    _directory: string,
    onFatal: (error: Error) => void,
    _importer: unknown,
    logs: RuntimeLogs,
  ) => {
    const owner = new DefaultSwarmOwner(onFatal, logs);
    // Only the sandbox stop/drain port is replaced; original owner close remains in use.
    owner.sandbox = {
      stop: () => undefined,
      hasActiveWork: false,
      drain: () => (ram.ready ? Promise.resolve() : Promise.reject(ram.failure)),
    } as unknown as SandboxRuntime;
    ram.owner = owner;
    ram.logs = logs;
    const current = cases.at(-1);
    if (current) {
      current.owner = owner;
      current.logs = logs;
    }
    return {
      swarm: {},
      get hasActiveWork() {
        return owner.hasActiveWork;
      },
      get resourcesConfirmed() {
        return owner.resourcesConfirmed;
      },
      close: () => owner.close(),
    };
  },
}));

interface OriginalCase {
  root: string;
  confirmed: boolean;
  daemon?: Daemon;
  owner?: DefaultSwarmOwner;
  logs?: RuntimeLogs;
  starting?: Promise<Daemon>;
  closed?: Promise<void>;
  close?: Promise<void>;
  failure?: unknown;
}
const cases: OriginalCase[] = [];
let evidence: string;
beforeEach(async () => {
  if (cases.some((item) => !item.confirmed))
    throw new Error("Previous original fixture remains unconfirmed; no new work admitted");
  ram.ready = false;
  ram.owner = undefined;
  ram.logs = undefined;
  const provided = process.env.CODANT_ACCEPTANCE_EVIDENCE_DIR;
  if (!provided || !isAbsolute(provided))
    throw new Error("Set CODANT_ACCEPTANCE_EVIDENCE_DIR to the absolute dedicated fixture path");
  evidence = resolve(provided);
  expect(basename(evidence)).toMatch(/^codant-shutdown-diagnostics-FIRST-[A-Za-z0-9]+$/u);
  expect(resolve(await realpath(evidence))).toBe(evidence);
  expect((await lstat(evidence)).isSymbolicLink()).toBe(false);
  vi.stubGlobal("fetch", () => ram.deny());
  vi.spyOn(process.stderr, "write").mockImplementation((_chunk, encodingOrCallback, callback) => {
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    done?.();
    return true;
  });
});
afterEach(() => {
  expect(ram.unexpected).toEqual([]);
  expect(cases.every((item) => item.confirmed)).toBe(true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function containsOriginal(error: unknown, original: unknown): boolean {
  return (
    error === original ||
    (error instanceof AggregateError &&
      error.errors.some((item) => containsOriginal(item, original)))
  );
}
async function logRecords(root: string): Promise<LogRecord[]> {
  const records: LogRecord[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 8; page++) {
    const result = await requestLogQuery(
      "log/list",
      { kind: "daemon", limit: 16, ...(cursor === undefined ? {} : { cursor }) },
      { offline: true, dataDirectory: root },
    );
    for (const item of result.data) records.push(item.record);
    if (result.nextCursor === null) {
      if (result.data[0]) {
        const read = await requestLogQuery(
          "log/read",
          { fileId: result.data[0].fileId },
          { offline: true, dataDirectory: root },
        );
        expect(read.content).not.toContain(ram.failure.message);
        expect(read.nextCursor).toBeNull();
      }
      return records;
    }
    expect(result.nextCursor).not.toBe(cursor);
    cursor = result.nextCursor;
  }
  throw new Error("Diagnostic fixture exceeded bounded public pagination");
}

it("persists the failed resource/phase, keeps the original cause and lock until that owner closes", async () => {
  const root = await mkdtemp(join(evidence, "resource-"));
  const item: OriginalCase = { root, confirmed: false };
  cases.push(item);
  item.starting = startDaemon({ dataDirectory: root, idleExitMs: 0 });
  const daemon = await item.starting.catch((error: unknown) => {
    item.failure = error;
    throw error;
  });
  item.daemon = daemon;
  item.closed = daemon.closed;
  const closed = daemon.closed.catch((error: unknown) => error);
  ram.logs?.memoryDiagnostic({ component: "memory", reason: "registry_unavailable" });
  item.close = daemon.close();
  const failure: unknown = await item.close.catch((error: unknown) => error);
  item.failure = failure;
  expect(failure).toBeInstanceOf(DaemonCloseError);
  expect(containsOriginal(failure, ram.failure)).toBe(true);
  expect(await closed).toBe(failure);
  expect(ram.owner?.resourcesConfirmed).toBe(false);
  expect((await lstat(join(root, "run/daemon.lock"))).isFile()).toBe(true);
  await ram.logs?.drain();
  const records = await logRecords(root);
  expect(records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "diagnostic",
        diagnostic: expect.objectContaining({
          component: "shutdown",
          resource: "sandbox",
          phase: "drain",
          reason: "rejected",
        }),
      }),
      expect.objectContaining({
        diagnostic: { component: "memory", reason: "registry_unavailable" },
      }),
    ]),
  );
  expect(JSON.stringify(records)).not.toContain(ram.failure.message);
  ram.ready = true;
  if (!(failure instanceof DaemonCloseError)) throw new Error("Original close capability missing");
  await failure.confirmClose();
  expect(ram.owner?.resourcesConfirmed).toBe(true);
  expect(ram.logs?.physicallyClosed).toBe(true);
  await expect(lstat(join(root, "run/daemon.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  item.confirmed = true;
  await writeFile(
    join(evidence, "RESOURCE-FAILURE-FIRST.json"),
    JSON.stringify({
      root,
      originalCausePreserved: true,
      retainedLockBeforeRecovery: true,
      records,
    }),
    { flag: "wx" },
  );
});

it("distinguishes a retained fatal failure from resources that physically closed", async () => {
  ram.ready = true;
  const root = await mkdtemp(join(evidence, "fatal-"));
  const item: OriginalCase = { root, confirmed: false };
  cases.push(item);
  item.starting = startDaemon({ dataDirectory: root, idleExitMs: 0 });
  const daemon = await item.starting.catch((error: unknown) => {
    item.failure = error;
    throw error;
  });
  item.daemon = daemon;
  item.closed = daemon.closed;
  const closed = daemon.closed.catch((error: unknown) => error);
  const original = new BusStorageError(ram.failure);
  ram.owner?.handleFatal(original);
  const failure: unknown = await closed;
  item.failure = failure;
  expect(containsOriginal(failure, original)).toBe(true);
  expect(ram.owner?.resourcesConfirmed).toBe(true);
  expect(ram.logs?.physicallyClosed).toBe(true);
  await expect(lstat(join(root, "run/daemon.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  const records = await logRecords(root);
  expect(records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "diagnostic",
        diagnostic: expect.objectContaining({
          component: "shutdown",
          resource: "swarm",
          phase: "verify",
          reason: "fatal",
          resourcesConfirmed: true,
        }),
      }),
    ]),
  );
  expect(JSON.stringify(records)).not.toContain(ram.failure.message);
  item.confirmed = true;
  await writeFile(
    join(evidence, "FATAL-CLOSED-FIRST.json"),
    JSON.stringify({ root, originalFatalPreserved: true, resourcesConfirmed: true, records }),
    { flag: "wx" },
  );
});

it("keeps writer failure and closed-writer fallback limited to the safe projection", async () => {
  const root = await mkdtemp(join(evidence, "writer-"));
  const item: OriginalCase = { root, confirmed: false };
  cases.push(item);
  // A regular file blocks only this new fixture's log-directory creation.
  await writeFile(join(root, "logs"), "dedicated diagnostic fixture", { flag: "wx" });
  const logs = new RuntimeLogs(root);
  item.logs = logs;
  logs.shutdownDiagnostic({
    component: "shutdown",
    resource: "sandbox",
    phase: "drain",
    reason: "rejected",
  });
  logs.shutdownDiagnostic({
    component: "shutdown",
    resource: "swarm",
    phase: "verify",
    reason: "unconfirmed",
    resourcesConfirmed: false,
  });
  await logs.drain();
  expect(logs.status().reason).toBe("io_failed");
  await logs.close();
  expect(logs.physicallyClosed).toBe(true);
  logs.shutdownDiagnostic({
    component: "shutdown",
    resource: "daemon",
    phase: "verify",
    reason: "unconfirmed",
    resourcesConfirmed: false,
  });
  logs.shutdownDiagnostic({
    component: "shutdown",
    resource: "sandbox",
    phase: "drain",
    reason: "rejected",
    detail: ram.failure.message,
  });
  const output = vi
    .mocked(process.stderr.write)
    .mock.calls.map(([chunk]) => String(chunk))
    .join("");
  expect(output.match(/"component":"shutdown"/gu)).toHaveLength(3);
  expect(output).not.toContain(ram.failure.message);
  expect(output).not.toContain(root);
  item.confirmed = true;
  await writeFile(
    join(evidence, "WRITER-FALLBACK-FIRST.json"),
    JSON.stringify({
      root,
      resourcesClosed: true,
      safeFallbacks: 3,
      secretExcluded: true,
    }),
    { flag: "wx" },
  );
});
