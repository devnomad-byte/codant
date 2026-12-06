/** Production Worker, model binding, wire adapters and capacity; no real network or process. */
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, parse, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type * as Http from "node:http";
import type * as Https from "node:https";
import type * as Net from "node:net";
import type * as Tls from "node:tls";
import type * as Dns from "node:dns/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { WorkerAnt } from "../src/ant/worker.js";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
} from "../src/ant/worker-types.js";
import type { PermissionMode } from "../src/ant/permission.js";
import { DEFAULT_SCOUT_LIMITS } from "../src/ant/scout.js";
import type { MemorySummaryProvider } from "../src/ant/scout.js";
import * as GitInfo from "../src/ant/git-info.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { systemClock } from "../src/bus/clock.js";
import { HookEngine } from "../src/hooks.js";
import { ModelClient } from "../src/model/client.js";
import { ModelBudgetOwner } from "../src/model/token-budget.js";
import type { CapacityAttempt } from "../src/model/capacity-owner.js";
import type { ModelRequestLogEvent } from "../src/model/request-log.js";
import type { NeutralMessage, WireType } from "../src/model/types.js";

const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("Hosted permission fixture forbids external process and network IO");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: external.denied,
  spawnSync: external.denied,
  exec: external.denied,
  execSync: external.denied,
  execFile: external.denied,
  execFileSync: external.denied,
  fork: external.denied,
}));
vi.mock("node:http", async (original) => ({
  ...(await original<typeof Http>()),
  request: external.denied,
  get: external.denied,
  createServer: external.denied,
}));
vi.mock("node:https", async (original) => ({
  ...(await original<typeof Https>()),
  request: external.denied,
  get: external.denied,
  createServer: external.denied,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  connect: external.denied,
  createConnection: external.denied,
  createServer: external.denied,
}));
vi.mock("node:tls", async (original) => ({
  ...(await original<typeof Tls>()),
  connect: external.denied,
  createServer: external.denied,
}));
vi.mock("node:dns/promises", async (original) => ({
  ...(await original<typeof Dns>()),
  lookup: external.denied,
}));

type Vendor = "responses" | "anthropic" | "glm";
const settings: Readonly<Record<Vendor, { wire: WireType; baseUrl: string; suffix: string }>> = {
  responses: {
    wire: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    suffix: "/responses",
  },
  anthropic: {
    wire: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    suffix: "/messages",
  },
  glm: {
    wire: "openai-chat-completions",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    suffix: "/chat/completions",
  },
};
const fixtureKey = "hosted-search-test-secret-DO-NOT-LOG";
const keyName = "CODANT_HOSTED_SEARCH_FIXTURE_KEY";

type Owner = {
  readonly worker: WorkerAnt;
  readonly client: ModelClient;
  readonly bus: PheromoneBus;
  readonly hooks: HookEngine;
  readonly budget?: ModelBudgetOwner;
  readonly controller: AbortController;
  readonly tasks: string[];
  readonly responses: Response[];
  readonly log: Readonly<ModelRequestLogEvent>[];
  expectedUnconfirmedTask?: string;
};
const owners = new Set<Owner>();
// The intentionally unknown fixture has only an in-memory fetch substitute, no socket.
// Retain its original physical owner for the lifetime of this test process, never fake closure.
const processRoot = process as NodeJS.Process & { __codantHostedUnconfirmed?: Set<Owner> };
const unconfirmedOwners = (processRoot.__codantHostedUnconfirmed ??= new Set<Owner>());
const runs = new Set<Promise<unknown>>();
const releases = new Set<() => void>();
let cleanupFailure: AggregateError | undefined;
let fixtureDir = "";

function own<T>(operation: Promise<T>): Promise<T> {
  runs.add(operation);
  void operation.catch(() => undefined);
  return operation;
}

function gate() {
  const entered = Promise.withResolvers<undefined>();
  const waiting = Promise.withResolvers<undefined>();
  const release = () => {
    releases.delete(release);
    waiting.resolve(undefined);
  };
  releases.add(release);
  return {
    entered: entered.promise,
    enter: () => entered.resolve(undefined),
    wait: waiting.promise,
    release,
  };
}

async function waitForGate(g: ReturnType<typeof gate>, run: Promise<unknown>): Promise<void> {
  await Promise.race([
    g.entered,
    run.then(() => {
      throw new Error("Original Worker returned before the selected controlled boundary");
    }),
  ]);
}

beforeEach(() => {
  if (cleanupFailure !== undefined) throw cleanupFailure;
  if (owners.size || runs.size || releases.size)
    throw new Error("Previous hosted fixture retained");
  const supplied = process.env.CODANT_ACCEPTANCE_FIXTURE;
  if (supplied === undefined || !isAbsolute(supplied))
    throw new Error("Set CODANT_ACCEPTANCE_FIXTURE to a dedicated absolute D-drive directory");
  const parent = resolve(supplied);
  if (process.platform === "win32" && parse(parent).root.toLowerCase() !== "d:\\")
    throw new Error("Hosted permission fixtures must remain on D drive");
  if (!statSync(parent).isDirectory()) throw new Error("Original fixture directory is missing");
  fixtureDir = mkdtempSync(join(parent, "codant-hosted-permission-"));
  const temp = join(fixtureDir, "temp"),
    data = join(fixtureDir, "data");
  mkdirSync(temp);
  mkdirSync(data);
  vi.stubEnv("TEMP", temp);
  vi.stubEnv("TMP", temp);
  vi.stubEnv("TMPDIR", temp);
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubEnv(keyName, fixtureKey);
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
  vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
});

afterEach(async () => {
  if (cleanupFailure !== undefined) throw cleanupFailure;
  const failures: unknown[] = [];
  for (const release of [...releases]) release();
  for (const owner of owners) {
    owner.controller.abort(new Error("Original hosted fixture closing"));
    try {
      owner.worker.stopSandbox();
    } catch (cause) {
      failures.push(cause);
    }
  }
  await Promise.allSettled([...runs]);
  for (const owner of owners) {
    try {
      await owner.worker.drainSandbox();
      owner.worker.assertSandboxSettled();
      const reads = await owner.worker.readResources.drain();
      const images = await owner.worker.imageFiles.drain();
      if (reads.length || images.length) throw new AggregateError([...reads, ...images]);
      owner.worker.readResources.assertSettled(owner.worker);
      owner.worker.imageFiles.assertSettled(owner.worker);
      owner.hooks.close();
      await owner.hooks.drain();
      owner.budget?.close();
      owner.client.close();
      if (owner.expectedUnconfirmedTask === undefined) {
        await owner.client.drain();
        if (owner.client.hasActiveWork) throw new Error("Original model capacity still active");
      } else {
        const taskId = owner.expectedUnconfirmedTask;
        const snapshot = owner.client.capacitySnapshot();
        expect(owner.client.hasActiveWork).toBe(true);
        expect(snapshot.bodies.count).toBeGreaterThan(0);
        expect(
          snapshot.requests.some(
            (entry) =>
              entry.context.taskId === taskId &&
              (entry.phase === "sent" || entry.phase === "closing"),
          ),
        ).toBe(true);
        expect(
          owner.log.some(
            (event) =>
              event.taskId === taskId &&
              event.phase === "logical-finished" &&
              event.sent &&
              event.resourcesClosed === false &&
              event.outcome === "unknown",
          ),
        ).toBe(true);
        expect(unconfirmedOwners.has(owner)).toBe(true);
      }
      for (const response of owner.responses) {
        expect(response.bodyUsed).toBe(true);
        expect(response.body?.locked).toBe(false);
      }
      for (const taskId of owner.tasks) {
        const state = owner.bus.taskGet(taskId).task.status;
        if (state === "claimed" || state === "running") owner.bus.cancel(taskId, "fixture closed");
      }
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (external.denied.mock.calls.length !== 0)
    failures.push(new Error("Unexpected external process or network path was attempted"));
  if (failures.length) {
    cleanupFailure = new AggregateError(failures, "Original hosted fixture owners retained");
    throw cleanupFailure;
  }
  owners.clear();
  runs.clear();
  releases.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  // Retain this test's own D-drive fixture and all history; no deletion or cleanup scripts.
});

function answer(vendor: Vendor, stream: boolean): Response {
  if (!stream && vendor === "glm")
    return Response.json({
      choices: [{ message: { content: "fixture answer" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    });
  const frames: unknown[] =
    vendor === "responses"
      ? [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: {
              id: "answer-1",
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "", annotations: [] }],
            },
          },
          {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: "answer-1",
            content_index: 0,
            delta: "fixture answer",
          },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              id: "answer-1",
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "fixture answer", annotations: [] }],
            },
          },
          {
            type: "response.completed",
            response: {
              status: "completed",
              model: "fixture-model",
              output: [
                {
                  id: "answer-1",
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "fixture answer" }],
                },
              ],
              usage: { input_tokens: 4, output_tokens: 2 },
            },
          },
        ]
      : vendor === "anthropic"
        ? [
            { type: "message_start", message: { usage: { input_tokens: 4 } } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "fixture answer" },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 2 },
            },
            { type: "message_stop" },
          ]
        : [
            {
              choices: [{ delta: { content: "fixture answer" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 4, completion_tokens: 2 },
            },
            "[DONE]",
          ];
  return new Response(
    frames
      .map((frame) => `data: ${typeof frame === "string" ? frame : JSON.stringify(frame)}\n\n`)
      .join(""),
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

function fixture(vendor: Vendor = "responses", withBudget = false, memory?: MemorySummaryProvider) {
  const directory = mkdtempSync(join(fixtureDir, "owner-"));
  const workspace = join(directory, "workspace"),
    configFile = join(directory, "config.toml");
  mkdirSync(workspace);
  mkdirSync(join(workspace, ".git"));
  let baseUrl = settings[vendor].baseUrl,
    model = "fixture-model",
    domain = "docs.example.com";
  let searchEnabled = true,
    mode: PermissionMode = "confirm";
  const writeConfig = () =>
    writeFileSync(
      configFile,
      [
        'default_model = "fixture"',
        "[providers.fixture]",
        `type = "${settings[vendor].wire}"`,
        `base_url = "${baseUrl}"`,
        `api_key_env = "${keyName}"`,
        "request_max_retries = 0",
        "[models.fixture]",
        'provider = "fixture"',
        `model = "${model}"`,
        "context_window = 32768",
        'capabilities = ["streaming", "tool_use", "web_search"]',
        "[web_search]",
        `enabled = ${String(searchEnabled)}`,
        'mode = "hosted"',
        `allowed_domains = ["${domain}"]`,
      ].join("\n") + "\n",
    );
  writeConfig();
  const bus = new PheromoneBus(systemClock());
  const controller = new AbortController(),
    hooks = new HookEngine(undefined);
  const requests: {
    url: string;
    body: Record<string, unknown>;
    redirect: RequestRedirect | undefined;
  }[] = [];
  const responses: Response[] = [];
  const log: Readonly<ModelRequestLogEvent>[] = [];
  const approvals: { tool: string; path: string; preview?: string }[] = [];
  let decide: (request: ApprovalRequest) => Promise<ApprovalDecision> = async () => "approved";
  let fetchGate: ReturnType<typeof gate> | undefined;
  let onSent: (() => void) | undefined;
  let failFetchSynchronously = false;
  const fetchImpl: typeof fetch = (input, init) => {
    if (
      String(input) !== `${baseUrl}${settings[vendor].suffix}` ||
      init?.method !== "POST" ||
      typeof init.body !== "string"
    )
      return external.denied();
    const body = JSON.parse(init.body) as Record<string, unknown>;
    requests.push({ url: String(input), body, redirect: init.redirect });
    if (failFetchSynchronously) throw new TypeError("controlled physical fetch failure");
    return (async () => {
      fetchGate?.enter();
      if (fetchGate !== undefined) await fetchGate.wait;
      const response = answer(vendor, body.stream === true);
      responses.push(response);
      return response;
    })();
  };
  const client = new ModelClient({
    configFile,
    authFile: join(directory, "auth.toml"),
    fetchImpl,
    requestLog: {
      runtimeId: randomUUID(),
      emit: (event) => {
        log.push(event);
        if (event.phase === "sent") onSent?.();
      },
    },
  });
  const approvalHandler: ApprovalHandler = async (request) => {
    const execution = request.execution;
    const identity =
      execution === undefined
        ? undefined
        : {
            approvalId: request.approvalId,
            ownerId: "fixture-owner",
            actionId: execution.actionId,
            agentId: execution.agentId,
            generation: execution.generation,
            fingerprint: execution.fingerprint,
          };
    if (execution !== undefined && identity !== undefined && execution.grantId !== undefined) {
      bus.recordSessionGrant(execution.taskId, { ...identity, grantId: execution.grantId });
      return "approved_for_session";
    }
    approvals.push({
      tool: request.tool,
      path: request.path,
      ...(request.preview === undefined ? {} : { preview: request.preview }),
    });
    if (execution !== undefined && identity !== undefined)
      bus.requestApproval(execution.taskId, identity);
    const decision = await decide(request);
    if (execution !== undefined && identity !== undefined)
      bus.decideApproval(execution.taskId, { ...identity, decision });
    return decision;
  };
  const budget = withBudget ? new ModelBudgetOwner(bus) : undefined;
  const worker = new WorkerAnt({
    bus,
    modelClient: client,
    workspaceRoot: workspace,
    id: "hosted-worker",
    hooks,
    getMode: () => mode,
    approvalHandler,
    signal: controller.signal,
    ...(budget === undefined ? {} : { budgetOwner: budget }),
    ...(memory === undefined ? {} : { memory }),
    limits: { ...DEFAULT_SCOUT_LIMITS, maxToolRounds: 2, maxTurns: 2 },
  });
  const tasks: string[] = [];
  const owner: Owner = {
    worker,
    client,
    bus,
    hooks,
    controller,
    tasks,
    responses,
    log,
    ...(budget === undefined ? {} : { budget }),
  };
  owners.add(owner);
  const startMessage = (sessionId = "fixture-session") => {
    const task = bus.submit({ title: "fixture question" });
    tasks.push(task.id);
    const lease = bus.claim(task.id, worker.id);
    const history: NeutralMessage[] = [];
    return {
      taskId: task.id,
      history,
      result: own(
        worker.runMessage({
          sessionId,
          taskId: task.id,
          generation: lease.generation,
          text: "fixture question",
          projectDoc: { content: "", files: [], truncated: false },
          history,
          signal: controller.signal,
        }),
      ),
    };
  };
  const startTask = () => {
    const task = bus.submit({ title: "fixture task", acceptance: "answer" });
    tasks.push(task.id);
    const history: NeutralMessage[] = [];
    return {
      taskId: task.id,
      history,
      result: own(
        worker.runTask(task.id, false, { history, persistHistory: async () => undefined }),
      ),
    };
  };
  return {
    bus,
    client,
    worker,
    budget,
    requests,
    log,
    approvals,
    startMessage,
    startTask,
    setMode: (next: PermissionMode) => {
      mode = next;
    },
    setDecision: (next: (request: ApprovalRequest) => Promise<ApprovalDecision>) => {
      decide = next;
    },
    setFetchGate: (next: ReturnType<typeof gate>) => {
      fetchGate = next;
    },
    onSent: (next: () => void) => {
      onSent = next;
    },
    throwFromFetch: () => {
      failFetchSynchronously = true;
    },
    expectUnconfirmed: (taskId: string) => {
      if (!tasks.includes(taskId)) throw new Error("Unconfirmed task does not belong to fixture");
      owner.expectedUnconfirmedTask = taskId;
      unconfirmedOwners.add(owner);
    },
    configure: (next: { baseUrl?: string; model?: string; domain?: string; enabled?: boolean }) => {
      baseUrl = next.baseUrl ?? baseUrl;
      model = next.model ?? model;
      domain = next.domain ?? domain;
      searchEnabled = next.enabled ?? searchEnabled;
      writeConfig(); // Only this new fixture's own config changes; no history is rewritten.
    },
  };
}

it.each(["responses", "anthropic", "glm"] as const)(
  "uses the real %s adapter only after session confirm approval, while plan sends nothing",
  async (vendor) => {
    const f = fixture(vendor);
    f.setMode("plan");
    await expect(f.startMessage().result).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
    expect(f.approvals).toHaveLength(0);
    f.setMode("confirm");
    await expect(f.startMessage().result).resolves.toMatchObject({ reply: "fixture answer" });
    expect(f.approvals).toHaveLength(1);
    const shown = JSON.stringify(f.approvals[0]);
    expect(shown).toContain("fixture-model");
    expect(shown).toContain("docs.example.com");
    expect(shown).toMatch(/厂商|服务商|提供商/u);
    expect(shown).toMatch(/查询|搜索词/u);
    expect(shown).toMatch(/会话|后续/u);
    expect(shown).not.toContain(fixtureKey);
    if (vendor === "glm") {
      expect(shown).toContain("智谱固定启用搜索并请求返回搜索结果");
      expect(shown).toContain("recency=noLimit 时不发送时间过滤");
    }
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.redirect).toBe("error");
    expect(JSON.stringify(f.requests[0]?.body.tools)).toContain("web_search");
    expect(JSON.stringify(f.requests[0]?.body.tools)).toContain("docs.example.com");
    if (vendor === "glm") {
      const tools = f.requests[0]?.body.tools as
        { type: string; web_search?: { search_prompt?: string } }[] | undefined;
      const prompt = tools?.find((tool) => tool.type === "web_search")?.web_search?.search_prompt;
      expect(prompt).toBeTruthy();
      expect(f.approvals[0]?.preview).toContain(prompt);
      expect(f.approvals[0]?.preview).toContain("search_prompt");
    }
  },
);

it("applies the same plan and confirm gate to the actual Task model loop", async () => {
  const f = fixture();
  f.setMode("plan");
  await expect(f.startTask().result).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  f.setMode("confirm");
  await expect(f.startTask().result).resolves.toMatchObject({
    kind: "answer",
    reply: "fixture answer",
  });
  expect(f.approvals).toHaveLength(1);
  expect(f.requests).toHaveLength(1);
});

it("does not send or remember an approval returned after the original mode tightens", async () => {
  const f = fixture(),
    held = gate();
  f.setDecision(async () => {
    held.enter();
    await held.wait;
    return "approved_for_session";
  });
  const run = f.startMessage();
  try {
    await waitForGate(held, run.result);
    f.setMode("plan");
  } finally {
    held.release();
  }
  await expect(run.result).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  f.setMode("confirm");
  f.setDecision(async () => "denied");
  await expect(f.startMessage().result).rejects.toThrow();
  expect(f.approvals).toHaveLength(2);
  expect(f.requests).toHaveLength(0);
});

it("does not send a selected history message mutated while the original approval waits", async () => {
  const f = fixture(),
    held = gate();
  f.setDecision(async () => {
    held.enter();
    await held.wait;
    return "approved";
  });
  const run = f.startMessage();
  try {
    await waitForGate(held, run.result);
    const selected = run.history.at(-1);
    if (selected?.role !== "user" || selected.content !== "fixture question")
      throw new Error("Original selected user history is missing");
    Object.assign(selected, { content: "fixture question changed during approval" });
  } finally {
    held.release();
  }
  await expect(run.result).rejects.toThrow(/内容已变化|请求.*变化/u);
  expect(f.requests).toHaveLength(0);
  expect(
    f.log.some((event) => event.taskId === run.taskId && (event.phase === "sent" || event.sent)),
  ).toBe(false);
});

it("rechecks a queued model request against live permission after real capacity becomes available", async () => {
  const f = fixture(),
    bound = await f.client.bind("fixture"),
    ref = f.client.capacityFor(bound);
  const held: CapacityAttempt[] = [];
  const release = () => {
    releases.delete(release);
    for (const attempt of held.splice(0)) ref.owner.refundUnsent(attempt);
  };
  releases.add(release);
  try {
    for (let i = 0; i < 4; i++) {
      const request = ref.owner.createRequest(ref.binding, {
        purpose: "conversation",
        sessionId: `holder-${i}`,
        demand: { kind: "token-free" },
      });
      held.push(await ref.owner.acquire(request));
    }
    f.setMode("auto");
    const run = f.startMessage();
    await vi.waitFor(
      () =>
        expect(
          ref.owner
            .snapshot()
            .requests.some((item) => item.phase === "queued" && item.context.taskId === run.taskId),
        ).toBe(true),
      { timeout: 5_000, interval: 10 },
    );
    f.setMode("plan");
    release();
    await expect(run.result).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
    expect(ref.owner.snapshot().requests).toHaveLength(0);
    expect(ref.owner.snapshot().bodies.count).toBe(0);
  } finally {
    release();
  }
});

it("rechecks after the original budget reservation without claiming an unsent refund", async () => {
  const f = fixture("responses", true),
    budget = f.budget;
  if (budget === undefined) throw new Error("Original shared budget missing");
  const original = budget.scope.bind(budget);
  vi.spyOn(budget, "scope").mockImplementation((taskId, purpose) => {
    const scope = original(taskId, purpose);
    return {
      ...scope,
      reserve: (bound, request) => {
        const ticket = scope.reserve(bound, request);
        f.setMode("plan");
        return ticket;
      },
    };
  });
  f.setMode("auto");
  const run = f.startMessage();
  await expect(run.result).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  expect(budget.snapshot(run.taskId).unknownReserved).toBeGreaterThan(0);
  expect(f.client.capacitySnapshot().bodies.count).toBe(0);
  expect(
    f.log.some((event) => event.taskId === run.taskId && (event.phase === "sent" || event.sent)),
  ).toBe(false);
});

it("rechecks hosted permission after the final memory getter synchronously tightens mode", async () => {
  let armed = false;
  let triggered = false;
  let tighten = (): void => undefined;
  const memory: MemorySummaryProvider = {
    get readEnabled() {
      if (armed) {
        armed = false;
        triggered = true;
        tighten();
      }
      return true;
    },
    summaryFor: async () => "safe fixture memory",
  };
  const f = fixture("responses", true, memory),
    budget = f.budget;
  if (budget === undefined) throw new Error("Original shared budget missing");
  tighten = () => f.setMode("plan");
  const original = budget.scope.bind(budget);
  vi.spyOn(budget, "scope").mockImplementation((taskId, purpose) => {
    const scope = original(taskId, purpose);
    return {
      ...scope,
      reserve: (bound, request) => {
        const ticket = scope.reserve(bound, request);
        armed = true;
        return ticket;
      },
    };
  });
  f.setMode("auto");
  const run = f.startMessage();
  await expect(run.result).rejects.toThrow();
  expect(triggered).toBe(true);
  expect(f.requests).toHaveLength(0);
  expect(
    f.log.some((event) => event.taskId === run.taskId && (event.phase === "sent" || event.sent)),
  ).toBe(false);
  expect(budget.snapshot(run.taskId).unknownReserved).toBeGreaterThan(0);
});

it("passes redirect error to the real hosted model transport", async () => {
  const f = fixture();
  await expect(f.startMessage().result).resolves.toMatchObject({ reply: "fixture answer" });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]?.redirect).toBe("error");
});

it("publishes sent only after fetch starts, even if the log observer tightens permission", async () => {
  const f = fixture();
  let fetchCountAtSent = -1;
  f.setMode("auto");
  f.onSent(() => {
    fetchCountAtSent = f.requests.length;
    f.setMode("plan");
  });
  const run = f.startMessage();
  await expect(run.result).resolves.toMatchObject({ reply: "fixture answer" });
  expect(fetchCountAtSent).toBe(1);
  expect(
    f.log.filter((event) => event.taskId === run.taskId && event.phase === "sent"),
  ).toHaveLength(1);
  expect(
    run.history.some(
      (item) => item.role === "assistant" && item.content.includes("fixture answer"),
    ),
  ).toBe(true);
});

it("records a synchronous fetch throw as one attempted, unconfirmed hosted request", async () => {
  const f = fixture();
  f.setMode("auto");
  f.throwFromFetch();
  const run = f.startMessage();
  f.expectUnconfirmed(run.taskId);
  await expect(run.result).rejects.toMatchObject({ hostedSearchUnconfirmed: true });
  expect(f.requests).toHaveLength(1);
  expect(
    f.log.filter((event) => event.taskId === run.taskId && event.phase === "sent"),
  ).toHaveLength(1);
});

it("keeps a response already dispatched before a later permission reduction", async () => {
  const f = fixture(),
    held = gate();
  f.setMode("auto");
  f.setFetchGate(held);
  const run = f.startMessage();
  try {
    await waitForGate(held, run.result);
    expect(f.requests).toHaveLength(1);
    f.setMode("plan");
  } finally {
    held.release();
  }
  await expect(run.result).resolves.toMatchObject({ reply: "fixture answer" });
  expect(f.requests).toHaveLength(1);
  expect(
    run.history.some(
      (item) => item.role === "assistant" && item.content.includes("fixture answer"),
    ),
  ).toBe(true);
});

it("scopes a session grant to the original session, source, settings and credential", async () => {
  const f = fixture();
  f.setDecision(async () => "approved_for_session");
  await f.startMessage("session-a").result;
  await f.startMessage("session-a").result;
  expect(f.approvals).toHaveLength(1);
  f.configure({ domain: "other.example.com" });
  await f.startMessage("session-a").result;
  expect(f.approvals).toHaveLength(2);
  f.configure({ model: "different-model" });
  await f.startMessage("session-a").result;
  expect(f.approvals).toHaveLength(3);
  f.configure({ baseUrl: "https://another-compatible.example/v1" });
  await f.startMessage("session-a").result;
  expect(f.approvals).toHaveLength(4);
  vi.stubEnv(keyName, "different-fixture-secret");
  await f.startMessage("session-a").result;
  expect(f.approvals).toHaveLength(5);
  await f.startMessage("session-b").result;
  expect(f.approvals).toHaveLength(6);
  await f.startTask().result;
  expect(f.approvals).toHaveLength(7);
  expect(JSON.stringify(f.approvals)).not.toContain(fixtureKey);
  expect(JSON.stringify(f.approvals)).not.toContain("different-fixture-secret");
});

it("does not ask for permission on an ordinary model request with hosted search disabled", async () => {
  const f = fixture();
  f.configure({ enabled: false });
  f.setMode("confirm");
  await expect(f.startMessage().result).resolves.toMatchObject({ reply: "fixture answer" });
  expect(f.approvals).toHaveLength(0);
  expect(JSON.stringify(f.requests[0]?.body.tools) ?? "").not.toContain("web_search");
});
