import { createHash } from "node:crypto";
import type * as ChildProcessModule from "node:child_process";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HuntGitConfigReader } from "../src/ant/hunt-git-config-reader.js";
import type { CapturedGitConfig, GitConfigRow } from "../src/ant/hunt-git-inputs.js";
import type {
  HuntGitReadExecution,
  HuntGitReadRequest,
  ProcessOwner,
} from "../src/ant/hunt-git-process.js";
import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";

const forbidden = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error("RAM fixture forbids subprocess fallback");
  }),
);
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcessModule>()),
  spawn: forbidden,
  exec: forbidden,
  execFile: forbidden,
  spawnSync: forbidden,
}));

const version = {
  raw: "git version 2.55.0",
  major: 2,
  minor: 55,
  patch: 0,
  vendor: "upstream",
  windowsOwner: "current",
} as const;
type Gate = "source" | "parser" | "budget" | "verify" | "helper" | "executable";
const fixtures: { cleanup: () => Promise<void> }[] = [];

function fixture(versions = ["1"], flags = ["false"]) {
  const root = resolve("RAM-typed-config-no-IO");
  const source = Object.freeze({
    sourceRoot: root,
    gitDir: join(root, ".git"),
    commonDir: join(root, ".git"),
  });
  const bytes = Buffer.from(
    "[core]\n" +
      versions.map((v) => "repositoryformatversion=" + v + "\n").join("") +
      "bare=false\n[extensions]\n" +
      flags.map((v) => "worktreeconfig=" + v + "\n").join(""),
  );
  const common: CapturedGitConfig = {
    source,
    bytes,
    proof: {
      kind: "git-config-input",
      origin: join(root, "config"),
      present: true,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      ancestors: [],
      ramOnly: true,
      resourcesClosed: true,
    },
  };
  const signal = new AbortController();
  const budget = new WorkspaceDiffGitBudget();
  const calls: HuntGitReadRequest[] = [];
  const owners: { owner: ProcessOwner; close: () => void }[] = [];
  const cause = new Error("Original RAM guard cause");
  const unsettled = new Error("Original RAM owner has no close confirmation");
  let denied: Gate | undefined;
  let failNext = false;
  let unclosedNext = false;
  let executable = join(root, "fixed-helper.exe");
  const check = (gate: Gate): void => {
    if (denied === gate) throw cause;
  };
  const parser = {
    cwd: join(root, "parser"),
    ceiling: root,
    assert: () => check("parser"),
    check: async () => {
      check("parser");
    },
  };
  const values = new Map<string, string[]>([
    ["core.repositoryformatversion", versions],
    ["extensions.worktreeconfig", flags],
    ["core.bare", ["false"]],
  ]);
  const port: HuntGitReadExecution = {
    executable,
    windowsOwner: "current",
    assertCurrent: () => check("source"),
    assertExecutable: () => check("helper"),
    run: async (request) => {
      request.guard();
      await request.configInput?.checkCwd();
      calls.push(request);
      let confirm!: () => void;
      const owner: ProcessOwner = {
        closed: new Promise<void>((done) => {
          confirm = done;
        }),
        settled: false,
        stop: () => {
          owner.cause ??= cause;
        },
      };
      const close = (): void => {
        owner.settled = true;
        confirm();
      };
      owners.push({ owner, close });
      request.register(owner);
      if (failNext) {
        failNext = false;
        close();
        await owner.closed;
        throw cause;
      }
      const key = request.args.at(-1);
      if (key === undefined || !values.has(key)) throw new Error("Unexpected RAM typed request");
      const items = values.get(key) ?? [];
      const stdout = items.length === 0 ? "" : items.join("\0") + "\0";
      request.guard();
      request.consumeBytes(Buffer.byteLength(stdout));
      if (unclosedNext) unclosedNext = false;
      else {
        close();
        await owner.closed;
      }
      return {
        code: items.length === 0 ? 1 : 0,
        stdout,
        stderr: "",
        stdoutBytes: Buffer.from(stdout),
        stderrBytes: Buffer.alloc(0),
      };
    },
  };
  let currentPort = port;
  const reader = new HuntGitConfigReader({
    readExecution: () => currentPort,
    workspaceDiffBudget: () => budget,
    signal: () => signal.signal,
    guard: (deadline) => {
      check("budget");
      budget.assertCurrent();
      signal.signal.throwIfAborted();
      if (Date.now() >= deadline) throw cause;
    },
    guardCPU: (deadline) => {
      check("budget");
      budget.assertCurrent();
      if (Date.now() >= deadline) throw cause;
    },
    assertConfigSource: () => check("source"),
    assertSettled: () => {
      if (owners.some(({ owner }) => !owner.settled)) throw unsettled;
    },
    executable: () => (denied === "executable" ? undefined : executable),
    progress: () => {},
    register: (owner) => {
      if (!owners.some((item) => item.owner === owner)) throw new Error("Foreign RAM owner");
    },
    recordProgressFailure: (error) => {
      throw error;
    },
    saveRows: () => {
      throw new Error("Rows producer is outside this fixture");
    },
    route: () => {
      throw new Error("Include routing is outside this fixture");
    },
    admitRoute: () => {
      throw new Error("Include admission is outside this fixture");
    },
  });
  const rows: GitConfigRow[] = [
    ...versions.map((v) => ["core.repositoryformatversion", v] as const),
    ...flags.map((v) => ["extensions.worktreeconfig", v] as const),
    ["core.bare", "false"] as const,
  ].map(([key, value]) => ({ key, value, rawKey: Buffer.from(key), rawValue: Buffer.from(value) }));
  const verify = (): void => check("verify");
  const counts = { versions: versions.length, flags: flags.length };
  const roots = () => reader.roots(source, common, parser, verify, counts);
  const format = () => reader.format(source, common, parser, version, rows, verify);
  const result = {
    reader,
    source,
    common,
    parser,
    verify,
    counts,
    rows,
    calls,
    budget,
    cause,
    unsettled,
    roots,
    format,
    deny: (gate: Gate) => {
      denied = gate;
    },
    fail: () => {
      failNext = true;
    },
    leaveUnclosed: () => {
      unclosedNext = true;
    },
    closePending: async () => {
      for (const item of owners) if (!item.owner.settled) item.close();
      await Promise.all(owners.map(({ owner }) => owner.closed));
    },
    newPort: () => {
      currentPort = { ...port };
    },
    missingHelperPair: () => {
      executable = join(root, "different-helper.exe");
    },
    cleanup: async () => {
      signal.abort(cause);
      for (const item of owners) if (!item.owner.settled) item.close();
      await Promise.all(owners.map(({ owner }) => owner.closed));
      expect(owners.every(({ owner }) => owner.settled)).toBe(true);
    },
  };
  fixtures.push(result);
  return result;
}

afterEach(async () => {
  for (const f of fixtures) await f.cleanup();
  fixtures.length = 0;
  expect(forbidden).not.toHaveBeenCalled();
  forbidden.mockClear();
});

describe("WIKI061 same-source typed values memo", () => {
  it("roots to format reuses both complete native values and counts only actual output", async () => {
    const f = fixture(["0", "1"], ["false", "true"]);
    expect(await f.roots()).toMatchObject({ repositoryFormatVersion: 1, worktreeConfig: true });
    const before = f.budget.remainingBytes;
    expect(await f.format()).toMatchObject({
      repositoryFormatVersion: 1,
      worktreeConfig: true,
      bare: false,
      objectFormat: "sha1",
      refStorage: "files",
    });
    expect(f.calls.map((c) => c.args.at(-1))).toEqual([
      "core.repositoryformatversion",
      "extensions.worktreeconfig",
      "core.bare",
    ]);
    expect(before - f.budget.remainingBytes).toBe(Buffer.byteLength("false\0"));
    const remaining = f.budget.remainingBytes;
    await f.format();
    expect(f.calls).toHaveLength(3);
    expect(f.budget.remainingBytes).toBe(remaining);
    const absent = fixture(["1"], []);
    await absent.roots();
    expect(absent.calls.map((c) => c.args.at(-1))).toEqual([
      "core.repositoryformatversion",
      "extensions.worktreeconfig",
    ]);
  });

  it("retains original guards, byte proof and exact source/parser/port/capture/count identity", async () => {
    for (const gate of ["source", "parser", "budget", "verify", "helper", "executable"] as const) {
      const f = fixture();
      await f.roots();
      f.deny(gate);
      if (gate === "executable") await expect(f.roots()).rejects.toThrow("原可信Git未取得");
      else await expect(f.roots()).rejects.toBe(f.cause);
      expect(f.calls).toHaveLength(2);
    }
    const changed = fixture();
    await changed.roots();
    changed.common.bytes[0] ^= 1;
    await expect(changed.format()).rejects.toThrow("typed捕获字节发生变化");
    expect(changed.calls).toHaveLength(2);
    const identity = fixture();
    await identity.roots();
    for (const [source, common, parser] of [
      [{ ...identity.source }, identity.common, identity.parser],
      [
        identity.source,
        { ...identity.common, bytes: Buffer.from(identity.common.bytes) },
        identity.parser,
      ],
      [identity.source, identity.common, { ...identity.parser }],
    ] as const) {
      const before = identity.calls.length;
      await identity.reader.roots(source, common, parser, identity.verify, identity.counts);
      expect(identity.calls.length - before).toBe(2);
    }
    identity.newPort();
    const beforePort = identity.calls.length;
    await identity.roots();
    expect(identity.calls.length - beforePort).toBe(2);
    const beforeCount = identity.calls.length;
    await expect(
      identity.reader.roots(identity.source, identity.common, identity.parser, identity.verify, {
        versions: 2,
        flags: 1,
      }),
    ).rejects.toThrow("实际捕获记录不一致");
    expect(identity.calls.length - beforeCount).toBe(1);
    identity.missingHelperPair();
    await expect(identity.roots()).rejects.toThrow("普通Git准备程序偏离原固定helper");
    expect(identity.calls.length - beforeCount).toBe(1);
  });

  it("never records failed or physically unconfirmed first reads as reusable values", async () => {
    for (const mode of ["failure", "unclosed"] as const) {
      const f = fixture();
      if (mode === "failure") f.fail();
      else f.leaveUnclosed();
      await expect(f.roots()).rejects.toBe(mode === "failure" ? f.cause : f.unsettled);
      expect(f.calls).toHaveLength(1);
      await f.closePending(); // Only this fixture's original RAM close callbacks, never a production FD.
      await f.roots();
      expect(f.calls.map((c) => c.args.at(-1))).toEqual([
        "core.repositoryformatversion",
        "core.repositoryformatversion",
        "extensions.worktreeconfig",
      ]);
      await f.format();
      expect(f.calls.filter((c) => c.args.at(-1) === "core.repositoryformatversion")).toHaveLength(
        2,
      );
    }
  });
});
