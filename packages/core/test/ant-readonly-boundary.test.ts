import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SCOUT_LIMITS } from "../src/ant/scout.js";
import { executeScoutTool } from "../src/ant/tools.js";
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

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "codant-read-boundary-"));
  const workspaceRoot = join(root, "workspace");
  const outside = join(root, "outside");
  await mkdir(join(workspaceRoot, "nested"), { recursive: true });
  await mkdir(join(workspaceRoot, "..cache"));
  await mkdir(outside);
  await writeFile(join(workspaceRoot, "nested", "note.txt"), "inside fixture marker");
  await writeFile(join(workspaceRoot, "..cache", "note.txt"), "cache fixture marker");
  await writeFile(join(outside, "note.txt"), "outside fixture marker");
  await symlink(outside, join(workspaceRoot, "outside-link"), "junction");
  await symlink(join(workspaceRoot, "nested"), join(workspaceRoot, "inside-link"), "junction");
  const alias = join(root, "workspace-alias");
  await symlink(workspaceRoot, alias, "junction");
  return { root, workspaceRoot, outside, alias };
}

describe("shared readonly tools enforce the physical workspace boundary", () => {
  it.each(["read_file", "list_dir"])("%s rejects an external directory link", async (name) => {
    const f = await fixture();
    const path = name === "read_file" ? "outside-link/note.txt" : "outside-link";
    const result = await executeScoutTool(name, JSON.stringify({ path }), f);
    expect(result.isError).toBe(true);
    expect(result.output).not.toContain("outside fixture marker");
    expect(result.mtimeMs).toBeUndefined();
  });

  it.each(["read_file", "list_dir"])("%s permits an internal directory link", async (name) => {
    const f = await fixture();
    const path = name === "read_file" ? "inside-link/note.txt" : "inside-link";
    const result = await executeScoutTool(name, JSON.stringify({ path }), f);
    expect(result.isError).not.toBe(true);
    expect(result.output).toContain(name === "read_file" ? "inside fixture marker" : "note.txt");
  });

  it("permits a legitimate directory whose name starts with two dots", async () => {
    const f = await fixture();
    const result = await executeScoutTool("read_file", '{"path":"..cache/note.txt"}', f);
    expect(result.isError).not.toBe(true);
    expect(result.output).toContain("cache fixture marker");
    expect(result.mtimeMs).toEqual(expect.any(Number));
  });

  it("rejects parent traversal and absolute outside paths", async () => {
    const f = await fixture();
    for (const path of ["../outside/note.txt", join(f.outside, "note.txt")]) {
      const result = await executeScoutTool("read_file", JSON.stringify({ path }), f);
      expect(result.isError).toBe(true);
      expect(result.output).not.toContain("outside fixture marker");
    }
  });

  it("rejects a different-drive path before attempting to open it", async () => {
    const f = await fixture();
    const drive = parse(f.workspaceRoot).root;
    // On Unix, an absolute path outside this fixture exercises the same rejection branch.
    const path = drive.includes(":")
      ? `${drive.toUpperCase().startsWith("C:") ? "D" : "C"}:\\codant-missing-fixture\\note.txt`
      : join(f.outside, "missing.txt");
    const result = await executeScoutTool("read_file", JSON.stringify({ path }), f);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("越出工作区");
  });

  it.each([
    ["read_file", { path: "nested/note.txt" }],
    ["list_dir", { path: "nested" }],
    ["glob", { pattern: "**" }],
    ["grep", { pattern: "fixture marker" }],
  ] as const)("%s permits an explicitly authorized workspace root alias", async (name, args) => {
    const f = await fixture();
    const result = await executeScoutTool(name, JSON.stringify(args), { workspaceRoot: f.alias });
    expect(result.isError).not.toBe(true);
    expect(result.output).toContain(name === "read_file" ? "inside fixture marker" : "note.txt");
    expect(result.output).not.toContain(f.root);
    expect(result.output).not.toContain("outside fixture marker");
  });

  it.each([
    ["glob", { pattern: "**" }],
    ["grep", { pattern: "fixture marker" }],
  ] as const)("%s keeps recursive link discovery disabled", async (name, args) => {
    const f = await fixture();
    const result = await executeScoutTool(name, JSON.stringify(args), f);
    expect(result.isError).not.toBe(true);
    expect(result.output).toContain("nested/note.txt");
    expect(result.output).toContain("..cache/note.txt");
    expect(result.output).not.toContain("outside-link");
    expect(result.output).not.toContain("inside-link");
    expect(result.output).not.toContain("outside fixture marker");
  });

  it.each([
    ["glob", { pattern: "**" }],
    ["grep", { pattern: "fixture marker" }],
  ] as const)("%s reports an invalid root instead of empty search success", async (name, args) => {
    const f = await fixture();
    const result = await executeScoutTool(name, JSON.stringify(args), {
      workspaceRoot: join(f.root, "missing-workspace"),
    });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("错误");
  });

  it("actual Worker execution rejects the link even when hooks are disabled", async () => {
    const f = await fixture();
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
      const first = requests.length === 1;
      if (requests.length > 2) throw new Error("Unexpected additional model request");
      const chunk = {
        model: "fixture",
        choices: [
          {
            delta: first
              ? {
                  tool_calls: [
                    {
                      index: 0,
                      id: "read_outside",
                      type: "function",
                      function: {
                        name: "read_file",
                        arguments: '{"path":"outside-link/note.txt"}',
                      },
                    },
                  ],
                }
              : { content: "reported boundary failure" },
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
      bus,
      workspaceRoot: f.workspaceRoot,
      modelClient: new ModelClient({ configFile, fetchImpl }),
      hooks: new HookEngine(undefined),
      limits: { ...DEFAULT_SCOUT_LIMITS, maxToolRounds: 1 },
      id: "boundary-worker",
    });
    const taskId = bus.submit({ title: "fixture boundary read" }).id;
    const lease = bus.claim(taskId, ant.id);
    const history: NeutralMessage[] = [];
    const result = await ant.runMessage({
      taskId,
      generation: lease.generation,
      sessionId: "boundary-session",
      text: "fixture question",
      projectDoc: { content: "", files: [], truncated: false },
      history,
    });
    expect(result.reply).toBe("reported boundary failure");
    expect(history.find((m) => m.role === "tool")?.content).toContain("越出工作区");
    expect(JSON.stringify(requests[1])).not.toContain("outside fixture marker");
    expect(
      ant.readFileState.getEntry(join(f.workspaceRoot, "outside-link", "note.txt")),
    ).toBeUndefined();
    expect(bus.taskGet(taskId).signals.filter((s) => s.type === "trail")).toEqual([]);
  });
});
