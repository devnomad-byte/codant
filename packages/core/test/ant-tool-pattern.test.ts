import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Minimatch } from "minimatch";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SCOUT_LIMITS } from "../src/ant/scout.js";
import { executeScoutTool } from "../src/ant/tools.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { ModelClient } from "../src/model/client.js";
import type { NeutralMessage } from "../src/model/types.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    realpath: vi.fn(actual.realpath),
    open: vi.fn(actual.open),
    opendir: vi.fn(actual.opendir),
  };
});
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(
  files: readonly string[] = ["note.txt"],
  content = "before MATCH after\noneone\ncount 123",
) {
  const root = await fs.mkdtemp(join(tmpdir(), "codant-tool-pattern-"));
  const workspaceRoot = join(root, "workspace");
  for (const file of files) {
    const path = join(workspaceRoot, file);
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, content);
  }
  return { root, workspaceRoot };
}

describe("bounded non-backtracking tool patterns", () => {
  it.each(["one(?=one)", "(?<=one)one", "(one)\\1"])(
    "rejects unsupported syntax before IO: %s",
    async (pattern) => {
      const f = await fixture();
      const result = await executeScoutTool("grep", JSON.stringify({ pattern }), f);
      expect(result.isError).toBe(true);
      expect(result.output).toContain("正则");
      expect(fs.realpath).not.toHaveBeenCalled();
      expect(fs.opendir).not.toHaveBeenCalled();
      expect(fs.open).not.toHaveBeenCalled();
    },
  );

  it.each(["grep", "glob"])("%s rejects an oversized UTF-8 source before IO", async (name) => {
    const f = await fixture();
    const result = await executeScoutTool(name, JSON.stringify({ pattern: "蚁".repeat(342) }), f);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("1KiB");
    expect(fs.realpath).not.toHaveBeenCalled();
  });

  it("grep rejects an oversized accepted program before IO", async () => {
    const f = await fixture();
    const result = await executeScoutTool(
      "grep",
      JSON.stringify({ pattern: "a{99}".repeat(42) }),
      f,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("4096");
    expect(fs.realpath).not.toHaveBeenCalled();
  });

  it("grep validates its optional filter before IO", async () => {
    const f = await fixture();
    const result = await executeScoutTool(
      "grep",
      JSON.stringify({ pattern: "MATCH", glob: "x".repeat(1025) }),
      f,
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("1KiB");
    expect(fs.realpath).not.toHaveBeenCalled();
  });

  it("grep does not charge its internal prefix to the filter source budget", async () => {
    const f = await fixture();
    const result = await executeScoutTool(
      "grep",
      JSON.stringify({ pattern: "MATCH", glob: "x".repeat(1024) }),
      f,
    );
    expect(result.isError).not.toBe(true);
    expect(result.output).not.toContain("1KiB");
    expect(fs.open).not.toHaveBeenCalled();
  });

  it("grep searches substrings and normal counted expressions", async () => {
    const f = await fixture();
    const result = await executeScoutTool(
      "grep",
      JSON.stringify({ pattern: "MATCH|count \\d{3}" }),
      f,
    );
    expect(result.isError).not.toBe(true);
    expect(result.output).toContain("note.txt:1:before MATCH after");
    expect(result.output).toContain("note.txt:3:count 123");
  });

  it.each([
    ["**/*.ts", "root.ts"],
    ["**/*.ts", "deep/more/root.ts"],
    ["*.ts", ".hidden.ts"],
    ["a?.ts", "a蚁.ts"],
    ["a?.ts", "a\u{1f41c}.ts"],
    ["[ab].ts", "a.ts"],
    ["!literal.ts", "!literal.ts"],
    ["#literal.ts", "#literal.ts"],
    ["space name.ts", "space name.ts"],
  ])("glob retains %s → %s without native matching", async (pattern, file) => {
    const f = await fixture([file]);
    const nativeMatch = vi.spyOn(Minimatch.prototype, "match");
    const result = await executeScoutTool("glob", JSON.stringify({ pattern }), f);
    expect(result.isError).not.toBe(true);
    expect(result.output).toBe(file);
    expect(nativeMatch).not.toHaveBeenCalled();
  });

  it.each(["a[!x]b", "a[.-0]b"])("a character class cannot cross a slash: %s", async (pattern) => {
    const f = await fixture(["a/b", "a-b"]);
    const result = await executeScoutTool("glob", JSON.stringify({ pattern }), f);
    expect(result.output).not.toContain("a/b");
    expect(result.isError).not.toBe(true);
  });

  it.each(["glob", "grep"])(
    "%s distinguishes cumulative matching budget from no match",
    async (name) => {
      const f = await fixture(Array.from({ length: 600 }, (_, i) => `file-${i}.ts`));
      const glob = "x/**/".repeat(160) + "*.ts";
      const args = name === "glob" ? { pattern: glob } : { pattern: "MATCH", glob };
      const result = await executeScoutTool(name, JSON.stringify(args), f);
      expect(result.isError).not.toBe(true);
      expect(result.output).toContain("匹配工作预算");
      expect(result.output).toContain("未完成扫描");
      expect(fs.open).not.toHaveBeenCalled();
    },
  );

  it("actual Worker passes a real RE2 grep result to the next model request", async () => {
    const f = await fixture(["nested/note.ts"]);
    vi.stubEnv("CODANT_DATA_DIR", join(f.root, "home"));
    const configFile = join(f.root, "config.toml");
    await fs.writeFile(
      configFile,
      'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\n' +
        'base_url="http://127.0.0.1:11434/v1"\nauth="none"\nrequest_max_retries=0\n' +
        '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n',
    );
    const requests: { messages: NeutralMessage[] }[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      if (typeof init?.body !== "string") throw new Error("Missing request");
      requests.push(JSON.parse(init.body) as { messages: NeutralMessage[] });
      if (requests.length > 2) throw new Error("Unexpected request");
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
                      id: "grep",
                      type: "function",
                      function: {
                        name: "grep",
                        arguments: JSON.stringify({ pattern: "count \\d{3}", glob: "*.ts" }),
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
      id: "pattern-worker",
      bus,
      workspaceRoot: f.workspaceRoot,
      modelClient: new ModelClient({ configFile, fetchImpl }),
      hooks: new HookEngine(undefined),
      limits: { ...DEFAULT_SCOUT_LIMITS, maxToolRounds: 1 },
    });
    const taskId = bus.submit({ title: "search fixture" }).id;
    const lease = bus.claim(taskId, ant.id);
    const result = await ant.runMessage({
      taskId,
      generation: lease.generation,
      sessionId: "pattern-session",
      text: "find count",
      history: [],
      projectDoc: { content: "", files: [], truncated: false },
    });
    expect(result.reply).toBe("done");
    expect(requests[1]?.messages.find((m) => m.role === "tool")?.content).toContain(
      "nested/note.ts:3:count 123",
    );
  });
});
