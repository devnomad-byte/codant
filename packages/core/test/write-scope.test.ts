import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { WriteScopeRegistry, normalizeClaimPath } from "../src/ant/write-scope.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

function mkws(): string {
  const ws = mkdtempSync(join(tmpdir(), "codant-ws29-"));
  roots.push(ws);
  return ws;
}

describe("DDD29 B：normalizeClaimPath", () => {
  it("消 `..`：a/../b.ts → b.ts 同一坐标", () => {
    const ws = mkws();
    const a = normalizeClaimPath(ws, "src/../b.ts");
    const b = normalizeClaimPath(ws, "b.ts");
    expect(a).toBe(b);
  });

  it("反斜杠/大小写/前导 ./ 归一", () => {
    const ws = mkws();
    const a = normalizeClaimPath(ws, ".\\SRC\\Main.TS");
    const b = normalizeClaimPath(ws, "src/main.ts");
    expect(a).toBe(b);
  });

  it("realpath 解引用 symlink（写端权威坐标系）", () => {
    const ws = mkws();
    mkdirSync(join(ws, "real"));
    writeFileSync(join(ws, "real/f.txt"), "x");
    symlinkSync(join(ws, "real"), join(ws, "link"));
    const a = normalizeClaimPath(ws, "link/f.txt");
    const b = normalizeClaimPath(ws, "real/f.txt");
    expect(a).toBe(b);
  });

  it("不存在文件的最近存在祖先 realpath（新建文件同坐标）", () => {
    const ws = mkws();
    mkdirSync(join(ws, "dir"));
    const a = normalizeClaimPath(ws, "dir/new-file.ts");
    const b = normalizeClaimPath(ws, "dir/other-new.ts");
    expect(a.startsWith(b.slice(0, b.lastIndexOf("/")))).toBe(true);
    expect(a).not.toBe(b);
  });
});

describe("DDD29 B：WriteScopeRegistry", () => {
  it("文件级冲突：他人持有→check 报持锁方；release 后放行", () => {
    const ws = mkws();
    const reg = new WriteScopeRegistry();
    reg.acquire("task-a", 1, ws, ["src/a.ts"]);
    const conflict = reg.check(ws, ["src/a.ts"], "task-b");
    expect(conflict).toBeDefined();
    expect(conflict?.taskId).toBe("task-a");
    expect(reg.check(ws, ["src/other.ts"], "task-b")).toBeUndefined();
    reg.release("task-a");
    expect(reg.check(ws, ["src/a.ts"], "task-b")).toBeUndefined();
  });

  it("bash 通配：wildcard 持有者拦一切（保守范围）", () => {
    const ws = mkws();
    const reg = new WriteScopeRegistry();
    reg.acquireWildcard("task-bash", 1);
    const conflict = reg.check(ws, ["any/file.ts"], "task-a");
    expect(conflict).toBeDefined();
    expect(conflict?.taskId).toBe("task-bash");
  });

  it("世代栅栏：staleChecker 判失租→惰性剔除（取消/换代后 scope 不残留）", () => {
    const ws = mkws();
    const reg = new WriteScopeRegistry();
    const valid = new Set(["task-a"]);
    reg.setStaleChecker((taskId) => !valid.has(taskId));
    reg.acquire("task-a", 1, ws, ["src/a.ts"]);
    expect(reg.check(ws, ["src/a.ts"], "task-b")).toBeDefined();
    valid.delete("task-a"); // 模拟失租/取消
    expect(reg.check(ws, ["src/a.ts"], "task-b")).toBeUndefined();
  });

  it("同任务重复 acquire 替换旧 scope（幂等）", () => {
    const ws = mkws();
    const reg = new WriteScopeRegistry();
    reg.acquire("task-a", 1, ws, ["src/a.ts"]);
    reg.acquire("task-a", 1, ws, ["src/b.ts"]);
    expect(reg.check(ws, ["src/a.ts"], "task-b")).toBeUndefined();
    expect(reg.check(ws, ["src/b.ts"], "task-b")).toBeDefined();
    expect(reg.snapshot().length).toBe(1);
  });
});
