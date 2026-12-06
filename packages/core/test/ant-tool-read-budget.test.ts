import * as fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SCOUT_LIMITS } from "../src/ant/scout.js";
import { executeScoutTool } from "../src/ant/tools.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { ModelClient } from "../src/model/client.js";
import type { NeutralMessage } from "../src/model/types.js";

const handles = vi.hoisted(() => [] as FileHandle[]);

// Observe real IO; no file operation is replaced with a fabricated result.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
    open: vi.fn(async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      vi.spyOn(handle, "read");
      vi.spyOn(handle, "close");
      handles.push(handle);
      return handle;
    }),
  };
});
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => undefined,
  gitContextLine: () => undefined,
}));

beforeEach(() => {
  handles.length = 0;
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function fixture(content = "one\ntwo\nthree\nfour") {
  const root = await fs.mkdtemp(join(tmpdir(), "codant-tool-read-budget-"));
  const workspaceRoot = join(root, "workspace");
  await fs.mkdir(workspaceRoot);
  await fs.writeFile(join(workspaceRoot, "note.txt"), content);
  return { root, workspaceRoot };
}

async function bytesRead(): Promise<number> {
  let total = 0;
  for (const handle of handles) {
    for (const call of vi.mocked(handle.read).mock.results) {
      if (call.type === "return") total += (await call.value).bytesRead;
    }
    expect(handle.close).toHaveBeenCalledOnce();
  }
  return total;
}

describe("readonly file IO and UTF-8 output budgets", () => {
  it.each(["offset", "limit"])("rejects explicit null %s rather than defaulting", async (field) => {
    const f = await fixture();
    const result = await executeScoutTool(
      "read_file",
      JSON.stringify({ path: "note.txt", [field]: null }),
      f,
    );
    expect(result.isError).toBe(true);
    expect(fs.open).not.toHaveBeenCalled();
  });

  it.each(["offset", "limit"])("rejects fractional %s without reading", async (field) => {
    const f = await fixture();
    const result = await executeScoutTool(
      "read_file",
      JSON.stringify({ path: "note.txt", [field]: 0.5 }),
      f,
    );
    expect(result.isError).toBe(true);
    expect(result.mtimeMs).toBeUndefined();
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(fs.open).not.toHaveBeenCalled();
  });

  it("read_file uses bounded real reads and excludes the proof byte", async () => {
    const f = await fixture("a\n".repeat(1024 * 1024) + "TAIL_MARKER");
    const result = await executeScoutTool("read_file", '{"path":"note.txt"}', f);
    expect(result.isError).not.toBe(true);
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(handles).toHaveLength(1);
    expect(await bytesRead()).toBe(2 * 1024 * 1024 + 1);
    expect(result.output).not.toContain("TAIL_MARKER");
    expect(result.output).toContain("未读完");
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(64 * 1024);
  });

  it("an offset beyond the scanned prefix fails honestly without mtime", async () => {
    const f = await fixture("x".repeat(2 * 1024 * 1024) + "\nTARGET");
    const result = await executeScoutTool("read_file", '{"path":"note.txt","offset":2}', f);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("起始行");
    expect(result.output).toContain("2MiB");
    expect(result.mtimeMs).toBeUndefined();
    expect(await bytesRead()).toBeLessThanOrEqual(2 * 1024 * 1024 + 1);
  });

  it("a newline at the prefix boundary does not expose an unread next line", async () => {
    const f = await fixture("a\n".repeat(1024 * 1024) + "TAIL");
    const result = await executeScoutTool("read_file", '{"path":"note.txt","offset":1048577}', f);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("起始行");
    expect(result.mtimeMs).toBeUndefined();
    expect(await bytesRead()).toBe(2 * 1024 * 1024 + 1);
  });

  it("ordinary pagination keeps line numbers and an observed mtime", async () => {
    const f = await fixture();
    const result = await executeScoutTool(
      "read_file",
      '{"path":"note.txt","offset":2,"limit":2}',
      f,
    );
    expect(result.isError).not.toBe(true);
    expect(result.output).toContain("2\ttwo\n3\tthree");
    expect(result.output).not.toContain("4\tfour");
    expect(Number.isInteger(result.mtimeMs)).toBe(true);
    expect(await bytesRead()).toBe(18);
  });

  it("EOF without newline is a complete searchable line", async () => {
    const f = await fixture("MATCH");
    const result = await executeScoutTool("grep", '{"pattern":"MATCH"}', f);
    expect(result.output).toBe("note.txt:1:MATCH");
    expect(await bytesRead()).toBe(5);
  });

  it("a clipped tail is never treated as a complete grep line", async () => {
    const f = await fixture("a\n".repeat(128 * 1024 - 1) + "MATCH_TAIL");
    const result = await executeScoutTool("grep", '{"pattern":"MATCH"}', f);
    expect(result.output).not.toContain("note.txt:");
    expect(result.output).toContain("未完成扫描");
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(await bytesRead()).toBe(256 * 1024 + 1);
  });

  it("oversized lines are skipped with a visible incomplete-search note", async () => {
    const f = await fixture("a".repeat(64 * 1024) + "MATCH\nMATCH");
    const result = await executeScoutTool("grep", '{"pattern":"MATCH"}', f);
    expect(result.output).not.toContain("note.txt:1:");
    expect(result.output).toContain("note.txt:2:MATCH");
    expect(result.output).toContain("超长行");
    expect(result.output).toContain("未完成扫描");
  });

  it("grep's Chinese results and all notices fit in 64KiB", async () => {
    const f = await fixture(Array.from({ length: 200 }, () => "蚁".repeat(200)).join("\n"));
    const result = await executeScoutTool("grep", '{"pattern":"蚁"}', f);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(64 * 1024);
    expect(result.output).toContain("截断");
    expect(result.output).not.toContain("\uFFFD");
  });

  it("grep's short preview never splits a Unicode code point", async () => {
    const f = await fixture("a".repeat(199) + "\u{1f41c}MATCH");
    const result = await executeScoutTool("grep", '{"pattern":"MATCH"}', f);
    expect(result.output).toContain("\u{1f41c}");
    expect(result.output).toBe("note.txt:1:" + "a".repeat(199) + "\u{1f41c}");
  });

  it.each(["read_file", "grep"])("%s bounds its dynamic error output", async (name) => {
    const f = await fixture();
    const args =
      name === "read_file"
        ? { path: "../" + "a".repeat(65_536) }
        : { pattern: "[" + "a".repeat(65_536) };
    const result = await executeScoutTool(name, JSON.stringify(args), f);
    expect(result.isError).toBe(true);
    expect(result.mtimeMs).toBeUndefined();
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(64 * 1024);
    expect(fs.open).not.toHaveBeenCalled();
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it("grep charges all real bytes including proof against its total budget", async () => {
    const f = await fixture("x".repeat(256 * 1024) + "TAIL");
    for (let i = 0; i < 15; i += 1)
      await fs.writeFile(join(f.workspaceRoot, `extra-${i}.txt`), "x".repeat(256 * 1024) + "TAIL");
    const result = await executeScoutTool("grep", '{"pattern":"TAIL"}', f);
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(result.output).not.toContain("note.txt:");
    expect(result.output).toContain("总读取");
    expect(result.output).toContain("未完成扫描");
    expect(await bytesRead()).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  it("actual Worker sends a bounded Chinese read result to the next request", async () => {
    const f = await fixture("蚁".repeat(24_000));
    vi.stubEnv("CODANT_DATA_DIR", join(f.root, "home"));
    vi.stubEnv("CODANT_AUTH_FILE", join(f.root, "auth.toml"));
    const configFile = join(f.root, "config.toml");
    await fs.writeFile(
      configFile,
      'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\n' +
        'base_url="http://127.0.0.1:11434/v1"\nauth="none"\nrequest_max_retries=0\n' +
        '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n',
    );
    const requests: { messages: NeutralMessage[] }[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      if (String(_url) !== "http://127.0.0.1:11434/v1/chat/completions" || init?.method !== "POST")
        throw new Error("Unexpected fixture model endpoint");
      if (typeof init?.body !== "string") throw new Error("Missing fixture request");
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
                      id: "read",
                      type: "function",
                      function: { name: "read_file", arguments: '{"path":"note.txt"}' },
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
    const modelClient = new ModelClient({ configFile, fetchImpl });
    const hooks = new HookEngine(undefined);
    const ant = new WorkerAnt({
      id: "read-budget-worker",
      bus,
      workspaceRoot: f.workspaceRoot,
      modelClient,
      hooks,
      limits: { ...DEFAULT_SCOUT_LIMITS, maxToolRounds: 1 },
    });
    const taskId = bus.submit({ title: "read fixture" }).id;
    const lease = bus.claim(taskId, ant.id);
    let failure: unknown;
    try {
      const result = await ant.runMessage({
        taskId,
        generation: lease.generation,
        sessionId: "read-budget-session",
        text: "read note",
        history: [],
        projectDoc: { content: "", files: [], truncated: false },
      });
      expect(result.reply).toBe("done");
      expect(requests).toHaveLength(2);
      const output = requests[1]?.messages.find((m) => m.role === "tool")?.content;
      expect(output).toBeTypeOf("string");
      expect(Buffer.byteLength(output ?? "")).toBeLessThanOrEqual(64 * 1024);
      expect(output).toContain("模型视图内容已裁剪");
      expect(output).not.toContain("\uFFFD");
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const settled = await Promise.allSettled([
        (async () => {
          ant.stopSandbox();
          await ant.drainSandbox();
          ant.assertSandboxSettled();
        })(),
        (async () => {
          modelClient.close();
          await modelClient.drain();
          expect(modelClient.hasActiveWork).toBe(false);
        })(),
        (async () => {
          hooks.close();
          await hooks.drain();
          expect(hooks.hasActiveWork).toBe(false);
        })(),
        (async () => {
          expect(await ant.readResources.drain()).toEqual([]);
          ant.readResources.assertSettled(ant);
          for (const handle of handles) expect(handle.close).toHaveBeenCalledOnce();
        })(),
      ]);
      const errors = settled.flatMap((item) => (item.status === "rejected" ? [item.reason] : []));
      if (errors.length)
        throw new AggregateError(
          failure === undefined ? errors : [failure, ...errors],
          "Original Worker read-budget resources have not settled",
          { cause: failure ?? errors[0] },
        );
    }
  });
});
