import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ScoutAnt } from "../src/ant/scout.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { SessionManager } from "../src/ant/session.js";
import { MODE_PROMPTS } from "../src/ant/permission.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { ModelClient } from "../src/model/client.js";
import { ConfigError } from "../src/model/types.js";
import type { NeutralMessage } from "../src/model/types.js";
import type { UserContent } from "../src/model/image.js";

vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async () => ({
    branch: "GIT_FIXTURE_SNAPSHOT",
    detached: false,
    unborn: false,
    dirtyCount: 0,
    omittedCount: 0,
    remoteState: "unavailable",
  }),
}));
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.drain();
  vi.unstubAllEnvs();
});

interface WireRequest {
  stream: boolean;
  max_tokens?: number;
  tools?: unknown[];
  messages: { role: string; content: unknown }[];
}

async function fixture(output?: number) {
  const root = await fs.mkdtemp(join(tmpdir(), "codant-request-budget-"));
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  await fs.mkdir(join(workspace, ".git"), { recursive: true });
  const skill = join(home, "skills", "budget-fixture");
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(
    join(skill, "SKILL.md"),
    "---\nname: budget-fixture\ndescription: fixture\n---\n" + "SAFE_SKILL_TEXT ".repeat(3000),
  );
  await fs.writeFile(join(workspace, "AGENTS.md"), "SAFE_PROJECT_RULE ".repeat(3000));
  vi.stubEnv("CODANT_DATA_DIR", home);
  const configFile = join(root, "config.toml");
  await fs.writeFile(
    configFile,
    'default_model="fixture"\n[providers.fixture]\ntype="openai-chat-completions"\n' +
      'base_url="http://127.0.0.1:11434/v1"\nauth="none"\nrequest_max_retries=0\n' +
      '[models.fixture]\nprovider="fixture"\nmodel="fixture"\ncontext_window=32768\n' +
      (output === undefined ? "" : `max_output_tokens=${output}\n`),
  );
  const requests: WireRequest[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("Missing request");
    const body = JSON.parse(init.body) as WireRequest;
    requests.push(body);
    if (body.stream) {
      const chunk = {
        model: "fixture",
        choices: [{ delta: { content: "done" }, finish_reason: "stop" }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json({
      model: "fixture",
      choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
    });
  };
  const client = new ModelClient({ configFile, fetchImpl });
  return { workspace, home, requests, client };
}

async function turn(kind: string, text = "use $budget-fixture", output?: number) {
  const f = await fixture(output);
  const bus = new PheromoneBus(new FakeClock());
  const memory = { summaryFor: async () => "SAFE_MEMORY_TEXT ".repeat(1500) };
  const common = {
    bus,
    modelClient: f.client,
    workspaceRoot: f.workspace,
    memory,
    limits: { maxTurns: 1, maxToolRounds: 0, trailAmount: 1, idleTimeoutS: 600 },
  };
  const ant = kind.startsWith("worker")
    ? new WorkerAnt({
        ...common,
        hooks: new HookEngine(undefined),
        getMode: () => "plan",
        skillsConfig: { enabled: true, implicit: false, maxActive: 4, disabled: [] },
      })
    : new ScoutAnt(common);
  const task = bus.submit({ title: "use $budget-fixture", acceptance: "ACCEPTANCE_MUST_SURVIVE" });
  const lease = bus.claim(task.id, ant.id);
  const history: NeutralMessage[] = [
    { role: "user", content: "old" },
    { role: "assistant", content: "old reply" },
  ];
  const raw = structuredClone(history);
  const result = await (
    kind.endsWith("hunt")
      ? ant.runTask(task.id, true)
      : ant.runMessage({
          sessionId: "fixture",
          taskId: task.id,
          generation: lease.generation,
          text,
          projectDoc: { content: "SAFE_PROJECT_RULE ".repeat(3000), files: [], truncated: true },
          history,
        })
  ).catch((error: unknown) => error);
  expect(history.slice(0, raw.length)).toEqual(raw);
  return { ...f, result };
}

describe("four actual request paths: final budget", () => {
  it.each(["worker-chat", "worker-hunt", "scout-chat", "scout-hunt"])(
    "bounds all system injections and protects current input at %s",
    async (kind) => {
      const f = await turn(kind);
      expect(f.result).not.toBeInstanceOf(Error);
      expect(f.requests).toHaveLength(1);
      const request = f.requests[0];
      expect(request?.max_tokens).toBe(4096);
      const definitions = (request?.tools ?? []).reduce<number>(
        (total, tool) => total + Math.ceil(Buffer.byteLength(JSON.stringify(tool)) / 3),
        0,
      );
      const system = (request?.messages ?? []).filter((m) => m.role === "system");
      const cost = system.reduce(
        (total, m) => total + 8 + Math.ceil(Buffer.byteLength(String(m.content)) / 3),
        0,
      );
      expect(cost).toBeLessThanOrEqual(Math.floor((32768 - 4096 - definitions - 64) * 0.1));
      expect(system.some((m) => String(m.content).includes("裁剪"))).toBe(true);
      if (kind.startsWith("worker"))
        expect(system.some((m) => String(m.content).includes(MODE_PROMPTS.plan))).toBe(true);
      expect(
        request?.messages.some(
          (m) => m.role === "user" && String(m.content).includes("use $budget-fixture"),
        ),
      ).toBe(true);
      if (kind.endsWith("hunt"))
        expect(
          request?.messages.some((m) => String(m.content).includes("ACCEPTANCE_MUST_SURVIVE")),
        ).toBe(true);
    },
  );

  it.each(["worker-chat", "scout-chat"])(
    "refuses oversized latest input without a request at %s",
    async (kind) => {
      const f = await turn(kind, "q".repeat(60_000));
      expect(f.result).toBeInstanceOf(ConfigError);
      expect(f.requests).toHaveLength(0);
    },
  );

  it.each(["worker-chat", "worker-hunt", "scout-chat", "scout-hunt"])(
    "refuses an incompatible explicit output reserve at %s",
    async (kind) => {
      const f = await turn(kind, "hello", 32768);
      expect(f.result).toBeInstanceOf(ConfigError);
      expect(f.requests).toHaveLength(0);
    },
  );

  it("actual Session context stats do not charge opaque image encoding as text", async () => {
    const f = await fixture();
    const manager = new SessionManager({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: f.client,
      hooks: new HookEngine(undefined),
    });
    managers.push(manager);
    const session = await manager.start(f.workspace);
    session.history.push({
      role: "user",
      content: [
        { type: "text", text: "hello" },
        { type: "image", mime: "image/png", dataB64: "a".repeat(200_000) },
      ],
    });
    expect(manager.contextBreakdown(session.id)?.historyTokens).toBeLessThan(5000);
    expect(await manager.autoManageBeforeTurn(session.id, 32768)).toBeUndefined();
    expect(f.requests).toHaveLength(0);
  });

  it.each(["chat", "hunt"])(
    "preserves image/text and hunt acceptance in the actual Worker %s request",
    async (kind) => {
      const f = await fixture();
      const bus = new PheromoneBus(new FakeClock());
      const ant = new WorkerAnt({
        bus,
        modelClient: f.client,
        workspaceRoot: f.workspace,
        hooks: new HookEngine(undefined),
        getMode: () => "plan",
        limits: { maxTurns: 1, maxToolRounds: 0, trailAmount: 1, idleTimeoutS: 600 },
      });
      const task = bus.submit({ title: "inspect attached image", acceptance: "MEDIA_ACCEPTANCE" });
      const lease = bus.claim(task.id, ant.id);
      const b64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLcAAAAAASUVORK5CYII=";
      const content: UserContent = [
        { type: "text", text: "IMAGE_QUESTION" },
        { type: "image", mime: "image/png", dataB64: b64, detail: "high" },
      ];
      if (kind === "hunt") await ant.runTask(task.id, true, { initialUserContent: content });
      else
        await ant.runMessage({
          sessionId: "fixture",
          taskId: task.id,
          generation: lease.generation,
          text: "IMAGE_QUESTION",
          content,
          history: [],
          projectDoc: { content: "", files: [], truncated: false },
        });
      const messages = f.requests[0]?.messages ?? [];
      expect(
        messages.some(
          (m) => Array.isArray(m.content) && JSON.stringify(m.content).includes("IMAGE_QUESTION"),
        ),
      ).toBe(true);
      expect(
        messages.some(
          (m) =>
            Array.isArray(m.content) &&
            JSON.stringify(m.content).includes(`data:image/png;base64,${b64}`),
        ),
      ).toBe(true);
      if (kind === "hunt")
        expect(messages.some((m) => String(m.content).includes("MEDIA_ACCEPTANCE"))).toBe(true);
      expect(f.requests).toHaveLength(1);
    },
  );

  it("actual Session requests retain a bounded tool batch while JSONL preserves full raw output append-only", async () => {
    const f = await fixture();
    const manager = new SessionManager({
      bus: new PheromoneBus(new FakeClock()),
      modelClient: f.client,
      hooks: new HookEngine(undefined),
      getMode: () => "plan",
      limits: { maxTurns: 1, maxToolRounds: 0, trailAmount: 1, idleTimeoutS: 600 },
    });
    managers.push(manager);
    const session = await manager.start(f.workspace);
    const output = "RAW_TOOL_OUTPUT ".repeat(2000);
    session.history.push(
      { role: "user", content: "old" },
      {
        role: "assistant",
        content: "read",
        toolCalls: [
          { callId: "safe-history", name: "read_file", arguments: '{"path":"fixture.txt"}' },
        ],
      },
      { role: "tool", toolCallId: "safe-history", name: "read_file", content: output },
    );
    const raw = structuredClone(session.history);
    expect(await manager.send(session.id, "first current question")).toBe("done");
    const path = join(f.home, "sessions", `${session.id}.jsonl`);
    const prefix = await fs.readFile(path, "utf8");
    expect(prefix).toContain(output);
    expect(prefix).not.toContain("模型视图内容已裁剪");
    const messages = f.requests[0]?.messages ?? [];
    const assistantIndex = messages.findIndex((m) => m.role === "assistant");
    expect(messages[assistantIndex + 1]).toMatchObject({ role: "tool" });
    expect(String(messages[assistantIndex + 1]?.content)).toContain("模型视图内容已裁剪");
    expect(await manager.send(session.id, "second current question")).toBe("done");
    expect((await fs.readFile(path, "utf8")).startsWith(prefix)).toBe(true);
    expect(session.history.slice(0, raw.length)).toEqual(raw);
    expect(f.requests).toHaveLength(2);
  });
});
