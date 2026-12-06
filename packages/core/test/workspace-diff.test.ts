import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { workspaceDiff } from "../src/ant/git-tools.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots) {
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: root });
    } catch {
      // 非 git
    }
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function mkrepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "codant-wd30-"));
  roots.push(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
  writeFileSync(join(repo, "a.txt"), "one\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
  return repo;
}

describe("DDD30 D：workspaceDiff", () => {
  it("非 git 仓 → isGitRepo:false", async () => {
    const plain = mkdtempSync(join(tmpdir(), "codant-wd30-plain-"));
    roots.push(plain);
    const result = await workspaceDiff(plain);
    expect(result.isGitRepo).toBe(false);
  });

  it("tracked 改动 + untracked 新文件都进 diff", async () => {
    const repo = mkrepo();
    writeFileSync(join(repo, "a.txt"), "one\nchanged\n");
    writeFileSync(join(repo, "new.txt"), "brand new\n");
    const result = await workspaceDiff(repo);
    expect(result.isGitRepo).toBe(true);
    expect(result.untrackedCount).toBe(1);
    expect(result.text).toContain("changed");
    expect(result.text).toContain("brand new");
    expect(result.truncated).toBe(false);
  });

  it("干净仓 → 空文本零 untracked", async () => {
    const repo = mkrepo();
    const result = await workspaceDiff(repo);
    expect(result.text.trim()).toBe("");
    expect(result.untrackedCount).toBe(0);
  });

  it("单文件限定（-- path）", async () => {
    const repo = mkrepo();
    writeFileSync(join(repo, "a.txt"), "one\nchanged\n");
    writeFileSync(join(repo, "b.txt"), "other\n");
    const result = await workspaceDiff(repo, { path: "a.txt" });
    expect(result.text).toContain("changed");
    expect(result.text).not.toContain("other");
    expect(result.untrackedCount).toBe(0); // 限定模式不扫 untracked
  });
});
