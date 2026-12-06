import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execute = promisify(execFile);
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
interface ChildOwner {
  readonly original: Promise<unknown>;
  readonly child: ChildProcess;
  readonly firstClose: Promise<void>;
  readonly pipes: Map<Readable | Writable, { closed: boolean; firstClose: Promise<void> }>;
  outcome?: PromiseSettledResult<unknown>;
  closed: boolean;
  eof: boolean;
  openStdin: boolean;
}
interface Fixture {
  readonly parent: string;
  readonly root: string;
  readonly data: string;
  readonly children: ChildOwner[];
  cause?: unknown;
  cleaning: boolean;
  cleaned: boolean;
}
const fixtures: Fixture[] = [];
let retained: AggregateError | undefined;
function observe<T>(original: Promise<T>, outcome: (value: PromiseSettledResult<T>) => void): void {
  void original.then(
    (value) => outcome({ status: "fulfilled", value }),
    (reason: unknown) => outcome({ status: "rejected", reason }),
  );
}
async function fixture(): Promise<Fixture> {
  const parent = resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir());
  const info = await lstat(parent);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(parent)) !== parent)
    throw new Error("CLI fixture parent is not an original non-reparse directory");
  const root = await mkdtemp(join(parent, "codant-cli-entry-"));
  const f: Fixture = {
    parent,
    root,
    data: join(root, "untouched"),
    children: [],
    cleaning: false,
    cleaned: false,
  };
  fixtures.push(f);
  return f;
}
function offlineExecute(f: Fixture, args: readonly string[], openStdin = false) {
  const key = JSON.stringify(args);
  if (
    ![
      '["--version"]',
      '["--help"]',
      '["--bogus"]',
      '["serve","--no-animation"]',
      '["exec","--help"]',
      '["exec","resume","-h"]',
      '["exec","--json","-","--help"]',
      '["exec","--model","--help"]',
    ].includes(key)
  )
    throw new Error("Selected CLI fixture forbids non-offline arguments");
  const original = execute(process.execPath, [entry, ...args], {
    cwd: f.root,
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      CODANT_DATA_DIR: f.data,
      CODANT_CONFIG_FILE: join(f.root, "config.toml"),
      CODANT_AUTH_FILE: join(f.root, "auth.toml"),
      TEMP: f.root,
      TMP: f.root,
    },
    windowsHide: true,
    shell: false,
    encoding: "utf8",
    ...(openStdin ? { timeout: 5000 } : {}),
  });
  const child = original.child;
  const pipes: ChildOwner["pipes"] = new Map();
  const owner: ChildOwner = {
    original,
    child,
    pipes,
    firstClose: new Promise<void>((done) => {
      child.once("close", () => {
        owner.closed = true;
        done();
      });
    }),
    closed: false,
    eof: false,
    openStdin,
  };
  f.children.push(owner);
  observe(original, (outcome) => {
    owner.outcome = outcome;
  });
  observe(owner.firstClose, () => undefined);
  for (const pipe of [child.stdin, child.stdout, child.stderr]) {
    if (pipe === null) throw new Error("Original child has no expected pipe");
    const state = { closed: false, firstClose: Promise.resolve() };
    state.firstClose = new Promise<void>((done) => {
      pipe.once("close", () => {
        state.closed = true;
        done();
      });
    });
    observe(state.firstClose, () => undefined);
    pipes.set(pipe, state);
  }
  if (child.stdin === null || owner.eof) throw new Error("Original child stdin EOF is not owned");
  if (!openStdin) {
    owner.eof = true;
    child.stdin.end();
  }
  const result = (async () => {
    try {
      return await original;
    } finally {
      await owner.firstClose;
      await Promise.all([...pipes.values()].map(({ firstClose }) => firstClose));
    }
  })();
  observe(result, () => undefined);
  return result;
}
async function closeFixture(f: Fixture): Promise<void> {
  if (f.cleaned) return;
  if (retained !== undefined) throw retained;
  if (f.cleaning) throw new Error("Original CLI cleanup is already in progress");
  f.cleaning = true;
  try {
    await Promise.allSettled(f.children.map(({ original }) => original));
    await Promise.all(
      f.children.flatMap((child) => [
        child.firstClose,
        ...[...child.pipes.values()].map(({ firstClose }) => firstClose),
      ]),
    );
    if (
      f.children.some(
        (owner) =>
          !owner.closed ||
          (!owner.eof && !owner.openStdin) ||
          owner.outcome === undefined ||
          (owner.child.exitCode === null && owner.child.signalCode === null) ||
          owner.pipes.size !== 3 ||
          [...owner.pipes].some(
            ([pipe, state]) => !state.closed || !pipe.closed || !pipe.destroyed,
          ),
      )
    )
      throw new Error("Original CLI child or pipe closure remains unknown");
    const root = resolve(f.root),
      parent = resolve(f.parent),
      childPath = relative(parent, root);
    if (!childPath || childPath.startsWith("..") || isAbsolute(childPath))
      throw new Error("CLI cleanup target escaped its created parent");
    for (const path of [parent, root]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(path)) !== path)
        throw new Error("CLI cleanup boundary is not the original non-reparse directory");
    }
    await rm(root, { recursive: true, force: true });
    f.cleaned = true;
  } catch (error) {
    retained = new AggregateError(
      f.cause === undefined ? [error] : [f.cause, error],
      "Original CLI child graph and fixture retained",
      { cause: f.cause ?? error },
    );
    throw retained;
  }
}
beforeEach(() => {
  for (const f of fixtures)
    if (f.cleaning && !f.cleaned)
      retained ??= new AggregateError([f.cause], "Original CLI cleanup is unknown");
  if (retained !== undefined) throw retained;
  expect(fixtures).toHaveLength(0);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  for (const f of fixtures) if (!f.cleaned) await closeFixture(f);
  fixtures.length = 0;
});

describe("CLI entry", () => {
  it("reports version and help without creating user state", async () => {
    const f = await fixture();
    try {
      const version = await offlineExecute(f, ["--version"]);
      const metadata: unknown = JSON.parse(
        await readFile(new URL("../package.json", import.meta.url), "utf8"),
      );
      if (!metadata || typeof metadata !== "object" || !("version" in metadata))
        throw new Error("Missing version");
      expect(version.stdout.trim()).toBe(metadata.version);
      expect(version.stderr).toBe("");
      const help = await offlineExecute(f, ["--help"]);
      expect(help.stderr).toBe("");
      await expect(access(f.data)).rejects.toThrow();
      expect(help.stdout).toMatchSnapshot();
    } catch (error) {
      f.cause = error;
      throw error;
    } finally {
      await closeFixture(f);
    }
  });

  it("displays exec help without starting a task or consuming stdin", async () => {
    const f = await fixture();
    try {
      const help = await offlineExecute(f, ["exec", "--help"]);
      expect(help.stderr).toBe("");
      expect(help.stdout).toMatchSnapshot();
      const resume = await offlineExecute(f, ["exec", "resume", "-h"]);
      expect(resume.stdout).toBe(help.stdout);
      expect(resume.stderr).toBe("");
      const open = await offlineExecute(f, ["exec", "--json", "-", "--help"], true);
      expect(open.stdout).toBe(help.stdout);
      expect(open.stderr).toBe("");
      await expect(offlineExecute(f, ["exec", "--model", "--help"])).rejects.toMatchObject({
        code: 1,
        stdout: "",
        stderr: expect.stringContaining("缺少值"),
      });
      await expect(access(f.data)).rejects.toThrow();
    } catch (error) {
      f.cause = error;
      throw error;
    } finally {
      await closeFixture(f);
    }
  });

  it("rejects unknown commands with stderr and a nonzero exit code", async () => {
    await expect(execute(process.execPath, [entry, "frobnicate"])).rejects.toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringContaining("--help"),
    });
  });

  it("bare command and interactive flags print plain help without a TTY", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-cli-"));
    const data = join(root, "untouched");
    try {
      const options = { env: { ...process.env, CODANT_DATA_DIR: data }, windowsHide: true };
      const bare = await execute(process.execPath, [entry], options);
      const help = await execute(process.execPath, [entry, "--help"], options);
      expect(bare.stdout).toBe(help.stdout);
      expect(bare.stderr).toBe("");
      const flagged = await execute(
        process.execPath,
        [entry, "--no-animation", "--ascii"],
        options,
      );
      expect(flagged.stdout).toBe(help.stdout);
      await expect(access(data)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects unknown flags and interactive flags on subcommands", async () => {
    const f = await fixture();
    try {
      await expect(offlineExecute(f, ["--bogus"])).rejects.toMatchObject({
        code: 1,
        stdout: "",
        stderr: expect.stringContaining("Unknown option '--bogus'"),
      });
      await expect(offlineExecute(f, ["serve", "--no-animation"])).rejects.toMatchObject({
        code: 1,
        stdout: "",
        stderr: expect.stringContaining(
          "Usage: codant serve | serve --stdio | serve --ide [port 1..65535]",
        ),
      });
    } catch (error) {
      f.cause = error;
      throw error;
    } finally {
      await closeFixture(f);
    }
  });

  it("explains an unavailable daemon without creating state", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-cli-"));
    try {
      await expect(
        execute(process.execPath, [entry, "ping"], {
          env: { ...process.env, CODANT_DATA_DIR: join(root, "absent") },
          windowsHide: true,
        }),
      ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("codant serve") });
      await expect(access(join(root, "absent"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lists existing history offline without creating daemon state", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-history-"));
    try {
      await mkdir(join(root, "sessions"));
      const history =
        JSON.stringify({ role: "user", content: "saved-session-marker", ts: 1 }) + "\n";
      await writeFile(join(root, "sessions", "saved.jsonl"), history);
      const result = await execute(process.execPath, [entry, "history"], {
        env: { ...process.env, CODANT_DATA_DIR: root },
        windowsHide: true,
      });
      expect(result.stdout).toContain("saved-session-marker");
      expect(result.stderr).toBe("");
      expect(await readFile(join(root, "sessions", "saved.jsonl"), "utf8")).toBe(history);
      await expect(access(join(root, "run"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
