/** Actual collector/adapters/resolver/FD reader; file handles and the dynamic ESLint class are RAM. */
import { createHash } from "node:crypto";
import type * as Fs from "node:fs";
import type * as NodeModule from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordHuntAdapterInput } from "../src/ant/hunt-check-adapter-files.js";
import type { HuntAdapterInput } from "../src/ant/hunt-check-adapter-files.js";
import { checkHuntArtifact } from "../src/ant/hunt-check-artifact.js";
import { HuntDependencyResolver } from "../src/ant/hunt-check-dependency-hook.js";
import type { HuntDependencyDescriptor } from "../src/ant/hunt-check-dependencies.js";
import { checkHuntEslint } from "../src/ant/hunt-check-eslint.js";
import type { FrozenHuntCheck } from "../src/ant/hunt-check-plan.js";

type RamFile = { path: string; bytes: Buffer; stamp: bigint; ino: bigint };
const ports = vi.hoisted(() => {
  const denied = vi.fn((): never => {
    throw new Error("External IO forbidden in first-read RAM test");
  });
  return {
    denied,
    eslintURL: new URL("../../../node_modules/eslint/lib/api.js", import.meta.url).href,
    external: (names: string) => Object.fromEntries(names.split(" ").map((name) => [name, denied])),
    files: new Map<string, RamFile>(),
    fds: new Map<number, RamFile>(),
    events: [] as string[],
    lstat: vi.fn<(path: string) => unknown>(),
    fstat: vi.fn<(fd: number) => unknown>(),
    open: vi.fn<(path: string, flags: number) => number>(),
    read: vi.fn<
      (fd: number, bytes: Buffer, offset: number, length: number, position: number) => number
    >(),
    close: vi.fn<(fd: number) => void>(),
    canonical: vi.fn<(path: string) => string>(),
    onLint: undefined as (() => void) | undefined,
    afterClose: undefined as (() => void) | undefined,
    failClose: false,
  };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>();
  const denied = Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? ports.denied : value,
    ]),
  );
  const fs = {
    ...denied,
    constants: actual.constants,
    lstatSync: ports.lstat,
    fstatSync: ports.fstat,
    openSync: ports.open,
    readSync: ports.read,
    closeSync: ports.close,
    realpathSync: Object.assign(() => ports.denied(), { native: ports.canonical }),
    readlinkSync: ports.denied,
    readdirSync: ports.denied,
  };
  return { ...fs, default: fs };
});
vi.mock("node:fs/promises", () => ({
  ...ports.external(
    "open readFile writeFile mkdir mkdtemp rm unlink stat realpath readdir opendir",
  ),
  lstat: async (path: string) => ports.lstat(path),
}));
vi.mock("node:module", async (original) => ({
  isBuiltin: (await original<typeof NodeModule>()).isBuiltin,
  registerHooks: ports.denied,
}));
vi.mock("node:child_process", () =>
  ports.external("spawn spawnSync exec execSync execFile execFileSync fork"),
);
vi.mock("node:net", () => ports.external("connect createConnection createServer"));
vi.mock("node:http", () => ports.external("request get createServer"));
vi.mock("node:https", () => ports.external("request get createServer"));
// The adapter imports this exact file URL; a bare-package mock has a different registry URL.
vi.mock(ports.eslintURL, () => {
  ports.events.push("import");
  return {
    ESLint: class {
      static readonly version = "RAM-eslint";
      constructor() {
        ports.events.push("new");
      }
      isPathIgnored(): Promise<boolean> {
        ports.events.push("ignore");
        return Promise.resolve(false);
      }
      calculateConfigForFile(): Promise<object> {
        ports.events.push("config");
        return Promise.resolve({});
      }
      lintFiles(files: readonly string[]) {
        ports.events.push("lint");
        ports.onLint?.();
        return Promise.resolve(
          files.map((filePath) => ({
            filePath,
            errorCount: 0,
            fatalErrorCount: 0,
            warningCount: 0,
            messages: [],
            suppressedMessages: [],
          })),
        );
      }
    },
  };
});

const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const root = resolve("RAM", "first-read");
function file(path: string, text: string): RamFile {
  const value = { path, bytes: Buffer.from(text), stamp: 11n, ino: BigInt(ports.files.size + 1) };
  ports.files.set(path, value);
  return value;
}
function original(path: string): RamFile {
  const saved = ports.files.get(path);
  if (saved === undefined) throw new Error(`Undeclared RAM file: ${path}`);
  return saved;
}
function owned(fd: number): RamFile {
  const saved = ports.fds.get(fd);
  if (saved === undefined) throw new Error(`Unknown RAM FD: ${fd}`);
  return saved;
}
function stats(value: RamFile) {
  return {
    dev: 1n,
    ino: value.ino,
    uid: 0n,
    gid: 0n,
    mode: 0o100444n,
    nlink: 1n,
    size: BigInt(value.bytes.length),
    mtimeNs: value.stamp,
    ctimeNs: value.stamp,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };
}
function input(value: RamFile): HuntAdapterInput {
  const s = stats(value);
  return {
    path: value.path,
    version: JSON.stringify(
      [s.dev, s.ino, s.uid, s.gid, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].map(String),
    ),
    bytes: value.bytes.length,
    sha256: hash(value.bytes),
    firstCloseConfirmed: true,
  };
}
beforeEach(() => {
  vi.stubGlobal("fetch", ports.denied);
  let nextFD = 100;
  ports.lstat.mockImplementation((path) => stats(original(path)));
  ports.fstat.mockImplementation((fd) => stats(owned(fd)));
  ports.canonical.mockImplementation((path) => original(path).path);
  ports.open.mockImplementation((path) => {
    const fd = nextFD++;
    ports.fds.set(fd, original(path));
    ports.events.push("read-open");
    return fd;
  });
  ports.read.mockImplementation((fd, bytes, offset, length, position) =>
    owned(fd).bytes.copy(bytes, offset, position, position + length),
  );
  ports.close.mockImplementation((fd) => {
    owned(fd);
    ports.events.push("read-close");
    if (ports.failClose) {
      ports.failClose = false;
      throw new Error("Original RAM first close failed");
    }
    ports.fds.delete(fd);
    ports.afterClose?.();
  });
});
afterEach(() => {
  try {
    expect(ports.denied).not.toHaveBeenCalled();
    // A failed simulated close may leave its own RAM FD; fixture reclamation proves no product closure.
    expect(ports.fds.size).toBeLessThanOrEqual(1);
  } finally {
    ports.files.clear();
    ports.fds.clear();
    ports.events.length = 0;
    ports.onLint = undefined;
    ports.afterClose = undefined;
    ports.failClose = false;
    ports.lstat.mockReset();
    ports.fstat.mockReset();
    ports.canonical.mockReset();
    ports.open.mockReset();
    ports.read.mockReset();
    ports.close.mockReset();
    ports.denied.mockClear();
    vi.unstubAllGlobals();
  }
});

it("retains the first frozen input and rejects conflicts or a new path beyond the distinct-file budget", () => {
  const first = input(file(join(root, "first.js"), "first"));
  const collected = new Map<string, HuntAdapterInput>();
  expect(recordHuntAdapterInput(collected, first)).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  expect(recordHuntAdapterInput(collected, { ...first })).toBe(first);
  for (const patch of [
    { version: "different" },
    { bytes: first.bytes + 1 },
    { sha256: "b".repeat(64) },
    { firstCloseConfirmed: false },
  ]) {
    expect(() =>
      recordHuntAdapterInput(collected, { ...first, ...patch } as HuntAdapterInput),
    ).toThrow();
    expect(collected.size).toBe(1);
    expect(collected.get(first.path)).toBe(first);
  }
  const maximum = new Map<string, HuntAdapterInput>();
  for (let i = 0; i < 100000; i++) {
    const next = { ...first, path: join(root, `input-${i}`) };
    recordHuntAdapterInput(maximum, next);
  }
  const retained = maximum.get(join(root, "input-0"));
  if (retained === undefined) throw new Error("Missing original budget input");
  expect(recordHuntAdapterInput(maximum, { ...retained })).toBe(retained);
  expect(() =>
    recordHuntAdapterInput(maximum, { ...first, path: join(root, "one-too-many") }),
  ).toThrow();
  expect(maximum.size).toBe(100000);
});

it("rereads original dependency FDs on verify and preserves the first fact after byte or first-close failure", () => {
  for (const failure of ["bytes", "first-close"] as const) {
    const candidateRoot = join(root, `candidate-${failure}`);
    const resolutionRoot = join(root, `resolution-${failure}`);
    const sourcePath = join(candidateRoot, "selected.js");
    const value = file(join(resolutionRoot, "selected.js"), "AAAA");
    const captured = input(value);
    const fact = {
      path: captured.path,
      version: captured.version,
      bytes: captured.bytes,
      sha256: captured.sha256,
    };
    const body = {
      version: 1 as const,
      source: "fixed-host-hunt-dependencies" as const,
      planSHA256: "a".repeat(64),
      candidateSHA256: "b".repeat(64),
      semanticRoot: join(root, "semantic"),
      candidateRoot,
      resolutionRoot,
      namespaces: [],
      routes: [
        { viewPath: value.path, sourcePath, kind: "candidate" as const, type: "file" as const },
      ],
      inputs: [],
      candidateInputs: [
        { ...fact, path: sourcePath, version: "original-candidate-source", kind: "file" as const },
      ],
      mirror: [{ ...fact, kind: "file" as const }],
    };
    const descriptor: HuntDependencyDescriptor = {
      ...body,
      sha256: hash(Buffer.from(JSON.stringify(body))),
    };
    const resolver = new HuntDependencyResolver(descriptor);
    const initial = ports.open.mock.calls.length;
    expect(resolver.acceptResolved(sourcePath)).toBe(value.path);
    const first = resolver.inputs[0];
    expect(first).toBeDefined();
    expect(first?.path).toBe(value.path);
    resolver.verify();
    expect(ports.open.mock.calls.length - initial).toBe(2);
    expect(resolver.inputs[0]).toBe(first);
    expect(ports.lstat.mock.calls.some(([path]) => path === sourcePath)).toBe(false);
    if (failure === "bytes") value.bytes = Buffer.from("BBBB");
    else ports.failClose = true;
    expect(() => resolver.verify()).toThrow();
    expect(ports.open.mock.calls.length - initial).toBe(3);
    expect(resolver.inputs).toHaveLength(1);
    expect(resolver.inputs[0]).toBe(first);
    expect(ports.fds.size).toBe(failure === "first-close" ? 1 : 0);
    // Reclaim only the failed RAM FD before the next independent scenario.
    ports.fds.clear();
  }
});

it("captures ESLint selected files before library effects and rejects changed completion rereads", async () => {
  const value = file(join(root, "selected.js"), "AAAA");
  const check = {
    definition: { checker: "eslint", files: ["selected.js"], max_warnings: 0 },
    runtime: {
      library: {
        name: "eslint",
        version: "RAM-eslint",
        entry: { path: fileURLToPath(ports.eslintURL) },
      },
    },
  } as unknown as FrozenHuntCheck;
  for (const changed of [false, true]) {
    ports.events.length = 0;
    value.bytes = Buffer.from("AAAA");
    ports.onLint = changed
      ? () => {
          value.bytes = Buffer.from("BBBB");
        }
      : undefined;
    const result = checkHuntEslint(check, root);
    if (changed) await expect(result).rejects.toThrow();
    else {
      const facts = await result;
      expect(facts.passed).toBe(true);
      expect(facts.actualInputs).toHaveLength(1);
      expect(facts.actualInputs[0]?.sha256).toBe(hash(Buffer.from("AAAA")));
    }
    expect(ports.events.slice(0, 2)).toEqual(["read-open", "read-close"]);
    const effects = ports.events.filter(
      (event) => !event.startsWith("read-") && event !== "import",
    );
    expect(effects).toEqual(["new", "ignore", "config", "lint"]);
    expect(ports.events.slice(-2)).toEqual(["read-open", "read-close"]);
    expect(ports.events.filter((event) => event === "read-open")).toHaveLength(2);
    expect(ports.fds.size).toBe(0);
  }
});

it("rejects conflicting Artifact reads across conditions instead of adopting a later same-path fact", () => {
  const value = file(join(root, "result.txt"), "ok");
  const check = (last: string) =>
    ({
      definition: {
        checker: "artifact",
        conditions: [
          { kind: "utf8", path: "result.txt", text: "ok" },
          { kind: "utf8", path: "result.txt", text: last },
        ],
      },
    }) as unknown as FrozenHuntCheck;
  const stable = checkHuntArtifact(check("ok"), root);
  expect(stable.passed).toBe(true);
  expect(stable.actualInputs).toHaveLength(1);
  expect(Object.isFrozen(stable.actualInputs[0])).toBe(true);
  let changed = false;
  ports.afterClose = () => {
    if (!changed) {
      changed = true;
      value.bytes = Buffer.from("no");
    }
  };
  expect(() => checkHuntArtifact(check("no"), root)).toThrow();
  expect(ports.fds.size).toBe(0);
});
