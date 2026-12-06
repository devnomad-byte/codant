import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_PERMISSION_MODE,
  MODE_PROMPTS,
  PERMISSION_MODES,
  ReadFileState,
  checkPermission,
  executeEditFile,
  executeWriteFile,
  findEditMatch,
} from "../src/ant/index.js";
import type { WriteToolContext } from "../src/ant/index.js";
import { recordFixtureRead } from "./helpers/file-observation.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(
  files: Record<string, string>,
): Promise<{ root: string; ctx: WriteToolContext; state: ReadFileState }> {
  const root = await mkdtemp(join(tmpdir(), "codant-worker-"));
  roots.push(root);
  await mkdir(join(root, ".git"), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
  const state = new ReadFileState();
  const ctx: WriteToolContext = {
    workspaceRoot: root,
    readFileState: state,
    backupDir: join(root, ".codant-backup"),
  };
  return { root, ctx, state };
}

describe("W01-W04 findEditMatch", () => {
  it("W01 exact match: unique old_string replaces successfully", () => {
    const result = findEditMatch("hello world foo bar", "world", false);
    expect("matches" in result).toBe(true);
    if ("matches" in result) {
      expect(result.matches).toHaveLength(1);
      expect(result.strategy).toBe("exact");
    }
  });

  it("W02 five strategies each match their respective distortions", () => {
    // quote normalized: curly quotes
    expect(findEditMatch("say \u201Chello\u201D now", '"hello"', false).strategy ?? "").toBe(
      "quote_normalized",
    );
    // line number stripped: read_file output has line numbers
    expect(
      findEditMatch("1\tconst a = 1;\n2\tconst b = 2;", "const a = 1;\nconst b = 2;", false)
        .strategy ?? "",
    ).toBe("line_number_stripped");
    // escape normalized: literal \\n in string
    expect(findEditMatch("line1\\nline2", "line1\nline2", false).strategy ?? "").toBe(
      "escape_normalized",
    );
    // line trimmed: extra whitespace
    expect(findEditMatch("  hello  \n  world  ", "hello\nworld", false).strategy ?? "").toBe(
      "line_trimmed",
    );
  });

  it("W03 notFound returns error with guidance", () => {
    const result = findEditMatch("hello world", "nonexistent", false);
    expect("error" in result).toBe(true);
    if ("error" in result) expect(result.error).toBe("not_found");
  });

  it("W04 notUnique returns count and line numbers", () => {
    const text = "foo bar foo bar foo";
    const result = findEditMatch(text, "foo", false);
    expect("error" in result).toBe(true);
    if ("error" in result && result.error === "ambiguous") {
      expect(result.count).toBe(3);
      expect(result.lines).toHaveLength(3);
    }
    // replace_all=true resolves it
    const all = findEditMatch(text, "foo", true);
    expect("matches" in all).toBe(true);
    if ("matches" in all) expect(all.matches).toHaveLength(3);
  });
});

describe("W05-W08 edit/write tools", () => {
  it("W05 edit_file requires read_file first (read-before-edit)", async () => {
    const { ctx } = await workspace({ "src/a.ts": "const x = 1;" });
    const result = await executeEditFile(
      JSON.stringify({ path: "src/a.ts", old_string: "const x = 1;", new_string: "const x = 2;" }),
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("read_file");
  });

  it("W06 edit_file rejects when file changed since last read (mtime stale)", async () => {
    const { ctx, state, root } = await workspace({ "src/b.ts": "original" });
    recordFixtureRead(state, join(root, "src/b.ts"));
    await writeFile(join(root, "src/b.ts"), "external change");
    const result = await executeEditFile(
      JSON.stringify({ path: "src/b.ts", old_string: "original", new_string: "changed" }),
      ctx,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("已被修改");
  });

  it("W07 edit_file succeeds after read_file and replaces correctly", async () => {
    const { ctx, state, root } = await workspace({
      "src/c.ts": "const alpha = 1;\nconst beta = 2;",
    });
    recordFixtureRead(state, join(root, "src/c.ts"));
    const result = await executeEditFile(
      JSON.stringify({
        path: "src/c.ts",
        old_string: "const alpha = 1;",
        new_string: "const alpha = 100;",
      }),
      ctx,
    );
    expect(result.isError).not.toBe(true);
    expect(result.output).toContain("已编辑");
    expect(result.output).toContain("文件状态已更新");
    expect(result.output).not.toMatch(/(?:无需|不要)(?:重读|读取|重复读取|重新读取)/u);
    const content = await readFile(join(root, "src/c.ts"), "utf8");
    expect(content).toContain("const alpha = 100;");
    expect(content).toContain("const beta = 2;");
  });

  it("W08 write_file creates new file with atomic write and backup for existing", async () => {
    const { ctx, root } = await workspace({ "existing.txt": "old content" });
    // write new file
    const newResult = await executeWriteFile(
      JSON.stringify({ path: "new-file.ts", content: "export const NEW = true;" }),
      ctx,
    );
    expect(newResult.isError).not.toBe(true);
    expect(await readFile(join(root, "new-file.ts"), "utf8")).toContain("NEW");
    // overwrite existing (should backup)
    const overResult = await executeWriteFile(
      JSON.stringify({ path: "existing.txt", content: "new content" }),
      ctx,
    );
    expect(overResult.isError).not.toBe(true);
    expect(await readFile(join(root, "existing.txt"), "utf8")).toBe("new content");
    const backupDir = join(root, ".codant-backup");
    const backups = await readdir(backupDir);
    expect(backups.length).toBeGreaterThanOrEqual(1);
  });
});

describe("Permission mode system (W16-W18 equivalent)", () => {
  it("plan mode: read tools allowed, write tools denied", () => {
    expect(checkPermission("plan", "read_file")).toBe("allow");
    expect(checkPermission("plan", "grep")).toBe("allow");
    expect(checkPermission("plan", "edit_file")).toBe("deny");
    expect(checkPermission("plan", "write_file")).toBe("deny");
  });

  it("confirm mode: read allowed, write asks", () => {
    expect(checkPermission("confirm", "read_file")).toBe("allow");
    expect(checkPermission("confirm", "edit_file")).toBe("ask");
    expect(checkPermission("confirm", "write_file")).toBe("ask");
  });

  it("auto mode: all allowed within workspace", () => {
    expect(checkPermission("auto", "read_file")).toBe("allow");
    expect(checkPermission("auto", "edit_file")).toBe("allow");
  });

  it("full mode: everything allowed", () => {
    expect(checkPermission("full", "edit_file")).toBe("allow");
    expect(checkPermission("full", "write_file")).toBe("allow");
  });

  it("mode prompts are non-empty and distinct", () => {
    for (const mode of PERMISSION_MODES) {
      expect(MODE_PROMPTS[mode].length).toBeGreaterThan(20);
    }
    expect(MODE_PROMPTS.plan).not.toBe(MODE_PROMPTS.confirm);
    expect(MODE_PROMPTS.full).toContain("完全访问");
  });

  it("default mode is confirm", () => {
    expect(DEFAULT_PERMISSION_MODE).toBe("confirm");
  });
});
