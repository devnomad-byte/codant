import type { ModelClient } from "../src/model/client.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { findEditMatch } from "../src/ant/edit-tools.js";
import { ReadFileState } from "../src/ant/scout.js";
import type { ApprovalHandler } from "../src/ant/worker.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const fileOwners = new FileExecutionFixtures();
const stores: TaskStore[] = [];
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
beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (stores.length || runs.size || readers.size || fileOwners.size)
    throw new Error("Original read-owner fixture retained");
  vi.stubEnv("CODANT_DATA_DIR", mkdtempSync(join(tmpdir(), "codant-read-owner-data-")));
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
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
  if (failures.length === 0)
    for (const store of stores) {
      try {
        store.close();
        expect(store.isOpen).toBe(false);
      } catch (error) {
        failures.push(error);
      }
    }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original read-owner fixture retained");
    throw blockedCleanup;
  }
  stores.length = 0;
  runs.clear();
  readers.clear();

  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}); // Dedicated fixture files and original action facts are retained.

function fixture(source: string | Buffer) {
  const root = mkdtempSync(join(tmpdir(), "codant-edit-span-"));
  const file = join(root, "source.txt"),
    backupDir = join(root, "backup");
  writeFileSync(file, source);
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "safe edit span fixture" });
  const lease = bus.claim(task.id, "writer");
  const original = fileOwners.create(bus, task.id, "writer", lease.generation, () => "confirm");
  const readFileState = new ReadFileState();
  const changed = new Map<string, { backupPath?: string }>();
  let approvals = 0;
  const approvalHandler: ApprovalHandler = async (request) => {
    const execution = request.execution;
    if (execution === undefined) throw new Error("Missing actual file approval identity");
    const { taskId, actionId, agentId, generation, fingerprint } = execution;
    const identity = {
      approvalId: request.approvalId,
      ownerId: "fixture",
      actionId,
      agentId,
      generation,
      fingerprint,
    };
    bus.requestApproval(taskId, identity);
    bus.decideApproval(taskId, { ...identity, decision: "approved" });
    approvals += 1;
    return "approved";
  };
  const readResources = new ToolReadOwner(),
    readScope = {};
  readers.set(readResources, readScope);
  const modelClient = new Proxy({} as ModelClient, { get: external.denied });
  const tools = new WorkerToolExecution({
    modelClient,
    readResources,
    readScope,
    bus,
    id: "writer",
    ...original,
    workspaceRoot: root,
    readFileState,
    approvalHandler,
    bashPolicy: async () => {
      throw new Error("Commands are forbidden in this fixture");
    },
    sandbox: () => {
      throw new Error("Sandbox calls are forbidden in this fixture");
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
      original.getExecution,
    ),
    writeContext: { workspaceRoot: root, readFileState, backupDir, changed },
  });
  const executeTool = tools.execute.bind(tools);
  vi.spyOn(tools, "execute").mockImplementation((...args) => {
    const running = executeTool(...args);
    runs.add(running);
    void running.catch(() => undefined); // Retain the same original Promise through cleanup.
    return running;
  });
  const execute = (name: string, args: object) =>
    tools.execute(name, JSON.stringify(args), task.id, lease.generation, "confirm");
  const execution = () => {
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("Missing persisted fixture task");
    return row.value.execution;
  };
  return { file, backupDir, execute, execution, changed, approvals: () => approvals };
}

const edits = [
  {
    name: "exact Unicode with BOM, literal replacement character and CRLF outside",
    strategy: "exact",
    source: "\uFEFF中文\uD83D\uDE00\uFFFD\r\nalpha\r\nTAIL\r\n",
    search: "alpha",
    expected: "\uFEFF中文\uD83D\uDE00\uFFFD\r\nCHANGED\r\nTAIL\r\n",
  },
  {
    name: "equal-length quote normalization",
    strategy: "quote_normalized",
    source: "PRE\n\u201Calpha\u201D\nTAIL",
    search: '"alpha"',
    expected: "PRE\nCHANGED\nTAIL",
  },
  {
    name: "line prefixes in search",
    strategy: "line_number_stripped",
    source: "PRE\nalpha\nbeta\nTAIL",
    search: "10: alpha\n11: beta",
    expected: "PRE\nCHANGED\nTAIL",
  },
  {
    name: "line prefixes in source and before the match",
    strategy: "line_number_stripped",
    source: "100:\tbefore\n200:\talpha\n300:\tbeta\nTAIL",
    search: "alpha\nbeta",
    expected: "100:\tbefore\n200:\tCHANGED\nTAIL",
  },
  {
    name: "line prefixes on both sides",
    strategy: "line_number_stripped",
    source: "100:\tbefore\n200:\talpha\n300:\tbeta\nTAIL",
    search: "1: alpha\n2: beta",
    expected: "100:\tbefore\n200:\tCHANGED\nTAIL",
  },
  {
    name: "escaped newline in search",
    strategy: "escape_normalized",
    source: "PRE\nalpha\nbeta\nTAIL",
    search: "alpha\\nbeta",
    expected: "PRE\nCHANGED\nTAIL",
  },
  {
    name: "escaped source and pre-match offset",
    strategy: "escape_normalized",
    source: "before\\tpadding\nalpha\\nbeta\nTAIL",
    search: "alpha\nbeta",
    expected: "before\\tpadding\nCHANGED\nTAIL",
  },
  {
    name: "escaped characters on both sides",
    strategy: "escape_normalized",
    source: "before\\tpadding\nalpha\\nbeta\tend\nTAIL",
    search: "alpha\nbeta\\tend",
    expected: "before\\tpadding\nCHANGED\nTAIL",
  },
  {
    name: "trimmed CRLF source with blank line and outer whitespace",
    strategy: "line_trimmed",
    source: "PRE\r\n  中文\uD83D\uDE00  \r\n  \r\n\tbeta \t\r\nTAIL\r\n",
    search: "中文\uD83D\uDE00\n\nbeta",
    expected: "PRE\r\n  CHANGED \t\r\nTAIL\r\n",
  },
  {
    name: "trimmed search does not consume the suffix",
    strategy: "line_trimmed",
    source: "PRE\nalpha\nbeta\nTAIL",
    search: "  alpha \n\tbeta ",
    expected: "PRE\nCHANGED\nTAIL",
  },
  {
    name: "replace_all selects left-to-right non-overlapping occurrences",
    strategy: "exact",
    source: "PRE\naaaaa\nTAIL",
    search: "aa",
    expected: "PRE\nCHANGEDCHANGEDa\nTAIL",
    replaceAll: true,
  },
];

it.each(edits)(
  "preserves full source and backup through actual file actions: $name",
  async (edit) => {
    const f = fixture(edit.source);
    expect(await f.execute("read_file", { path: "source.txt" })).toContain("1\t");
    const output = await f.execute("edit_file", {
      path: "source.txt",
      old_string: edit.search,
      new_string: "CHANGED",
      replace_all: edit.replaceAll === true,
    });
    expect(output).toContain("已编辑");
    expect(output).toContain(`${edit.strategy} 匹配`);
    expect(readFileSync(f.file)).toEqual(Buffer.from(edit.expected));
    const backup = f.changed.get(f.file)?.backupPath;
    expect(backup).toBeDefined();
    if (backup === undefined) throw new Error("Missing actual original backup");
    expect(readFileSync(backup)).toEqual(Buffer.from(edit.source));
    expect(f.approvals()).toBe(1);
    expect(f.execution()?.receipt?.outcome).toBe("succeeded");
    expect(f.execution()?.activeAction).toBeUndefined();
  },
);

it("allows requested readback after actual edit and write receipts", async () => {
  const f = fixture("owner: Ming\n");
  expect(await f.execute("read_file", { path: "source.txt" })).toContain("owner: Ming");

  const edited = await f.execute("edit_file", {
    path: "source.txt",
    old_string: "Ming",
    new_string: "Li",
  });
  expect(edited).toContain("已编辑");
  expect(edited).toContain("文件状态已更新");
  expect(edited).not.toMatch(/(?:无需|不要)(?:重读|读取)/);
  expect(await f.execute("read_file", { path: "source.txt" })).toContain("owner: Li");
  expect(readFileSync(f.file, "utf8")).toBe("owner: Li\n");
  const backup = f.changed.get(f.file)?.backupPath;
  if (backup === undefined) throw new Error("Missing actual original backup");
  expect(readFileSync(backup, "utf8")).toBe("owner: Ming\n");

  const written = await f.execute("write_file", { path: "new.txt", content: "ready\n" });
  expect(written).toContain("已写入");
  expect(written).toContain("文件状态已更新");
  expect(written).not.toMatch(/(?:无需|不要)(?:重读|读取)/);
  expect(await f.execute("read_file", { path: "new.txt" })).toContain("ready");
  expect(readFileSync(join(dirname(f.file), "new.txt"), "utf8")).toBe("ready\n");
  expect(f.approvals()).toBe(2);
});

it("refuses a lossy UTF-8 edit before staging or backup", async () => {
  const source = Buffer.concat([
    Buffer.from("caf", "ascii"),
    Buffer.from([0xe9]),
    Buffer.from("\r\nalpha\r\n"),
  ]);
  const f = fixture(source);
  expect(await f.execute("read_file", { path: "source.txt" })).toContain("alpha");
  const output = await f.execute("edit_file", {
    path: "source.txt",
    old_string: "alpha",
    new_string: "CHANGED",
  });
  expect(readFileSync(f.file)).toEqual(source);
  expect(output).toContain("不是有效 UTF-8");
  expect(readdirSync(dirname(f.file)).some((name) => name.endsWith(".tmp"))).toBe(false);
  expect(existsSync(f.backupDir)).toBe(false);
  expect(f.changed.size).toBe(0);
  expect(f.approvals()).toBe(1);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(f.execution()?.activeAction).toBeUndefined();
});

const refusals = [
  {
    name: "ambiguous normalized matches report raw line numbers",
    source: "100:\tbefore\n2:\talpha\n3:\tother\n4:\talpha\n",
    search: "8: alpha",
    message: "出现行：2, 4",
  },
  {
    name: "single replacement treats overlapping candidates as ambiguous",
    source: "aaa",
    search: "aa",
    message: "出现 2 次",
  },
  {
    name: "replace_all never falls back to normalized matching",
    source: "PRE\nalpha\nTAIL",
    search: "10: alpha",
    message: "未找到",
    replaceAll: true,
  },
  {
    name: "a partial surrogate cannot split a source code point",
    source: "PRE\n\uD83D\uDE00\nTAIL",
    search: "\uDE00",
    message: "未找到",
  },
];

it.each(refusals)("refuses without a file mutation: $name", async (edit) => {
  const f = fixture(edit.source);
  await f.execute("read_file", { path: "source.txt" });
  expect(
    await f.execute("edit_file", {
      path: "source.txt",
      old_string: edit.search,
      new_string: "CHANGED",
      replace_all: edit.replaceAll === true,
    }),
  ).toContain(edit.message);
  expect(readFileSync(f.file)).toEqual(Buffer.from(edit.source));
  expect(f.changed.size).toBe(0);
  expect(existsSync(f.backupDir)).toBe(false);
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(f.execution()?.activeAction).toBeUndefined();
});

it.each(["", "1:", " \t"])("rejects an empty effective pattern %j", (pattern) => {
  expect(findEditMatch("plain text", pattern, false)).toEqual({ error: "not_found" });
});
