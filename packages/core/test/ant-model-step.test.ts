import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEvent } from "../src/ant/events.js";
import { DEFAULT_SCOUT_LIMITS, ScoutAnt, collectStream } from "../src/ant/scout.js";
import { SessionManager } from "../src/ant/session.js";
import { WorkerAnt } from "../src/ant/worker.js";
import type { ApprovalHandler } from "../src/ant/worker.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { FakeClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { ModelClient } from "../src/model/client.js";
import { ConfigError, ModelFailure } from "../src/model/types.js";
import { projectPersistedMessage } from "../src/ant/mcp-audit.js";
import type { WireType } from "../src/model/types.js";
import type { NeutralMessage, NeutralStreamEvent } from "../src/model/types.js";

const gitProbe = vi.hoisted(() => ({ enabled: false, calls: 0 }));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async (context: { workspaceRoot: string }) => {
    if (!gitProbe.enabled) return undefined;
    gitProbe.calls += 1;
    const fs = await import("node:fs");
    const path = await import("node:path");
    return {
      branch: "fixture",
      detached: false,
      unborn: false,
      dirtyCount: fs.existsSync(path.join(context.workspaceRoot, "created.txt")) ? 1 : 0,
      omittedCount: 0,
      remoteState: "omitted",
    };
  },
  gitContextLine: () => undefined,
}));

type Step = "answer" | "length" | "read" | "write" | "bad-terminal";
interface RequestBody {
  stream?: boolean;
  tools?: unknown[];
  messages: NeutralMessage[];
}
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.drain();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  gitProbe.enabled = false;
  gitProbe.calls = 0;
});

async function fixture(
  steps: Step[],
  maxToolRounds = 1,
  wire: WireType = "openai-chat-completions",
) {
  const root = await mkdtemp(join(tmpdir(), "codant-ant-step-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(join(workspaceRoot, ".git"), { recursive: true });
  await writeFile(join(workspaceRoot, "sample.txt"), "only this new fixture may be read");
  vi.stubEnv("CODANT_DATA_DIR", join(root, "home"));
  const configFile = join(root, "config.toml");
  await writeFile(
    configFile,
    'default_model = "fixture"\n[providers.fixture]\n' +
      `type = "${wire}"\nbase_url = "http://127.0.0.1:11434/v1"\n` +
      'auth = "none"\nrequest_max_retries = 0\n[models.fixture]\n' +
      'provider = "fixture"\nmodel = "fixture"\ncontext_window = 32768\n',
  );
  const requests: RequestBody[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    if (typeof init?.body !== "string") throw new Error("Missing fixture request");
    const body = JSON.parse(init.body) as RequestBody;
    requests.push(body);
    const step = steps[requests.length - 1];
    if (step === undefined) throw new Error("Unexpected additional model request");
    if (wire !== "openai-chat-completions") {
      if (!body.stream || (step !== "read" && step !== "write" && step !== "answer"))
        throw new Error("Unexpected private reasoning fixture request");
      const toolName = step === "write" ? "write_file" : "read_file";
      const toolArgs =
        step === "write"
          ? '{"path":"created.txt","content":"fixture safe write"}'
          : '{"path":"sample.txt"}';
      const frames: unknown[] =
        wire === "anthropic-messages"
          ? step !== "answer"
            ? [
                { type: "message_start", message: { usage: { input_tokens: 20 } } },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "thinking", thinking: "" },
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "thinking_delta", thinking: "fixture-private-reasoning" },
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "signature_delta", signature: "fixture-signature" },
                },
                { type: "content_block_stop", index: 0 },
                {
                  type: "content_block_start",
                  index: 1,
                  content_block: { type: "tool_use", id: "read_one", name: toolName, input: {} },
                },
                {
                  type: "content_block_delta",
                  index: 1,
                  delta: { type: "input_json_delta", partial_json: toolArgs },
                },
                { type: "content_block_stop", index: 1 },
                {
                  type: "message_delta",
                  delta: { stop_reason: "tool_use" },
                  usage: { output_tokens: 3 },
                },
                { type: "message_stop" },
              ]
            : [
                { type: "message_start", message: { usage: { input_tokens: 20 } } },
                {
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "text", text: "" },
                },
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "answer" },
                },
                { type: "content_block_stop", index: 0 },
                {
                  type: "message_delta",
                  delta: { stop_reason: "end_turn" },
                  usage: { output_tokens: 3 },
                },
                { type: "message_stop" },
              ]
          : step !== "answer"
            ? [
                {
                  type: "response.completed",
                  response: {
                    status: "completed",
                    model: "fixture",
                    usage: { input_tokens: 20, output_tokens: 3 },
                    output: [
                      {
                        id: "reason_one",
                        type: "reasoning",
                        summary: [],
                        encrypted_content: "fixture-private-reasoning",
                      },
                      {
                        id: "item_one",
                        type: "function_call",
                        call_id: "read_one",
                        name: toolName,
                        arguments: toolArgs,
                      },
                    ],
                  },
                },
              ]
            : [
                { type: "response.output_text.delta", delta: "answer" },
                {
                  type: "response.completed",
                  response: {
                    status: "completed",
                    model: "fixture",
                    usage: { input_tokens: 20, output_tokens: 3 },
                    output: [
                      {
                        id: "answer_one",
                        type: "message",
                        role: "assistant",
                        content: [{ type: "output_text", text: "answer" }],
                      },
                    ],
                  },
                },
              ];
      return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    const finish_reason =
      step === "read"
        ? "tool_calls"
        : step === "length"
          ? "length"
          : step === "bad-terminal"
            ? "unknown"
            : "stop";
    const content = step === "length" ? "unfinished response" : step === "answer" ? "answer" : "";
    const tool_calls =
      step === "read"
        ? [
            {
              index: 0,
              id: `read_${requests.length}`,
              type: "function",
              function: { name: "read_file", arguments: '{"path":"sample.txt"}' },
            },
          ]
        : undefined;
    const message = { content, ...(tool_calls ? { tool_calls } : {}) };
    const chunk = {
      model: "fixture",
      choices: [{ delta: message, finish_reason }],
      usage: { prompt_tokens: 20, completion_tokens: 3 },
    };
    return body.stream
      ? new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      : Response.json({
          model: "fixture",
          choices: [{ message, finish_reason }],
          usage: { prompt_tokens: 20, completion_tokens: 3 },
        });
  });
  const modelClient = new ModelClient({ configFile, fetchImpl });
  const bus = new PheromoneBus(new FakeClock());
  const events: SessionEvent[] = [];
  const hooks = new HookEngine(undefined);
  const limits = { ...DEFAULT_SCOUT_LIMITS, maxToolRounds, maxTurns: 1 };
  return { root, workspaceRoot, requests, fetchImpl, modelClient, bus, events, hooks, limits };
}

function chatAnt(
  f: Awaited<ReturnType<typeof fixture>>,
  kind: "worker" | "scout",
  approve = false,
) {
  const approvalHandler: ApprovalHandler = async (request) => {
    const execution = request.execution;
    if (execution !== undefined) {
      const { taskId, actionId, agentId, generation, fingerprint, grantId } = execution;
      const identity = {
        approvalId: request.approvalId,
        ownerId: "owner",
        actionId,
        agentId,
        generation,
        fingerprint,
      };
      if (grantId) f.bus.recordSessionGrant(taskId, { ...identity, grantId });
      else {
        f.bus.requestApproval(taskId, identity);
        f.bus.decideApproval(taskId, { ...identity, decision: "approved_for_session" });
      }
    }
    return "approved_for_session";
  };
  const deps = {
    bus: f.bus,
    modelClient: f.modelClient,
    workspaceRoot: f.workspaceRoot,
    limits: f.limits,
    id: "fixture-ant",
    hooks: f.hooks,
    ...(approve ? { approvalHandler } : {}),
  };
  return kind === "worker" ? new WorkerAnt(deps) : new ScoutAnt(deps);
}
function message(f: Awaited<ReturnType<typeof fixture>>, ant: WorkerAnt | ScoutAnt) {
  const taskId = f.bus.submit({ title: "fixture question" }).id;
  const lease = f.bus.claim(taskId, ant.id);
  const history: NeutralMessage[] = [];
  return {
    taskId,
    generation: lease.generation,
    sessionId: "fixture-session",
    text: "question",
    projectDoc: { content: "", files: [], truncated: false },
    history,
    sink: { emit: (event: SessionEvent) => f.events.push(event) },
  };
}
function session(f: Awaited<ReturnType<typeof fixture>>) {
  const manager = new SessionManager({
    bus: f.bus,
    modelClient: f.modelClient,
    hooks: f.hooks,
    limits: f.limits,
    createSink: () => ({ emit: (e) => f.events.push(e) }),
  });
  managers.push(manager);
  return manager;
}
async function* stream(events: NeutralStreamEvent[]): AsyncIterable<NeutralStreamEvent> {
  yield* events;
}

describe("real model adapter and ant loop terminal boundaries", () => {
  it("sends the explicit reread rule with the compatibility scout's read-only scope", async ({
    onTestFinished,
  }) => {
    const f = await fixture(["answer"]);
    onTestFinished(() => f.modelClient.drain());
    const scout = chatAnt(f, "scout");
    const input = { ...message(f, scout), text: "请重读 sample.txt。" };
    expect((await scout.runMessage(input)).reply).toBe("answer");
    expect(f.requests).toHaveLength(1);
    const system = f.requests[0]?.messages.find((item) => item.role === "system");
    expect(system?.content).toContain("已有读取结果完整且仍适用时，直接引用");
    expect(system?.content).toContain("用户明确要求重读、上次结果不完整或有依据认为文件已变化时");
    expect(system?.content).toContain("只有只读工具");
  });

  it("continues a signed tool round after an approved real fixture file write changes Git state", async () => {
    gitProbe.enabled = true;
    const f = await fixture(["write", "answer"], 1, "anthropic-messages");
    const ant = chatAnt(f, "worker", true);
    const input = message(f, ant);
    expect((await ant.runMessage(input)).reply).toBe("answer");
    expect(await readFile(join(f.workspaceRoot, "created.txt"), "utf8")).toBe("fixture safe write");
    expect(gitProbe.calls).toBe(1);
    expect(JSON.stringify(f.requests[1])).toContain("fixture-private-reasoning");
    expect(JSON.stringify(f.requests[1])).toContain("dirtyCount");
    expect(f.events.filter((event) => event.type === "tool/started")).toHaveLength(1);
  });
  it.each([
    ["worker", "anthropic-messages"],
    ["scout", "anthropic-messages"],
    ["worker", "openai-responses"],
    ["scout", "openai-responses"],
  ] as const)(
    "%s executes one file read and continues private %s reasoning",
    async (kind, wire) => {
      const f = await fixture(["read", "answer"], 1, wire);
      const ant = chatAnt(f, kind);
      const input = message(f, ant);
      expect((await ant.runMessage(input)).reply).toBe("answer");
      expect(input.history.filter((item) => item.role === "tool")).toHaveLength(1);
      expect(f.events.filter((event) => event.type === "tool/started")).toHaveLength(1);
      expect(f.requests).toHaveLength(2);
      expect(JSON.stringify(f.requests[1])).toContain("fixture-private-reasoning");
      expect(JSON.stringify(f.events)).not.toContain("fixture-private-reasoning");
      const assistant = input.history.find(
        (item) => item.role === "assistant" && item.toolCalls?.length,
      );
      if (assistant === undefined) throw new Error("missing assistant tool batch");
      expect(JSON.stringify(projectPersistedMessage(assistant))).not.toContain(
        "fixture-private-reasoning",
      );
    },
  );
  it("makes a truncated session fail, then permits a separate normal turn", async () => {
    const f = await fixture(["length", "answer"]);
    const manager = session(f);
    const current = await manager.start(f.workspaceRoot);
    await expect(manager.send(current.id, "first")).rejects.toBeInstanceOf(ModelFailure);
    expect(f.events.at(-1)?.type).toBe("turn/failed");
    expect(f.bus.state().tasks.map((t) => t.status)).toEqual(["failed"]);
    expect(
      current.history.some((m) => m.role === "assistant" && m.content === "unfinished response"),
    ).toBe(true);
    expect(await manager.send(current.id, "next")).toBe("answer");
    expect(f.bus.state().tasks.map((t) => t.status)).toEqual(["failed", "completed"]);
  });

  it("keeps an adapter protocol error as a failed session, not an answer", async () => {
    const f = await fixture(["bad-terminal"]);
    const manager = session(f);
    const current = await manager.start(f.workspaceRoot);
    await expect(manager.send(current.id, "first")).rejects.toBeInstanceOf(ModelFailure);
    expect(f.events.at(-1)?.type).toBe("turn/failed");
    expect(f.bus.state().tasks[0]?.status).toBe("failed");
  });

  it.each(["worker", "scout"] as const)("%s task rejects length before accepting", async (kind) => {
    const f = await fixture(["length"]);
    const ant = chatAnt(f, kind);
    const taskId = f.bus.submit({ title: "fixture task" }).id;
    const accept = vi.spyOn(f.bus, "setAcceptance");
    await expect(ant.runTask(taskId)).rejects.toBeInstanceOf(ModelFailure);
    expect(accept).not.toHaveBeenCalled();
    expect(f.bus.taskGet(taskId).task.status).not.toBe("completed");
  });

  it.each(["worker", "scout"] as const)("%s final answer request has no tools", async (kind) => {
    const f = await fixture(["read", "answer"]);
    const ant = chatAnt(f, kind);
    const input = message(f, ant);
    expect((await ant.runMessage(input)).reply).toBe("answer");
    expect(f.requests[0]?.tools?.length).toBeGreaterThan(0);
    expect(f.requests[1]?.tools ?? []).toEqual([]);
    expect(input.history.filter((m) => m.role === "tool")).toHaveLength(1);
    expect(f.events.filter((e) => e.type === "tool/started")).toHaveLength(1);
  });

  it.each(["worker", "scout"] as const)(
    "%s refuses the extra tool round before dispatch",
    async (kind) => {
      const f = await fixture(["read", "read"]);
      const ant = chatAnt(f, kind);
      const input = message(f, ant);
      await expect(ant.runMessage(input)).rejects.toBeInstanceOf(ModelFailure);
      expect(f.events.filter((e) => e.type === "tool/started")).toHaveLength(1);
      expect(f.events.at(-1)?.type).toBe("turn/failed");
      expect(f.requests[1]?.tools ?? []).toEqual([]);
      const tools = input.history.filter((m) => m.role === "tool");
      expect(tools).toHaveLength(2);
      expect(tools[1]?.content).toContain("未执行");
      expect(ant.readFileState.getEntry(join(f.workspaceRoot, "sample.txt"))).toBeDefined();
    },
  );

  it("zero tool rounds means zero real tool dispatch and a failed card", async () => {
    const f = await fixture(["read"], 0);
    const manager = session(f);
    const current = await manager.start(f.workspaceRoot);
    await expect(manager.send(current.id, "read")).rejects.toBeInstanceOf(ModelFailure);
    expect(f.requests[0]?.tools ?? []).toEqual([]);
    expect(f.events.some((e) => e.type === "tool/started")).toBe(false);
    expect(f.bus.state().tasks[0]?.status).toBe("failed");
    expect(
      manager.get(current.id)?.scout.readFileState.getEntry(join(f.workspaceRoot, "sample.txt")),
    ).toBeUndefined();
  });

  it.each(["worker", "scout"] as const)(
    "%s propagates a real invalid project config before IO",
    async (kind) => {
      const f = await fixture(["answer"]);
      await writeFile(join(f.workspaceRoot, "codant.toml"), "[castes\nscout = broken\n");
      const ant = chatAnt(f, kind);
      const input = message(f, ant);
      await expect(ant.runMessage(input)).rejects.toBeInstanceOf(ConfigError);
      expect(f.fetchImpl).not.toHaveBeenCalled();
      const taskId = f.bus.submit({ title: "invalid config task" }).id;
      await expect(ant.runTask(taskId)).rejects.toBeInstanceOf(ConfigError);
      expect(f.fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("the collector rejects unmarked EOF while retaining the partial text", async () => {
    const history: NeutralMessage[] = [];
    const emitter = new TurnEmitter("fixture", "turn", undefined);
    await expect(
      collectStream(
        stream([{ kind: "text-delta", text: "partial before EOF" }]),
        emitter,
        "fixture",
        history,
      ),
    ).rejects.toMatchObject({ code: "TRANSPORT" });
    expect(history.some((m) => m.content === "partial before EOF")).toBe(true);
  });

  it("the collector merges split usage instead of losing prompt tokens", async () => {
    const result = await collectStream(
      stream([
        { kind: "usage", usage: { inputTokens: 23 } },
        { kind: "usage", usage: { outputTokens: 4 } },
        { kind: "finish", reason: "stop" },
      ]),
      new TurnEmitter("fixture", "turn", undefined),
      "fixture",
    );
    expect(result.usage).toEqual({ inputTokens: 23, outputTokens: 4 });
  });

  it("retains failed stream text and paired unexecuted calls without replacing its cause", async () => {
    const failure = new ModelFailure("TRANSPORT", "fixture transport failure");
    const history: NeutralMessage[] = [];
    await expect(
      collectStream(
        stream([
          { kind: "text-delta", text: "partial before error" },
          {
            kind: "tool-call",
            call: { callId: "read_failed", name: "read_file", arguments: '{"path":"sample.txt"}' },
          },
          { kind: "finish", reason: "error", failure },
        ]),
        new TurnEmitter("fixture", "turn", undefined),
        "fixture",
        history,
      ),
    ).rejects.toBe(failure);
    expect(history.some((m) => m.content === "partial before error")).toBe(true);
    expect(history.find((m) => m.role === "tool")).toMatchObject({
      toolCallId: "read_failed",
      content: expect.stringContaining("未执行"),
    });
  });
});
