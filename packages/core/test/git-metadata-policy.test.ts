import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HuntGitConfig } from "../src/ant/hunt-git-config.js";
import type { GitRepositoryContext } from "../src/ant/hunt-git-context.js";
import type { GitRepositoryFormat } from "../src/ant/hunt-git-format.js";
import type { CapturedGitConfig, GitConfigCapture } from "../src/ant/hunt-git-inputs.js";
import { HuntGitMetadataRoutes } from "../src/ant/hunt-git-metadata-routes.js";
import type { HuntGit } from "../src/ant/hunt-git.js";
import { HuntSnapshotInputs } from "../src/ant/hunt-snapshot-inputs.js";
import type { GitSourceLayout } from "../src/ant/hunt-snapshot-layout.js";
import { projectConfigSchema, userConfigSchema } from "../src/model/config.js";
import { GitMetadataPolicy, gitMetadataConfigSchema } from "../src/sandbox/git-metadata-policy.js";

// Only named RAM metadata is readable. No file open/write, child or native Git is available.
const io = vi.hoisted(() => ({
  stats: new Map<string, BigIntStats>(),
  redirects: new Map<string, string>(),
  touched: [] as string[],
  denied: vi.fn((): never => {
    throw new Error("unexpected external IO");
  }),
  stat(path: string): BigIntStats {
    this.touched.push(path);
    const value = this.stats.get(path);
    if (value === undefined) throw Object.assign(new Error("RAM ENOENT"), { code: "ENOENT" });
    return value;
  },
}));
vi.mock("node:fs", () => ({ lstatSync: (path: string) => io.stat(path) }));
vi.mock("node:fs/promises", () => ({
  lstat: (path: string) => Promise.resolve(io.stat(path)),
  realpath: (path: string) => Promise.resolve(io.redirects.get(path) ?? path),
  readFile: io.denied,
}));
vi.mock("node:child_process", () => ({ spawn: io.denied, execFile: io.denied, exec: io.denied }));

const root = resolve("RAM-git-metadata-policy");
const workspace = join(root, "workspace");
const external = join(root, "host", "git-ignore");
const configSource = join(root, "host", "config.toml");
const noop = (): void => {};
const resolved = (): Promise<void> => Promise.resolve();
const policy = (files: string[] = [external]): GitMetadataPolicy =>
  new GitMetadataPolicy(files, configSource, noop);

function layout(): GitSourceLayout {
  const gitDir = join(workspace, ".git");
  return {
    sourceRoot: workspace,
    gitDir,
    commonDir: gitDir,
    mode: "git-candidate",
    originalCwd: workspace,
    gitDirAbsolute: gitDir,
    worktreeRoot: workspace,
    prefix: "",
    headPath: join(gitDir, "HEAD"),
    indexPath: join(gitDir, "index"),
    assert: noop,
    proof: {
      kind: "git-source-layout",
      sourceRoot: workspace,
      mode: "git-candidate",
      originalCwd: workspace,
      entries: [],
      files: [],
      resourcesClosed: true,
      headVersionConfirmed: false,
      inputGraphComplete: false,
      privateViewReady: false,
    },
  };
}

function routes(authority = policy()): HuntGitMetadataRoutes {
  const source = layout();
  const common = { source, path: source.commonDir, privatePath: "common", assert: noop };
  const format: GitRepositoryFormat = {
    repositoryFormatVersion: 0,
    objectFormat: "sha1",
    compatObjectFormat: null,
    refStorage: "files",
    refStoragePayload: null,
    worktreeConfig: false,
    preciousObjects: false,
    partialClone: null,
    bare: false,
    worktree: null,
    relativeWorktrees: false,
    submodulePathConfig: false,
  };
  return new HuntGitMetadataRoutes(
    { guard: noop, checkName: () => Promise.resolve(true) },
    source,
    format,
    { common, current: common, other: () => Promise.resolve(common), assert: noop },
    authority,
  );
}

function facts(directory: boolean, ino = 1n): BigIntStats {
  // Only these stat fields are consumed; actual filesystem methods remain unavailable.
  return {
    dev: 1n,
    ino,
    size: 0n,
    mtimeNs: 1n,
    ctimeNs: 1n,
    mode: directory ? 0o40700n : 0o100600n,
    uid: 1n,
    nlink: 1n,
    isDirectory: () => directory,
    isFile: () => !directory,
    isSymbolicLink: () => false,
  } as BigIntStats;
}

function includeFixture(authority: GitMetadataPolicy): {
  inputs: HuntSnapshotInputs;
  git: HuntGit;
  source: GitSourceLayout;
  parent: CapturedGitConfig;
  graph: HuntGitConfig;
  context: GitRepositoryContext;
} {
  const source = layout();
  const parent: CapturedGitConfig = {
    source,
    bytes: Buffer.alloc(0),
    proof: {
      kind: "git-config-input",
      origin: join(source.commonDir, "config"),
      present: true,
      bytes: 0,
      sha256: createHash("sha256").digest("hex"),
      ancestors: [],
      ramOnly: true,
      resourcesClosed: true,
    },
  };
  for (const file of [parent.proof.origin, external]) {
    io.stats.set(file, facts(false));
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      io.stats.set(dir, facts(true));
      if (dir === dirname(dir)) break;
    }
  }
  // The native config parser/source issuer is represented by these fixed RAM results.
  // The include graph, all three authorization gates and Snapshot boundary checks are real.
  const git = {
    metadataPolicy: authority,
    assertConfigSource: noop,
    assertConfigSourceCurrent: () => source,
    assertContext: noop,
    assertContextCurrent: noop,
    resolveConfigInclude: resolved,
    describeConfigInclude: () => ({ origin: external, directories: [], directoryTarget: false }),
    parseCapturedConfig: (_source: unknown, captured: CapturedGitConfig) =>
      Promise.resolve(
        captured === parent
          ? [
              {
                key: "include.path",
                value: external,
                rawKey: Buffer.from("include.path"),
                rawValue: Buffer.from(external),
              },
            ]
          : [],
      ),
  } as unknown as HuntGit;
  const inputs = new HuntSnapshotInputs({
    root: () => workspace,
    guard: noop,
    initialize: resolved,
    checkLayout: resolved,
    physical: {
      io: <T>(operation: () => Promise<T>): Promise<T> => operation(),
    } as ConstructorParameters<typeof HuntSnapshotInputs>[0]["physical"],
    facts: (stat) => stat,
    same: (a, b) => a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs,
    version: (stat) => ({
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: String(stat.size),
      mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs),
    }),
    metadata: noop,
    reserveSourceBytes: noop,
    file: io.denied,
    readConfig: async (_path, _stat, bytes, boundary) => {
      await boundary();
      return { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    },
    record: resolved,
    beginRetain: noop,
    limits: { pathBytes: 4096, metadataBytes: 1024 },
  });
  const snapshot = {
    captureGitConfig: (_git: HuntGit, _source: unknown, include?: GitConfigCapture) =>
      include === undefined ? Promise.resolve(parent) : inputs.captureConfig(git, source, include),
    verifyGitConfigInclude: (
      _git: HuntGit,
      _source: unknown,
      captured: CapturedGitConfig,
      row: number,
    ) => inputs.verifyInclude(git, source, captured, row),
    verifyGitConfigs: () => inputs.verifyConfigs(git, source),
  } as unknown as ConstructorParameters<typeof HuntGitConfig>[0]["snapshot"];
  const graph = new HuntGitConfig({
    git,
    snapshot,
    source,
    guard: noop,
    parser: { cwd: root, ceiling: root, assert: noop, check: resolved },
    roots: { source, common: parent, repositoryFormatVersion: 0, worktreeConfig: false },
  });
  return {
    inputs,
    git,
    source,
    parent,
    graph,
    context: { layout: source } as GitRepositoryContext,
  };
}

beforeEach(() => {
  io.stats.clear();
  io.redirects.clear();
  io.touched.length = 0;
  io.denied.mockClear();
});
afterEach(() => {
  expect(io.denied).not.toHaveBeenCalled();
});

describe("WIKI061 host Git metadata authorization", () => {
  it("accepts empty/exact absolute files and rejects invalid UTF8, paths and bounded lists", () => {
    expect(gitMetadataConfigSchema.parse({})).toEqual({ metadata_read_files: [] });
    expect(userConfigSchema.parse({}).git).toBeUndefined();
    expect(userConfigSchema.parse({ git: { metadata_read_files: [external] } }).git).toEqual({
      metadata_read_files: [external],
    });
    const prefix = join(root, "host") + "/";
    const exact = prefix + "x".repeat(4096 - Buffer.byteLength(prefix));
    expect(gitMetadataConfigSchema.safeParse({ metadata_read_files: [exact] }).success).toBe(true);
    expect(
      gitMetadataConfigSchema.safeParse({
        metadata_read_files: Array.from({ length: 128 }, (_, i) => external + i),
      }).success,
    ).toBe(true);
    for (const files of [
      ["relative/ignore"],
      [external + "\0"],
      [parse(root).root],
      [external + "\ud800"],
      [prefix + "界".repeat(1400)],
      [exact + "x"],
      Array<string>(129).fill(external),
    ])
      expect(gitMetadataConfigSchema.safeParse({ metadata_read_files: files }).success).toBe(false);
    const validPaths =
      process.platform === "win32"
        ? ["C:/host/ignore", "\\\\server\\share\\ignore"]
        : ["/host/ignore"];
    const invalidPaths =
      process.platform === "win32"
        ? ["/outside/ignore", "\\outside\\ignore", "C:outside\\ignore"]
        : ["C:outside/ignore"];
    for (const path of validPaths)
      expect(gitMetadataConfigSchema.safeParse({ metadata_read_files: [path] }).success).toBe(true);
    for (const path of invalidPaths) {
      expect(gitMetadataConfigSchema.safeParse({ metadata_read_files: [path] }).success).toBe(
        false,
      );
      expect(policy().allows(path)).toBe(false);
    }
  });

  it("rejects any project authorization without invalidating unrelated project settings", () => {
    expect(projectConfigSchema.safeParse({ castes: { scout: "fast" } }).success).toBe(true);
    for (const git of [{}, { metadata_read_files: [] }, { metadata_read_files: [external] }])
      expect(projectConfigSchema.safeParse({ git }).success).toBe(false);
  });

  it("freezes the host list, grants no parents/children/siblings and obeys owner revocation", () => {
    const files = [external];
    let active = true;
    const authority = new GitMetadataPolicy(files, configSource, () => {
      if (!active) throw new Error("host owner revoked");
    });
    files[0] = external + ".other";
    expect(authority.configSource).toBe(configSource);
    expect(authority.allows(external)).toBe(true);
    for (const path of [files[0], dirname(external), join(external, "child"), "relative"])
      expect(authority.allows(path)).toBe(false);
    active = false;
    expect(() => authority.allows(external)).toThrow("host owner revoked");
  });

  it("uses real descriptor routes while preventing canonical and other-metadata escalation", () => {
    const owner = routes();
    const descriptor = owner.excludes(external);
    expect(() => owner.assertTarget(descriptor, external)).not.toThrow();
    expect(() => owner.excludes(external + ".other")).toThrow(/metadata_read_files/);
    expect(() => owner.assertTarget(descriptor, external + ".other")).toThrow(/link目标/);
    expect(() => owner.assertTarget(owner.index(), external)).toThrow(/link目标/);
    expect(() => owner.assertTarget({ ...descriptor }, external)).toThrow(/描述符/);
    expect(() => routes(policy([])).excludes(external)).toThrow(/重启daemon/);
    expect(() => owner.excludes(join(workspace, "ignore"))).not.toThrow();
  });

  it("enforces graph/capture/route include gates, then admits the same exact authorized file", async () => {
    const denied = includeFixture(policy([]));
    await expect(denied.graph.capture(denied.context)).rejects.toThrow(/metadata_read_files/);
    expect(() =>
      denied.inputs.captureConfig(denied.git, denied.source, { parent: denied.parent, row: 0 }),
    ).toThrow(/metadata_read_files/);
    await expect(
      denied.inputs.verifyInclude(denied.git, denied.source, denied.parent, 0),
    ).rejects.toThrow(/metadata_read_files/);
    expect(io.touched).toEqual([]);
    const allowed = includeFixture(policy());
    await allowed.graph.capture(allowed.context);
    expect(allowed.graph.proofs.map((proof) => proof.origin)).toEqual([
      allowed.parent.proof.origin,
      external,
    ]);
    expect(allowed.graph.provenance.unconditionalComplete).toBe(true);
    expect(io.touched).toContain(external);
  });

  it("retains real Snapshot canonical, file-kind and final-version checks after authorization", async () => {
    const redirected = includeFixture(policy());
    io.redirects.set(dirname(external), join(root, "unapproved"));
    await expect(redirected.graph.capture(redirected.context)).rejects.toThrow(/祖先实体/);
    io.redirects.clear();
    const directory = includeFixture(policy());
    io.stats.set(external, facts(true));
    await expect(
      directory.inputs.captureConfig(directory.git, directory.source, {
        parent: directory.parent,
        row: 0,
      }),
    ).rejects.toThrow(/配置类型/);
    const stable = includeFixture(policy());
    await stable.graph.capture(stable.context);
    io.stats.set(external, facts(false, 2n));
    await expect(stable.inputs.verifyConfigs(stable.git, stable.source)).rejects.toThrow(
      /文件版本终核变化/,
    );
  });
});
