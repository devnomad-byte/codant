import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { WriteToolContext } from "../src/ant/edit-tools.js";
import { readFileSnapshot } from "../src/ant/file-version.js";
import { planPatch } from "../src/ant/patch-plan.js";
import { ReadFileState } from "../src/ant/scout.js";
import { workerToolSpecs } from "../src/ant/worker-tool-specs.js";

const denied = vi.hoisted(() => () => {
  throw new Error("External process or network is forbidden in guidance evaluation");
});
vi.mock("node:child_process", () => ({
  spawn: denied,
  spawnSync: denied,
  exec: denied,
  execSync: denied,
  execFile: denied,
  execFileSync: denied,
  fork: denied,
}));
beforeAll(() => vi.stubGlobal("fetch", denied));
afterAll(() => vi.unstubAllGlobals());

async function observedFixture(name: string, content: string): Promise<WriteToolContext> {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "codant-patch-guide-"));
  const path = join(workspaceRoot, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, { flag: "wx" });
  const snapshot = await readFileSnapshot(path);
  const readFileState = new ReadFileState();
  readFileState.record(path, Math.floor(Number(snapshot.version.mtimeNs) / 1e6), snapshot.version);
  return {
    workspaceRoot,
    readFileState,
    backupDir: join(workspaceRoot, "backup"),
    beforeWrite: denied,
    changed: new Map(),
  };
}

function example(index: number): string {
  const description = workerToolSpecs().find((tool) => tool.name === "apply_patch")?.description;
  if (description === undefined) throw new Error("Original patch tool description is missing");
  const start = description.indexOf("例：\n");
  if (start < 0) throw new Error("Original patch examples are missing");
  const examples = description.slice(start).match(/\*\*\* Begin Patch\n[\s\S]*?\*\*\* End Patch/g);
  const text = examples?.[index];
  if (text === undefined) throw new Error("Requested original tool example is missing");
  return text;
}

describe("DDD25 patch guidance evaluation through the original planner", () => {
  it("the published preceding-anchor example plans the intended replacement", async () => {
    const source = "export function foo()\r\nreturn 1\r\n}\r\n";
    const ctx = await observedFixture("src/a.ts", source);
    const result = await planPatch(example(0), ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result.failures));
    expect(result.plan.operations).toHaveLength(1);
    const operation = result.plan.operations[0];
    if (operation?.kind !== "update") throw new Error("Expected the original Update plan");
    expect(operation.content.toString("utf8")).toBe("export function foo()\r\nreturn 2\r\n}\r\n");
    expect(await readFile(join(ctx.workspaceRoot, "src/a.ts"), "utf8")).toBe(source);
    expect(await readdir(ctx.workspaceRoot)).toEqual(["src"]);
    expect(ctx.changed?.size).toBe(0);
  });

  it("the published plain double-chunk example preserves CRLF and the middle line", async () => {
    const source = "first=old\r\nmiddle=keep\r\nlast=old\r\n";
    const ctx = await observedFixture("config.txt", source);
    const result = await planPatch(example(1), ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result.failures));
    expect(result.plan.operations).toHaveLength(1);
    const operation = result.plan.operations[0];
    if (operation?.kind !== "update") throw new Error("Expected the original Update plan");
    expect(operation.hunk.chunks).toHaveLength(2);
    expect(operation.content.toString("utf8")).toBe("first=new\r\nmiddle=keep\r\nlast=new\r\n");
    expect(await readFile(join(ctx.workspaceRoot, "config.txt"), "utf8")).toBe(source);
    expect(await readdir(ctx.workspaceRoot)).toEqual(["config.txt"]);
    expect(ctx.changed?.size).toBe(0);
  });

  it("the observed same-occurrence anchor misuse remains rejected without writes", async () => {
    const source = "alpha=one\r\nunchanged=keep\r\nomega=old\r\n";
    const ctx = await observedFixture("prefs.txt", source);
    const patch = [
      "*** Begin Patch",
      "*** Update File: prefs.txt",
      "@@ alpha=one",
      "-alpha=one",
      "+alpha=two",
      "@@ omega=old",
      "-omega=old",
      "+omega=new",
      "*** End Patch",
    ].join("\n");
    const result = await planPatch(patch, ctx);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Original misuse must not produce a committable plan");
    expect(result.failures.map((failure) => failure.reason).join("\n")).toContain(
      "找不到待替换行块",
    );
    expect(await readFile(join(ctx.workspaceRoot, "prefs.txt"), "utf8")).toBe(source);
    expect(await readdir(ctx.workspaceRoot)).toEqual(["prefs.txt"]);
    expect(ctx.changed?.size).toBe(0);
  });

  it("rejects a dangling anchor after a valid block before planning any writes", async () => {
    const source = "unchanged\n";
    const ctx = await observedFixture("notes.txt", source);
    const patch = [
      "*** Begin Patch",
      "*** Update File: notes.txt",
      "@@",
      "-unchanged",
      "+new text",
      "@@ missing context",
      "*** Add File: another.txt",
      "+new file",
      "*** End Patch",
    ].join("\n");
    expect(await planPatch(patch, ctx)).toMatchObject({
      ok: false,
      summary: [],
      failures: [{ line: 6, reason: expect.stringContaining("@@") }],
    });
    expect(await readFile(join(ctx.workspaceRoot, "notes.txt"), "utf8")).toBe(source);
    expect(await readdir(ctx.workspaceRoot)).toEqual(["notes.txt"]);
  });

  it("rejects an empty move block while accepting an explicit pure Move", async () => {
    const source = "keep these bytes\r\n";
    const ctx = await observedFixture("notes.txt", source);
    const header = "*** Begin Patch\n*** Update File: notes.txt\n*** Move to: archive.txt\n";
    expect(await planPatch(header + "@@ missing context\n*** End Patch", ctx)).toMatchObject({
      ok: false,
      failures: [{ line: 4, reason: expect.stringContaining("@@") }],
    });
    const moved = await planPatch(header + "*** End Patch", ctx);
    expect(moved.ok).toBe(true);
    if (!moved.ok) throw new Error("Expected a committable pure Move");
    expect(moved.plan.operations[0]).toMatchObject({ kind: "move", content: Buffer.from(source) });
    expect(await readdir(ctx.workspaceRoot)).toEqual(["notes.txt"]);
  });

  it.each([
    ["inserting", "header\nanchor\rnext\n", "@@ anchor\n+"],
    ["preserving", "header\nanchor\rremoved\n\nnext\n", "@@\n-removed"],
  ])(
    "keeps a blank line when %s it across a mixed-terminator boundary",
    async (_, source, block) => {
      const ctx = await observedFixture("mixed.txt", source);
      const patch = `*** Begin Patch\n*** Update File: mixed.txt\n${block}\n*** End Patch`;
      const result = await planPatch(patch, ctx);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("Expected a committable mixed-line-ending Update");
      const operation = result.plan.operations[0];
      if (operation?.kind !== "update") throw new Error("Expected the original Update plan");
      expect(operation.content.toString("utf8")).toBe("header\nanchor\r\n\nnext\n");
      expect(await readFile(join(ctx.workspaceRoot, "mixed.txt"), "utf8")).toBe(source);
    },
  );
});
