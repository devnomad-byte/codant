/** DDD18 §3/C3：WorkerAnt 搜索接线——计划解析、工具注入、searchCalls 入历史、Kimi 路由（全注入，零网络）。 */
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PheromoneBus, systemClock } from "../src/bus/index.js";
import { WorkerAnt } from "../src/ant/worker.js";
import type { ApprovalHandler } from "../src/ant/worker.js";
import type { PermissionMode } from "../src/ant/permission.js";
import { KIMI_SEARCH_TOOL } from "../src/search/plan.js";
import type { SearchPlan } from "../src/search/plan.js";
import { ModelFailure } from "../src/model/types.js";
import type {
  BoundModel,
  HostedToolSpec,
  ModelRequest,
  NeutralResult,
  NeutralStreamEvent,
  ToolSpec,
  WireAdapter,
} from "../src/model/types.js";
import type { ModelClient } from "../src/model/client.js";
import type { ModelCapacityReference } from "../src/model/client.js";
import type { ModelBudgetScope, ModelBudgetTicket } from "../src/model/token-budget.js";
import type { ModelRequestLogEvent, ModelRequestLogObserver } from "../src/model/request-log.js";
import { ModelCapacityOwner } from "../src/model/capacity-owner.js";
import { resolveCapacityConfig } from "../src/model/capacity-config.js";
import { HookEngine } from "../src/hooks.js";
import { NetworkAccess } from "../src/sandbox/network-access.js";
import { projectDocConfigSchema } from "../src/context/project-doc-config.js";
import * as GitInfo from "../src/ant/git-info.js";

const external = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in search Worker fixture");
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
type Owner = {
  worker: WorkerAnt;
  controller: AbortController;
  capacity: ModelCapacityOwner;
  bus: PheromoneBus;
  taskId: string;
  responses: Response[];
  expectedUnconfirmedLog?: readonly Readonly<ModelRequestLogEvent>[];
};
const owners = new Set<Owner>();
// This fixture's throw is in-memory only; retain the original unknown owner until process exit.
const processRoot = process as NodeJS.Process & { __codantSearchUnconfirmed?: Set<Owner> };
const unconfirmedOwners = (processRoot.__codantSearchUnconfirmed ??= new Set<Owner>());
const capacities = new Set<ModelCapacityOwner>();
const networks = new Set<NetworkAccess>();
const runs = new Set<Promise<unknown>>();
const releases = new Set<() => void>();
let blockedCleanup: AggregateError | undefined;
let workspace: string;

function gate() {
  let resolve!: () => void;
  const waiting = new Promise<void>((done) => {
    resolve = done;
  });
  const release = () => {
    releases.delete(release);
    resolve();
  };
  releases.add(release);
  return { waiting, release };
}

function own<T>(run: Promise<T>): Promise<T> {
  runs.add(run);
  void run.catch(() => undefined);
  return run;
}

beforeEach(() => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  if (owners.size || capacities.size || networks.size || runs.size || releases.size)
    throw new Error("Original search owners retained");
  const root = mkdtempSync(
    join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "codant-search-worker-"),
  );
  workspace = join(root, "workspace");
  const data = join(root, "data");
  mkdirSync(data);
  mkdirSync(workspace);
  mkdirSync(join(workspace, ".git"));
  writeFileSync(join(workspace, "AGENTS.md"), "Safe search fixture.\n", { flag: "wx" });
  vi.stubEnv("CODANT_DATA_DIR", data);
  vi.stubGlobal("fetch", external.denied);
  external.denied.mockClear();
  vi.spyOn(GitInfo, "collectGitInfo").mockResolvedValue(undefined);
});
afterEach(async () => {
  if (blockedCleanup !== undefined) throw blockedCleanup;
  const failures: unknown[] = [];
  for (const release of [...releases]) release();
  for (const owner of owners) {
    owner.controller.abort(new Error("Search fixture cleanup"));
    try {
      owner.worker.stopSandbox();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const capacity of capacities) {
    try {
      capacity.close();
    } catch (error) {
      failures.push(error);
    }
  }
  // The case observes the business result; keep its original Promise until physical owners settle.
  await Promise.allSettled(runs);
  for (const owner of owners) {
    try {
      await owner.worker.drainSandbox();
      owner.worker.assertSandboxSettled();
      const readFailures = await owner.worker.readResources.drain();
      const imageFailures = await owner.worker.imageFiles.drain();
      if (readFailures.length || imageFailures.length)
        throw new AggregateError([...readFailures, ...imageFailures]);
      owner.worker.readResources.assertSettled(owner.worker);
      owner.worker.imageFiles.assertSettled(owner.worker);
      for (const response of owner.responses) {
        expect(response.bodyUsed).toBe(true);
        expect(response.body?.locked).toBe(false);
      }
      if (owner.bus.taskGet(owner.taskId).task.status === "claimed")
        owner.bus.cancel(owner.taskId, "Search fixture host closes original task");
    } catch (error) {
      failures.push(error);
    }
  }
  for (const capacity of capacities) {
    try {
      const owner = [...owners].find((item) => item.capacity === capacity);
      if (owner?.expectedUnconfirmedLog !== undefined) {
        const snapshot = capacity.snapshot();
        expect(capacity.hasActiveWork).toBe(true);
        expect(snapshot.bodies.count).toBeGreaterThan(0);
        expect(
          snapshot.requests.some(
            (entry) =>
              entry.context.taskId === owner.taskId &&
              (entry.phase === "sent" || entry.phase === "closing"),
          ),
        ).toBe(true);
        expect(
          owner.expectedUnconfirmedLog.some(
            (event) =>
              event.taskId === owner.taskId &&
              event.phase === "logical-finished" &&
              event.sent &&
              event.resourcesClosed === false &&
              event.outcome === "unknown",
          ),
        ).toBe(true);
        expect(unconfirmedOwners.has(owner)).toBe(true);
        continue;
      }
      await capacity.drain();
      expect(capacity.hasActiveWork).toBe(false);
      expect(capacity.snapshot()).toMatchObject({
        status: "closed",
        requests: [],
        bodies: { count: 0, bytes: 0 },
      });
    } catch (error) {
      failures.push(error);
    }
  }
  for (const network of networks) {
    try {
      network.close();
      await network.drain();
      expect(network.snapshot.state).toBe("closed");
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) {
    blockedCleanup = new AggregateError(failures, "Original search owners retained");
    throw blockedCleanup;
  }
  owners.clear();
  capacities.clear();
  networks.clear();
  runs.clear();
  try {
    expect(external.denied).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
  // New D fixture files and histories are retained; no deletion or timer wipe.
});

interface Harness {
  worker: WorkerAnt;
  requests: ModelRequest[];
  history: Parameters<WorkerAnt["runMessage"]>[0]["history"];
  searchFetchCalls: { url: string; body: Record<string, unknown> }[];
  taskId: string;
  generation: number;
  capacity: ModelCapacityOwner;
  controller: AbortController;
  responses: Response[];
  setMode: (mode: PermissionMode) => void;
  expectUnconfirmed: (log: readonly Readonly<ModelRequestLogEvent>[]) => void;
}

function makeHarness(options: {
  plan: SearchPlan;
  script: NeutralStreamEvent[][];
  provider?: string;
  wire?: BoundModel["wire"];
  baseUrl?: string;
  planThrows?: Error;
  mode?: PermissionMode;
  approvalHandler?: ApprovalHandler;
  fetchGate?: Promise<void>;
  budgetScope?: ModelBudgetScope;
  requestLog?: ModelRequestLogObserver;
  fetchThrowsSynchronously?: boolean;
  network?: NetworkAccess;
  taskAnswer?: boolean;
}): Harness {
  const requests: ModelRequest[] = [];
  const searchFetchCalls: { url: string; body: Record<string, unknown> }[] = [];
  const responses: Response[] = [];
  let call = 0;
  const bound: BoundModel = {
    alias: "m",
    provider: options.provider ?? "moonshot",
    wire: options.wire ?? "openai-chat-completions",
    baseUrl: options.baseUrl ?? "https://api.moonshot.ai/v1",
    model: "test-model",
    apiKey: "test",
    retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 },
    contextWindow: 128_000,
    ...(options.budgetScope === undefined ? {} : { budgetScope: options.budgetScope }),
  };
  const adapter: WireAdapter = {
    wire: bound.wire,
    async complete(_bound, request): Promise<NeutralResult> {
      if (!options.taskAnswer || _bound !== bound || call++ !== 0)
        throw new Error("complete 不应被调用");
      requests.push(request);
      return { text: "答", toolCalls: [], usage: {}, finishReason: "stop", model: bound.model };
    },
    async *stream(_bound, request): AsyncIterable<NeutralStreamEvent> {
      if (_bound !== bound || call >= options.script.length)
        throw new Error("Unexpected model source or extra search fixture turn");
      requests.push(request);
      const events = options.script[call] ?? [];
      call += 1;
      for (const event of events) yield event;
    },
  };
  const bus = new PheromoneBus(systemClock());
  const task = bus.submit({ title: "t", acceptance: "a" });
  const capacity = new ModelCapacityOwner(undefined, options.requestLog);
  capacities.add(capacity);
  capacity.apply(
    1,
    resolveCapacityConfig(
      undefined,
      { [bound.provider]: { base_url: bound.baseUrl } },
      { [bound.alias]: { provider: bound.provider } },
    ),
  );
  const reference: ModelCapacityReference = Object.freeze({
    owner: capacity,
    binding: capacity.bind({ kind: "model", name: bound.alias }),
    configRevision: 1,
    context: Object.freeze({
      purpose: "conversation",
      sessionId: "s1",
      taskId: task.id,
      rootTaskId: task.rootTaskId,
    }),
  });
  const modelClient = {
    async readProjectDocConfig() {
      return projectDocConfigSchema.parse({});
    },
    async bind() {
      return bound;
    },
    adapterFor(snapshot: BoundModel) {
      if (snapshot !== bound) throw new Error("Original model binding changed");
      return adapter;
    },
    capacityFor(snapshot: BoundModel) {
      if (snapshot !== bound) throw new Error("Original search capacity source changed");
      return reference;
    },
    async resolveWebSearch(snapshot: BoundModel) {
      if (snapshot !== bound) throw new Error("Original search plan source changed");
      if (options.planThrows !== undefined) throw options.planThrows;
      return options.plan;
    },
  } as unknown as ModelClient;
  const controller = new AbortController();
  let liveMode = options.mode ?? "full";
  const worker = new WorkerAnt({
    bus,
    modelClient,
    workspaceRoot: workspace,
    getMode: () => liveMode,
    ...(options.approvalHandler === undefined ? {} : { approvalHandler: options.approvalHandler }),
    hooks: new HookEngine(undefined),
    signal: controller.signal,
    ...(options.network === undefined ? {} : { network: options.network }),
    searchFetch: (input, init) => {
      searchFetchCalls.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      if (options.fetchThrowsSynchronously) throw new Error("In-memory fetch threw synchronously");
      return (async () => {
        if (options.fetchGate !== undefined) await options.fetchGate;
        const response = new Response(
          JSON.stringify({
            search_results: [
              {
                title: "R",
                url: "https://r.com",
                snippet: "s",
                date: "",
                authority: "",
                site_name: "",
                text: "",
                chunks: [{ text: "原始 Pro 搜索片段" }],
              },
            ],
          }),
          { status: 200 },
        );
        responses.push(response);
        return response;
      })();
    },
  });
  const owner: Owner = { worker, controller, capacity, bus, taskId: task.id, responses };
  owners.add(owner);
  const lease = bus.claim(task.id, worker.id);
  return {
    worker,
    requests,
    history: [],
    searchFetchCalls,
    taskId: task.id,
    generation: lease.generation,
    capacity,
    controller,
    responses,
    setMode: (mode) => {
      liveMode = mode;
    },
    expectUnconfirmed: (log) => {
      owner.expectedUnconfirmedLog = log;
      unconfirmedOwners.add(owner);
    },
  };
}

describe("local web fetch availability in actual Worker requests", () => {
  it.each(["message", "task"] as const)(
    "%s projects ordinary tool declarations using the current permission mode",
    async (entry) => {
      for (const mode of ["plan", "confirm"] as const) {
        const network = new NetworkAccess({ mode: "full" }, "fixture", () => undefined);
        networks.add(network);
        const h = makeHarness({
          plan: {
            mode: "client-kimi",
            tool: KIMI_SEARCH_TOOL,
            tier: "pro",
            limit: 7,
            includeContent: false,
          },
          mode,
          network,
          script: [
            [
              { kind: "text-delta", text: "答" },
              { kind: "finish", reason: "stop" },
            ],
          ],
          taskAnswer: entry === "task",
        });
        await own(
          entry === "message"
            ? h.worker.runMessage(runInput(h, "inspect"))
            : h.worker.runTask(h.taskId, true),
        );
        expect(h.requests).toHaveLength(1);
        const names = h.requests[0]?.tools?.flatMap((tool) => ("name" in tool ? [tool.name] : []));
        expect(names).toEqual(
          expect.arrayContaining(["read_file", "grep", "git_status", "memory_search"]),
        );
        for (const tool of [
          "bash",
          "write_file",
          "apply_patch",
          "update_plan",
          "web_fetch",
          "web_search",
        ])
          expect(names?.includes(tool), tool).toBe(mode === "confirm");
        expect(h.searchFetchCalls).toHaveLength(0);
      }
    },
  );

  it.each(["message", "task"] as const)(
    "%s respects the original network policy",
    async (entry) => {
      for (const mode of ["missing", "off", "full"] as const) {
        const network =
          mode === "missing" ? undefined : new NetworkAccess({ mode }, "fixture", () => undefined);
        if (network !== undefined) networks.add(network);
        const h = makeHarness({
          plan: { mode: "none", reason: "fixture" },
          script: [
            [
              { kind: "text-delta", text: "答" },
              { kind: "finish", reason: "stop" },
            ],
          ],
          taskAnswer: entry === "task",
          ...(network === undefined ? {} : { network }),
        });
        const pending =
          entry === "message"
            ? h.worker.runMessage(runInput(h, "inspect"))
            : h.worker.runTask(h.taskId, true);
        await own(pending);
        expect(h.requests).toHaveLength(1);
        const request = h.requests[0];
        expect(request?.tools?.some((tool) => "name" in tool && tool.name === "web_fetch")).toBe(
          mode === "full",
        );
        const system = request?.messages
          .filter((item) => item.role === "system")
          .map((item) => item.content)
          .join("\n");
        if (mode === "full") expect(system).not.toContain("内置 web_fetch 不可用");
        else expect(system).toContain("内置 web_fetch 不可用");
      }
    },
  );
});

function runInput(harness: Harness, text: string): Parameters<WorkerAnt["runMessage"]>[0] {
  return {
    sessionId: "s1",
    taskId: harness.taskId,
    generation: harness.generation,
    text,
    projectDoc: { content: "", files: [], truncated: false },
    history: harness.history,
    signal: harness.controller.signal,
  };
}

describe("W70 hosted 计划接线", () => {
  it("hosted 工具注入请求 tools；searchCalls 进 assistant 历史", async () => {
    // Zhipu Chat declares the hosted tool; Responses emits the separate hosted-call record.
    const zhipu = makeHarness({
      plan: {
        mode: "hosted",
        tool: { type: "web_search", vendor: "zhipu", settings: { engine: "search_std", count: 5 } },
      },
      provider: "bigmodel",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      script: [
        [
          { kind: "text-delta", text: "答" },
          { kind: "finish", reason: "stop" },
        ],
      ],
    });
    const zhipuRun = zhipu.worker.runMessage(runInput(zhipu, "你好"));
    runs.add(zhipuRun);
    void zhipuRun.catch(() => undefined);
    expect((await zhipuRun).reply).toBe("答");
    const zhipuTool = zhipu.requests[0]?.tools?.find(
      (tool): tool is HostedToolSpec => "type" in tool && tool.type === "web_search",
    );
    expect(zhipuTool?.vendor).toBe("zhipu");
    expect(zhipu.searchFetchCalls).toEqual([]);
    const plan: SearchPlan = {
      mode: "hosted",
      tool: {
        type: "web_search",
        vendor: "openai",
        settings: { contextSize: "medium" },
      } satisfies HostedToolSpec,
    };
    const harness = makeHarness({
      plan,
      provider: "openai",
      wire: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      script: [
        [
          { kind: "text-delta", text: "答" },
          {
            kind: "hosted-search-end",
            call: {
              callId: "ws_1",
              wire: "openai-responses",
              status: "completed",
              action: { type: "search", query: "q" },
              results: [{ url: "https://a.com", title: "A" }],
            },
          },
          { kind: "finish", reason: "stop" },
        ],
      ],
    });
    const running = harness.worker.runMessage(runInput(harness, "你好"));
    runs.add(running);
    void running.catch(() => undefined);
    const turn = await running;
    expect(turn.reply).toBe("答");
    const request = harness.requests[0];
    const hosted = request.tools?.find(
      (tool): tool is HostedToolSpec => "type" in tool && tool.type === "web_search",
    );
    expect(hosted?.vendor).toBe("openai");
    const assistant = harness.history.find((m) => m.role === "assistant");
    expect(assistant && "searchCalls" in assistant && assistant.searchCalls?.[0]?.callId).toBe(
      "ws_1",
    );
    expect(harness.searchFetchCalls).toEqual([]);
  });

  it("none 计划 → tools 与现状一致（无 hosted 条目）", async () => {
    const harness = makeHarness({
      plan: { mode: "none", reason: "off" },
      script: [
        [
          { kind: "text-delta", text: "ok" },
          { kind: "finish", reason: "stop" },
        ],
      ],
    });
    const running = harness.worker.runMessage(runInput(harness, "你好"));
    runs.add(running);
    void running.catch(() => undefined);
    await running;
    const hosted = harness.requests[0]?.tools?.some(
      (tool) => "type" in tool && tool.type === "web_search",
    );
    expect(hosted).toBe(false);
    expect(
      harness.requests[0]?.tools?.some((tool) => "name" in tool && tool.name === "read_file"),
    ).toBe(true);
    expect(harness.searchFetchCalls).toEqual([]);
  });

  it("INVALID 计划（engine 错配）→ 轮次起点 fail fast 抛 ModelFailure", async () => {
    const harness = makeHarness({
      plan: { mode: "none", reason: "off" },
      script: [],
      planThrows: new ModelFailure("INVALID", "engine 'search_std' 不适用于 moonshot"),
    });
    await expect(harness.worker.runMessage(runInput(harness, "x"))).rejects.toThrowError(
      ModelFailure,
    );
  });
});

describe("W71 client-kimi 路由", () => {
  const kimiPlan: SearchPlan = {
    mode: "client-kimi",
    tool: KIMI_SEARCH_TOOL,
    tier: "pro",
    limit: 7,
    includeContent: false,
  };

  function searchTurn(callId: string, query = "kimi k3"): NeutralStreamEvent[][] {
    return [
      [
        {
          kind: "tool-call",
          call: {
            callId,
            name: "web_search",
            arguments: JSON.stringify({ query }),
          },
        },
        { kind: "finish", reason: "tool_use" },
      ],
      [
        { kind: "text-delta", text: "结果" },
        { kind: "finish", reason: "stop" },
      ],
    ];
  }

  it("审批等待期间切到 plan 时不派发，也不保留该次会话授权", async () => {
    const held = gate();
    let approvalCount = 0;
    const approvalHandler = vi.fn<ApprovalHandler>(async () => {
      approvalCount += 1;
      if (approvalCount === 1) {
        await held.waiting;
        return "approved_for_session";
      }
      return "denied";
    });
    const harness = makeHarness({
      plan: kimiPlan,
      mode: "confirm",
      approvalHandler,
      script: [...searchTurn("search-first"), ...searchTurn("search-again")],
    });
    const running = own(harness.worker.runMessage(runInput(harness, "查一下")));
    try {
      await vi.waitFor(() => expect(approvalHandler).toHaveBeenCalledOnce());
      expect(approvalHandler.mock.calls[0]?.[0]).toMatchObject({
        tool: "web_search",
        path: "kimi k3",
        taskId: harness.taskId,
      });
      harness.setMode("plan");
      held.release();
      expect((await running).reply).toBe("结果");
      expect(harness.searchFetchCalls).toEqual([]);
      const first = harness.history.find(
        (message) => message.role === "tool" && message.toolCallId === "search-first",
      );
      expect(first?.content).toMatch(/权限|计划|plan/);

      // A later turn with the same full search key must ask again, not reuse the stale decision.
      harness.setMode("confirm");
      const again = own(harness.worker.runMessage(runInput(harness, "再查一下")));
      expect((await again).reply).toBe("结果");
      expect(approvalHandler).toHaveBeenCalledTimes(2);
      expect(harness.searchFetchCalls).toEqual([]);
      expect(harness.capacity.hasActiveWork).toBe(false);
    } finally {
      held.release();
    }
  });

  it.each(["confirm", "plan"] as const)(
    "容量等待期间从 auto 收紧到 %s 时不派发且原实体收束",
    async (mode) => {
      const held = gate();
      const harness = makeHarness({
        plan: kimiPlan,
        mode: "auto",
        approvalHandler: async () => "denied",
        script: searchTurn("search-queued"),
      });
      const acquire = harness.capacity.acquire.bind(harness.capacity);
      const admitted = vi.fn();
      vi.spyOn(harness.capacity, "acquire").mockImplementation(async (request) => {
        const attempt = await acquire(request);
        admitted();
        await held.waiting;
        return attempt;
      });
      const running = own(harness.worker.runMessage(runInput(harness, "查一下")));
      try {
        await vi.waitFor(() => expect(admitted).toHaveBeenCalledOnce());
        expect(harness.capacity.hasActiveWork).toBe(true);
        expect(harness.searchFetchCalls).toEqual([]);
        harness.setMode(mode);
        held.release();
        expect((await running).reply).toBe("结果");
        expect(harness.searchFetchCalls).toEqual([]);
        const result = harness.history.find(
          (message) => message.role === "tool" && message.toolCallId === "search-queued",
        );
        expect(result?.content).toMatch(/权限|审批|计划|plan/);
        expect(harness.capacity.hasActiveWork).toBe(false);
        expect(harness.capacity.snapshot()).toMatchObject({
          requests: [],
          bodies: { count: 0, bytes: 0 },
        });
      } finally {
        held.release();
      }
    },
  );

  it("预算预约回调中收紧权限后再次检查，未发送容量与预算票据照实收束", async () => {
    let tighten = (): void => {
      throw new Error("Fixture mode setter not installed");
    };
    const unknown = vi.fn<ModelBudgetTicket["unknown"]>();
    const budgetScope: ModelBudgetScope = {
      rootId: "fixture-root",
      taskId: "fixture-task",
      purpose: "message",
      reserve: () => {
        throw new Error("No model budget reservations in the injected stream fixture");
      },
      reserveSearch: () => {
        tighten();
        return { id: "fixture-search", settle: vi.fn(), unknown };
      },
    };
    const harness = makeHarness({
      plan: kimiPlan,
      mode: "auto",
      budgetScope,
      script: searchTurn("search-reservation"),
    });
    tighten = () => harness.setMode("plan");
    const running = own(harness.worker.runMessage(runInput(harness, "查一下")));
    expect((await running).reply).toBe("结果");
    expect(harness.searchFetchCalls).toEqual([]);
    const result = harness.history.find(
      (message) => message.role === "tool" && message.toolCallId === "search-reservation",
    );
    expect(result?.content).toMatch(/权限|计划|plan/);
    expect(unknown).toHaveBeenCalledOnce();
    expect(unknown.mock.calls[0]?.[0]).toBe("cancelled");
    expect(harness.capacity.hasActiveWork).toBe(false);
    expect(harness.capacity.snapshot()).toMatchObject({
      requests: [],
      bodies: { count: 0, bytes: 0 },
    });
  });

  it("容量等待期间切回 confirm 只复用同一完整查询的原会话授权", async () => {
    const same = gate();
    const different = gate();
    const approvalHandler = vi.fn<ApprovalHandler>(async () => "approved_for_session");
    const harness = makeHarness({
      plan: kimiPlan,
      mode: "confirm",
      approvalHandler,
      script: [
        ...searchTurn("search-authorized"),
        ...searchTurn("search-same"),
        ...searchTurn("search-different", "different query"),
      ],
    });
    try {
      const initial = own(harness.worker.runMessage(runInput(harness, "查一下")));
      expect((await initial).reply).toBe("结果");
      expect(approvalHandler).toHaveBeenCalledOnce();
      expect(harness.searchFetchCalls).toHaveLength(1);

      const acquire = harness.capacity.acquire.bind(harness.capacity);
      const admitted = vi.fn();
      vi.spyOn(harness.capacity, "acquire").mockImplementation(async (request) => {
        const attempt = await acquire(request);
        admitted();
        if (admitted.mock.calls.length === 1) await same.waiting;
        else if (admitted.mock.calls.length === 2) await different.waiting;
        else throw new Error("Unexpected extra fixture acquisition");
        return attempt;
      });
      harness.setMode("auto");
      const repeat = own(harness.worker.runMessage(runInput(harness, "再查一下")));
      await vi.waitFor(() => expect(admitted).toHaveBeenCalledTimes(1));
      harness.setMode("confirm");
      same.release();
      expect((await repeat).reply).toBe("结果");
      expect(harness.searchFetchCalls).toHaveLength(2);
      expect(approvalHandler).toHaveBeenCalledOnce();

      harness.setMode("auto");
      const changed = own(harness.worker.runMessage(runInput(harness, "查另一个")));
      await vi.waitFor(() => expect(admitted).toHaveBeenCalledTimes(2));
      harness.setMode("confirm");
      different.release();
      expect((await changed).reply).toBe("结果");
      expect(harness.searchFetchCalls).toHaveLength(2);
      expect(approvalHandler).toHaveBeenCalledOnce();
      const result = harness.history.find(
        (message) => message.role === "tool" && message.toolCallId === "search-different",
      );
      expect(result?.content).toMatch(/权限|审批/);
      expect(harness.capacity.hasActiveWork).toBe(false);
      expect(harness.capacity.snapshot()).toMatchObject({
        requests: [],
        bodies: { count: 0, bytes: 0 },
      });
    } finally {
      same.release();
      different.release();
    }
  });

  it("sent 日志回调降权时原 fetch 已调用，原响应仍保留", async () => {
    const held = gate();
    const fetchCountsAtSent: number[] = [];
    const requestLog: ModelRequestLogObserver = {
      runtimeId: "00000000-0000-4000-8000-000000000001",
      emit(event) {
        if (event.purpose !== "search" || event.phase !== "sent") return;
        fetchCountsAtSent.push(harness.searchFetchCalls.length);
        harness.setMode("plan");
      },
    };
    const harness = makeHarness({
      plan: kimiPlan,
      mode: "auto",
      fetchGate: held.waiting,
      requestLog,
      script: searchTurn("search-log-sent"),
    });
    const running = own(harness.worker.runMessage(runInput(harness, "查一下")));
    try {
      await vi.waitFor(() => expect(fetchCountsAtSent).toHaveLength(1));
      expect(fetchCountsAtSent).toEqual([1]);
      expect(harness.searchFetchCalls).toHaveLength(1);
      held.release();
      expect((await running).reply).toBe("结果");
      const result = harness.history.find(
        (message) => message.role === "tool" && message.toolCallId === "search-log-sent",
      );
      expect(result?.content).toContain("原始 Pro 搜索片段");
      expect(harness.responses).toHaveLength(1);
      expect(harness.responses[0]?.bodyUsed).toBe(true);
      expect(harness.responses[0]?.body?.locked).toBe(false);
      expect(harness.capacity.hasActiveWork).toBe(false);
      expect(harness.capacity.snapshot()).toMatchObject({
        requests: [],
        bodies: { count: 0, bytes: 0 },
      });
    } finally {
      held.release();
    }
  });

  it("原 fetch 同步抛错无 Promise 时保留未确认容量、正文与日志", async () => {
    const log: Readonly<ModelRequestLogEvent>[] = [];
    const harness = makeHarness({
      plan: kimiPlan,
      mode: "auto",
      fetchThrowsSynchronously: true,
      requestLog: {
        runtimeId: "00000000-0000-4000-8000-000000000001",
        emit: (event) => log.push(event),
      },
      script: searchTurn("search-sync-throw"),
    });
    harness.expectUnconfirmed(log);
    const running = own(harness.worker.runMessage(runInput(harness, "查一下")));
    expect((await running).reply).toBe("结果");
    expect(harness.searchFetchCalls).toHaveLength(1);
    expect(harness.responses).toHaveLength(0);
    expect(harness.capacity.hasActiveWork).toBe(true);
    const snapshot = harness.capacity.snapshot();
    expect(snapshot.bodies.count).toBeGreaterThan(0);
    expect(
      snapshot.requests.some(
        (entry) =>
          entry.context.taskId === harness.taskId &&
          (entry.phase === "sent" || entry.phase === "closing"),
      ),
    ).toBe(true);
    expect(
      log.filter((event) => event.purpose === "search" && event.phase === "sent"),
    ).toHaveLength(1);
    expect(
      log.some(
        (event) =>
          event.taskId === harness.taskId &&
          event.phase === "logical-finished" &&
          event.sent &&
          event.resourcesClosed === false &&
          event.outcome === "unknown",
      ),
    ).toBe(true);
  });

  it("请求已发送后切到 plan 仍保留原响应并收束原实体", async () => {
    const held = gate();
    const harness = makeHarness({
      plan: kimiPlan,
      mode: "auto",
      fetchGate: held.waiting,
      script: searchTurn("search-sent"),
    });
    const running = own(harness.worker.runMessage(runInput(harness, "查一下")));
    try {
      await vi.waitFor(() => expect(harness.searchFetchCalls).toHaveLength(1));
      harness.setMode("plan");
      held.release();
      expect((await running).reply).toBe("结果");
      expect(harness.searchFetchCalls).toHaveLength(1);
      const result = harness.history.find(
        (message) => message.role === "tool" && message.toolCallId === "search-sent",
      );
      expect(result?.content).toContain("原始 Pro 搜索片段");
      expect(harness.responses).toHaveLength(1);
      expect(harness.responses[0]?.bodyUsed).toBe(true);
      expect(harness.responses[0]?.body?.locked).toBe(false);
      expect(harness.capacity.hasActiveWork).toBe(false);
      expect(harness.capacity.snapshot()).toMatchObject({
        requests: [],
        bodies: { count: 0, bytes: 0 },
      });
    } finally {
      held.release();
    }
  });

  it("web_search 工具注入 + 执行走 /tools/search_pro（tier/limit 生效）", async () => {
    const plan: SearchPlan = {
      mode: "client-kimi",
      tool: KIMI_SEARCH_TOOL,
      tier: "pro",
      limit: 7,
      includeContent: false,
    };
    const harness = makeHarness({
      plan,
      script: [
        [
          {
            kind: "tool-call",
            call: {
              callId: "call-1",
              name: "web_search",
              arguments: JSON.stringify({ query: "kimi k3" }),
            },
          },
          { kind: "finish", reason: "tool_use" },
        ],
        [
          { kind: "text-delta", text: "结果" },
          { kind: "finish", reason: "stop" },
        ],
      ],
    });
    const running = harness.worker.runMessage(runInput(harness, "查一下"));
    runs.add(running);
    void running.catch(() => undefined);
    const turn = await running;
    expect(turn.reply).toBe("结果");
    // 请求里带 web_search 函数工具
    const tool = harness.requests[0]?.tools?.find(
      (t): t is ToolSpec => "name" in t && t.name === "web_search",
    );
    expect(tool).toBeDefined();
    // 执行走 pro 端点 + fallback limit
    expect(harness.searchFetchCalls).toHaveLength(1);
    expect(harness.searchFetchCalls[0]?.url).toBe("https://api.moonshot.ai/v1/tools/search_pro");
    expect(harness.searchFetchCalls[0]?.body.text_query).toBe("kimi k3");
    expect(harness.searchFetchCalls[0]?.body.limit).toBe(7);
    // 工具结果入历史
    const toolMessage = harness.history.find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain("https://r.com");
    expect(toolMessage).toMatchObject({ role: "tool", name: "web_search", toolCallId: "call-1" });
    const assistant = harness.history.find(
      (message) =>
        message.role === "assistant" && message.toolCalls?.some((call) => call.callId === "call-1"),
    );
    expect(assistant).toMatchObject({
      toolCalls: [
        { callId: "call-1", name: "web_search", arguments: JSON.stringify({ query: "kimi k3" }) },
      ],
    });
    expect(harness.requests).toHaveLength(2);
    const adopted = harness.requests[1]?.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "call-1",
    );
    expect(adopted).toMatchObject({
      role: "tool",
      name: "web_search",
      toolCallId: "call-1",
      content: toolMessage?.content,
    });
    expect(adopted?.content).toContain("原始 Pro 搜索片段");
    expect(harness.responses).toHaveLength(1);
    expect(harness.responses[0]?.bodyUsed).toBe(true);
    expect(harness.responses[0]?.body?.locked).toBe(false);
    expect(harness.capacity.hasActiveWork).toBe(false);
    expect(harness.capacity.snapshot()).toMatchObject({
      requests: [],
      bodies: { count: 0, bytes: 0 },
    });
  });
});
