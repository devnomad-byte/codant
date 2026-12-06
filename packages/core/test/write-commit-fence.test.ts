import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import type * as WindowsPublication from "../src/ant/windows-exclusive-publication.js";
import type { ModelClient } from "../src/model/client.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { atomicWrite, FilePublicationUnconfirmed } from "../src/ant/edit-tools.js";
import { ReadFileState } from "../src/ant/scout.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const fileOwners = new FileExecutionFixtures();
// Async payload IO remains fully RAM; only the fresh dedicated root is real.
const io = vi.hoisted(() => ({
  mkdir: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  rename: vi.fn(),
  link: vi.fn(),
  stat: vi.fn(),
  rm: vi.fn(),
  written: new Map<string, Buffer>(),
}));
// Exercise only the legacy path whose filesystem calls this fixture controls.
vi.mock("../src/ant/windows-exclusive-publication.js", async (importOriginal) => ({
  ...(await importOriginal<typeof WindowsPublication>()),
  createWindowsExclusivePublication: () => undefined,
}));

vi.mock("node:fs/promises", async () => {
  const { withFileHandles } = await import("./helpers/versioned-io.js");
  const virtual = withFileHandles(io);
  return {
    ...virtual,
    open: async (path: string, flags: string) => {
      if (flags !== "wx") return virtual.open(path);
      if (io.written.has(path))
        throw Object.assign(new Error("RAM file already exists"), { code: "EEXIST" });
      io.written.set(path, Buffer.alloc(0));
      return {
        writeFile: async (content: string | Uint8Array) => {
          await io.writeFile(path, content);
          io.written.set(path, Buffer.from(content));
        },
        close: () => Promise.resolve(),
      };
    },
    link: async (from: string, to: string): Promise<void> => {
      const content = io.written.get(from);
      if (content === undefined)
        throw Object.assign(new Error("Missing RAM staging source"), { code: "ENOENT" });
      if (io.written.has(to))
        throw Object.assign(new Error("RAM target already exists"), { code: "EEXIST" });
      await io.link(from, to); // This is an independent accepted link receipt, never rename.
      io.written.set(to, Buffer.from(content)); // Keep the original staging source.
    },
  };
});
const gates = new Set<() => void>();
const runs = new Set<Promise<unknown>>();
const readers = new Map<ToolReadOwner, object>();
let blockedCleanup: AggregateError | undefined;
const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Unexpected external or model access in read-owner fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: external.denied,
  spawnSync: external.denied,
  exec: external.denied,
  execSync: external.denied,
  execFile: external.denied,
  execFileSync: external.denied,
  fork: external.denied,
}));
function temporaryFixture(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (gates.size || runs.size || readers.size || fileOwners.size)
    throw new Error("Original read-owner fixture retained");
  vi.stubEnv("CODANT_DATA_DIR", temporaryFixture("codant-read-owner-data-"));
  vi.stubGlobal("fetch", external.denied);
  vi.resetAllMocks();
  io.written.clear();
  io.mkdir.mockResolvedValue(undefined);
  io.writeFile.mockResolvedValue(undefined);
  io.rename.mockResolvedValue(undefined);
  io.link.mockResolvedValue(undefined);
  io.stat.mockResolvedValue({ mtimeMs: 100 });
  io.readFile.mockRejectedValue(Object.assign(new Error("absent"), { code: "ENOENT" }));
  external.denied.mockImplementation((): never => {
    throw new Error("Unexpected external or model access in read-owner fixture");
  });
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const release of gates) release();
  await Promise.allSettled(runs);
  for (const [reader, scope] of readers) {
    try {
      const errors = await reader.drain();
      if (errors.length) throw new AggregateError(errors, "Original read close failed");
      reader.assertSettled(scope);
      expect(reader.hasActiveWork).toBe(false);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0) fileOwners.close();
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original read-owner fixture retained");
    throw blockedCleanup;
  }
  gates.clear();
  runs.clear();
  readers.clear();

  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

function deferred(blocking = false) {
  let finish!: () => void;
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  if (blocking) gates.add(finish);
  return { promise, finish: () => finish() };
}
function fixture(prefix = "codant-write-commit-") {
  const clock = new FakeClock(100);
  const bus = new PheromoneBus(clock);
  const task = bus.submit({ title: "commit fence" });
  const lease = bus.claim(task.id, "worker");
  const controller = new AbortController();
  const original = fileOwners.create(
    bus,
    task.id,
    "worker",
    lease.generation,
    () => "auto",
    controller.signal,
  );
  const readFileState = new ReadFileState();
  const changed = new Map<string, { backupPath?: string }>();
  const workspaceRoot = temporaryFixture(prefix);
  const readResources = new ToolReadOwner(),
    readScope = {};
  readers.set(readResources, readScope);
  const modelClient = new Proxy({} as ModelClient, { get: external.denied });
  const tools = new WorkerToolExecution({
    modelClient,
    readResources,
    readScope,
    bus,
    id: "worker",
    ...original,
    workspaceRoot,
    readFileState,
    signal: controller.signal,
    bashPolicy: async () => {
      throw new Error("Unexpected command");
    },
    sandbox: () => {
      throw new Error("Unexpected sandbox");
    },
    sessionApproved: new Set(),
    approvalHandler: undefined,
    memory: undefined,
    searchFetch: undefined,
    delegate: undefined,
    delegateTaskId: undefined,
    mcp: undefined,
    proxyEnv: undefined,
    authority: new WorkerWriteAuthority(
      bus,
      "worker",
      controller.signal,
      undefined,
      undefined,
      original.getExecution,
    ),
    writeContext: {
      workspaceRoot,
      readFileState,
      changed,
      backupDir: resolve(workspaceRoot, "backups"),
    },
  });
  const executeTool = tools.execute.bind(tools);
  vi.spyOn(tools, "execute").mockImplementation((...args) => {
    const running = executeTool(...args);
    runs.add(running);
    void running.catch(() => undefined);
    return running;
  });
  return { clock, bus, task, controller, changed, tools, workspaceRoot };
}

describe("actual Worker file commit checkpoint", () => {
  it("returns truthful partial patch output through the actual Worker route", async () => {
    const { bus, task, tools } = fixture();
    io.link.mockImplementationOnce(async () => {
      bus.cancel(task.id, "stop after first patch file");
    });
    const patch =
      "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second\n*** End Patch";
    const result = await tools.execute(
      "apply_patch",
      JSON.stringify({ patch }),
      task.id,
      1,
      "auto",
    );
    expect(result).toContain("补丁未完整应用");
    expect(result).toContain("已新增 first.txt");
    expect(result).not.toContain("零写入");
    expect(io.link).toHaveBeenCalledOnce();
  });
  it("escapes retained and unconfirmed staging paths without losing their original identity", async () => {
    const { task, tools, workspaceRoot } = fixture("codant-write-\u202e-");
    io.link
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("fixture publication failed"));
    const outcome: unknown = await tools
      .execute(
        "apply_patch",
        JSON.stringify({
          patch:
            "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: safe.txt\n+safe\n*** End Patch",
        }),
        task.id,
        1,
        "auto",
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(outcome).toBeInstanceOf(FilePublicationUnconfirmed);
    if (!(outcome instanceof FilePublicationUnconfirmed))
      throw new Error("Missing unknown receipt");
    const result = outcome.output;
    expect(result).toContain("\\u202e");
    expect(result).not.toContain("\u202e");
    const receipt = result.split("完整逐操作事实：")[1];
    if (receipt === undefined) throw new Error("Missing original patch receipt");
    const outcomes = JSON.parse(receipt) as Array<{
      stagingPath?: string;
      stagingState?: string;
      targetPublicationUnknown?: boolean;
    }>;
    expect(outcomes[0]?.stagingPath).toContain(workspaceRoot);
    expect(outcomes[0]?.stagingState).toBe("retained");
    expect(outcomes[1]?.stagingPath).toContain(workspaceRoot);
    expect(outcomes[1]?.stagingState).toBe("unconfirmed");
    expect(outcomes[1]?.targetPublicationUnknown).toBe(true);
  });
  it.each(["cancel", "expire"])(
    "does not rename after %s while a temporary write is in flight",
    async (reason) => {
      const { clock, bus, task, tools, changed } = fixture();
      const entered = deferred();
      const released = deferred(true);
      io.writeFile.mockImplementation(async () => {
        entered.finish();
        await released.promise;
      });
      const running = tools.execute(
        "write_file",
        JSON.stringify({ path: "new.txt", content: "safe" }),
        task.id,
        1,
        "auto",
      );
      const outcome = running.catch((error: unknown) => error);
      await Promise.race([
        entered.promise,
        running.then((value) => {
          throw new Error("Original write settled before its RAM IO entered", { cause: value });
        }),
      ]);
      if (reason === "cancel") bus.cancel(task.id, "stop");
      else clock.advance(120);
      released.finish();
      const output = await outcome;
      expect(output).toContain("文件写入未完成");
      expect(output).toContain("暂存 unconfirmed");
      const stagingPath = io.writeFile.mock.calls[0]?.[0];
      expect(typeof stagingPath).toBe("string");
      expect(output).toContain(JSON.stringify(stagingPath));
      expect(io.rename).not.toHaveBeenCalled();
      expect(changed.size).toBe(0);
      expect(io.writeFile).toHaveBeenCalledOnce();
    },
  );

  it("waits for an already issued rename and records its actual successful write", async () => {
    const { bus, task, tools, changed } = fixture();
    const entered = deferred();
    const released = deferred(true);
    let settled = false;
    io.rename.mockImplementation(async () => {
      entered.finish();
      await released.promise;
    });
    const running = tools.execute(
      "write_file",
      JSON.stringify({ path: "new.txt", content: "safe" }),
      task.id,
      1,
      "auto",
    );
    const outcome = running.finally(() => {
      settled = true;
    });
    runs.add(outcome);
    void outcome.catch(() => undefined);
    await Promise.race([
      entered.promise,
      running.then((value) => {
        throw new Error("Original write settled before its RAM rename entered", { cause: value });
      }),
    ]);
    bus.cancel(task.id, "stop");
    await Promise.resolve();
    expect(settled).toBe(false);
    released.finish();
    expect(await outcome).toContain("已写入");
    expect(changed.size).toBe(1);
    expect(io.rename).toHaveBeenCalledOnce();
  });

  it("does not treat an unreadable existing file as a new file and overwrite it", async () => {
    const error = Object.assign(new Error("unreadable"), { code: "EACCES" });
    io.readFile.mockRejectedValue(error);
    await expect(
      atomicWrite(resolve("virtual-write-fixture", "old.txt"), "safe", "virtual-backups"),
    ).rejects.toBe(error);
    expect(io.writeFile).not.toHaveBeenCalled();
    expect(io.rename).not.toHaveBeenCalled();
  });

  it("cannot swallow a lost execution checkpoint during backup preparation", async () => {
    const { bus, task, tools } = fixture();
    io.readFile.mockResolvedValue("old contents");
    io.mkdir.mockImplementation(async (path: string) => {
      if (path.endsWith("backups")) bus.cancel(task.id, "stop during backup");
    });
    const result = tools.execute(
      "write_file",
      JSON.stringify({ path: "old.txt", content: "safe" }),
      task.id,
      1,
      "auto",
    );
    await expect(result).resolves.toContain("文件写入未完成");
    expect(io.writeFile).not.toHaveBeenCalled();
    expect(io.rename).not.toHaveBeenCalled();
  });
});
