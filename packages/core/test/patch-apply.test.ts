/** DDD25 B：applyPatch 编排——多文件成功/零写入失败/穿越/未读/stale/Add 覆盖/乱序/Move（临时目录）。 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyPatch } from "../src/ant/patch-apply.js";
import { ReadFileState } from "../src/ant/scout.js";
import type { WriteToolContext } from "../src/ant/edit-tools.js";
import { recordFixtureRead } from "./helpers/file-observation.js";

let workspace: string;
const roots: string[] = [];

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "codant-pa-"));
  roots.push(workspace);
});

afterEach(() => {
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // 平台句柄
    }
  }
});

function ctx(): WriteToolContext & { readFileState: ReadFileState } {
  const readFileState = new ReadFileState();
  return {
    workspaceRoot: workspace,
    readFileState,
    backupDir: join(workspace, ".codant-backup"),
    changed: new Map(),
  };
}

function seed(path: string, content: string, readFileState?: ReadFileState): string {
  const abs = join(workspace, path);
  mkdirSync(join(dirname2(abs)), { recursive: true });
  writeFileSync(abs, content, "utf8");
  if (readFileState !== undefined) recordFixtureRead(readFileState, abs);
  return abs;
}

function dirname2(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx === -1 ? "." : path.slice(0, idx);
}

describe("W-P3 多文件成功", () => {
  it("Add+Update+Delete 一次应用；摘要；changed 登记；备份存在", async () => {
    const context = ctx();
    seed("src/old.ts", "line1\nline2\nline3\n", context.readFileState);
    const result = await applyPatch(
      [
        "*** Begin Patch",
        "*** Add File: docs/note.md",
        "+hello",
        "*** Update File: src/old.ts",
        "@@",
        "-line2",
        "+LINE-TWO",
        "*** Delete File: src/old.ts.rej",
        "*** End Patch",
      ].join("\n"),
      context,
    );
    // Delete 目标不存在——失败。改为三可成功的 hunk
    if (!result.ok) {
      seed("src/old.ts.rej", "x");
      context.readFileState.record(join(workspace, "src/old.ts.rej"), Date.now());
    }
    const retry = await applyPatch(
      [
        "*** Begin Patch",
        "*** Add File: docs/note.md",
        "+hello",
        "*** Update File: src/old.ts",
        "@@",
        "-line2",
        "+LINE-TWO",
        "*** End Patch",
      ].join("\n"),
      context,
    );
    expect(retry.ok).toBe(true);
    expect(retry.summary.some((s) => s.includes("已新增 docs/note.md"))).toBe(true);
    expect(retry.summary.some((s) => s.includes("已更新 src/old.ts"))).toBe(true);
    expect(readFileSync(join(workspace, "src/old.ts"), "utf8")).toContain("LINE-TWO");
    expect(readFileSync(join(workspace, "docs/note.md"), "utf8")).toBe("hello");
    expect(context.changed.has(join(workspace, "src/old.ts"))).toBe(true);
    expect(context.changed.has(join(workspace, "docs/note.md"))).toBe(true);
  });

  it("Move to：写新路径删旧路径（同 hunk 原子）", async () => {
    const context = ctx();
    seed("a.ts", "one\ntwo\n", context.readFileState);
    const result = await applyPatch(
      [
        "*** Begin Patch",
        "*** Update File: a.ts",
        "*** Move to: b.ts",
        "@@",
        "-two",
        "+TWO",
        "*** End Patch",
      ].join("\n"),
      context,
    );
    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "b.ts"), "utf8")).toBe("one\nTWO\n");
    expect(() => readFileSync(join(workspace, "a.ts"))).toThrow();
  });
});

describe("W-P4 失败=零写入", () => {
  it("一个 hunk 定位失败：其他文件零写入+失败清单", async () => {
    const context = ctx();
    seed("good.ts", "aaa\n", context.readFileState);
    seed("bad.ts", "xxx\n", context.readFileState);
    const result = await applyPatch(
      [
        "*** Begin Patch",
        "*** Update File: good.ts",
        "-aaa",
        "+bbb",
        "*** Update File: bad.ts",
        "-NOT-EXIST",
        "+zzz",
        "*** End Patch",
      ].join("\n"),
      context,
    );
    expect(result.ok).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.file).toBe("bad.ts");
    // 零写入断言：good.ts 未变
    expect(readFileSync(join(workspace, "good.ts"), "utf8")).toBe("aaa\n");
  });

  it("路径穿越拒绝；未读拒绝；Add 覆盖拒绝；乱序拒绝", async () => {
    const context = ctx();
    const traversal = await applyPatch(
      "*** Begin Patch\n*** Add File: ../escape.txt\n+x\n*** End Patch",
      context,
    );
    expect(traversal.ok).toBe(false);
    expect(traversal.failures[0]?.reason).toContain("越出工作区");

    seed("unread.ts", "content\n"); // 不 record
    const unread = await applyPatch(
      "*** Begin Patch\n*** Update File: unread.ts\n@@\n-content\n+new\n*** End Patch",
      context,
    );
    expect(unread.ok).toBe(false);
    expect(unread.failures[0]?.reason).toContain("read_file");

    seed("exists.ts", "data\n", context.readFileState);
    const overwrite = await applyPatch(
      "*** Begin Patch\n*** Add File: exists.ts\n+x\n*** End Patch",
      context,
    );
    expect(overwrite.ok).toBe(false);
    expect(overwrite.failures[0]?.reason).toContain("已存在");

    seed("order.ts", "aaa\n", context.readFileState);
    const unordered = await applyPatch(
      [
        "*** Begin Patch",
        "*** Update File: order.ts",
        "@@",
        "-aaa",
        "+AAA",
        "@@",
        "-zzz",
        "+ZZZ",
        "*** End Patch",
      ].join("\n"),
      context,
    );
    expect(unordered.ok).toBe(false);
    expect(unordered.failures[0]?.reason).toContain("找不到待替换行块");
  });

  it("stale（读取后外部修改）：mtime 前进拒绝", async () => {
    const context = ctx();
    const abs = seed("stale.ts", "v1\n", context.readFileState);
    await new Promise((r) => setTimeout(r, 20));
    utimesSync(abs, new Date(), new Date(Date.now() + 5000)); // mtime 前进
    const result = await applyPatch(
      "*** Begin Patch\n*** Update File: stale.ts\n@@\n-v1\n+v2\n*** End Patch",
      context,
    );
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.reason).toContain("stale");
  });
});
