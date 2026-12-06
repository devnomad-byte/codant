import type { ChildProcess, SpawnOptions } from "node:child_process";
import type * as ChildApi from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type * as NetApi from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { daemonPaths } from "@codant/api/client";
import { ensureDaemon, probeEndpoint, stopDaemon } from "../src/daemon-spawn.js";

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildApi>();
  return {
    ...actual,
    spawn: (command: string, args: readonly string[], options: SpawnOptions) => {
      const f = active();
      if (
        command !== process.execPath ||
        args.length !== 2 ||
        ![entry, join(f.data, "nonexistent.js")].includes(args[0] ?? "") ||
        args[1] !== "serve" ||
        options.detached !== true ||
        options.windowsHide !== true ||
        !Array.isArray(options.stdio) ||
        options.stdio.length !== 4 ||
        options.stdio[0] !== "ignore" ||
        options.stdio[1] !== "ignore" ||
        options.stdio[2] !== "ignore" ||
        options.stdio[3] !== "pipe" ||
        options.env?.CODANT_INTERNAL_STARTUP_CHANNEL_V1 !== "1" ||
        options.env?.CODANT_DATA_DIR !== f.data ||
        options.env.CODANT_CONFIG_FILE !== join(f.root, "config.toml") ||
        options.env.CODANT_AUTH_FILE !== join(f.root, "auth.toml") ||
        process.cwd() !== f.root
      )
        return forbidden();
      const child = actual.spawn(command, args, options);
      const row: ChildOwner = {
        child,
        closed: false,
        code: null,
        signal: null,
        errors: [],
        firstClose: Promise.resolve(),
      };
      row.firstClose = new Promise<void>((done) => {
        child.once("close", (code, signal) => {
          row.closed = true;
          row.code = code;
          row.signal = signal;
          done();
        });
      });
      void row.firstClose.then(() => undefined);
      child.on("error", (error) => row.errors.push(error));
      f.children.push(row);
      return child;
    },
    spawnSync: forbidden,
    exec: forbidden,
    execSync: forbidden,
    execFile: forbidden,
    execFileSync: forbidden,
    fork: forbidden,
  };
});
vi.mock("node:net", async (original) => {
  const actual = await original<typeof NetApi>();
  const connect = (endpoint: string, create: boolean): Socket => {
    if (endpoint !== daemonPaths(active().data).endpoint) return forbidden();
    const socket = create ? actual.createConnection(endpoint) : actual.connect(endpoint);
    const row: SocketOwner = { socket, closed: false, errors: [], firstClose: Promise.resolve() };
    row.firstClose = new Promise<void>((done) => {
      socket.once("close", () => {
        row.closed = true;
        done();
      });
    });
    void row.firstClose.then(() => undefined);
    socket.on("error", (error) => row.errors.push(error));
    active().sockets.push(row);
    return socket;
  };
  return {
    ...actual,
    connect: (endpoint: string) => connect(endpoint, false),
    createConnection: (endpoint: string) => connect(endpoint, true),
    createServer: forbidden,
  };
});

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
interface ChildOwner {
  child: ChildProcess;
  closed: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  errors: Error[];
  firstClose: Promise<void>;
}
interface SocketOwner {
  socket: Socket;
  closed: boolean;
  errors: Error[];
  firstClose: Promise<void>;
}
interface Fixture {
  parent: string;
  root: string;
  data: string;
  identity?: { dev: number; ino: number };
  originalCwd: string;
  originalEnv: NodeJS.ProcessEnv;
  children: ChildOwner[];
  sockets: SocketOwner[];
  operations: Map<Promise<unknown>, { outcome?: PromiseSettledResult<unknown> }>;
  stop?: Promise<string>;
  cleaning: boolean;
  cause?: unknown;
}
let current: Fixture | undefined;
let retained: AggregateError | undefined;
const denied: Error[] = [];
function forbidden(): never {
  const error = new Error("Real daemon fixture forbids unexpected external IO");
  denied.push(error);
  throw error;
}
function active(): Fixture {
  if (current === undefined) return forbidden();
  return current;
}
function own<T>(original: Promise<T>): Promise<T> {
  const row: { outcome?: PromiseSettledResult<unknown> } = {};
  active().operations.set(original, row);
  void original.then(
    (value) => {
      row.outcome = { status: "fulfilled", value };
    },
    (reason: unknown) => {
      row.outcome = { status: "rejected", reason };
    },
  );
  return original;
}
async function freshDir(): Promise<string> {
  if (current !== undefined) throw new Error("Previous real daemon fixture is still owned");
  const f: Fixture = {
    parent: resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir()),
    root: "",
    data: "",
    originalCwd: process.cwd(),
    originalEnv: process.env,
    children: [],
    sockets: [],
    operations: new Map(),
    cleaning: false,
  };
  current = f;
  f.parent = await own(realpath(f.parent));
  const parentInfo = await own(lstat(f.parent));
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink())
    throw new Error("Real daemon fixture parent must be a non-reparse directory");
  f.root = await own(mkdtemp(join(f.parent, "codant-spawn-")));
  const info = await own(lstat(f.root));
  f.identity = { dev: info.dev, ino: info.ino };
  f.data = join(f.root, "data");
  await own(mkdir(f.data, { mode: 0o700 }));
  await own(writeFile(join(f.root, "config.toml"), "\n", { flag: "wx", mode: 0o600 }));
  await own(writeFile(join(f.root, "auth.toml"), "\n", { flag: "wx", mode: 0o600 }));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(f.originalEnv))
    if (
      [
        "systemroot",
        "windir",
        "path",
        "pathext",
        "comspec",
        "processor_architecture",
        "number_of_processors",
        "node_env",
        "vitest",
        "vitest_mode",
        "vitest_worker_id",
        "vitest_pool_id",
      ].includes(key.toLowerCase())
    )
      env[key] = value;
  process.env = {
    ...env,
    CODANT_DATA_DIR: f.data,
    CODANT_CONFIG_FILE: join(f.root, "config.toml"),
    CODANT_AUTH_FILE: join(f.root, "auth.toml"),
    TEMP: f.root,
    TMP: f.root,
    TMPDIR: f.root,
  };
  process.chdir(f.root);
  return f.data;
}
function stopOnce(dir: string): Promise<string> {
  const f = active();
  if (dir !== f.data) return forbidden();
  return (f.stop ??= own(stopDaemon(dir)));
}
async function lockOwner(dir: string): Promise<{ raw: string; pid: number; instanceId: string }> {
  const raw = await own(readFile(daemonPaths(dir).lock, "utf8"));
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("pid" in parsed) ||
    typeof parsed.pid !== "number" ||
    !Number.isSafeInteger(parsed.pid) ||
    parsed.pid <= 0 ||
    !("instanceId" in parsed) ||
    typeof parsed.instanceId !== "string" ||
    !parsed.instanceId
  )
    throw new Error("Original daemon lock identity is invalid");
  expect(active().children.filter(({ child }) => child.pid === parsed.pid)).toHaveLength(1);
  return { raw, pid: parsed.pid, instanceId: parsed.instanceId };
}
beforeEach(() => {
  if (current !== undefined)
    retained ??= new AggregateError(
      current.cause === undefined ? [] : [current.cause],
      "Original real daemon fixture remains owned",
      { cause: current.cause },
    );
  if (retained !== undefined) throw retained;
  expect(current).toBeUndefined();
  expect(denied).toHaveLength(0);
  vi.stubGlobal("fetch", forbidden);
  vi.spyOn(process, "kill").mockImplementation(forbidden);
  vi.spyOn(process, "exit").mockImplementation(forbidden);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const f = current;
  if (f === undefined) {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    return;
  }
  if (f.cleaning) throw new Error("Original real daemon cleanup cannot run twice");
  f.cleaning = true;
  try {
    if (!f.root || !f.data || f.identity === undefined)
      throw new Error("Original fixture setup is not confirmed; no cleanup IO is allowed");
    const outcomes = await Promise.allSettled([...f.operations.keys()]);
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    if (f.children.length > 0) await stopOnce(f.data);
    expect(await own(probeEndpoint(daemonPaths(f.data).endpoint))).toBe(false);
    await Promise.all([
      ...f.children.map(({ firstClose }) => firstClose),
      ...f.sockets.map(({ firstClose }) => firstClose),
    ]);
    for (const row of f.children) {
      expect(row.closed).toBe(true);
      expect(row.code).not.toBeNull();
      expect(row.signal).toBeNull();
      expect(row.errors).toHaveLength(0);
      expect(row.child.stdin).toBeNull();
      expect(row.child.stdout).toBeNull();
      expect(row.child.stderr).toBeNull();
    }
    for (const { socket, closed } of f.sockets) {
      expect(closed).toBe(true);
      expect(socket.closed && socket.destroyed).toBe(true);
    }
    expect(denied).toHaveLength(0);
    for (const { outcome } of f.operations.values()) {
      if (outcome === undefined) throw new Error("Original real daemon operation is not settled");
      if (outcome.status === "rejected") throw outcome.reason;
    }
    if (f.cause !== undefined) {
      process.chdir(f.originalCwd);
      process.env = f.originalEnv;
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      throw f.cause;
    }
    const relativeRoot = relative(f.parent, resolve(f.root));
    if (!relativeRoot || relativeRoot.startsWith("..") || isAbsolute(relativeRoot))
      throw new Error("Real daemon cleanup escaped its created parent");
    for (const target of [f.parent, f.root]) {
      const info = await own(lstat(target));
      if (!info.isDirectory() || info.isSymbolicLink() || (await own(realpath(target))) !== target)
        throw new Error("Real daemon cleanup boundary is not the original non-reparse directory");
      if (target === f.root && (info.dev !== f.identity.dev || info.ino !== f.identity.ino))
        throw new Error("Real daemon fixture directory identity changed");
    }
    // Windows cannot remove this process’s current directory, even after the child closes.
    process.chdir(f.originalCwd);
    await own(rm(f.root, { recursive: true, force: false }));
    process.env = f.originalEnv;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    current = undefined;
  } catch (cause) {
    retained = new AggregateError(
      f.cause === undefined ? [cause] : [f.cause, cause],
      "Original daemon handles, environment and root retained",
      { cause: f.cause ?? cause },
    );
    throw retained;
  }
});

describe("DDD10 daemon auto-spawn", () => {
  it("spawns a detached daemon, probes it, and stop kills it with lock cleanup (U05)", async () => {
    const dir = await own(freshDir());
    const f = active();
    try {
      const paths = daemonPaths(dir);
      expect(await own(probeEndpoint(paths.endpoint))).toBe(false);
      const result = await own(
        ensureDaemon({ entryPath: entry, dataDirectory: dir, timeoutMs: 20_000 }),
      );
      expect(result).toBe("spawned");
      expect(await own(probeEndpoint(paths.endpoint))).toBe(true);
      const owner = await own(lockOwner(dir));
      expect(owner.raw).toContain('"pid"');
      expect(f.children).toHaveLength(1);
      const child = f.children[0];
      if (child === undefined) throw new Error("Original daemon child was not observed");
      expect(child.child.pid).toBe(owner.pid);
      const message = await stopOnce(dir);
      expect(message).toContain("已停止");
      expect(message).toContain(owner.instanceId);
      // Lock disappearance is separate from this original child’s physical close.
      await child.firstClose;
      expect(child.code).toBe(0);
      expect(child.signal).toBeNull();
      expect(await own(probeEndpoint(paths.endpoint))).toBe(false);
    } catch (cause) {
      f.cause = cause;
      throw cause;
    }
  }, 30_000);

  it("returns existing when daemon already runs; no double spawn (U03)", async () => {
    const dir = await own(freshDir());
    const f = active();
    try {
      const first = await own(
        ensureDaemon({ entryPath: entry, dataDirectory: dir, timeoutMs: 20_000 }),
      );
      expect(first).toBe("spawned");
      const owner = await own(lockOwner(dir));
      expect(f.children).toHaveLength(1);
      const second = await own(
        ensureDaemon({ entryPath: entry, dataDirectory: dir, timeoutMs: 20_000 }),
      );
      expect(second).toBe("existing");
      expect(f.children).toHaveLength(1);
      expect((await own(lockOwner(dir))).raw).toBe(owner.raw);
      const child = f.children[0];
      if (child === undefined) throw new Error("Original existing daemon child was not observed");
      expect(child.closed).toBe(false);
      const message = await stopOnce(dir);
      expect(message).toContain(owner.instanceId);
      expect(message).toContain("已停止");
      await child.firstClose;
      expect(child.code).toBe(0);
      expect(child.signal).toBeNull();
    } catch (cause) {
      f.cause = cause;
      throw cause;
    }
  });

  it("concurrent cold starts converge on one daemon (U04)", async () => {
    const dir = await own(freshDir());
    const f = active();
    try {
      const [a, b] = await own(
        Promise.all([
          own(ensureDaemon({ entryPath: entry, dataDirectory: dir, timeoutMs: 20_000 })),
          own(ensureDaemon({ entryPath: entry, dataDirectory: dir, timeoutMs: 20_000 })),
        ]),
      );
      expect(a).not.toBe("failed");
      expect(b).not.toBe("failed");
      expect(await own(probeEndpoint(daemonPaths(dir).endpoint))).toBe(true);
      const owner = await own(lockOwner(dir));
      expect(f.children.length).toBeGreaterThanOrEqual(1);
      expect(f.children.length).toBeLessThanOrEqual(2);
      expect(new Set(f.children.map(({ child }) => child.pid)).size).toBe(f.children.length);
      const winner = f.children.find(({ child }) => child.pid === owner.pid);
      if (winner === undefined) throw new Error("Original winning daemon child was not observed");
      const losers = f.children.filter((row) => row !== winner);
      await own(Promise.all(losers.map(({ firstClose }) => firstClose)));
      for (const loser of losers) {
        expect(loser.closed).toBe(true);
        expect(loser.code).toBe(1);
        expect(loser.signal).toBeNull();
      }
      expect((await own(lockOwner(dir))).raw).toBe(owner.raw);
      expect(winner.closed).toBe(false);
      const message = await stopOnce(dir);
      expect(message).toContain("已停止");
      expect(message).toContain(owner.instanceId);
      await winner.firstClose;
      expect(winner.code).toBe(0);
      expect(winner.signal).toBeNull();
    } catch (cause) {
      f.cause = cause;
      throw cause;
    }
  });

  it("reports no daemon when lock absent (U06)", async () => {
    const dir = await freshDir();
    await expect(stopDaemon(dir)).resolves.toBe("没有运行中的 daemon");
  });

  it("returns failed on a broken entry without throwing (U08)", async () => {
    const dir = await freshDir();
    const result = await ensureDaemon({
      entryPath: join(dir, "nonexistent.js"),
      dataDirectory: dir,
      timeoutMs: 1_500,
      pollMs: 100,
    });
    expect(result).toBe("failed");
  });
});
