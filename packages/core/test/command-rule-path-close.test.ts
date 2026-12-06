import { resolve } from "node:path";
import type * as FileSystem from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { CommandRuleStorageError, CommandRuleStore } from "../src/sandbox/command-rule-store.js";

const ram = vi.hoisted(() => ({
  path: "",
  opened: false,
  closes: [] as number[],
  denied: [] as string[],
  inspectFailure: new Error("RAM fstat failed"),
  closeFailure: undefined as Error | undefined,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof FileSystem>();
  const deny = (name: string): never => {
    ram.denied.push(name);
    throw new Error(`Unexpected ${name}`);
  };
  return {
    constants: fs.constants,
    lstatSync: (path: string) =>
      path === ram.path || path.startsWith(ram.path + "-")
        ? undefined
        : {
            dev: 1,
            ino: 2,
            mode: 0o40700,
            uid: process.getuid?.(),
            isDirectory: () => true,
            isSymbolicLink: () => false,
          },
    realpathSync: (path: string) => path,
    mkdirSync: () => deny("mkdir"),
    openSync: (path: string) => {
      if (path !== ram.path || ram.opened) return deny("open");
      ram.opened = true;
      return 417;
    },
    fstatSync: (fd: number) => {
      if (fd !== 417) return deny("fstat");
      throw ram.inspectFailure;
    },
    readSync: () => deny("read"),
    closeSync: (fd: number) => {
      ram.closes.push(fd);
      if (fd !== 417) return deny("close");
      if (ram.closeFailure) throw ram.closeFailure;
    },
  };
});
vi.mock("../src/runtime-privacy-win32.js", () => ({
  assertWindowsInstallationIntegrity: () => undefined,
  assertWindowsRuntimePrivacy: () => undefined,
}));
vi.mock("../src/runtime-privacy-darwin.js", () => ({
  assertDarwinRuntimePrivacy: () => undefined,
}));
vi.mock("node:module", () => ({
  createRequire: () => () => {
    ram.denied.push("sqlite");
    throw new Error("SQLite is not authorized in this path-only test");
  },
}));
vi.mock(
  "node:child_process",
  () =>
    new Proxy(
      {},
      {
        get: () => {
          ram.denied.push("process");
          throw new Error("No process I/O");
        },
      },
    ),
);
afterEach(() => {
  // The only held resource is fictional fd 417. Never close it with a real OS API.
  ram.path = "";
  ram.opened = false;
  ram.closes.length = 0;
  ram.closeFailure = undefined;
  try {
    expect(ram.denied.splice(0)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
  }
});

it.each([false, true])(
  "retains the source error and exact owner when numeric FD close fails=%s",
  (closeFails) => {
    ram.path = resolve("RAM-permissions", "command-rules.sqlite");
    ram.closeFailure = closeFails ? new Error("RAM unknown close") : undefined;
    let failure: unknown;
    try {
      new CommandRuleStore(ram.path);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(CommandRuleStorageError);
    const error = failure as CommandRuleStorageError;
    expect(error.owner).toBeInstanceOf(CommandRuleStore);
    expect(ram.closes).toEqual([417]);
    if (closeFails) {
      expect(error.cause).toBeInstanceOf(AggregateError);
      const causes = (error.cause as AggregateError).errors as Error[];
      expect(causes[0]).toBe(ram.inspectFailure);
      expect(causes[1]?.cause).toBe(ram.closeFailure);
      expect(() => error.owner.close()).toThrow("unavailable");
      expect(() => error.owner.close()).toThrow("unavailable");
      expect(() =>
        error.owner.find({
          command: "echo unused",
          workspaceRoot: "/w",
          physicalWorkspaceRoot: "/w",
          cwd: "/w",
        }),
      ).toThrow(error);
    } else {
      expect(error.cause).toBe(ram.inspectFailure);
      expect(() => error.owner.close()).not.toThrow();
    }
    expect(ram.closes).toEqual([417]);
  },
);
