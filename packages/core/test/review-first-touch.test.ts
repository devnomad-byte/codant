import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type * as SyncFs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeEditFile, executeWriteFile } from "../src/ant/edit-tools.js";
import { applyPatch } from "../src/ant/patch-apply.js";
import { buildChangeDiff } from "../src/ant/review-diff.js";
import { executeFileAction } from "../src/ant/file-action.js";
import { WorkerWriteAuthority } from "../src/ant/worker-write-authority.js";
import { ReadFileState } from "../src/ant/scout.js";
import { ToolReadOwner } from "../src/ant/tool-read.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { recordSnapshotRead } from "./helpers/file-observation.js";
import { FileExecutionFixtures } from "./helpers/file-execution.js";

const fileOwners = new FileExecutionFixtures();
afterEach(() => fileOwners.close());

// Payload operations run in memory; a dedicated root and placeholder support real path checks.
const io = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  rename: vi.fn(),
  rm: vi.fn(),
  stat: vi.fn(),
  realpathSync: vi.fn(),
  written: new Map<string, Buffer>(),
}));
vi.mock("node:fs/promises", async () => {
  const { withFileHandles } = await import("./helpers/versioned-io.js");
  return withFileHandles(io);
});
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof SyncFs>()),
  realpathSync: io.realpathSync,
}));
const files = new Map<string, string>();
const root = mkdtempSync(join(tmpdir(), "codant-review-first-touch-"));
const source = resolve(root, "a.txt");
const target = resolve(root, "b.txt");
writeFileSync(source, "path-check placeholder", { flag: "wx" });
const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
beforeEach(() => {
  vi.resetAllMocks();
  files.clear();
  io.written.clear();
  io.mkdir.mockResolvedValue(undefined);
  io.realpathSync.mockImplementation((path: string) => path);
  io.readFile.mockImplementation(async (path: string) => {
    if (!files.has(path)) throw missing;
    return files.get(path);
  });
  io.writeFile.mockImplementation(async (path: string, content: string | Uint8Array) => {
    files.set(path, typeof content === "string" ? content : Buffer.from(content).toString("utf8"));
  });
  io.rename.mockImplementation(async (from: string, to: string) => {
    const value = files.get(from);
    if (value === undefined) throw missing;
    files.set(to, value);
    files.delete(from);
  });
  io.rm.mockImplementation(async (path: string) => {
    files.delete(path);
  });
  io.stat.mockImplementation(async (path: string) => {
    if (!files.has(path)) throw missing;
    return { mtimeMs: 100 };
  });
});
async function fixture(content: string | null = "old") {
  const readFileState = new ReadFileState();
  if (content !== null) {
    files.set(source, content);
    await recordSnapshotRead(readFileState, source);
  }
  return {
    workspaceRoot: root,
    backupDir: resolve(root, "backups"),
    readFileState,
    changed: new Map<string, { backupPath?: string }>(),
    beforeWrite: vi.fn(),
  };
}
const patch = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;
const update = (before: string, after: string) =>
  patch(`*** Update File: a.txt\n@@\n-${before}\n+${after}`);
const move = patch("*** Update File: a.txt\n*** Move to: b.txt\n@@\n-old\n+new");

it.each(["write", "edit", "patch"])(
  "keeps the first existing baseline across repeated %s",
  async (kind) => {
    const ctx = await fixture();
    files.set(source, "old");
    const change = async (before: string, after: string) => {
      if (kind === "write") return executeWriteFile({ path: "a.txt", content: after }, ctx);
      if (kind === "edit")
        return executeEditFile({ path: "a.txt", old_string: before, new_string: after }, ctx);
      return applyPatch(update(before, after), ctx);
    };
    await change("old", "middle");
    const first = ctx.changed.get(source);
    await change("middle", "final");
    expect(ctx.changed.get(source)).not.toBe(first);
    expect(ctx.changed.get(source)).toEqual(first);
    expect(files.get(first?.backupPath ?? "")).toBe("old");
    expect(await buildChangeDiff(ctx.changed, root)).toBe("--- a.txt ---\n- old\n+ final");
  },
);

it.each(["write", "add"])(
  "preserves initial absence after %s creates and write overwrites",
  async (kind) => {
    const ctx = await fixture(null);
    if (kind === "write") await executeWriteFile({ path: "a.txt", content: "first" }, ctx);
    else await applyPatch(patch("*** Add File: a.txt\n+first"), ctx);
    const first = ctx.changed.get(source);
    await executeWriteFile({ path: "a.txt", content: "final" }, ctx);
    expect(ctx.changed.get(source)).toEqual({});
    expect(ctx.changed.get(source)).not.toBe(first);
    expect(await buildChangeDiff(ctx.changed, root)).toBe("--- a.txt (created) ---\n+ final");
  },
);

it("backs up a deleted source and preserves its earlier task baseline", async () => {
  const ctx = await fixture();
  files.set(source, "original");
  await executeWriteFile({ path: "a.txt", content: "old" }, ctx);
  const first = ctx.changed.get(source);
  expect((await applyPatch(patch("*** Delete File: a.txt"), ctx)).ok).toBe(true);
  expect(ctx.changed.get(source)).toEqual(first);
  expect(ctx.changed.get(source)).not.toBe(first);
  expect(await buildChangeDiff(ctx.changed, root)).toBe("--- a.txt (deleted) ---\n- original");
});

it("keeps both original sides of a Move", async () => {
  const ctx = await fixture();
  files.set(source, "old");
  files.set(target, "destination");
  expect((await applyPatch(move, ctx)).ok).toBe(true);
  expect(files.get(ctx.changed.get(source)?.backupPath ?? "")).toBe("old");
  expect(files.get(ctx.changed.get(target)?.backupPath ?? "")).toBe("destination");
  const diff = await buildChangeDiff(ctx.changed, root);
  expect(diff).toContain("- old");
  expect(diff).toContain("- destination\n+ new");
});

it.each(["delete", "move"])("does not commit %s when its source backup fails", async (kind) => {
  const ctx = await fixture();
  files.set(source, "old");
  const error = new Error("backup failed");
  io.writeFile.mockRejectedValueOnce(error);
  const result = await applyPatch(kind === "delete" ? patch("*** Delete File: a.txt") : move, ctx);
  expect(result.ok).toBe(false);
  expect(result.failures[0]?.reason).toBe(error.message);
  expect(io.rm).not.toHaveBeenCalled();
  expect(io.rename).not.toHaveBeenCalled();
  expect(ctx.changed.size).toBe(0);
  expect(files.get(source)).toBe("old");
});

it("refuses a source that disappears between planning and Delete backup", async () => {
  const ctx = await fixture();
  files.set(source, "old");
  io.stat.mockImplementationOnce(async () => {
    files.delete(source);
    return { mtimeMs: 100 };
  });
  expect((await applyPatch(patch("*** Delete File: a.txt"), ctx)).ok).toBe(false);
  expect(io.rm).not.toHaveBeenCalled();
  expect(ctx.changed.size).toBe(0);
});

it.each(["delete", "move"])(
  "checks authority again after %s source backup settles",
  async (kind) => {
    const ctx = await fixture();
    files.set(source, "old");
    io.writeFile.mockImplementationOnce(async (path: string, content: string) => {
      files.set(path, content);
      ctx.beforeWrite.mockImplementation(() => {
        throw new Error("authority lost");
      });
    });
    const result = await applyPatch(
      kind === "delete" ? patch("*** Delete File: a.txt") : move,
      ctx,
    );
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.reason).toBe("authority lost");
    expect(io.rm).not.toHaveBeenCalled();
    expect(io.rename).not.toHaveBeenCalled();
    expect(ctx.changed.size).toBe(0);
  },
);

it("retains a committed Move target if source removal fails", async () => {
  const ctx = await fixture();
  files.set(source, "old");
  io.rm.mockRejectedValueOnce(new Error("source removal failed"));
  const result = await applyPatch(move, ctx);
  expect(result.ok).toBe(false);
  expect(result.summary.join("\n")).toContain("b.txt");
  expect(ctx.changed.has(target)).toBe(true);
  expect(ctx.changed.has(source)).toBe(false);
  expect(files.get(source)).toBe("old");
  expect(files.get(target)).toBe("new");
});

it("the actual file action still detects a later committed write when stat fails", async () => {
  const ctx = await fixture();
  files.set(source, "original");
  const bus = new PheromoneBus(new FakeClock());
  const task = bus.submit({ title: "first touch" });
  const lease = bus.claim(task.id, "worker");
  const original = fileOwners.create(bus, task.id, "worker", lease.generation, () => "auto");
  const deps = {
    bus,
    id: "worker",
    ...original,
    signal: undefined,
    writeContext: ctx,
    authority: new WorkerWriteAuthority(
      bus,
      "worker",
      undefined,
      undefined,
      undefined,
      original.getExecution,
    ),
    approvalHandler: undefined,
    grants: new Map<string, string>(),
    readResources: new ToolReadOwner(),
    readScope: {},
  };
  const write = (content: string) =>
    executeFileAction(
      deps,
      "write_file",
      JSON.stringify({ path: "a.txt", content }),
      task.id,
      1,
      "auto",
    );
  await write("first");
  const first = ctx.changed.get(source);
  const settle = vi.spyOn(bus, "settleAction");
  const rename = io.rename.getMockImplementation();
  io.rename.mockImplementationOnce(async (from: string, to: string) => {
    await rename?.(from, to);
    io.stat.mockRejectedValueOnce(new Error("post-write stat failed"));
  });
  expect(await write("second")).toContain("已写入，但后续验证未完成");
  expect(ctx.changed.get(source)).toEqual(first);
  expect(ctx.changed.get(source)).not.toBe(first);
  expect(settle).toHaveBeenCalledWith(
    task.id,
    expect.objectContaining({
      outcome: "failed",
      message: "File committed; post-write verification failed",
    }),
  );
});
