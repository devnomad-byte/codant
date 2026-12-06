import { mkdir, rm, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AGENTS_OVERRIDE_FILENAME,
  SCOUT_TOOLS,
  ReadFileState,
  assembleSystemMessage,
  discoverProjectDoc,
  executeScoutTool,
  findProjectRoot,
  scoutToolSpecs,
  trimHistory,
} from "../src/ant/index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codant-ant-"));
  roots.push(root);
  await mkdir(join(root, ".git"), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

describe("N01 AGENTS.md discovery", () => {
  it("concatenates layers from project root down to cwd in order", async () => {
    const root = await workspace({
      "AGENTS.md": "ROOT_RULES",
      "packages/app/AGENTS.md": "APP_RULES",
      "packages/app/src/AGENTS.md": "SRC_RULES",
    });
    const doc = await discoverProjectDoc(join(root, "packages/app/src"));
    expect(doc.files).toHaveLength(3);
    expect(doc.content.indexOf("ROOT_RULES")).toBeLessThan(doc.content.indexOf("APP_RULES"));
    expect(doc.content.indexOf("APP_RULES")).toBeLessThan(doc.content.indexOf("SRC_RULES"));
    expect(doc.content).toContain("--- project-doc ---");
  });

  it("prefers AGENTS.override.md at the same level", async () => {
    const root = await workspace({
      "AGENTS.md": "ORIGINAL",
      [AGENTS_OVERRIDE_FILENAME]: "OVERRIDE",
    });
    const doc = await discoverProjectDoc(root);
    expect(doc.content).toContain("OVERRIDE");
    expect(doc.content).not.toContain("ORIGINAL");
    expect(doc.files).toHaveLength(1);
  });

  it("uses cwd only when no root marker exists and never crosses the root", async () => {
    const outer = await mkdtemp(join(tmpdir(), "codant-outer-"));
    roots.push(outer);
    await writeFile(join(outer, "AGENTS.md"), "OUTER_SHOULD_NOT_APPEAR");
    const root = join(outer, "project");
    await mkdir(root);
    await writeFile(join(root, "AGENTS.md"), "INNER");
    expect(await findProjectRoot(root)).toBe(root);
    const doc = await discoverProjectDoc(root);
    expect(doc.content).toContain("INNER");
    expect(doc.content).not.toContain("OUTER_SHOULD_NOT_APPEAR");
  });

  it("truncates oversized docs with a marker", async () => {
    const root = await workspace({ "AGENTS.md": "x".repeat(60_000) });
    const doc = await discoverProjectDoc(root);
    expect(doc.truncated).toBe(true);
    expect(doc.content).toContain("已截断");
    expect(doc.content.length).toBeLessThan(60_000);
  });
});

describe("N02 budget and system assembly", () => {
  it("keeps the caste prompt and truncates only the project doc", () => {
    const system = assembleSystemMessage("CASTE_PROMPT", "y".repeat(80_000));
    expect(system.startsWith("CASTE_PROMPT")).toBe(true);
    expect(system).toContain("已按预算截断");
  });

  it("trims history by budget and keeps tool pairing", () => {
    const history = [
      { role: "user", content: "a".repeat(100) },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ callId: "c1", name: "read_file", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "c1", name: "read_file", content: "b".repeat(100) },
      { role: "user", content: "c".repeat(10) },
      { role: "assistant", content: "d".repeat(10) },
    ] as never;
    const trimmed = trimHistory(history, 80);
    expect(trimmed.dropped).toBeGreaterThan(0);
    for (const message of trimmed.history) {
      if (message.role === "tool") {
        const hasCall = trimmed.history.some(
          (m) =>
            m.role === "assistant" &&
            (m as { toolCalls?: { callId: string }[] }).toolCalls?.some(
              (c) => c.callId === (message as { toolCallId: string }).toolCallId,
            ),
        );
        expect(hasCall).toBe(true);
      }
    }
  });
});

describe("N03-N05 read-only tools", () => {
  it("read_file returns line-numbered content with mtime", async () => {
    const root = await workspace({ "src/a.ts": "line1\nline2\nline3\n" });
    const result = await executeScoutTool("read_file", JSON.stringify({ path: "src/a.ts" }), {
      workspaceRoot: root,
    });
    expect(result.output).toContain("1\tline1");
    expect(result.mtimeMs).toBeGreaterThan(0);
  });

  it("read_file rejects paths outside the workspace", async () => {
    const root = await workspace({ "a.ts": "x" });
    for (const evil of ["../escape.txt", "C:\\Windows\\system32\\config"]) {
      const result = await executeScoutTool("read_file", JSON.stringify({ path: evil }), {
        workspaceRoot: root,
      });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("越出工作区");
    }
  });

  it("glob and grep find files within caps and skip ignores", async () => {
    const root = await workspace({
      "src/a.ts": "export const ALPHA = 1;",
      "src/b.ts": "export const BETA = 2;",
      "node_modules/junk.ts": "export const ALPHA = 3;",
      "docs/note.md": "ALPHA mention",
    });
    const globbed = await executeScoutTool("glob", JSON.stringify({ pattern: "src/*.ts" }), {
      workspaceRoot: root,
    });
    expect(globbed.output).toContain("src/a.ts");
    expect(globbed.output).not.toContain("node_modules");

    const grepped = await executeScoutTool(
      "grep",
      JSON.stringify({ pattern: "ALPHA", glob: "*.ts" }),
      {
        workspaceRoot: root,
      },
    );
    expect(grepped.output).toContain("src/a.ts:1:");
    expect(grepped.output).not.toContain("node_modules");
  });

  it("list_dir lists one level", async () => {
    const root = await workspace({ "src/a.ts": "x", "README.md": "y" });
    const result = await executeScoutTool("list_dir", JSON.stringify({ path: "." }), {
      workspaceRoot: root,
    });
    expect(result.output).toContain("src/");
    expect(result.output).toContain("README.md");
  });

  it("N05 rejects unknown tool names with the whitelist", async () => {
    const root = await workspace({});
    const result = await executeScoutTool("write_file", '{"path":"x"}', { workspaceRoot: root });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("未知工具");
    expect(result.output).toContain("read_file");
  });

  it("tool specs expose all four tools with descriptions", () => {
    const specs = scoutToolSpecs();
    expect(specs.map((spec) => spec.name).sort()).toEqual([
      "glob",
      "grep",
      "list_dir",
      "read_file",
    ]);
    for (const spec of specs) expect(spec.description?.length ?? 0).toBeGreaterThan(10);
  });
});

describe("ReadFileState gate", () => {
  it("N09 detects externally modified files", async () => {
    const root = await workspace({ "a.ts": "v1", "b.ts": "keep" });
    const state = new ReadFileState();
    const a = await SCOUT_TOOLS[0].execute(JSON.stringify({ path: "a.ts" }), {
      workspaceRoot: root,
    });
    state.record(join(root, "a.ts"), a.mtimeMs ?? 0, a.version);
    expect(await state.verify()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(join(root, "a.ts"), "v2-changed");
    const stale = await state.verify();
    expect(stale).toContain(join(root, "a.ts").replace(/\\/g, "\\"));
    state.clear();
    expect(await state.verify()).toEqual([]);
  });
});
