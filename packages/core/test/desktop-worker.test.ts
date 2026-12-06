import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type * as fsTypes from "node:fs";
import type * as processTypes from "node:child_process";
import type * as fsPromiseTypes from "node:fs/promises";
import type * as configTypes from "../src/model/config.js";
import type * as contextTypes from "../src/ant/context.js";
import { WorkerAnt } from "../src/ant/worker.js";
import { WorkerDesktopResources } from "../src/ant/worker-desktop.js";
import { ExecutionLease } from "../src/ant/execution-lease.js";
import { HookEngine } from "../src/hooks.js";
import { PheromoneBus } from "../src/bus/bus.js";
import { BusStorageError } from "../src/bus/command-draft.js";
import { FakeClock } from "../src/bus/clock.js";
import { ModelClient } from "../src/model/client.js";
import type { ResolvedConfig } from "../src/model/config.js";
import type { NeutralMessage } from "../src/model/types.js";
import { TurnEmitter } from "../src/ant/events.js";
import type { SessionEvent } from "../src/ant/events.js";
import { recordOf } from "../src/ant/history-record.js";
import { issueDesktopToolReceipt } from "../src/desktop/tool-receipt.js";
import type { DesktopTurnContext, DesktopTurnTools } from "../src/desktop/turn.js";
import type { DesktopAction } from "../src/desktop/action-schema.js";
import type { DesktopTarget } from "../src/desktop/grant-schema.js";
import { hookToolInput, hookToolResponse } from "../src/ant/worker-hook-payload.js";
import type { ToolResult } from "../src/ant/tools.js";

const ram = vi.hoisted(() => ({
  root: "",
  config: undefined as ResolvedConfig | undefined,
  files: new Map<string, { bytes: Buffer; ino: number }>(),
  handles: 0,
  gitUnavailable: false,
  failModel: false,
  failCompletedEvent: false,
  denied: [] as string[],
  deny(name: string): never {
    this.denied.push(name);
    throw new Error(`Unexpected real IO: ${name}`);
  },
}));
// Every imported FS/process function is denied unless replaced below by this exact RAM port.
vi.mock("node:fs", async (original) => {
  const source = await original<typeof fsTypes>();
  const denied = Object.fromEntries(
    Object.entries(source).map(([key, value]) => [
      key,
      typeof value === "function" || key === "default" || key === "promises"
        ? () => ram.deny(`fs.${key}`)
        : value,
    ]),
  );
  return {
    ...denied,
    realpath: Object.assign(() => ram.deny("fs.realpath"), {
      native: () => ram.deny("fs.realpath.native"),
    }),
  };
});
vi.mock("node:child_process", async (original) => {
  const source = await original<typeof processTypes>();
  return Object.fromEntries(
    Object.keys(source).map((key) => [key, () => ram.deny(`child.${key}`)]),
  );
});
vi.mock("node:fs/promises", async (original) => {
  const source = await original<typeof fsPromiseTypes>();
  function pathOf(input: unknown): string {
    if (
      typeof input !== "string" ||
      (!input.startsWith(ram.root + "/") &&
        !input.startsWith(ram.root + "\\") &&
        input !== ram.root)
    )
      return ram.deny("fs.path");
    return input;
  }
  function stat(path: string, big = false) {
    const entry = ram.files.get(path),
      file = entry !== undefined;
    if (!file && path.endsWith(".png"))
      throw Object.assign(new Error("missing RAM image"), { code: "ENOENT" });
    const integer = (n: number) => (big ? BigInt(n) : n);
    return {
      dev: integer(1),
      ino: integer(entry?.ino ?? 1),
      size: integer(entry?.bytes.length ?? 0),
      mtimeNs: 1n,
      ctimeNs: 1n,
      mode: integer(file ? 0o100600 : 0o40700),
      uid: integer(1),
      nlink: integer(1),
      isFile: () => file,
      isDirectory: () => !file,
      isSymbolicLink: () => false,
    };
  }
  return {
    ...Object.fromEntries(Object.keys(source).map((key) => [key, () => ram.deny(`fsp.${key}`)])),
    lstat: async (input: unknown, options?: { bigint?: boolean }) =>
      stat(pathOf(input), options?.bigint),
    realpath: async (input: unknown) => pathOf(input),
    open: async (input: unknown, flags: string) => {
      const path = pathOf(input);
      if (flags === "wx") {
        if (ram.files.has(path)) throw new Error("RAM wx collision");
        ram.files.set(path, { bytes: Buffer.alloc(0), ino: ram.files.size + 2 });
      } else if (flags !== "r" || !ram.files.has(path)) return ram.deny("fsp.open.mode");
      const entry = ram.files.get(path);
      if (!entry) throw new Error("RAM entry missing");
      ram.handles++;
      let closed = false;
      return {
        stat: async (options?: { bigint?: boolean }) => stat(path, options?.bigint),
        write: async (raw: Buffer, offset: number, size: number, position: number) => {
          if (closed || position !== entry.bytes.length) throw new Error("RAM write order");
          entry.bytes = Buffer.concat([entry.bytes, raw.subarray(offset, offset + size)]);
          return { bytesWritten: size };
        },
        read: async (raw: Buffer, offset: number, size: number, position: number) => {
          if (closed) throw new Error("RAM closed read");
          const bytesRead = entry.bytes.copy(raw, offset, position, position + size);
          return { bytesRead };
        },
        sync: async () => {},
        close: async () => {
          if (closed) throw new Error("RAM duplicate close");
          closed = true;
          ram.handles--;
        },
      };
    },
  };
});
vi.mock("../src/model/config.js", async (original) => ({
  ...(await original<typeof configTypes>()),
  loadProjectConfig: async () => ({}),
  loadUserConfig: async () => {
    if (!ram.config) throw new Error("missing RAM config");
    return ram.config;
  },
}));
vi.mock("../src/ant/git-info.js", () => ({
  collectGitInfo: async (_context: unknown, onUnavailable?: () => void) => {
    if (ram.gitUnavailable) onUnavailable?.();
    return undefined;
  },
}));
vi.mock("../src/ant/context.js", async (original) => ({
  ...(await original<typeof contextTypes>()),
  discoverProjectDoc: async () => ({ content: "", files: [], truncated: false }),
}));

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const target: DesktopTarget = {
  id: "11111111-1111-4111-8111-111111111111",
  revision: 1,
  kind: "window",
  label: "RAM window",
};
const models: ModelClient[] = [],
  workers: WorkerAnt[] = [],
  leases: ExecutionLease[] = [];
const recovery: (() => void)[] = [];
beforeEach(() => {
  ram.root = resolve("/desktop-worker-ram");
  ram.files.clear();
  ram.handles = 0;
  ram.gitUnavailable = false;
  ram.failModel = false;
  ram.failCompletedEvent = false;
  ram.denied.length = 0;
  ram.config = {
    configSource: "RAM",
    projectDoc: { rootMarkers: [], fallbackFilenames: [] },
    defaultModel: "fixture",
    providers: {
      fixture: {
        type: "openai-chat-completions",
        base_url: "http://127.0.0.1:11434/v1",
        auth: "none",
        request_max_retries: 0,
      },
    },
    models: {
      fixture: {
        provider: "fixture",
        model: "fixture",
        // Keep the real 4,096-token image estimate inside the 15% tool slice after all schemas.
        context_window: 131072,
        max_output_tokens: 128,
        capabilities: ["vision", "tool_use"],
      },
    },
  };
  vi.stubGlobal("fetch", () => ram.deny("fetch"));
});
afterEach(async () => {
  const failures: unknown[] = [];
  try {
    for (const release of recovery.splice(0)) release();
    for (const worker of workers.splice(0)) {
      try {
        worker.stopSandbox();
        await worker.drainSandbox();
      } catch (error) {
        failures.push(error);
      }
      failures.push(...(await worker.imageFiles.drain()));
    }
    for (const lease of leases.splice(0)) lease.close();
    for (const model of models.splice(0)) {
      try {
        await model.drain();
      } catch (error) {
        failures.push(error);
      }
    }
    expect(ram.handles).toBe(0);
    expect(ram.denied).toEqual([]);
    expect(failures).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

function fixture(
  kind: "message" | "task",
  action: DesktopAction = { kind: "capture", targetId: target.id },
) {
  const requests: { body: string; tools: string[] }[] = [],
    events: SessionEvent[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    if (ram.failModel) throw new Error("RAM model failure");
    if (typeof init?.body !== "string") throw new Error("RAM model requires string body");
    const body = JSON.parse(init.body) as {
      stream?: boolean;
      tools?: { function: { name: string } }[];
    };
    requests.push({ body: init.body, tools: body.tools?.map((tool) => tool.function.name) ?? [] });
    const first = requests.length % 2 === 1;
    const tool_calls = first
      ? [
          {
            index: 0,
            id: `desktop-${requests.length}`,
            type: "function",
            function: { name: "computer_action", arguments: JSON.stringify(action) },
          },
        ]
      : undefined;
    const content = first ? "" : "RAM answer",
      finish_reason = first ? "tool_calls" : "stop";
    const message = { content, ...(tool_calls ? { tool_calls } : {}) };
    const usage = { prompt_tokens: 40, completion_tokens: 4 };
    return body.stream
      ? new Response(
          `data: ${JSON.stringify({ model: "fixture", choices: [{ delta: message, finish_reason }], usage })}\n\ndata: [DONE]\n\n`,
        )
      : Response.json({ model: "fixture", choices: [{ message, finish_reason }], usage });
  };
  const model = new ModelClient({ configFile: "RAM", authFile: "RAM-auth", fetchImpl });
  models.push(model);
  const bus = new PheromoneBus(new FakeClock());
  const worker = new WorkerAnt({
    bus,
    modelClient: model,
    id: "main-worker",
    workspaceRoot: ram.root,
    imageDirectory: ram.root,
    getMode: () => "full",
    hooks: new HookEngine(undefined),
    limits: { maxTurns: 3, maxToolRounds: 2, trailAmount: 1, idleTimeoutS: 60 },
  });
  workers.push(worker);
  const task = bus.submit({ title: "RAM desktop consumer" });
  const claimed = bus.claim(task.id, worker.id);
  const execution = new ExecutionLease({
    bus,
    taskId: task.id,
    agentId: worker.id,
    generation: claimed.generation,
  });
  leases.push(execution);
  const context: DesktopTurnContext = {
    sessionId: "desktop-session",
    submissionId: randomUUID(),
    taskId: task.id,
    agentId: worker.id,
    generation: claimed.generation,
    execution,
    assertCurrent: () => execution.assertFor(bus, task.id, worker.id, claimed.generation),
  };
  const history: NeutralMessage[] = [],
    audit: ReturnType<typeof recordOf>[] = [];
  const ids = new WeakMap<NeutralMessage, string>();
  const persist = async () => {
    audit.length = 0;
    for (const message of history) {
      if (!ids.has(message)) ids.set(message, randomUUID());
      audit.push(
        recordOf(message, message.role, { id: ids.get(message) ?? "missing", createdAt: 1 }),
      );
    }
  };
  const emitter = new TurnEmitter(
    context.sessionId,
    "original-turn",
    {
      emit: (event) => {
        events.push(event);
        if (ram.failCompletedEvent && event.type === "model/completed")
          throw new Error("RAM observer failure");
      },
    },
    worker.id,
  );
  const state = {
    deliver: true,
    unknown: false,
    recovered: false,
    finished: false,
    calls: 0,
    stops: 0,
  };
  recovery.push(() => {
    state.recovered = true;
  });
  const grantId = randomUUID();
  const tools: DesktopTurnTools = {
    status: () => ({
      grantId,
      state: "active",
      reason: null,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      remainingSeconds: 60,
      permissions: [{ capability: "observe", targetId: target.id }],
      targets: [target],
      inFlight: null,
    }),
    execute: async (actual, invocation) => {
      context.assertCurrent();
      state.calls++;
      const actionId = randomUUID();
      return issueDesktopToolReceipt({
        context,
        invocation,
        grantId,
        actionId,
        action: actual,
        target,
        outcome: state.unknown ? "unknown" : "accepted",
        resourcesSettled: !state.unknown,
        reply: state.unknown
          ? {
              version: 1,
              id: state.calls,
              actionId,
              targetId: target.id,
              outcome: "unknown",
              reason: "releaseUnconfirmed",
            }
          : {
              version: 1,
              id: state.calls,
              actionId,
              targetId: target.id,
              outcome: "accepted",
              payload: { kind: "image", mime: "image/png", dataB64: png, width: 1, height: 1 },
            },
        canDeliver: () => state.deliver && !state.finished,
      });
    },
    finish: async () => {
      if (state.unknown && !state.recovered) throw new Error("RAM physical close unknown");
      state.finished = true;
    },
    stop: () => {
      state.stops++;
    },
    drain: async () => tools.finish(),
    assertSettled: () => {
      if (!state.finished) throw new Error("RAM owner retained");
    },
  };
  const run = async (desktop: DesktopTurnTools | null = tools) => {
    const common = { history, execution, ...(desktop === null ? {} : { desktop }) };
    const result =
      kind === "message"
        ? await worker.runMessage({
            ...common,
            taskId: task.id,
            generation: claimed.generation,
            sessionId: context.sessionId,
            text: "request",
            projectDoc: { content: "", files: [], truncated: false },
            persistMailbox: persist,
            sink: { emit: (event) => events.push(event) },
          })
        : await worker.runTask(task.id, true, { ...common, emitter, persistHistory: persist });
    await persist();
    return result;
  };
  return { worker, requests, events, history, audit, state, tools, context, run, persist };
}

it.each(["message", "task"] as const)(
  "reports unavailable Git once in the actual %s Worker loop",
  async (kind) => {
    ram.gitUnavailable = true;
    const f = fixture(kind);
    await f.run();
    expect(f.requests).toHaveLength(2);
    expect(f.events.filter((event) => event.gitContextUnavailable === true)).toHaveLength(1);
    const start = f.events.find((event) => event.gitContextUnavailable === true);
    expect(start?.type).toBe("model/started");
    if (kind === "task")
      expect(f.events.some((event) => event.type === "model/completed")).toBe(true);
    expect(f.history.some((message) => message.role === "assistant")).toBe(true);
  },
);

it("keeps task results and original failures when Git notice observers fail", async () => {
  ram.gitUnavailable = true;
  ram.failCompletedEvent = true;
  const successful = fixture("task");
  await expect(successful.run()).resolves.toMatchObject({ kind: "answer", reply: "RAM answer" });
  expect(successful.history.some((message) => message.role === "assistant")).toBe(true);
  ram.failCompletedEvent = false;
  ram.failModel = true;
  const failed = fixture("task");
  await expect(failed.run()).rejects.toBeInstanceOf(Error);
  expect(failed.events.find((event) => event.type === "turn/failed")?.error).toBe(
    "本轮未完成；任务当前状态请查询。",
  );
});

it("both actual Worker loops persist trusted image references and adopt only the final real Chat body", async () => {
  for (const kind of ["message", "task"] as const) {
    const f = fixture(kind);
    await f.run();
    expect(f.worker.supportsDesktop).toBe(true);
    expect(f.state.calls).toBe(1);
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0]?.tools).toContain("computer_action");
    expect(f.requests[1]?.body).toContain(`data:image/png;base64,${png}`);
    const tool = f.audit.find((entry) => entry.role === "tool");
    expect(tool?.desktop).toMatchObject({
      audit: { source: "host-desktop", taskId: f.context.taskId, outcome: "accepted" },
      image: { phase: "captured", width: 1 },
    });
    expect(
      tool?.contentParts?.some((part) => part.type === "imageRef" && part.image.version === 1),
    ).toBe(true);
    expect(JSON.stringify(f.audit)).not.toContain(png);
    const assembly = f.audit.filter((entry) => entry.desktopImageAssembly !== undefined);
    expect(assembly).toHaveLength(1);
    expect(assembly[0]).toMatchObject({
      name: "codant_desktop_image_assembled",
      toolCallId: tool?.toolCallId,
      desktopImageAssembly: {
        phase: "assembled",
        actionId: tool?.desktop?.audit.actionId,
        image: tool?.desktop?.image?.image,
      },
    });
    expect(JSON.stringify(f.events)).not.toContain(png);
    expect(f.worker.assertSandboxSettled()).toBeUndefined();
  }
});

it("full mode without a host turn cannot inherit desktop authority; unsupported vision never records adoption", async () => {
  const absent = fixture("task");
  // Explicit absence, as on a child Worker: no factory or grant is inherited from ordinary mode.
  await absent.run(null);
  expect(absent.state.calls).toBe(0);
  expect(absent.requests[0]?.tools).not.toContain("computer_action");
  expect(
    absent.history.some((entry) => entry.role === "tool" && entry.content.includes("宿主授权")),
  ).toBe(true);
  if (!ram.config) throw new Error("missing fixture config");
  ram.config = {
    ...ram.config,
    models: {
      fixture: {
        ...ram.config.models.fixture,
        provider: "fixture",
        model: "fixture",
        capabilities: ["tool_use"],
      },
    },
  };
  const noVision = fixture("message");
  await expect(noVision.run()).rejects.toMatchObject({ code: "INVALID" });
  await noVision.persist();
  expect(noVision.state.calls).toBe(1);
  expect(noVision.requests).toHaveLength(1);
  expect(noVision.audit.some((entry) => entry.desktop?.image?.phase === "captured")).toBe(true);
  expect(noVision.audit.some((entry) => entry.desktopImageAssembly !== undefined)).toBe(false);
});

it("late images do not become attachments, and hook/event diagnostics cannot carry clipboard or typed bodies", async () => {
  const f = fixture("message");
  f.state.deliver = false;
  await f.run();
  expect(ram.files.size).toBe(0);
  expect(f.requests[1]?.body).not.toContain(png);
  expect(f.audit.find((entry) => entry.role === "tool")?.desktop?.unavailable).toBe(
    "revoked-before-delivery",
  );
  const secret = "RAM_PRIVATE_CLIPBOARD_SENTINEL";
  const input = hookToolInput(
    "computer_action",
    JSON.stringify({ kind: "clipboardWrite", targetId: target.id, text: secret }),
  );
  expect(JSON.stringify(input)).not.toContain(secret);
  const result: ToolResult = { output: secret, isError: true };
  expect(JSON.stringify(hookToolResponse(result, "computer_action"))).not.toContain(secret);
});

it("unknown desktop close remains on the same Worker and preserves fatal storage identity", async () => {
  const f = fixture("task");
  f.state.unknown = true;
  await expect(f.run()).rejects.toThrow("physical close unknown");
  expect(() => f.worker.assertSandboxSettled()).toThrow("owner retained");
  const count = f.requests.length;
  await expect(f.worker.runTask(f.context.taskId, true)).rejects.toThrow("owner retained");
  expect(f.requests).toHaveLength(count);
  f.worker.stopSandbox();
  expect(f.state.stops).toBe(1);
  await expect(f.worker.drainSandbox()).rejects.toThrow("关闭未确认");
  f.state.recovered = true;
  await f.worker.drainSandbox();
  f.worker.assertSandboxSettled();
  const resources = new WorkerDesktopResources();
  const storage = new BusStorageError(new Error("RAM original storage"));
  f.state.recovered = false;
  f.state.finished = false;
  const caught: unknown = await resources
    .run(f.tools, () => Promise.reject(storage))
    .catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(BusStorageError);
  expect((caught as Error).cause).toMatchObject({
    cause: storage,
    errors: [storage, expect.any(Error)],
  });
  f.state.recovered = true;
  await resources.drain();
  resources.assertSettled();
});
