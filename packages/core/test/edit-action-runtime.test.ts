import type { ModelClient } from "../src/model/client.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { TaskStore } from "../src/bus/task-store.js";
import { ReadFileState, ScoutAnt } from "../src/ant/scout.js";
import { WorkerToolExecution } from "../src/ant/worker-tool-execution.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import type { WorkerExecutionScope } from "../src/ant/worker-execution-root.js";
import type { ApprovalHandler } from "../src/ant/worker.js";
import { executeEditFile, findEditMatch } from "../src/ant/edit-tools.js";
import { encodeExactToolPath, normalizeToolPathArguments } from "../src/ant/tool-path-encoding.js";
import { scoutToolSpecs } from "../src/ant/tools.js";
import { workerToolSpecs } from "../src/ant/worker-tool-specs.js";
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

function fixture(backup?: { path: string; authorized: boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codant-edit-action-")));
  const executionScope: WorkerExecutionScope | undefined = backup?.authorized
    ? {
        execution: {
          executionRoot: root,
          backupRoot: backup.path,
          assertCurrent: () => undefined,
        } as WorkerExecutionScope["execution"],
        preflight: external.denied,
        assert: external.denied,
        invalidate: () => undefined,
      }
    : undefined;
  const store = new TaskStore(join(root, "tasks.sqlite"));
  stores.push(store);
  const bus = new PheromoneBus(new FakeClock(100), { store });
  const task = bus.submit({ title: "safe edit fixture" });
  const lease = bus.claim(task.id, "writer");
  let currentMode: "auto" | "confirm" = "auto";
  const original = fileOwners.create(bus, task.id, "writer", lease.generation, () => currentMode);
  const readFileState = new ReadFileState();
  let prompts = 0;
  const approve: ApprovalHandler = async (request) => {
    const execution = request.execution;
    if (execution !== undefined) {
      const { taskId, actionId, agentId, generation, fingerprint, grantId } = execution;
      const identity = {
        approvalId: request.approvalId,
        ownerId: "owner",
        actionId,
        agentId,
        generation,
        fingerprint,
      };
      if (grantId) bus.recordSessionGrant(taskId, { ...identity, grantId });
      else {
        prompts += 1;
        bus.requestApproval(taskId, identity);
        bus.decideApproval(taskId, { ...identity, decision: "approved_for_session" });
      }
    } else prompts += 1;
    return "approved_for_session";
  };
  const approvalHandler = vi.fn(approve);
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
      throw new Error("No commands");
    },
    sandbox: () => {
      throw new Error("No sandbox calls");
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
      undefined,
      executionScope,
    ),
    writeContext: {
      workspaceRoot: root,
      readFileState,
      backupDir: backup?.path ?? join(root, "backup"),
    },
  });
  const executeTool = tools.execute.bind(tools);
  vi.spyOn(tools, "execute").mockImplementation((...args) => {
    const running = executeTool(...args);
    runs.add(running);
    void running.catch(() => undefined); // Retain the same original Promise through cleanup.
    return running;
  });
  const execute = (name: string, args: object, mode: "auto" | "confirm" = "auto") => {
    currentMode = mode;
    return tools.execute(name, JSON.stringify(args), task.id, lease.generation, mode);
  };
  const execution = () => {
    const row = store.getProjection("task", task.id);
    if (row?.kind !== "task") throw new Error("Missing fixture task");
    return row.value.execution;
  };
  return {
    root,
    bus,
    task,
    execute,
    execution,
    approvalHandler,
    readFileState,
    prompts: () => prompts,
  };
}

it("WIKI121 discovery sends exact directory candidates through Worker and Scout", async () => {
  const f = fixture();
  const directory = "cafe\u0301";
  const path = join(directory, "note.txt");
  mkdirSync(join(f.root, directory));
  writeFileSync(join(f.root, path), "original NFD directory");
  const parameters = (output: string) => {
    const marker = "精确路径参数：";
    const line = output.split("\n").find((item) => item.includes(marker));
    if (line === undefined) throw new Error("Missing directory candidate");
    return JSON.parse(line.slice(line.indexOf(marker) + marker.length)) as {
      path: string;
      path_encoding: string;
    };
  };
  const folder = parameters(await f.execute("list_dir", {}));
  const child = parameters(await f.execute("list_dir", folder));
  expect(await f.execute("read_file", child)).toContain("original NFD directory");
  expect(f.readFileState.getEntry(join(f.root, path))).toBeDefined();
  expect(f.readFileState.getEntry(join(f.root, child.path))).toBeUndefined();
  expect(f.prompts()).toBe(0);

  const scoutOwner = new ToolReadOwner();
  const scout = new ScoutAnt({
    id: "writer",
    bus: f.bus,
    workspaceRoot: f.root,
    readResources: scoutOwner,
    modelClient: new Proxy({} as ModelClient, { get: external.denied }),
  });
  readers.set(scoutOwner, scout);
  const listed = await scout.applyTool(f.task.id, 1, {
    callId: "directory",
    name: "list_dir",
    arguments: JSON.stringify(folder),
  });
  const discovered = parameters(listed);
  expect(
    await scout.applyTool(f.task.id, 1, {
      callId: "read",
      name: "read_file",
      arguments: JSON.stringify(discovered),
    }),
  ).toContain("original NFD directory");
  expect(scout.readFileState.getEntry(join(f.root, path))).toBeDefined();
  for (const specs of [scoutToolSpecs(), workerToolSpecs()]) {
    const spec = specs.find((tool) => tool.name === "list_dir");
    expect(spec?.parameters.properties?.["path_encoding"]).toMatchObject({ enum: ["json-base64"] });
    expect(spec?.parameters.properties?.["offset"]).toMatchObject({ type: "number" });
  }
});

it("Encoded path: recovers the exact file through Worker and Scout without changing approval identity", async () => {
  const f = fixture();
  const path = join("目录 空格", "中文 #cafe\u0301 🐜.txt");
  mkdirSync(join(f.root, "目录 空格"));
  writeFileSync(join(f.root, path), "keep\nold\n");
  await f.execute("read_file", { path });
  const rejected = await f.execute(
    "edit_file",
    {
      path: path.normalize("NFC"),
      old_string: "old",
      new_string: "new",
    },
    "confirm",
  );
  expect(rejected).toContain("编辑前必须先");
  expect(rejected).toContain("请优先复制同一候选的完整编码参数");
  expect(f.approvalHandler.mock.calls.at(-1)?.[0].preview).toContain("\\u00e9");
  const marker = "候选1编码参数：";
  const line = rejected.split("\n").find((item) => item.startsWith(marker));
  if (line === undefined) throw new Error("Missing exact encoded candidate");
  const encoded = JSON.parse(line.slice(marker.length)) as { path: string; path_encoding: string };
  expect(encoded).toEqual({ path: encodeExactToolPath(path), path_encoding: "json-base64" });
  expect(await f.execute("read_file", encoded)).toContain("old");
  expect(f.readFileState.getEntry(join(f.root, path))).toBeDefined();
  expect(f.readFileState.getEntry(join(f.root, encoded.path))).toBeUndefined();
  const scoutOwner = new ToolReadOwner();
  const scout = new ScoutAnt({
    id: "writer",
    bus: f.bus,
    workspaceRoot: f.root,
    readResources: scoutOwner,
    modelClient: new Proxy({} as ModelClient, { get: external.denied }),
  });
  readers.set(scoutOwner, scout);
  expect(
    await scout.applyTool(f.task.id, 1, {
      callId: "encoded-read",
      name: "read_file",
      arguments: JSON.stringify(encoded),
    }),
  ).toContain("old");
  expect(scout.readFileState.getEntry(join(f.root, path))).toBeDefined();
  const absolutePath = join(f.root, "absolute.txt");
  writeFileSync(absolutePath, "absolute fixture");
  expect(
    await scout.applyTool(f.task.id, 1, {
      callId: "encoded-absolute-read",
      name: "read_file",
      arguments: JSON.stringify({
        path: encodeExactToolPath(absolutePath),
        path_encoding: "json-base64",
      }),
    }),
  ).toContain("absolute fixture");
  expect(scout.readFileState.getEntry(absolutePath)).toBeDefined();
  expect(
    await f.execute("edit_file", { ...encoded, old_string: "old", new_string: "new" }, "confirm"),
  ).toContain("已编辑");
  expect(f.approvalHandler.mock.calls.at(-1)?.[0].path).toBe(path);
  expect(f.approvalHandler.mock.calls.at(-1)?.[0].preview).toContain("\\u0301");
  expect(f.execution()?.receipt?.outcome).toBe("succeeded");
  expect(readFileSync(join(f.root, path), "utf8")).toBe("keep\nnew\n");
  expect(existsSync(join(f.root, path.normalize("NFC")))).toBe(false);
  for (const spec of [...scoutToolSpecs(), ...workerToolSpecs()].filter(
    (tool) => tool.name === "read_file" || tool.name === "edit_file",
  )) {
    expect(spec.parameters.required).toContain("path");
    expect(spec.parameters.properties?.["path_encoding"]).toMatchObject({ enum: ["json-base64"] });
  }
});

it("Encoded path: rejects malformed and outside paths and preserves version checks", async () => {
  const f = fixture();
  const path = "cafe\u0301.txt";
  writeFileSync(join(f.root, path), "old");
  const encoded = { path: encodeExactToolPath(path), path_encoding: "json-base64" };
  await f.execute("read_file", encoded);
  writeFileSync(join(f.root, path), "changed externally");
  const edit = { ...encoded, old_string: "old", new_string: "new" };
  expect(await f.execute("edit_file", edit, "confirm")).toContain("自上次读取后已被修改");
  const direct = await executeEditFile(edit, {
    workspaceRoot: f.root,
    readFileState: f.readFileState,
    backupDir: join(f.root, "backup"),
  });
  expect(direct.isError).toBe(true);
  expect(direct.output).toContain("自上次读取后已被修改");
  expect(readFileSync(join(f.root, path), "utf8")).toBe("changed externally");
  const malformed = [
    { path: "%%%", path_encoding: "json-base64" },
    { path: "codant-path-v1:e30=", path_encoding: "json-base64" },
    { path: "codant-path-v1://8=", path_encoding: "json-base64" },
    { path: "A".repeat(32772), path_encoding: "json-base64" },
    { path: encodeExactToolPath("\0"), path_encoding: "json-base64" },
    { path: encodeExactToolPath("\ud800"), path_encoding: "json-base64" },
    { path: encoded.path, path_encoding: "unknown" },
  ];
  for (const value of malformed) {
    const result = normalizeToolPathArguments("read_file", JSON.stringify(value));
    expect(result.ok).toBe(false);
    expect(await f.execute("read_file", value)).toContain("路径编码无效");
  }
  const ordinary = JSON.stringify({ path: "plain.txt" });
  expect(normalizeToolPathArguments("read_file", ordinary)).toEqual({ ok: true, args: ordinary });
  const incorrectFlag = await f.execute("read_file", { path, path_encoding: "json-base64" });
  expect(incorrectFlag).toContain("只有确认 path 是普通文件名时才删除 path_encoding");
  expect(incorrectFlag).toContain("复制带 codant-path-v1: 的完整候选参数");
  const misleading = await f.execute("read_file", {
    path: encodeExactToolPath("missing\u202e.txt"),
    path_encoding: "json-base64",
  });
  expect(misleading).toContain("\\u202e");
  expect(misleading).not.toContain("\u202e");
  const outside = { path: encodeExactToolPath("../outside.txt"), path_encoding: "json-base64" };
  expect(await f.execute("read_file", outside)).toContain("错误");
  const approvals = f.approvalHandler.mock.calls.length;
  expect(
    await f.execute("edit_file", { ...outside, old_string: "a", new_string: "b" }, "confirm"),
  ).toContain("错误");
  expect(f.approvalHandler.mock.calls).toHaveLength(approvals);
});

it("Unicode recovery: preserves exact NFD identity through rejection, JSON hint and real editing", async () => {
  const f = fixture();
  const path = join("目录 空格", "中文 #cafe\u0301 🐜.txt");
  mkdirSync(join(f.root, "目录 空格"));
  writeFileSync(join(f.root, path), "keep\nold\n");
  await f.execute("read_file", { path });
  const rejected = await f.execute("edit_file", {
    path: path.normalize("NFC"),
    old_string: "old",
    new_string: "new",
  });
  expect(rejected).toContain("编辑前必须先");
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(f.readFileState.getEntry(join(f.root, path.normalize("NFC")))).toBeUndefined();
  expect(readFileSync(join(f.root, path), "utf8")).toBe("keep\nold\n");
  const quoted = rejected.split("\n").find((line) => line.startsWith('"'));
  expect(quoted).toBeDefined();
  if (quoted === undefined) throw new Error("Missing exact path hint");
  expect(quoted).toMatch(/^[\x20-\x7e]+$/);
  const exactPath: string = JSON.parse(quoted);
  expect(exactPath).toBe(path);
  const marker = "候选1原样路径（可直接作为read_file的path）：";
  const readable = rejected.split("\n").find((line) => line.startsWith(marker));
  expect(readable).toBeDefined();
  if (readable === undefined) throw new Error("Missing directly usable path hint");
  const readablePath = readable.slice(marker.length);
  expect(readablePath).toBe(path.split(sep).join("/"));
  expect(join(f.root, readablePath)).toBe(join(f.root, exactPath));
  await f.execute("read_file", { path: readablePath });
  expect(
    await f.execute("edit_file", { path: readablePath, old_string: "old", new_string: "new" }),
  ).toContain("已编辑");
  expect(f.execution()?.receipt?.outcome).toBe("succeeded");
  expect(readFileSync(join(f.root, path), "utf8")).toBe("keep\nnew\n");
});

it("Unicode recovery: escapes unsafe request paths and never presents misleading raw candidates", async () => {
  const f = fixture();
  writeFileSync(join(f.root, "observed.txt"), "old");
  await f.execute("read_file", { path: "observed.txt" });
  const observed = f.readFileState.getEntry(join(f.root, "observed.txt"));
  if (observed === undefined) throw new Error("Missing observed fixture version");
  for (const suffix of [
    "\u202e",
    "\u2066",
    "\u2028",
    "\u2029",
    "\u034f",
    "\ufe0f",
    "\n",
    "\ud800",
    "\u00a0",
    '"',
  ]) {
    const candidate = `cafe\u0301${suffix}.txt`;
    const requested = candidate.normalize("NFC");
    // In-memory name only: no unsafe path is read or written on disk.
    f.readFileState.record(join(f.root, candidate), observed.mtimeMs, observed.version);
    const result = await executeEditFile(
      { path: requested, old_string: "old", new_string: "new" },
      { workspaceRoot: f.root, readFileState: f.readFileState, backupDir: join(f.root, "backup") },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("JSON转义：");
    expect(result.output).not.toContain("原样路径（可直接作为read_file的path）");
    const quoted = result.output.split("\n").find((line) => line.startsWith('"'));
    expect(quoted).toBeDefined();
    if (quoted === undefined) throw new Error("Missing safely escaped candidate");
    expect(JSON.parse(quoted)).toBe(candidate);
    if (suffix === "\n") expect(result.output.split("\n")[0]).toContain("\\n");
    else if (suffix !== '"') expect(result.output).not.toContain(suffix);
  }
  const longRequest = `${"a".repeat(300)}\u202e`;
  const truncated = await executeEditFile(
    { path: longRequest, old_string: "old", new_string: "new" },
    { workspaceRoot: f.root, readFileState: f.readFileState, backupDir: join(f.root, "backup") },
  );
  expect(truncated.output).toContain("JSON转义（已截断，不可用作路径）");
  expect(truncated.output.length).toBeLessThan(600);
  expect(truncated.output).not.toContain("\u202e");
});

it("Unicode recovery: bounds candidates without selecting an equivalent path", async () => {
  const f = fixture();
  const names = ["s\u0323\u0307", "\u1e63\u0307", "\u1e61\u0323", "s\u0307\u0323"];
  for (const name of names) {
    writeFileSync(join(f.root, `${name}.txt`), "old");
    await f.execute("read_file", { path: `${name}.txt` });
  }
  const rejected = await f.execute("edit_file", {
    path: "\u1e69.txt",
    old_string: "old",
    new_string: "new",
  });
  const candidates = rejected.split("\n").filter((line) => line.startsWith('"'));
  expect(candidates).toHaveLength(3);
  for (const candidate of candidates) {
    expect(candidate.length).toBeLessThanOrEqual(256);
    expect(JSON.parse(candidate)).not.toBe("\u1e69.txt");
  }
  for (const name of names) expect(readFileSync(join(f.root, `${name}.txt`), "utf8")).toBe("old");
  const longPath = `${"s\u0323\u0307".repeat(30)}.txt`;
  writeFileSync(join(f.root, longPath), "old");
  await f.execute("read_file", { path: longPath });
  const normalized = longPath.normalize("NFC");
  expect(
    await f.execute("edit_file", { path: normalized, old_string: "old", new_string: "new" }),
  ).toBe(`错误：编辑前必须先 read_file 该文件（${join(f.root, normalized)}）。请先读取再编辑。`);
});

it("Unicode recovery: excludes canonically equivalent paths outside the exact workspace", async () => {
  const f = fixture();
  writeFileSync(join(f.root, "observed.txt"), "old");
  await f.execute("read_file", { path: "observed.txt" });
  const observed = f.readFileState.getEntry(join(f.root, "observed.txt"));
  if (observed === undefined) throw new Error("Missing observed fixture version");
  const workspaceRoot = join(f.root, "cafe\u0301");
  // In-memory candidate rendering fixture only; no outside file is read or authorized.
  f.readFileState.record(join(f.root, "café", "target.txt"), observed.mtimeMs, observed.version);
  const result = await executeEditFile(
    { path: "target.txt", old_string: "old", new_string: "new" },
    {
      workspaceRoot,
      readFileState: f.readFileState,
      backupDir: join(f.root, "backup"),
    },
  );
  expect(result.isError).toBe(true);
  expect(result.output).toBe("错误：编辑前必须先 read_file 该文件（target.txt）。请先读取再编辑。");
});

it("routes real exact editing through a distinct persisted action with normalized effective parameters", async () => {
  const f = fixture();
  await f.execute("write_file", { path: "result.txt", content: "alpha alpha" });
  const written = f.execution()?.receipt;
  expect(
    await f.execute("edit_file", {
      path: "result.txt",
      old_string: "alpha",
      new_string: "beta",
      replace_all: true,
    }),
  ).toContain("已编辑");
  const edited = f.execution()?.receipt;
  expect(edited?.outcome).toBe("succeeded");
  expect(edited?.actionId).not.toBe(written?.actionId);
  expect(edited?.fingerprint).not.toBe(written?.fingerprint);
  expect(readFileSync(join(f.root, "result.txt"), "utf8")).toBe("beta beta");
  expect(f.execution()?.activeAction).toBeUndefined();
});

it("records an edit refusal as failed without changing an unread file", async () => {
  const f = fixture();
  writeFileSync(join(f.root, "unread.txt"), "keep this fixture");
  expect(
    await f.execute("edit_file", { path: "unread.txt", old_string: "keep", new_string: "change" }),
  ).toContain("编辑前必须先");
  expect(f.execution()?.receipt?.outcome).toBe("failed");
  expect(readFileSync(join(f.root, "unread.txt"), "utf8")).toBe("keep this fixture");
});

it("limits out-of-worktree edit backups to the original Hunt capability", async () => {
  const owned = realpathSync(mkdtempSync(join(tmpdir(), "codant-owned-edit-backups-")));
  const foreign = realpathSync(mkdtempSync(join(tmpdir(), "codant-foreign-edit-backups-")));
  const input = { path: "result.txt", old_string: "base", new_string: "candidate" };

  const rejected = fixture({ path: foreign, authorized: false });
  const rejectedFile = join(rejected.root, input.path);
  writeFileSync(rejectedFile, "base", { flag: "wx" });
  await rejected.execute("read_file", { path: input.path });
  expect(await rejected.execute("edit_file", input)).toContain("备份路径越出工作区");
  expect(readFileSync(rejectedFile, "utf8")).toBe("base");
  expect(readdirSync(foreign)).toEqual([]);

  const admitted = fixture({ path: owned, authorized: true });
  const admittedFile = join(admitted.root, input.path);
  writeFileSync(admittedFile, "base", { flag: "wx" });
  await admitted.execute("read_file", { path: input.path });
  expect(await admitted.execute("edit_file", input)).toContain("已编辑");
  expect(readFileSync(admittedFile, "utf8")).toBe("candidate");
  expect(existsSync(join(admitted.root, ".codant-backup"))).toBe(false);
  const backups = readdirSync(owned);
  expect(backups.map((name) => readFileSync(join(owned, name), "utf8"))).toEqual(["base"]);
});

it("keeps write and edit grants separate while recording each repeated edit", async () => {
  const f = fixture();
  await f.execute("write_file", { path: "result.txt", content: "first" }, "confirm");
  await f.execute(
    "edit_file",
    { path: "result.txt", old_string: "first", new_string: "second" },
    "confirm",
  );
  const firstEdit = f.execution()?.receipt;
  await f.execute(
    "edit_file",
    { path: "result.txt", old_string: "second", new_string: "third" },
    "confirm",
  );
  expect(f.prompts()).toBe(2);
  expect(f.approvalHandler).toHaveBeenCalledTimes(3);
  expect(f.execution()?.receipt?.actionId).not.toBe(firstEdit?.actionId);
  expect(f.execution()?.receipt?.fingerprint).not.toBe(firstEdit?.fingerprint);
  expect(readFileSync(join(f.root, "result.txt"), "utf8")).toBe("third");
});

it.each([1, ""])(
  "rejects malformed or empty edit fields %j before creating an action or requesting approval",
  async (oldString) => {
    const f = fixture();
    expect(
      await f.execute(
        "edit_file",
        { path: "result.txt", old_string: oldString, new_string: "next" },
        "confirm",
      ),
    ).toContain("参数");
    expect(f.execution()).toBeUndefined();
    expect(f.approvalHandler).not.toHaveBeenCalled();
  },
);

it.each(["", "1:"])("terminates when effective search pattern %j becomes empty", (pattern) => {
  expect(findEditMatch("plain text", pattern, false)).toEqual({ error: "not_found" });
});
