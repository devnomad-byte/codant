import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { applyPatch } from "../src/ant/patch-apply.js";
import type * as WindowsPublication from "../src/ant/windows-exclusive-publication.js";
import { ReadFileState } from "../src/ant/scout.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { recordSnapshotRead } from "./helpers/file-observation.js";

// Only the new fixture directory and its initial source are real; action IO stays in RAM.
const io = vi.hoisted(() => ({
  mkdir: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  rename: vi.fn(),
  link: vi.fn(),
  unlink: vi.fn(),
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
    link: async (from: string, to: string) => {
      const content = io.written.get(from);
      if (content === undefined)
        throw Object.assign(new Error("Missing RAM staging source"), { code: "ENOENT" });
      if (io.written.has(to))
        throw Object.assign(new Error("RAM target already exists"), { code: "EEXIST" });
      await io.link(from, to);
      io.written.set(to, Buffer.from(content));
    },
    unlink: async (path: string) => {
      await io.unlink(path);
      io.written.delete(path);
    },
  };
});
beforeEach(() => {
  vi.resetAllMocks();
  io.written.clear();
  for (const mock of [io.mkdir, io.writeFile, io.rename, io.link, io.unlink, io.rm])
    mock.mockResolvedValue(undefined);
  io.stat.mockResolvedValue({ mtimeMs: 100 });
  io.readFile.mockRejectedValue(Object.assign(new Error("absent"), { code: "ENOENT" }));
});
function fixture() {
  const bus = new PheromoneBus(new FakeClock(100));
  const task = bus.submit({ title: "patch checkpoint" });
  bus.claim(task.id, "worker");
  const workspaceRoot = mkdtempSync(join(tmpdir(), "codant-patch-fence-"));
  writeFileSync(join(workspaceRoot, "old.txt"), "old", { flag: "wx" });
  const changed = new Map<string, { backupPath?: string }>();
  const readFileState = new ReadFileState();
  const ctx = {
    workspaceRoot,
    changed,
    readFileState,
    backupDir: resolve(workspaceRoot, "backups"),
    beforeWrite: () => bus.assertExecution(task.id, "worker", 1),
  };
  return { bus, task, ctx };
}
const addTwo =
  "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second\n*** End Patch";
const move = (path: string) =>
  `*** Begin Patch\n*** Update File: old.txt\n*** Move to: ${path}\n@@\n-old\n+new\n*** End Patch`;

describe("patch commit authority and truthful partial results", () => {
  it.each(["old.txt", "./old.txt"])(
    "rejects a move onto the same source %s before any mutation",
    async (path) => {
      const { ctx } = fixture();
      io.readFile.mockResolvedValue("old");
      await recordSnapshotRead(ctx.readFileState, resolve(ctx.workspaceRoot, "old.txt"));
      const result = await applyPatch(move(path), ctx);
      expect(result.ok).toBe(false);
      expect(result.failures[0]?.reason).toMatch(/相同|重复|同实体/);
      expect(io.mkdir).not.toHaveBeenCalled();
      expect(io.writeFile).not.toHaveBeenCalled();
      expect(io.rename).not.toHaveBeenCalled();
      expect(io.unlink).not.toHaveBeenCalled();
      expect(io.rm).not.toHaveBeenCalled();
    },
  );
  it("rejects a Move target outside the workspace before issuing any mutation", async () => {
    const { ctx } = fixture();
    io.readFile.mockResolvedValue("old");
    await recordSnapshotRead(ctx.readFileState, resolve(ctx.workspaceRoot, "old.txt"));
    const result = await applyPatch(move("../outside.txt"), ctx);
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.reason).toContain("工作区");
    expect(io.mkdir).not.toHaveBeenCalled();
    expect(io.writeFile).not.toHaveBeenCalled();
    expect(io.rename).not.toHaveBeenCalled();
    expect(io.unlink).not.toHaveBeenCalled();
    expect(io.rm).not.toHaveBeenCalled();
  });
  it("keeps and reports a completed first file when cancellation blocks the second", async () => {
    const { bus, task, ctx } = fixture();
    io.link.mockImplementationOnce(async () => {
      bus.cancel(task.id, "stop after first commit");
    });
    const result = await applyPatch(addTwo, ctx);
    expect(result.ok).toBe(false);
    expect(result.summary).toHaveLength(1);
    expect(result.summary[0]).toMatch(/^已新增 first\.txt(?:；|$)/u);
    expect(result.outcomes).toMatchObject([
      { status: "completed", targetPublished: true },
      { status: "failed", targetPublished: false },
    ]);
    expect(io.link).toHaveBeenCalledOnce();
    expect(ctx.changed.has(resolve(ctx.workspaceRoot, "first.txt"))).toBe(true);
    expect(ctx.changed.has(resolve(ctx.workspaceRoot, "second.txt"))).toBe(false);
    expect(result.failures[0]?.file).toBe("second.txt");
  });
  it("checks authority before the mocked delete operation", async () => {
    const { bus, task, ctx } = fixture();
    io.stat.mockImplementation(async () => {
      bus.cancel(task.id, "stop in planner");
      return { mtimeMs: 100 };
    });
    const result = await applyPatch(
      "*** Begin Patch\n*** Delete File: old.txt\n*** End Patch",
      ctx,
    );
    expect(result.ok).toBe(false);
    expect(io.unlink).not.toHaveBeenCalled();
    expect(io.rm).not.toHaveBeenCalled();
    expect(ctx.changed.size).toBe(0);
  });
  it("retains the source and reports the written target when a move is interrupted", async () => {
    const { bus, task, ctx } = fixture();
    io.readFile.mockResolvedValue("old");
    await recordSnapshotRead(ctx.readFileState, resolve(ctx.workspaceRoot, "old.txt"));
    io.link.mockImplementation(async () => {
      bus.cancel(task.id, "stop before source removal");
    });
    const result = await applyPatch(move("new.txt"), ctx);
    expect(result.ok).toBe(false);
    expect(result.summary.join("\n")).toContain("new.txt");
    expect(ctx.changed.has(resolve(ctx.workspaceRoot, "new.txt"))).toBe(true);
    // The target is newly created; the source backup belongs to the move receipt.
    expect(ctx.changed.get(resolve(ctx.workspaceRoot, "new.txt"))?.backupPath).toBeUndefined();
    expect(io.unlink).not.toHaveBeenCalled();
    expect(io.rm).not.toHaveBeenCalled();
    expect(result.outcomes[0]?.backupPath).toContain("backups");
  });
});
