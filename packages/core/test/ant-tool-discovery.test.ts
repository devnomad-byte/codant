import { mkdir, mkdtemp, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { TOOL_RESULT_LIMIT } from "../src/ant/context-budget.js";
import { DEFAULT_SCOUT_LIMITS } from "../src/ant/scout.js";
import { executeScoutTool } from "../src/ant/tools.js";
import { encodeExactToolPath } from "../src/ant/tool-path-encoding.js";
import { runToolStep } from "../src/ant/tool-step.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { ModelClient } from "../src/model/client.js";
import type { NeutralMessage } from "../src/model/types.js";

vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const FILES = [
  "root.ts",
  "src/a.ts",
  "src/ab.ts",
  "src/a b.ts",
  "src/axb.ts",
  ".hidden/note.ts",
  "..cache/cached.ts",
  "ignore.md",
  "node_modules/no.ts",
  "!note.ts",
  "#note.ts",
];

async function fixture(files: readonly string[] = FILES) {
  const root = await mkdtemp(join(tmpdir(), "codant-tool-discovery-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot);
  for (const path of files) {
    const target = join(workspaceRoot, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, "MATCH_MARKER");
  }
  return { root, workspaceRoot };
}

type ExactPathParameters = { path: string; path_encoding: string };

function listedExactPaths(output: string): ExactPathParameters[] {
  const marker = "精确路径参数：";
  return output
    .split("\n")
    .filter((line) => line.includes(marker))
    .map(
      (line) => JSON.parse(line.slice(line.indexOf(marker) + marker.length)) as ExactPathParameters,
    );
}

function decodedExactPath(parameter: ExactPathParameters): string {
  expect(parameter.path_encoding).toBe("json-base64");
  expect(parameter.path).toMatch(/^codant-path-v1:/u);
  const payload = parameter.path.slice("codant-path-v1:".length);
  const bytes = Buffer.from(payload, "base64");
  expect(bytes.toString("base64")).toBe(payload);
  const value: unknown = JSON.parse(bytes.toString("ascii"));
  expect(typeof value).toBe("string");
  return String(value);
}

function exactPathFor(
  output: string,
  workspaceRoot: string,
  requested: string,
): ExactPathParameters {
  const found = listedExactPaths(output).find(
    (parameter) =>
      resolve(workspaceRoot, decodedExactPath(parameter)) === join(workspaceRoot, requested),
  );
  if (found === undefined) throw new Error("Exact path candidate is missing from directory output");
  return found;
}

function nextDirectoryOffset(output: string): number | undefined {
  const matches = [...output.matchAll(/下一页 offset：(\d+)/gu)];
  expect(matches.length).toBeLessThanOrEqual(1);
  const value = matches[0]?.[1];
  return value === undefined ? undefined : Number(value);
}

describe("shared file discovery semantics and bounds", () => {
  it("WIKI121 discovery recovers a first NFD read and an ASCII child beneath an encoded directory", async (context) => {
    const rootFile = "cafe\u0301.txt";
    const directory = "dossier-e\u0301";
    const child = join(directory, "note.txt");
    const f = await fixture([rootFile, child]);
    await writeFile(join(f.workspaceRoot, rootFile), "ROOT_NFD");
    await writeFile(join(f.workspaceRoot, child), "NESTED_NFD");

    // Some filesystems resolve the composed spelling to the same single file.
    // Such a filesystem cannot reproduce this missing-NFC-path scenario.
    const composedAlreadyResolves = await stat(
      join(f.workspaceRoot, rootFile.normalize("NFC")),
    ).then(
      () => true,
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      },
    );
    if (composedAlreadyResolves) context.skip();

    const failed = await executeScoutTool(
      "read_file",
      JSON.stringify({ path: rootFile.normalize("NFC") }),
      f,
    );
    expect(failed.isError).toBe(true);
    expect(failed.output).toContain("list_dir");

    const rootListing = await executeScoutTool("list_dir", '{"path":"."}', f);
    expect(rootListing.isError).not.toBe(true);
    const rootCandidate = exactPathFor(rootListing.output, f.workspaceRoot, rootFile);
    const directoryCandidate = exactPathFor(rootListing.output, f.workspaceRoot, directory);
    const rootRead = await executeScoutTool("read_file", JSON.stringify(rootCandidate), f);
    expect(rootRead.isError).not.toBe(true);
    expect(rootRead.output).toContain("ROOT_NFD");

    const nestedListing = await executeScoutTool("list_dir", JSON.stringify(directoryCandidate), f);
    expect(nestedListing.isError).not.toBe(true);
    const childCandidate = exactPathFor(nestedListing.output, f.workspaceRoot, child);
    const nestedRead = await executeScoutTool("read_file", JSON.stringify(childCandidate), f);
    expect(nestedRead.isError).not.toBe(true);
    expect(nestedRead.output).toContain("NESTED_NFD");
  });

  it("WIKI121 discovery distinguishes simultaneous NFC and NFD and avoids unreliable U+FFFD candidates", async (context) => {
    const decomposed = "cafe\u0301.txt";
    const composed = decomposed.normalize("NFC");
    const ambiguous = "\ufffd-unknown.txt";
    const f = await fixture([decomposed, composed, ambiguous]);
    const names = await readdir(f.workspaceRoot);
    if (!names.includes(decomposed) || !names.includes(composed)) context.skip();
    await writeFile(join(f.workspaceRoot, decomposed), "EXACT_NFD");
    await writeFile(join(f.workspaceRoot, composed), "EXACT_NFC");
    const listing = await executeScoutTool("list_dir", "{}", f);
    expect(listing.isError).not.toBe(true);
    const first = exactPathFor(listing.output, f.workspaceRoot, decomposed);
    const second = exactPathFor(listing.output, f.workspaceRoot, composed);
    expect(first.path).not.toBe(second.path);
    expect(decodedExactPath(first)).not.toBe(decodedExactPath(second));
    const nfd = await executeScoutTool("read_file", JSON.stringify(first), f);
    const nfc = await executeScoutTool("read_file", JSON.stringify(second), f);
    expect(nfd.isError).not.toBe(true);
    expect(nfc.isError).not.toBe(true);
    expect(nfd.output).toContain("EXACT_NFD");
    expect(nfd.output).not.toContain("EXACT_NFC");
    expect(nfc.output).toContain("EXACT_NFC");
    expect(nfc.output).not.toContain("EXACT_NFD");
    expect(
      listedExactPaths(listing.output).some((item) => decodedExactPath(item).includes("\ufffd")),
    ).toBe(false);
  });

  it("WIKI121 discovery rejects malformed encoded paths and encoded outside directories", async () => {
    const f = await fixture([]);
    const outside = join(f.root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "OUTSIDE_MARKER");
    for (const args of [
      { path: "codant-path-v1:%%%", path_encoding: "json-base64" },
      { path: encodeExactToolPath("outside").slice(0, -2), path_encoding: "json-base64" },
      { path_encoding: "json-base64" },
      { path: encodeExactToolPath(outside), path_encoding: "json-base64" },
    ]) {
      const result = await executeScoutTool("list_dir", JSON.stringify(args), f);
      expect(result.isError).toBe(true);
      expect(result.output).not.toContain("OUTSIDE_MARKER");
    }
  });

  it("WIKI121 discovery pages 500 entries and bounded Unicode results without cutting candidates", async () => {
    const names = Array.from({ length: 500 }, (_, index) => `file-${index}.txt`);
    const countFixture = await fixture(names);
    const complete = await executeScoutTool("list_dir", "{}", countFixture);
    expect(complete.output.split("\n")).toHaveLength(500);
    expect(complete.output).not.toContain("截断");
    expect(nextDirectoryOffset(complete.output)).toBeUndefined();
    expect(complete.output.length).toBeLessThanOrEqual(8192);
    await writeFile(join(countFixture.workspaceRoot, "extra.txt"), "extra");
    const partial = await executeScoutTool("list_dir", "{}", countFixture);
    const firstPage = partial.output.split("\n").filter((line) => line.endsWith(".txt"));
    expect(firstPage).toHaveLength(500);
    expect(nextDirectoryOffset(partial.output)).toBe(500);
    expect(partial.output.length).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(partial.output)).toBeLessThanOrEqual(64 * 1024);
    const nextPage = await executeScoutTool("list_dir", '{"offset":500}', countFixture);
    expect(nextPage.isError).not.toBe(true);
    expect(nextDirectoryOffset(nextPage.output)).toBeUndefined();
    const files = [
      ...firstPage,
      ...nextPage.output.split("\n").filter((line) => line.endsWith(".txt")),
    ];
    expect(files).toHaveLength(501);
    expect(new Set(files)).toEqual(new Set([...names, "extra.txt"]));

    const limitedFirst = await executeScoutTool("list_dir", '{"offset":0,"limit":3}', countFixture);
    const limitedSecond = await executeScoutTool(
      "list_dir",
      '{"offset":3,"limit":3}',
      countFixture,
    );
    const limitedFirstFiles = limitedFirst.output
      .split("\n")
      .filter((line) => line.endsWith(".txt"));
    const limitedSecondFiles = limitedSecond.output
      .split("\n")
      .filter((line) => line.endsWith(".txt"));
    expect(limitedFirstFiles).toHaveLength(3);
    expect(limitedSecondFiles).toHaveLength(3);
    expect(nextDirectoryOffset(limitedFirst.output)).toBe(3);
    expect(nextDirectoryOffset(limitedSecond.output)).toBe(6);
    expect(new Set([...limitedFirstFiles, ...limitedSecondFiles]).size).toBe(6);

    const prefix = "中".repeat(60);
    const longNames = Array.from({ length: 100 }, (_, index) => `${prefix}-${index}.txt`);
    const largeFixture = await fixture(longNames);
    const collected: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const page = await executeScoutTool("list_dir", JSON.stringify({ offset }), largeFixture);
      expect(page.isError).not.toBe(true);
      expect(page.output.length).toBeLessThanOrEqual(8192);
      expect(Buffer.byteLength(page.output)).toBeLessThanOrEqual(64 * 1024);
      const candidates = listedExactPaths(page.output);
      expect(candidates.length).toBeGreaterThan(0);
      for (const item of candidates) collected.push(decodedExactPath(item));
      pages++;
      const next = nextDirectoryOffset(page.output);
      if (next === undefined) break;
      expect(next).toBe(offset + candidates.length);
      expect(pages).toBeLessThanOrEqual(longNames.length);
      offset = next;
    }
    expect(pages).toBeGreaterThan(1);
    expect(collected).toHaveLength(longNames.length);
    expect(new Set(collected)).toEqual(new Set(longNames));
  }, 30_000);

  it("WIKI121 discovery rejects invalid pagination before opening the directory", async () => {
    const f = await fixture([]);
    const missing = { workspaceRoot: join(f.root, "does-not-exist") };
    for (const args of [
      { offset: -1 },
      { offset: 1.5 },
      { offset: "1" },
      { offset: null },
      { offset: 100_001 },
      { limit: 0 },
      { limit: 501 },
      { limit: 1.5 },
      { limit: "1" },
    ]) {
      const result = await executeScoutTool("list_dir", JSON.stringify(args), missing);
      expect(result.isError).toBe(true);
      expect(result.output).toMatch(/offset|limit/u);
      expect(result.output).not.toContain("目录不存在");
    }
  });

  it("WIKI121 discovery bounds the error for an oversized ordinary directory path", async () => {
    const f = await fixture([]);
    const result = await executeScoutTool(
      "list_dir",
      JSON.stringify({ path: "a".repeat(20_000) }),
      f,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("截断");
    expect(result.output.length).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(64 * 1024);
  });

  it("globstar includes zero levels, nested files and existing hidden paths", async () => {
    const f = await fixture();
    const result = await executeScoutTool("glob", '{"pattern":"**/*.ts"}', f);
    expect(result.isError).not.toBe(true);
    expect(result.output.split("\n")).toEqual(
      expect.arrayContaining(["root.ts", "src/a.ts", ".hidden/note.ts", "..cache/cached.ts"]),
    );
    expect(result.output).not.toContain("node_modules");
  });

  it("a literal space never becomes a wildcard", async () => {
    const f = await fixture();
    const result = await executeScoutTool("glob", '{"pattern":"src/a b.ts"}', f);
    expect(result.output).toBe("src/a b.ts");
  });

  it("question mark matches exactly one character", async () => {
    const f = await fixture();
    const result = await executeScoutTool("glob", '{"pattern":"src/a?.ts"}', f);
    expect(result.output).toBe("src/ab.ts");
  });

  it.each(["!note.ts", "#note.ts"])("preserves literal prefix in %s", async (pattern) => {
    const f = await fixture();
    const result = await executeScoutTool("glob", JSON.stringify({ pattern }), f);
    expect(result.output).toBe(pattern);
  });

  it("a basename grep filter includes root, nested and hidden files", async () => {
    const f = await fixture();
    const result = await executeScoutTool("grep", '{"pattern":"MATCH_MARKER","glob":"*.ts"}', f);
    expect(result.output).toContain("root.ts:1:MATCH_MARKER");
    expect(result.output).toContain("src/a.ts:1:MATCH_MARKER");
    expect(result.output).toContain(".hidden/note.ts:1:MATCH_MARKER");
    expect(result.output).not.toContain("ignore.md");
    expect(result.output).not.toContain("node_modules");
  });

  it.each(["glob", "list_dir"])("%s distinguishes 500 complete results from 501", async (name) => {
    const paths = Array.from({ length: 500 }, (_, i) => `file-${i}.txt`);
    const f = await fixture(paths);
    const args = name === "glob" ? '{"pattern":"*.txt"}' : "{}";
    const complete = await executeScoutTool(name, args, f);
    expect(complete.isError).not.toBe(true);
    expect(complete.output.split("\n")).toHaveLength(500);
    expect(complete.output).not.toContain("截断");
    await writeFile(join(f.workspaceRoot, "extra.txt"), "MATCH_MARKER");
    const partial = await executeScoutTool(name, args, f);
    expect(partial.isError).not.toBe(true);
    expect(partial.output.split("\n").filter((line) => line.endsWith(".txt"))).toHaveLength(500);
    expect(partial.output).toContain("截断");
  });

  it("glob preserves complete paths within the model result budget", async () => {
    const paths = Array.from({ length: 60 }, (_, index) => `file-${index}-${"p".repeat(136)}.txt`);
    const f = await fixture(paths);
    const call = { name: "glob", callId: "glob-budget", arguments: '{"pattern":"*.txt"}' };
    const history: NeutralMessage[] = [];
    await runToolStep(call, history, () => executeScoutTool(call.name, call.arguments, f));

    const result = history[0];
    expect(result?.role).toBe("tool");
    if (result?.role !== "tool") throw new Error("Missing glob tool result");
    const lines = result.content.split("\n");
    const listed = lines.slice(0, -1);
    expect(result.content.length).toBeLessThanOrEqual(TOOL_RESULT_LIMIT);
    expect(lines.at(-1)).toMatch(/达到输出预算.*请缩小匹配模式/u);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.length).toBeLessThan(paths.length);
    expect(listed.every((path) => paths.includes(path))).toBe(true);
  });

  it("empty directories count toward scanning and partial zero hits are disclosed", async () => {
    const f = await fixture([]);
    for (let i = 0; i < 5001; i += 1) await mkdir(join(f.workspaceRoot, `empty-${i}`));
    for (const name of ["glob", "grep"]) {
      const result = await executeScoutTool(name, '{"pattern":"never_matches"}', f);
      expect(result.isError).not.toBe(true);
      expect(result.output).toContain("截断");
      expect(result.output).toContain("未完成扫描");
    }
  }, 45_000);

  it("streamed walking preserves authorized root aliases without following links", async () => {
    const f = await fixture();
    const outside = join(f.root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "outside.ts"), "OUTSIDE_MARKER");
    await symlink(outside, join(f.workspaceRoot, "outside-link"), "junction");
    const alias = join(f.root, "alias");
    await symlink(f.workspaceRoot, alias, "junction");
    const result = await executeScoutTool("glob", '{"pattern":"**/*.ts"}', {
      workspaceRoot: alias,
    });
    expect(result.output).toContain("root.ts");
    expect(result.output).toContain("..cache/cached.ts");
    expect(result.output).not.toContain("outside-link");
    expect(result.output).not.toContain("outside.ts");
  });

  it.each(["glob", "grep"])("%s preserves root failures as errors", async (name) => {
    const f = await fixture([]);
    const result = await executeScoutTool(name, '{"pattern":"anything"}', {
      workspaceRoot: join(f.root, "missing"),
    });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("错误");
  });

  it("actual Worker passes root matches back to the next model request", async () => {
    const f = await fixture(["root.ts"]);
    vi.stubEnv("CODANT_DATA_DIR", join(f.root, "home"));
    const configFile = join(f.root, "config.toml");
    await writeFile(
      configFile,
      'default_model = "fixture"\n[providers.fixture]\n' +
        'type = "openai-chat-completions"\nbase_url = "http://127.0.0.1:11434/v1"\n' +
        'auth = "none"\nrequest_max_retries = 0\n[models.fixture]\n' +
        'provider = "fixture"\nmodel = "fixture"\ncontext_window = 32768\n',
    );
    const requests: { messages: NeutralMessage[] }[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      if (typeof init?.body !== "string") throw new Error("Missing fixture request");
      requests.push(JSON.parse(init.body) as { messages: NeutralMessage[] });
      if (requests.length > 2) throw new Error("Unexpected additional request");
      const first = requests.length === 1;
      const chunk = {
        model: "fixture",
        choices: [
          {
            delta: first
              ? {
                  tool_calls: [
                    {
                      index: 0,
                      id: "discover",
                      type: "function",
                      function: { name: "glob", arguments: '{"pattern":"**/*.ts"}' },
                    },
                    {
                      index: 1,
                      id: "search",
                      type: "function",
                      function: {
                        name: "grep",
                        arguments: '{"pattern":"MATCH_MARKER","glob":"*.ts"}',
                      },
                    },
                  ],
                }
              : { content: "done" },
            finish_reason: first ? "tool_calls" : "stop",
          },
        ],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const bus = new PheromoneBus(new FakeClock());
    const ant = new WorkerAnt({
      id: "discovery-worker",
      bus,
      workspaceRoot: f.workspaceRoot,
      modelClient: new ModelClient({ configFile, fetchImpl }),
      hooks: new HookEngine(undefined),
      limits: { ...DEFAULT_SCOUT_LIMITS, maxToolRounds: 1 },
    });
    const taskId = bus.submit({ title: "fixture discovery" }).id;
    const lease = bus.claim(taskId, ant.id);
    const history: NeutralMessage[] = [];
    const result = await ant.runMessage({
      taskId,
      generation: lease.generation,
      sessionId: "discovery-session",
      text: "find the marker",
      projectDoc: { content: "", files: [], truncated: false },
      history,
    });
    expect(result.reply).toBe("done");
    const results = requests[1]?.messages.filter((m) => m.role === "tool");
    expect(results).toHaveLength(2);
    expect(results?.[0]?.content).toBe("root.ts");
    expect(results?.[1]?.content).toBe("root.ts:1:MATCH_MARKER");
  });
});
