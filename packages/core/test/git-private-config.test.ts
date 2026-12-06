import { createHash } from "node:crypto";
import type * as FsModule from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HuntGitConfig } from "../src/ant/hunt-git-config.js";
import { HuntGitConfigReader } from "../src/ant/hunt-git-config-reader.js";
import { HuntGitConditionSource } from "../src/ant/hunt-git-condition-source.js";
import { projectGitReadConfig } from "../src/ant/git-read-config.js";
import type { GitRepositoryContext } from "../src/ant/hunt-git-context.js";
import type {
  CapturedGitConfig,
  GitConfigCapture,
  GitConfigRow,
} from "../src/ant/hunt-git-inputs.js";
import type * as GitProcessModule from "../src/ant/hunt-git-process.js";
import type { HuntGit } from "../src/ant/hunt-git.js";
import { GitMetadataPolicy } from "../src/sandbox/git-metadata-policy.js";

type NativeInput = Parameters<typeof GitProcessModule.runHuntGitProcess>[0];
const native = vi.hoisted(() => ({
  responses: new Map<string, Buffer>(),
  calls: [] as NativeInput[],
  deny: vi.fn((): never => {
    throw new Error("unexpected real IO");
  }),
}));
// Only the native config parser transport is replaced. The row decoder, ordered graph,
// condition matcher, authorization policy and config projection are production code.
vi.mock("../src/ant/hunt-git-process.js", () => ({
  runHuntGitProcess: async (input: NativeInput) => {
    input.guard();
    await input.configInput?.checkCwd();
    const output = native.responses.get(input.configInput?.bytes.toString("hex") ?? "");
    if (output === undefined) throw new Error("no RAM native parser response");
    native.calls.push(input);
    input.consumeBytes(output.length);
    return {
      code: 0,
      stdout: output.toString("utf8"),
      stderr: "",
      stdoutBytes: Buffer.from(output),
      stderrBytes: Buffer.alloc(0),
    };
  },
}));
vi.mock("node:fs", async (original) => ({
  constants: (await original<typeof FsModule>()).constants,
  lstatSync: native.deny,
  realpathSync: { native: native.deny },
  accessSync: native.deny,
}));
vi.mock("node:fs/promises", () => ({
  lstat: native.deny,
  stat: native.deny,
  realpath: native.deny,
  open: native.deny,
  readFile: native.deny,
  writeFile: native.deny,
  mkdir: native.deny,
  mkdtemp: native.deny,
  opendir: native.deny,
  readdir: native.deny,
  readlink: native.deny,
  unlink: native.deny,
  rmdir: native.deny,
}));
vi.mock("node:child_process", () => ({
  spawn: native.deny,
  exec: native.deny,
  execFile: native.deny,
}));

const root = resolve("RAM-git-private-config");
const workspace = join(root, "project");
const gitDir = join(workspace, ".git");
const external = join(root, "host", "approved.inc");
const source = { sourceRoot: workspace, gitDir, commonDir: gitDir };
const noop = (): void => {};
const done = (): Promise<void> => Promise.resolve();
const parser = { cwd: join(root, "parser"), ceiling: root, assert: noop, check: done };
const context = {
  layout: { ...source, gitDirAbsolute: gitDir },
  branch: "Main",
} as GitRepositoryContext;

function rowsBytes(rows: readonly [string, string | null][]): Buffer {
  return Buffer.concat(
    rows.map(([key, value]) => Buffer.from(key + (value === null ? "" : "\n" + value) + "\0")),
  );
}

function capture(origin: string, rows: readonly [string, string | null][]): CapturedGitConfig {
  const bytes = Buffer.from("RAM parser input: " + origin);
  native.responses.set(bytes.toString("hex"), rowsBytes(rows));
  return {
    source,
    bytes,
    proof: {
      kind: "git-config-input",
      origin,
      present: true,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      ancestors: [],
      ramOnly: true,
      resourcesClosed: true,
    },
  };
}

function reader(saved: Map<CapturedGitConfig, readonly GitConfigRow[]>): HuntGitConfigReader {
  return new HuntGitConfigReader({
    completeConfigRows: () => true,
    signal: () => new AbortController().signal,
    guard: noop,
    guardCPU: noop,
    assertConfigSource: noop,
    assertSettled: noop,
    executable: () => join(root, "trusted-git"),
    progress: noop,
    register: noop,
    recordProgressFailure: native.deny,
    saveRows: (input, rows) => {
      saved.set(input, rows);
    },
    route: () => {
      throw new Error("unexpected native scalar route");
    },
    admitRoute: noop,
  });
}

function graphFixture(files: string[], hasconfig = false) {
  const common = capture(join(gitDir, "config"), [
    ...(hasconfig
      ? [["remote.Origin.url", "https://user:secret@example.test/repo"] as [string, string]]
      : []),
    ["remote.Origin.fetch", "first"],
    [
      hasconfig
        ? "includeif.hasconfig:remote.*.url:https://user:secret@example.test/repo.path"
        : "includeif.gitdir:" + gitDir.split(sep).join("/") + ".path",
      "nested/one.inc",
    ],
    ["branch.Main.remote", "Origin"],
    ["branch.Main.merge", "refs/heads/Main"],
    ["remote.Origin.fetch", "last"],
  ]);
  const inside = capture(join(gitDir, "nested", "one.inc"), [
    ["remote.Origin.fetch", "middle"],
    ["include.path", external],
  ]);
  const outside = capture(external, [
    ["core.filemode", null],
    ...(hasconfig ? [] : [["remote.Origin.url", ""] as [string, string]]),
    ["filter.Driver.clean", "fixture-not-executed"],
  ]);
  const captures = new Map([common, inside, outside].map((entry) => [entry.proof.origin, entry]));
  const saved = new Map<CapturedGitConfig, readonly GitConfigRow[]>();
  const parsed = reader(saved),
    touched: string[] = [];
  const rowAt = (_source: unknown, parent: CapturedGitConfig, index: number): GitConfigRow => {
    const row = saved.get(parent)?.[index];
    if (row === undefined) throw new Error("missing registered native row");
    return row;
  };
  const condition = new HuntGitConditionSource({
    row: rowAt,
    assertContext: noop,
    guard: noop,
    expand: () => {
      throw new Error("unexpected HOME expansion");
    },
    realHome: () => Promise.resolve(undefined),
  });
  const route = (_source: unknown, parent: CapturedGitConfig, index: number) => ({
    origin: resolve(dirname(parent.proof.origin), rowAt(source, parent, index).value ?? ""),
    directories: [],
    directoryTarget: false,
  });
  const git = {
    metadataPolicy: new GitMetadataPolicy(files, join(root, "host", "config.toml"), noop),
    assertConfigSource: noop,
    assertContext: noop,
    assertContextCurrent: noop,
    resolveConfigInclude: done,
    describeConfigInclude: route,
    parseCapturedConfig: (_source: unknown, input: CapturedGitConfig) =>
      parsed.rows(source, input, parser, noop),
    resolveConfigCondition: condition.resolve.bind(condition),
  } as unknown as HuntGit;
  const snapshot = {
    captureGitConfig: (_git: HuntGit, _source: unknown, include?: GitConfigCapture) => {
      const path =
        include !== undefined && "parent" in include
          ? route(source, include.parent, include.row).origin
          : common.proof.origin;
      touched.push(path);
      const input = captures.get(path);
      if (input === undefined) throw new Error("unexpected RAM config source");
      return Promise.resolve(input);
    },
    verifyGitConfigInclude: done,
    verifyGitConfigs: done,
  } as ConstructorParameters<typeof HuntGitConfig>[0]["snapshot"];
  const graph = new HuntGitConfig({
    git,
    snapshot,
    source,
    parser,
    roots: { source, common, repositoryFormatVersion: 0, worktreeConfig: false },
    guard: noop,
  });
  return { graph, touched, common, outside };
}

beforeEach(() => {
  native.responses.clear();
  native.calls.length = 0;
  native.deny.mockClear();
});
afterEach(() => {
  expect(native.deny).not.toHaveBeenCalled();
});

describe("WIKI061 B2a complete ordinary Git configuration", () => {
  it("decodes full native rows without losing ordered duplicates, empty strings or valueless booleans", async () => {
    const input = capture(join(gitDir, "config"), [
      ["branch.Main.remote", "Origin"],
      ["remote.Origin.fetch", "+first"],
      ["core.filemode", null],
      ["remote.Origin.url", ""],
      ["remote.Origin.fetch", "+second"],
      ["filter.Driver.process", "fixture-not-executed"],
    ]);
    const saved = new Map<CapturedGitConfig, readonly GitConfigRow[]>();
    const actual = await reader(saved).rows(source, input, parser, noop);
    expect(actual.map(({ key, value }) => [key, value])).toEqual([
      ["branch.Main.remote", "Origin"],
      ["remote.Origin.fetch", "+first"],
      ["core.filemode", null],
      ["remote.Origin.url", ""],
      ["remote.Origin.fetch", "+second"],
      ["filter.Driver.process", "fixture-not-executed"],
    ]);
    expect(saved.get(input)).toBe(actual);
    expect(native.calls).toHaveLength(1);
    expect(native.calls[0]?.args).toEqual([
      "config",
      "--no-includes",
      "--file",
      "-",
      "--null",
      "--list",
    ]);
    expect(native.calls[0]?.configInput?.bytes).toBe(input.bytes);
  });

  it("uses the original gitdir for conditional relative includes and rejects an ungranted file before capture", async () => {
    const denied = graphFixture([]);
    await expect(denied.graph.capture(context)).rejects.toThrow("metadata_read_files");
    expect(denied.touched).not.toContain(external);
    const allowed = graphFixture([external]);
    await allowed.graph.capture(context);
    expect(allowed.touched).toEqual([
      join(gitDir, "config"),
      join(gitDir, "nested", "one.inc"),
      external,
    ]);
    expect(
      allowed.graph.rows.filter((row) => row.key === "remote.Origin.fetch").map((row) => row.value),
    ).toEqual(["first", "middle", "last"]);
    expect(allowed.graph.rows.find((row) => row.key === "core.filemode")?.rawValue).toBeNull();
    expect(allowed.graph.rows.find((row) => row.key === "remote.Origin.url")?.rawValue).toEqual(
      Buffer.alloc(0),
    );
    expect(allowed.graph.provenance).toMatchObject({ conditionalComplete: true, expansions: 2 });
  });

  it("projects actual read settings with byte-safe values, original URL conditions and no external reopen directives", async () => {
    const actualGraph = graphFixture([external], true);
    await actualGraph.graph.capture(context);
    expect(actualGraph.touched).toContain(external);
    expect(actualGraph.graph.provenance.lookaheadComplete).toBe(true);
    const rows: HuntGitConfig["rows"] = [
      ["core.filemode", null],
      ["diff.context", "2"],
      ["diff.context", "4"],
      ["diff.wordregex", ""],
      ['diff.Fancy"\\Driver.xfuncname', 'line\n\t\b\\"é'],
      ["url.https://user:secret@example.test/repos/.insteadof", "work:"],
      ["remote.Origin.url", "work:project?token=PRIVATE"],
      ["credential.helper", "PRIVATE-CREDENTIAL"],
      ["http.extraheader", "PRIVATE-HEADER"],
      ["include.path", external],
      ["filter.Driver.clean", "PRIVATE-COMMAND"],
      ["filter.driver.process", "PRIVATE-PROCESS"],
    ].map(([key, value], row) => ({
      key: key as string,
      value: value ?? null,
      rawKey: Buffer.from(key as string),
      rawValue: value === null ? null : Buffer.from(value as string),
      origin: join(gitDir, "config"),
      row,
    }));
    const input = {
      worktree: workspace,
      commonDir: join(root, "private", "common"),
      refRoot: join(root, "private", "refs"),
      assertCurrent: noop,
      context: {
        ...context,
        format: {
          repositoryFormatVersion: 1,
          objectFormat: "sha256",
          compatObjectFormat: null,
          refStorage: "files",
          refStoragePayload: null,
          worktreeConfig: true,
          preciousObjects: false,
          partialClone: null,
          bare: false,
          worktree: workspace,
          relativeWorktrees: false,
          submodulePathConfig: false,
        },
      } as GitRepositoryContext,
    };
    const projected = projectGitReadConfig(rows, input).toString("utf8");
    expect(
      projected.startsWith(
        '[core]\n\tfilemode\n[diff]\n\tcontext = "2"\n[diff]\n\tcontext = "4"\n' +
          '[diff]\n\twordregex = ""\n[diff "Fancy\\\"\\\\Driver"]\n\txfuncname = "line\\n\\t\\b\\\\\\\"é"\n' +
          '[remote "Origin"]\n\turl = "https://example.test/repos/project"\n',
      ),
    ).toBe(true);
    for (const driver of ["Driver", "driver"]) {
      expect(projected).toContain('[filter "' + driver + '"]\n\tclean = ""\n');
      expect(projected).toContain('[filter "' + driver + '"]\n\tprocess = ""\n');
      expect(projected).toContain('[filter "' + driver + '"]\n\trequired = "false"\n');
    }
    expect(projected).toContain('[extensions]\n\tobjectformat = "sha256"\n');
    expect(projected).toContain('[extensions]\n\tworktreeconfig = "false"\n');
    expect(projected).not.toMatch(/PRIVATE|secret|user:|include|credential|extraheader|insteadof/);
    const graphProjected = projectGitReadConfig(actualGraph.graph.rows, input).toString("utf8");
    expect(graphProjected).toContain('[remote "Origin"]\n\turl = "https://example.test/repo"\n');
    expect(actualGraph.graph.rows.find((row) => row.key === "remote.Origin.url")?.value).toBe(
      "https://user:secret@example.test/repo",
    );
    const pathRow = {
      key: "blame.ignorerevsfile",
      value: "revisions",
      rawKey: Buffer.from("blame.ignorerevsfile"),
      rawValue: Buffer.from("revisions"),
      origin: join(gitDir, "config"),
      row: 0,
    };
    expect(() => projectGitReadConfig([pathRow], input)).toThrow("已授权私有副本");
    const mapped = join(input.commonDir, "codant-config-inputs", "0");
    expect(
      projectGitReadConfig([pathRow], { ...input, paths: new Map([[pathRow, mapped]]) }).toString(
        "utf8",
      ),
    ).toContain('[blame]\n\tignorerevsfile = "' + mapped.split(sep).join("/") + '"\n');
    expect(native.deny).not.toHaveBeenCalled();
  });
});
