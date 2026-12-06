import { mkdir, mkdtemp, realpath, rename, writeFile } from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SessionManager } from "../src/ant/session.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { MemoryPipeline } from "../src/memory/pipeline.js";
import { projectMemoryScopes } from "../src/memory/project-scope.js";
import { SessionMemoryEvidence } from "../src/memory/session-memory-evidence.js";
import { readMemorySession } from "../src/memory/session-source.js";
import { MemoryStore } from "../src/memory/store.js";
import { ModelClient } from "../src/model/client.js";

const blocked = vi.hoisted(() => () => {
  throw new Error("Unexpected subprocess or network call in project-memory fixture");
});
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: blocked,
  spawnSync: blocked,
  exec: blocked,
  execSync: blocked,
  execFile: blocked,
  execFileSync: blocked,
  fork: blocked,
}));
vi.mock("../src/ant/git-info.js", () => ({ collectGitInfo: async () => undefined }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const marker = "Exact project legacy convention";
const candidate = {
  title: "Use the explicit fixture convention",
  content: "Keep named fixtures under a dedicated local project directory.",
  type: "project",
  importance: 8,
};

it("refuses a later scope proof after unproved or provider-search facts", () => {
  const scope = "v3-workspace-" + "a".repeat(64);
  const identity = {
    version: 1,
    source: "session-task-history",
    sessionId: "fixture",
    agentId: "worker",
  };
  const seen = [
    { ...identity, taskId: "first", generation: 1, recordId: "1", role: "user" },
    {
      ...identity,
      taskId: "first",
      generation: 1,
      recordId: "2",
      role: "assistant",
      content: "This answer involves provider evidence.",
      sharedMemoryScope: scope,
      zhipuSearchObservation: { version: 1 },
    },
    { ...identity, taskId: "second", generation: 2, recordId: "3", role: "user" },
    {
      ...identity,
      taskId: "second",
      generation: 2,
      recordId: "4",
      role: "assistant",
      content: "The next turn is clean.",
      sharedMemoryScope: scope,
    },
  ];
  const withSearch = new SessionMemoryEvidence("fixture");
  for (const row of seen) withSearch.accept(row);
  expect(withSearch.scope).toBeUndefined();
  const withoutFirstProof = new SessionMemoryEvidence("fixture");
  if (seen[0] === undefined) throw new Error("Missing first fixture record");
  withoutFirstProof.accept(seen[0]);
  for (const row of seen.slice(2)) withoutFirstProof.accept(row);
  expect(withoutFirstProof.scope).toBeUndefined();
});

async function withSession(
  legacy: "none" | "summary" | "tool" | "hook",
  run: (input: {
    store: MemoryStore;
    pipeline: MemoryPipeline;
    shared: string;
    exact: string;
    root: string;
    workspace: string;
    sessions: string;
    name: string;
    synthesisCalls(): number;
    requests: readonly string[];
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "codant-ordinary-memory-"));
  const workspace = join(root, "workspace");
  const data = join(root, "data");
  const sessions = join(data, "sessions");
  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(data);
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubEnv("CODANT_MEMORY", "on");
  vi.stubGlobal("fetch", blocked);
  const [shared, exact] = projectMemoryScopes(workspace);
  if (exact === undefined) throw new Error("Expected the actual local Windows project identity");
  const configFile = join(root, "config.toml");
  await writeFile(
    configFile,
    'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\n' +
      'base_url="http://127.0.0.1:1/v1"\nauth="none"\nrequest_max_retries=0\n' +
      '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n',
    { flag: "wx" },
  );
  let turns = 0;
  let syntheses = 0;
  const requests: string[] = [];
  const modelClient = new ModelClient({
    configFile,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as {
        stream: boolean;
        messages: { content: string }[];
      };
      if (!body.stream) {
        syntheses++;
        const value = body.messages[1]?.content?.startsWith("会话记录：\n")
          ? [candidate]
          : { ops: [{ op: "ADD", candidate }] };
        return Response.json({
          model: "fixture",
          choices: [
            {
              message: { role: "assistant", content: JSON.stringify(value) },
              finish_reason: "stop",
            },
          ],
        });
      }
      requests.push(JSON.stringify(body.messages));
      const wantsTool = ++turns === 1 && legacy !== "summary";
      const choice = wantsTool
        ? {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "only-memory",
                  type: "function",
                  function: { name: "memory_list", arguments: "{}" },
                },
              ],
            },
            finish_reason: "tool_calls",
          }
        : {
            delta: { content: "I will keep named fixtures in that local project directory." },
            finish_reason: "stop",
          };
      const chunk = JSON.stringify({ model: "fixture", choices: [choice] });
      return new Response("data: " + chunk + "\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const store = new MemoryStore(data);
  const pipeline = new MemoryPipeline({ store, modelClient });
  vi.spyOn(store, "ratchet").mockResolvedValue({ archived: 0, deleted: 0 });
  const hooks = new HookEngine(undefined);
  if (legacy === "hook") {
    vi.spyOn(hooks, "enabled", "get").mockReturnValue(true);
    vi.spyOn(hooks, "postToolUse").mockResolvedValue(marker);
  }
  const manager = new SessionManager({
    bus: new PheromoneBus(new FakeClock()),
    modelClient,
    memory: store,
    hooks,
  });
  try {
    if (legacy === "summary" || legacy === "tool")
      await store.save({
        scope: exact,
        type: legacy === "tool" ? "antibody" : "project",
        title: marker,
        content: "Use a locally verified legacy fixture boundary.",
        manual: true,
      });
    const session = await manager.start(workspace);
    expect(
      await manager.send(
        session.id,
        "For this project keep named fixtures in a dedicated local project directory.",
      ),
    ).toContain("named fixtures");
    await manager.exit(session.id);
    await run({
      store,
      pipeline,
      shared,
      exact,
      root,
      workspace,
      sessions,
      name: session.id + ".jsonl",
      synthesisCalls: () => syntheses,
      requests,
    });
  } finally {
    await manager.drain();
    await pipeline.drain();
    await store.drain();
    store.close();
  }
}

it.runIf(process.platform === "win32").for(["none", "summary", "tool", "hook"] as const)(
  "publishes automatic memory at the scope of an actual session with legacy exposure via %s",
  async (legacy) =>
    withSession(legacy, async (f) => {
      const raw = await readMemorySession(join(f.sessions, f.name));
      const shared = legacy === "none";
      expect(raw.sharedMemoryScope).toBe(shared ? f.shared : undefined);
      expect(f.requests.some((request) => request.includes(marker))).toBe(!shared);
      if (legacy === "tool" || legacy === "hook") {
        expect(f.requests[0]).not.toContain(marker);
        expect(f.requests[1]).toContain(marker);
      }
      expect(await f.pipeline.processOne(f.name, f.sessions, f.workspace)).toBe(1);
      expect(f.synthesisCalls()).toBe(2);
      const saved = await f.store.list(shared ? f.shared : f.exact);
      expect(saved.some((card) => card.title === candidate.title)).toBe(true);
      expect(await f.store.list(shared ? f.exact : f.shared)).toEqual([]);
    }),
);

it.runIf(process.platform === "win32").for(["exact", "changed"] as const)(
  "keeps an already accepted %s plan on the original scope",
  async (caseName) =>
    withSession("none", async (f) => {
      const raw = await readMemorySession(join(f.sessions, f.name));
      const scope = caseName === "exact" ? f.exact : f.shared;
      const source = { kind: "session" as const, scope, key: f.name, version: raw.watermark };
      const plan = await f.store.prepareAutomatic(source, [
        {
          kind: "ADD",
          input: { ...candidate, scope, originSession: f.name },
        },
      ]);
      let checks = 0;
      await expect(
        f.store.commitAutomatic(plan, {
          assertCurrent() {},
          async verifySource() {
            if (++checks === 3) throw new Error("fixture stopped after acceptance");
          },
        }),
      ).rejects.toThrow("fixture stopped after acceptance");
      if (caseName === "exact") {
        expect(await f.pipeline.processOne(f.name, f.sessions, f.workspace)).toBe(1);
        expect((await f.store.list(scope)).map((card) => card.scope)).toEqual([scope]);
      } else {
        const fixtureRoot = await realpath(f.root);
        const original = await realpath(f.workspace);
        const moved = join(fixtureRoot, "original-workspace");
        if (dirname(original) !== fixtureRoot || dirname(moved) !== fixtureRoot)
          throw new Error("Workspace replacement must stay inside the test fixture");
        await rename(original, moved);
        await mkdir(f.workspace);
        expect(projectMemoryScopes(f.workspace)[0]).not.toBe(scope);
        await expect(f.pipeline.processOne(f.name, f.sessions, f.workspace)).rejects.toThrow(
          "原记忆计划的项目范围未确认",
        );
        expect(await f.store.list(scope)).toEqual([]);
        expect((await f.store.pendingAutomatic(source))[0]?.batchId).toBe(plan.batchId);
      }
      expect(f.synthesisCalls()).toBe(0);
    }),
);
