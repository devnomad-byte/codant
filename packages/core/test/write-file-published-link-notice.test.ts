import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import type * as FileIO from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as WindowsPublication from "../src/ant/windows-exclusive-publication.js";

import { FilePublicationFailure } from "../src/ant/edit-tools.js";
import { FileVersionCloseFailure } from "../src/ant/file-version.js";
import { ReadFileState } from "../src/ant/scout.js";
import { ToolReadFailure, ToolReadOwner } from "../src/ant/tool-read.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import type { ModelClient } from "../src/model/client.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const safety = vi.hoisted(() => ({
  root: "",
  links: 0,
  renames: 0,
  unlinks: 0,
  denied: vi.fn((): never => {
    throw new Error("External access is forbidden in this file fixture");
  }),
}));

// Exercise only the legacy path whose filesystem calls this fixture controls.
vi.mock("../src/ant/windows-exclusive-publication.js", async (importOriginal) => ({
  ...(await importOriginal<typeof WindowsPublication>()),
  createWindowsExclusivePublication: () => undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FileIO>();
  const check = (source: unknown, target: unknown, suffix: string): void => {
    if (typeof source !== "string" || typeof target !== "string")
      throw new Error("Only exact fixture paths are allowed");
    const root = safety.root;
    const stage = resolve(source);
    const rootInfo = lstatSync(root);
    const stageInfo = lstatSync(stage);
    if (
      !rootInfo.isDirectory() ||
      rootInfo.isSymbolicLink() ||
      realpathSync(root) !== root ||
      dirname(stage) !== root ||
      !basename(stage).endsWith(suffix) ||
      !stageInfo.isFile() ||
      stageInfo.isSymbolicLink() ||
      realpathSync(stage) !== stage ||
      resolve(target) !== join(root, "target.txt") ||
      existsSync(target)
    )
      throw new Error("Fixture refused publication outside its own fresh root");
  };
  return {
    ...actual,
    link: async (
      source: Parameters<typeof actual.link>[0],
      target: Parameters<typeof actual.link>[1],
    ) => {
      safety.links += 1;
      check(source, target, ".patch-staging");
      await actual.link(source, target);
    },
    rename: async (
      source: Parameters<typeof actual.rename>[0],
      target: Parameters<typeof actual.rename>[1],
    ) => {
      safety.renames += 1;
      check(source, target, ".tmp");
      await actual.rename(source, target);
    },
    unlink: async () => {
      safety.unlinks += 1;
      throw new Error("Fixture forbids filesystem cleanup");
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: safety.denied,
  spawnSync: safety.denied,
  exec: safety.denied,
  execSync: safety.denied,
  execFile: safety.denied,
  execFileSync: safety.denied,
  fork: safety.denied,
}));

beforeEach(() => {
  const base = realpathSync(resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir()));
  if (process.platform === "win32" && parse(base).root.toLowerCase() !== "d:\\")
    throw new Error("File fixtures must be placed on D: on this Windows host");
  const root = realpathSync(mkdtempSync(join(base, "codant-write-link-notice-")));
  const part = relative(base, root);
  if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error("Fixture root is outside its selected base");
  safety.root = root;
  safety.links = 0;
  safety.renames = 0;
  safety.unlinks = 0;
  safety.denied.mockClear();
  vi.stubEnv("CODANT_DATA_DIR", join(root, "data"));
  vi.stubGlobal("fetch", safety.denied);
});

afterEach(() => {
  expect(safety.unlinks).toBe(0);
  expect(safety.denied).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
}); // Fixtures remain on D:; no deletion, model or command execution is performed.

it.for([true, false])(
  "write_file createOnly=%s reports a hard link only when its publication was confirmed",
  async (createOnly) => {
    const root = safety.root;
    const owners = new FileExecutionFixtures();
    const bus = new PheromoneBus(new FakeClock(100));
    const task = bus.submit({ title: "dedicated write-file publication fixture" });
    const lease = bus.claim(task.id, "writer");
    const execution = owners.create(bus, task.id, "writer", lease.generation, () => "auto");
    const readFileState = new ReadFileState();
    const readResources = new ToolReadOwner(),
      scope = {};
    const close = vi.fn(async () => undefined); // No real descriptor is owned by this substitute.
    const cause = new FileVersionCloseFailure(new Error("record fixture failure"), close);
    vi.spyOn(readFileState, "record").mockImplementation(() => {
      throw cause;
    });
    const tools = new WorkerToolExecution({
      modelClient: new Proxy({} as ModelClient, { get: safety.denied }),
      readResources,
      readScope: scope,
      bus,
      id: "writer",
      ...execution,
      workspaceRoot: root,
      readFileState,
      approvalHandler: undefined,
      bashPolicy: async () => {
        throw new Error("Commands forbidden");
      },
      sandbox: () => {
        throw new Error("Sandbox forbidden");
      },
      sessionApproved: new Set(),
      signal: undefined,
      memory: undefined,
      searchFetch: undefined,
      delegate: undefined,
      delegateTaskId: undefined,
      mcp: undefined,
      proxyEnv: undefined,
      authority: new WorkerWriteAuthority(
        bus,
        "writer",
        undefined,
        undefined,
        undefined,
        execution.getExecution,
      ),
      writeContext: {
        workspaceRoot: root,
        readFileState,
        backupDir: join(root, "backup"),
        ...(createOnly ? { createOnly: true as const } : {}),
      },
    });
    try {
      const error: unknown = await tools
        .execute(
          "write_file",
          JSON.stringify({ path: "target.txt", content: "fixture data\n" }),
          task.id,
          lease.generation,
          "auto",
        )
        .then(
          () => {
            throw new Error("Expected the original record failure");
          },
          (failure: unknown) => failure,
        );
      expect(error).toBeInstanceOf(ToolReadFailure);
      if (!(error instanceof ToolReadFailure)) throw new Error("Missing original read owner");
      const failure = error.cause;
      expect(failure).toBeInstanceOf(FilePublicationFailure);
      if (!(failure instanceof FilePublicationFailure)) throw new Error("Missing publication fact");
      expect(failure.cause).toBe(cause);
      expect(failure.confirmClose).toBe(close);
      expect(failure.publication).toBe("published");
      expect(failure.stagingState).toBe("unconfirmed");
      expect(failure.hardLinkPublished).toBe(createOnly);
      expect(error.output).toContain("原暂存名（位置未知）");
      expect(error.output).toContain("record fixture failure");
      const target = join(root, "target.txt");
      expect(readFileSync(target, "utf8")).toBe("fixture data\n");
      if (createOnly) {
        expect(safety.links).toBe(1);
        expect(safety.renames).toBe(0);
        const targetInfo = statSync(target, { bigint: true });
        const stageInfo = statSync(failure.stagingPath, { bigint: true });
        expect([targetInfo.dev, targetInfo.ino, targetInfo.nlink]).toEqual([
          stageInfo.dev,
          stageInfo.ino,
          2n,
        ]);
        expect(error.output).toContain("发布时暂存与目标为硬链接");
        expect(error.output).toContain("数据可能仍保留");
      } else {
        expect(safety.links).toBe(0);
        expect(safety.renames).toBe(1);
        expect(existsSync(failure.stagingPath)).toBe(false);
        expect(error.output).not.toContain("发布时暂存与目标为硬链接");
      }
    } finally {
      await readResources.confirm(scope, close);
      readResources.assertSettled(scope);
      owners.close();
    }
  },
);
