/** Actual resolver/FD reader/layout/HCE brand gates; every filesystem entry and handle is RAM. */
import { createHash, createHmac } from "node:crypto";
import type * as Fs from "node:fs";
import type * as NodeModule from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HuntDependencyResolver } from "../src/ant/hunt-check-dependency-hook.js";
import { HuntCheckDependencies } from "../src/ant/hunt-check-dependencies.js";
import type { HuntDependencyDescriptor } from "../src/ant/hunt-check-dependencies.js";
import { checkHuntArtifact } from "../src/ant/hunt-check-artifact.js";
import { readHuntAdapterFile } from "../src/ant/hunt-check-adapter-files.js";
import { readHuntCheckReport } from "../src/ant/hunt-check-report.js";
import type { FrozenHuntCheck, FrozenHuntCheckPlan } from "../src/ant/hunt-check-plan.js";
import { HuntCheckExecution } from "../src/ant/hunt-check-execution.js";
import type { HuntCheckFiles, HuntCheckInput } from "../src/ant/hunt-check-files.js";
import type {
  HuntCandidateCheckRoot,
  HuntMergeCandidate,
} from "../src/ant/hunt-merge-candidate.js";
import { SandboxMetadataLayout } from "../src/sandbox/metadata-layout.js";

type Entry = {
  path: string;
  kind: "file" | "directory" | "symlink";
  data: Buffer;
  ino: bigint;
  stamp: bigint;
  redirect?: string;
};
const ports = vi.hoisted(() => {
  const denied = vi.fn((): never => {
    throw new Error("External IO forbidden in owned-mirror RAM test");
  });
  return {
    denied,
    external: (names: string) => Object.fromEntries(names.split(" ").map((name) => [name, denied])),
    entries: new Map<string, Entry>(),
    fds: new Map<number, Entry>(),
    forbidden: [] as string[],
    touched: [] as string[],
    opened: [] as string[],
    stat: vi.fn<(path: string, options?: { bigint?: boolean }) => unknown>(),
    fstat: vi.fn<(fd: number, options?: { bigint?: boolean }) => unknown>(),
    canonical: vi.fn<(path: string) => string>(),
    open: vi.fn<(path: string) => number>(),
    close: vi.fn<(fd: number) => void>(),
    read: vi.fn<
      (fd: number, bytes: Buffer, offset: number, length: number, position: number) => number
    >(),
    names: vi.fn<(path: string) => Buffer[]>(),
    link: vi.fn<(path: string) => Buffer>(),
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
    lstatSync: ports.stat,
    fstatSync: ports.fstat,
    openSync: ports.open,
    readSync: ports.read,
    closeSync: ports.close,
    readdirSync: ports.names,
    readlinkSync: ports.link,
    realpathSync: Object.assign(() => ports.denied(), { native: ports.canonical }),
  };
  return { ...fs, default: fs };
});
vi.mock("node:fs/promises", () =>
  ports.external(
    "open readFile writeFile mkdir mkdtemp rm unlink stat lstat realpath readdir opendir",
  ),
);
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
// Brand-negative tests never dispatch. These external owners must remain unconstructed.
vi.mock("../src/sandbox/manager.js", () => ({ SandboxManager: ports.denied }));
vi.mock("../src/sandbox/sandbox-process-owner.js", () => ({ SandboxProcessOwner: ports.denied }));

const base = resolve("RAM", "owned-mirror"),
  semantic = join(base, "source"),
  candidate = join(base, "candidate"),
  mirror = join(base, "mirror");
const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
function add(path: string, kind: Entry["kind"], text = ""): Entry {
  const entry = {
    path,
    kind,
    data: Buffer.from(text),
    ino: BigInt(ports.entries.size + 100),
    stamp: 13n,
  };
  ports.entries.set(path, entry);
  return entry;
}
function get(path: string): Entry {
  ports.touched.push(path);
  if (
    ports.forbidden.some(
      (root) => path === root || path.startsWith(root + "/") || path.startsWith(root + "\\"),
    )
  )
    return ports.denied();
  const entry = ports.entries.get(path);
  if (entry === undefined)
    throw Object.assign(new Error("RAM entry absent"), { code: "ENOENT", syscall: "lstat", path });
  return entry;
}
function names(path: string): string[] {
  return [...ports.entries.keys()]
    .filter((entry) => entry !== path && dirname(entry) === path)
    .map((entry) => entry.slice(path.length + 1))
    .sort();
}
function bytes(entry: Entry): Buffer {
  return entry.kind === "directory" ? Buffer.from(JSON.stringify(names(entry.path))) : entry.data;
}
function stat(entry: Entry, bigint = true) {
  const value = (n: bigint) => (bigint ? n : Number(n));
  return {
    dev: value(1n),
    ino: value(entry.ino),
    uid: value(0n),
    gid: value(0n),
    mode: value(
      entry.kind === "directory" ? 0o040555n : entry.kind === "symlink" ? 0o120777n : 0o100444n,
    ),
    nlink: value(1n),
    size: value(entry.kind === "directory" ? 0n : BigInt(entry.data.length)),
    mtimeNs: entry.stamp,
    ctimeNs: entry.stamp,
    mtimeMs: 1,
    ctimeMs: 1,
    isFile: () => entry.kind === "file",
    isDirectory: () => entry.kind === "directory",
    isSymbolicLink: () => entry.kind === "symlink",
  };
}
function fact(entry: Entry): HuntCheckInput {
  const s = stat(entry),
    raw = bytes(entry);
  return {
    path: entry.path,
    kind: entry.kind,
    version: JSON.stringify(
      [s.dev, s.ino, s.uid, s.gid, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].map(String),
    ),
    bytes: raw.length,
    sha256: hash(raw),
  };
}
function logical(path: string, physical: Entry): HuntCheckInput {
  return fact({ ...physical, path, ino: physical.ino + 1000n, stamp: physical.stamp + 100n });
}
function signed(body: Omit<HuntDependencyDescriptor, "sha256">): HuntDependencyDescriptor {
  return { ...body, sha256: hash(Buffer.from(JSON.stringify(body))) };
}
function fixture() {
  ports.forbidden.push(semantic, candidate);
  const directory = add(mirror, "directory");
  const modules = add(join(mirror, "node_modules"), "directory");
  const dependency = add(join(modules.path, "dep"), "directory");
  const app = add(join(mirror, "app.js"), "file", "export const app = 1;");
  const dep = add(join(dependency.path, "index.js"), "file", "export const dep = 2;");
  const alias = add(join(mirror, "alias.js"), "symlink", "app.js");
  const appSource = join(candidate, "app.js"),
    depSource = join(semantic, "node_modules", "dep", "index.js");
  const body: Omit<HuntDependencyDescriptor, "sha256"> = {
    version: 1,
    source: "fixed-host-hunt-dependencies",
    planSHA256: "a".repeat(64),
    candidateSHA256: "b".repeat(64),
    semanticRoot: semantic,
    candidateRoot: candidate,
    resolutionRoot: mirror,
    namespaces: [
      {
        sourceRoot: dirname(depSource),
        viewRoot: dependency.path,
        candidatePath: join(candidate, "node_modules", "dep"),
        candidateAbsence: {
          path: join(candidate, "node_modules", "dep"),
          kind: "absent",
          version: null,
          bytes: 0,
          sha256: hash(Buffer.alloc(0)),
        },
      },
    ],
    routes: [
      { viewPath: app.path, sourcePath: appSource, kind: "candidate", type: "file" },
      { viewPath: dep.path, sourcePath: depSource, kind: "dependency", type: "file" },
      {
        viewPath: alias.path,
        sourcePath: join(candidate, "alias.js"),
        kind: "candidate",
        type: "symlink",
      },
    ],
    inputs: [logical(depSource, dep)],
    candidateInputs: [logical(appSource, app), logical(join(candidate, "alias.js"), alias)],
    mirror: [directory, modules, dependency, app, dep, alias].map(fact),
  };
  return { app, dep, alias, appSource, depSource, body, descriptor: signed(body) };
}
beforeEach(() => {
  vi.stubGlobal("fetch", ports.denied);
  let nextFD = 100;
  ports.stat.mockImplementation((path, options) => stat(get(path), options?.bigint === true));
  ports.fstat.mockImplementation((fd, options) => {
    const entry = ports.fds.get(fd);
    if (entry === undefined) throw new Error("Unknown RAM FD");
    return stat(entry, options?.bigint === true);
  });
  ports.canonical.mockImplementation((path) => {
    const entry = get(path);
    return (
      entry.redirect ??
      (entry.kind === "symlink" ? resolve(dirname(path), entry.data.toString()) : path)
    );
  });
  ports.names.mockImplementation((path) => {
    get(path);
    return names(path).map((name) => Buffer.from(name));
  });
  ports.link.mockImplementation((path) => Buffer.from(get(path).data));
  ports.open.mockImplementation((path) => {
    const fd = nextFD++;
    ports.fds.set(fd, get(path));
    ports.opened.push(path);
    return fd;
  });
  ports.read.mockImplementation((fd, target, offset, length, position) => {
    const entry = ports.fds.get(fd);
    if (entry === undefined) throw new Error("Unknown RAM FD");
    return entry.data.copy(target, offset, position, position + length);
  });
  ports.close.mockImplementation((fd) => {
    if (!ports.fds.delete(fd)) throw new Error("Unknown RAM first close");
  });
});
afterEach(() => {
  try {
    expect(ports.fds.size).toBe(0);
    expect(ports.denied).not.toHaveBeenCalled();
  } finally {
    ports.entries.clear();
    ports.fds.clear();
    ports.forbidden.length = 0;
    ports.touched.length = 0;
    ports.opened.length = 0;
    ports.stat.mockReset();
    ports.fstat.mockReset();
    ports.canonical.mockReset();
    ports.names.mockReset();
    ports.link.mockReset();
    ports.open.mockReset();
    ports.read.mockReset();
    ports.close.mockReset();
    ports.denied.mockClear();
    vi.unstubAllGlobals();
  }
});

it("reads and verifies only owned mirror facts and rejects provenance, directory and canonical-route conflicts", () => {
  const original = fixture(),
    resolver = new HuntDependencyResolver(original.descriptor);
  expect(resolver.acceptResolved(original.appSource)).toBe(original.app.path);
  expect(resolver.acceptResolved(original.depSource)).toBe(original.dep.path);
  const first = resolver.inputs.find((entry) => entry.path === original.app.path);
  expect(first?.sha256).toBe(hash(original.app.data));
  const before = ports.opened.length;
  resolver.verify();
  expect(ports.opened.length).toBeGreaterThan(before);
  expect(resolver.inputs.find((entry) => entry.path === original.app.path)).toBe(first);
  expect(ports.opened.every((path) => path.startsWith(mirror))).toBe(true);
  add(join(mirror, "unlisted.js"), "file", "extra");
  expect(() => resolver.verify()).toThrow();
  ports.entries.delete(join(mirror, "unlisted.js"));
  original.alias.redirect = join(base, "outside.js");
  expect(() => resolver.acceptResolved(original.alias.path)).toThrow();
  delete original.alias.redirect;
  expect(() => resolver.acceptResolved(join(mirror, "unknown.js"))).toThrow();
  expect(() =>
    new HuntDependencyResolver(
      signed({
        ...original.body,
        routes: original.body.routes.filter((route) => route.viewPath !== original.app.path),
      }),
    ).acceptResolved(original.app.path),
  ).toThrow();
  for (const patch of [{ bytes: 1 }, { sha256: "c".repeat(64) }]) {
    const source = original.body.candidateInputs[0];
    if (source === undefined) throw new Error("Missing candidate provenance");
    expect(
      () =>
        new HuntDependencyResolver(
          signed({
            ...original.body,
            candidateInputs: [{ ...source, ...patch }, ...original.body.candidateInputs.slice(1)],
          }),
        ),
    ).toThrow();
  }
});

it("projects signed specifiers into the mirror and reports only exact candidate-file routes logically", () => {
  const original = fixture(),
    resolver = new HuntDependencyResolver(original.descriptor);
  expect(resolver.logicalCandidateFile(original.app.path)).toBe(original.appSource);
  expect(resolver.logicalCandidateFile(original.dep.path)).toBeUndefined();
  expect(resolver.logicalCandidateFile(original.alias.path)).toBeUndefined();
  expect(() => resolver.logicalCandidateFile(join(mirror, "unknown.js"))).toThrow();
  expect(() => resolver.logicalCandidateFile(original.appSource)).toThrow();
  expect(resolver.projectSpecifier(original.appSource, original.app.path)).toBe(original.app.path);
  expect(resolver.projectSpecifier(original.depSource, original.app.path)).toBe(original.dep.path);
  const sourceURL = pathToFileURL(original.depSource),
    mirrorURL = pathToFileURL(original.dep.path);
  sourceURL.search = mirrorURL.search = "?condition=test";
  sourceURL.hash = mirrorURL.hash = "#entry";
  expect(resolver.projectSpecifier(sourceURL.href, original.app.path)).toBe(mirrorURL.href);
  expect(resolver.projectSpecifier("./app.js", original.app.path)).toBe("./app.js");
  expect(resolver.projectSpecifier("dep", original.app.path)).toBe("dep");
  expect(resolver.projectSpecifier("node:fs", original.app.path)).toBe("node:fs");
  expect(() => resolver.projectSpecifier("../../escape.js", original.app.path)).toThrow();
  expect(() => resolver.projectSpecifier(join(base, "outside.js"), original.app.path)).toThrow();
  expect(() =>
    resolver.projectSpecifier(pathToFileURL(join(base, "outside.js")).href, original.app.path),
  ).toThrow();
  original.app.stamp++;
  expect(() => resolver.logicalCandidateFile(original.app.path)).toThrow();
});

it("retains ordinary layout roots and rejects forged or unregistered HCE workspace projections", () => {
  add(candidate, "directory");
  add(mirror, "directory");
  const ordinary = new SandboxMetadataLayout(candidate);
  expect(ordinary.workspaceRoot).toBe(candidate);
  expect(ordinary.writableRoots).toEqual([candidate]);
  expect(ordinary.missingRoots).toEqual(
    [".git", ".codant", ".agents"].map((name) => join(candidate, name)),
  );
  const assertRoot = vi.fn(),
    assertScope = vi.fn();
  const root = {
    purpose: "check",
    executionRoot: candidate,
    identity: { semanticRoot: semantic },
    necessaryReadRoots: [],
    necessaryWriteRoots: [],
    assertCurrent: assertRoot,
  } as unknown as HuntCandidateCheckRoot;
  const forged = { workspaceRoot: mirror } as unknown as HuntCheckExecution;
  const unregistered = new HuntCheckExecution(
    {} as ConstructorParameters<typeof HuntCheckExecution>[0],
  );
  for (const checker of [forged, unregistered]) {
    expect(() => HuntCheckExecution.workspaceRoot(checker, root)).toThrow();
    expect(() => HuntCheckExecution.readRoots(checker, root)).toThrow();
    expect(
      () => new SandboxMetadataLayout(mirror, { root, checker, assert: assertScope }),
    ).toThrow();
  }
  expect(assertScope).toHaveBeenCalledTimes(2);
  expect(assertRoot).toHaveBeenCalledTimes(2);
  // No successful HCE/private projection is forged here; real dispatch and mirror .git isolation remain outside this RAM group.
});

function artifactPlan() {
  const identity = {
    taskId: "ram-task",
    rootTaskId: "ram-task",
    parentTaskId: null,
    agentId: "ram-agent",
    generation: 1,
    attempt: { logicalTaskId: "ram-task", ordinal: 1, previousTaskId: null, decisionId: null },
    intentId: null,
    semanticRoot: semantic,
    sourceExecutionRoot: candidate,
    ledger: { source: "RAM", throughSeq: 0, sourceComplete: true },
  };
  const node: HuntCheckInput = {
    path: join(base, "fixed-node"),
    kind: "file",
    version: "RAM-runtime",
    bytes: 0,
    sha256: hash(Buffer.alloc(0)),
  };
  const check: FrozenHuntCheck = {
    definition: {
      id: "artifact",
      checker: "artifact",
      project_roots: [semantic],
      input_paths: ["app.txt"],
      timeout_ms: 1000,
      conditions: [
        { kind: "utf8", path: "app.txt", text: "payload" },
        { kind: "exists", path: "app.txt", type: "file" },
        { kind: "exists", path: "assets", type: "directory" },
        { kind: "exists", path: "alias.txt", type: "symlink" },
        { kind: "absent", path: "node_modules" },
        { kind: "absent", path: "missing/deep.txt" },
      ],
    },
    runtime: { node, nodeVersion: "RAM-node", adapter: [], executable: null, library: null },
    inputPaths: ["app.txt", "assets", "alias.txt", "node_modules", "missing/deep.txt"],
    command: [node.path],
    script: null,
    javascriptTrust: [],
  };
  const typescript: FrozenHuntCheck = {
    ...check,
    definition: {
      id: "ts",
      checker: "typescript",
      project_roots: [semantic],
      input_paths: ["tsconfig.json"],
      tsconfigs: ["tsconfig.json"],
      timeout_ms: 1000,
    },
  };
  const body: Omit<FrozenHuntCheckPlan, "sha256"> = {
    version: 1,
    source: "trusted-user-config",
    identity,
    artifactId: "ram-artifact",
    semanticRoot: semantic,
    baselineExecutionRoot: candidate,
    config: node,
    checks: [check, typescript],
    missingReason: null,
  };
  return { check, plan: { ...body, sha256: hash(Buffer.from(JSON.stringify(body))) } };
}

it("artifact candidate-only producer copies only candidate routes in a mixed plan without probing node_modules", async () => {
  const { check, plan } = artifactPlan();
  const source = [
    add(candidate, "directory"),
    add(join(candidate, "assets"), "directory"),
    add(join(candidate, "app.txt"), "file", "payload"),
    add(join(candidate, "alias.txt"), "symlink", "app.txt"),
  ];
  add(join(semantic, "node_modules"), "directory");
  ports.forbidden.push(semantic);
  // These RAM ports replace source issuers and asynchronous FS/copy/first-close IO.
  // HCD itself, its candidate traversal, ownership, routes, budgets and verification are actual.
  const cap = {
    identity: plan.identity,
    artifactId: plan.artifactId,
    candidateRoot: candidate,
    status: "clean",
    complete: true,
    sha256: "b".repeat(64),
    exclusions: [],
    base: { entries: [{ path: ".", repositoryPath: "" }], exclusions: [{ path: "node_modules" }] },
    nodes: source.map((entry) => ({
      path: relative(candidate, entry.path).split("\\").join("/") || ".",
      type: entry.kind,
      bytes: entry.data.length,
      sha256: hash(entry.data),
      ...(entry.kind === "symlink"
        ? { materializedTargetBytes: entry.data.toString("base64"), materializedLinkType: "file" }
        : {}),
    })),
    check: async () => {},
  } as unknown as HuntMergeCandidate;
  const issued = new WeakSet<HuntCheckInput>(),
    copied: string[] = [];
  const capture = async (path: string): Promise<{ fact: HuntCheckInput; bytes?: Buffer }> => {
    let input: HuntCheckInput, raw: Buffer | undefined;
    try {
      const entry = get(path);
      input = fact(entry);
      raw = bytes(entry);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      input = {
        path,
        kind: "absent",
        version: null,
        bytes: 0,
        sha256: hash(Buffer.from("absent")),
      };
    }
    issued.add(input);
    return { fact: Object.freeze(input), ...(raw === undefined ? {} : { bytes: raw }) };
  };
  const files = {
    capture,
    createDirectory: async (path: string) => {
      if (ports.entries.has(path)) throw new Error("RAM wx directory collision");
      add(path, "directory");
    },
    copyReadonlyFile: async (input: HuntCheckInput, path: string) => {
      if (!issued.has(input) || ports.entries.has(path)) throw new Error("RAM wx copy not owned");
      expect((await capture(input.path)).fact).toEqual(input);
      copied.push(input.path);
      add(path, "file", get(input.path).data.toString("utf8"));
      return (await capture(path)).fact;
    },
    createReadonlyLink: async (path: string, target: string) => {
      if (ports.entries.has(path)) throw new Error("RAM wx link collision");
      add(path, "symlink", target);
      return (await capture(path)).fact;
    },
    verify: async (input: HuntCheckInput) => {
      if (!issued.has(input)) throw new Error("RAM fact not issued");
      expect((await capture(input.path)).fact).toEqual(input);
    },
  } as unknown as HuntCheckFiles;
  const deps = {
    files,
    administrativeRoot: base,
    assertCurrent: () => {},
    assertPlan: (value: FrozenHuntCheckPlan) => {
      expect(value).toBe(plan);
    },
    assertCandidate: (value: HuntMergeCandidate) => {
      expect(value).toBe(cap);
    },
    createInputDirectory: (path: string) => files.createDirectory(path),
  };
  const owner = new HuntCheckDependencies(deps, "candidate-only");
  const original = owner.prepare(plan, check, cap, mirror);
  const accepted: Promise<unknown>[] = [original];
  try {
    expect(owner.prepare(plan, check, cap, mirror)).toBe(original);
    const view = await original;
    const checking = view.check();
    accepted.push(checking);
    await checking;
    expect(view.descriptor.namespaces).toEqual([]);
    expect(view.descriptor.inputs).toEqual([]);
    expect(view.descriptor.routes).toHaveLength(source.length);
    expect(view.descriptor.routes.every((route) => route.kind === "candidate")).toBe(true);
    expect(names(mirror)).toEqual(["alias.txt", "app.txt", "assets"]);
    expect(copied).toEqual([join(candidate, "app.txt")]);
    const output = view.descriptor.mirror.find((input) => input.path === join(mirror, "app.txt"));
    expect(output).toMatchObject({ kind: "file", bytes: 7, sha256: hash(Buffer.from("payload")) });
    expect(ports.touched.some((path) => path.startsWith(semantic))).toBe(false);
    expect(() => new HuntCheckDependencies(deps).assert(view, cap)).toThrow();
  } finally {
    // Wait only for this case's accepted originals; RAM IO leaves no pending task or FD.
    await Promise.allSettled(accepted);
  }
});

it("artifact mirror reads physical inputs and authenticates exact logical condition paths including absence directories and links", () => {
  const { check, plan } = artifactPlan();
  ports.forbidden.push(candidate, semantic);
  const app = add(join(mirror, "app.txt"), "file", "payload");
  const physical = [
    add(mirror, "directory"),
    add(join(mirror, "assets"), "directory"),
    app,
    add(join(mirror, "alias.txt"), "symlink", "app.txt"),
  ];
  const descriptor = signed({
    version: 1,
    source: "fixed-host-hunt-dependencies",
    planSHA256: plan.sha256,
    candidateSHA256: "b".repeat(64),
    semanticRoot: semantic,
    candidateRoot: candidate,
    resolutionRoot: mirror,
    namespaces: [],
    inputs: [],
    routes: physical.map((entry) => ({
      viewPath: entry.path,
      sourcePath: resolve(candidate, relative(mirror, entry.path)),
      kind: "candidate",
      type: entry.kind,
    })),
    candidateInputs: physical.map((entry) => ({
      ...fact(entry),
      path: resolve(candidate, relative(mirror, entry.path)),
    })),
    mirror: physical.map(fact),
  });
  const resolver = new HuntDependencyResolver(descriptor);
  const facts = checkHuntArtifact(check, mirror, candidate);
  resolver.verify(); // Actual metadata verifier; registerHooks stays a forbidden external port.
  expect(facts.passed).toBe(true);
  expect(facts.counts.total).toBe(6);
  expect(facts.actualFiles).toEqual(check.inputPaths.map((path) => resolve(candidate, path)));
  expect(facts.actualInputs).toHaveLength(1);
  expect(facts.actualInputs[0]?.path).toBe(join(mirror, "app.txt"));
  expect(ports.opened).toEqual([join(mirror, "app.txt")]);
  expect(ports.fds.size).toBe(0);
  const inputs: HuntCheckInput[] = check.inputPaths.map((path) => {
    const logicalPath = resolve(candidate, path);
    return (
      descriptor.candidateInputs.find((input) => input.path === logicalPath) ?? {
        path: logicalPath,
        kind: "absent",
        version: null,
        bytes: 0,
        sha256: hash(Buffer.from("absent")),
      }
    );
  });
  const invocationEntry = add(
    join(base, "invocation.json"),
    "file",
    JSON.stringify({
      version: 1,
      plan,
      candidate: { sha256: descriptor.candidateSHA256, root: candidate },
      checkId: check.definition.id,
      inputs,
      dependencies: descriptor,
    }),
  );
  const invocationRead = readHuntAdapterFile(invocationEntry.path, [base]);
  const invocation = { ...fact(invocationEntry), ...invocationRead.input };
  expect(invocationRead.input.sha256).toBe(fact(invocationEntry).sha256);
  // These bound report facts are RAM. The real Host parser/HMAC are used, never an HCE issuer.
  const expected = {
    nonce: "c".repeat(64),
    plan,
    check,
    candidate: {
      candidateRoot: candidate,
      sha256: descriptor.candidateSHA256,
    } as HuntMergeCandidate,
    inputs,
    invocation,
    dependencies: { descriptor, assertCurrent: () => {}, check: async () => {} },
  };
  const report = {
    version: 1,
    source: "codant-fixed-checker",
    complete: true,
    nonce: expected.nonce,
    planSHA256: plan.sha256,
    checkId: check.definition.id,
    candidateSHA256: descriptor.candidateSHA256,
    artifactId: plan.artifactId,
    identity: plan.identity,
    runtime: check.runtime,
    candidateRoot: candidate,
    dependencySHA256: descriptor.sha256,
    invocation,
    inputs: expected.inputs,
  };
  const key = Buffer.alloc(32, 7);
  const frame = (value: unknown) => {
    const payload = Buffer.from(JSON.stringify({ ...report, facts: value }));
    const mac = createHmac("sha256", key).update(payload).digest("hex");
    return Buffer.concat([
      Buffer.from(`\nCODANT-CHECK-V1 ${payload.length} ${mac}\n`),
      payload,
      Buffer.from("\nCODANT-CHECK-END\n"),
    ]);
  };
  expect(readHuntCheckReport(frame(facts), key, expected)).toEqual(facts);
  for (const actualFiles of [
    [...facts.actualFiles.slice(1), resolve(candidate, "assets")],
    [...facts.actualFiles.slice(1), join(mirror, "app.txt")],
  ])
    expect(() => readHuntCheckReport(frame({ ...facts, actualFiles }), key, expected)).toThrow();
  for (const patch of [
    { path: join(mirror, "app.txt") },
    { condition: { kind: "exists", path: "other.txt", type: "file" } },
    { actualType: "absent" },
  ])
    expect(() =>
      readHuntCheckReport(
        frame({
          ...facts,
          results: facts.results.map((entry, index) =>
            index === 0 ? { ...(entry as object), ...patch } : entry,
          ),
        }),
        key,
        expected,
      ),
    ).toThrow();
  const statPort = ports.stat.getMockImplementation();
  if (statPort === undefined) throw new Error("RAM stat implementation missing");
  ports.stat.mockImplementation((path, options) => {
    if (path === join(mirror, "node_modules"))
      throw Object.assign(new Error("RAM denied"), { code: "EACCES" });
    return statPort(path, options);
  });
  try {
    expect(() => checkHuntArtifact(check, mirror, candidate)).toThrow("RAM denied");
  } finally {
    ports.stat.mockImplementation(statPort);
  }
  add(join(mirror, "missing"), "symlink", "assets");
  expect(() => checkHuntArtifact(check, mirror, candidate)).toThrow("父路径未确认");
});
