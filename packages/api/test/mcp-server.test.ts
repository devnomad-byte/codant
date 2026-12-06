/**
 * DDD31: original stdio admission and daemon owner; only socket/input/output are RAM.
 */
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_META, MCP_MODERN_PROTOCOL_VERSION } from "@codant/core/mcp/protocol";

import { runMcpServer } from "../src/mcp-server.js";
import { connectMcpDaemon } from "../src/mcp-daemon-owner.js";
import type { McpDaemonOwner } from "../src/mcp-daemon-owner.js";
import { ConnectionProtocol } from "../src/protocol-initialization.js";
import { McpServerProtocol } from "../src/mcp-server-protocol.js";
import type { McpServerId, McpServerReply } from "../src/mcp-server-protocol.js";
import { McpStdioOutput } from "../src/mcp-stdio-wire.js";
import { McpStdioLifecycleError } from "../src/mcp-stdio.js";
import { mcpSessionDefinition } from "../src/mcp-session-tool.js";
import { mcpHuntDefinition } from "../src/mcp-hunt-tool.js";
import { mcpExecDefinition } from "../src/mcp-exec-tool.js";
import { mcpContextDefinition } from "../src/mcp-context-tool.js";
import { mcpSwarmDefinition } from "../src/mcp-swarm-tool.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  const deny = (): never => {
    const cause = new Error("Unexpected IO in MCP server admission fixture");
    failures.push(cause);
    throw cause;
  };
  return { failures, deny, createConnection: vi.fn<(...args: unknown[]) => unknown>(deny) };
});
vi.mock("node:net", () => ({
  createConnection: external.createConnection,
  connect: external.deny,
  createServer: external.deny,
}));
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
const sessionId = "00000000-0000-4000-8000-000000000031";
const resumedId = "00000000-0000-4000-8000-000000000035";
const instanceId = "00000000-0000-4000-8000-000000000034";
const submissionId = "00000000-0000-4000-8000-000000000032";
const taskId = "00000000-0000-4000-8000-000000000033";
type Call = { id: string; method: string; params: Record<string, unknown> };
class MemorySocket extends EventEmitter {
  readonly writableLength = 0;
  destroyed = false;
  physicallyClosed = false;
  readonly pendingCallbacks = new Set<() => void>();
  readonly requests: Call[] = [];
  readonly protocol: ConnectionProtocol;
  selected: string | undefined;
  startupMode: string | undefined;
  constructor(
    private readonly sessions: Map<string, { mode: string; status: "idle" | "busy" }>,
    private readonly failure?: "instance" | "mode" | "hold" | "close",
    private readonly onMode?: () => void,
    huntVersion?: "0.13" | "0.14",
    supportsExec = false,
    private readonly startupDiagnostics: readonly unknown[] = [],
  ) {
    super();
    this.protocol = new ConnectionProtocol({
      instanceId: failure === "instance" ? "00000000-0000-4000-8000-000000000039" : instanceId,
      available: () => ({
        runtime: true,
        history: true,
        shutdown: true,
        submission: true,
        queries: true,
        inputQueue: huntVersion !== "0.13",
        permissionCeiling: true,
        memoryUsage: true,
        modelCapacity: true,
        taskHistory: true,
        taskChanges: true,
        exec: supportsExec,
        huntPlan: huntVersion !== undefined,
        huntArtifacts: huntVersion !== undefined,
      }),
      connectApprovals: () => {},
      onInitialized: () => {},
      send: (frame) => this.reply(frame),
      fail: (id, code, message) => {
        this.reply({ jsonrpc: "2.0", id, error: { code, message } });
      },
      failOperation: (_id, cause) => {
        throw cause;
      },
    });
  }
  reply(frame: unknown): boolean {
    queueMicrotask(() => {
      if (!this.destroyed) this.emit("data", Buffer.from(JSON.stringify(frame) + "\n"));
    });
    return true;
  }
  write(frame: string, callback: (cause?: Error | null) => void): boolean {
    const request = JSON.parse(frame) as Call;
    this.requests.push(request);
    const done = (): void => {
      this.pendingCallbacks.delete(done);
      callback();
    };
    this.pendingCallbacks.add(done);
    queueMicrotask(done);
    if (request.method === "daemon/initialize") {
      for (const params of this.startupDiagnostics) {
        this.reply({ jsonrpc: "2.0", method: "hook/diagnostic", params });
      }
      this.protocol.initialize(request.id, request.params);
      return true;
    }
    let result: unknown;
    if (request.method === "mode/set") {
      const selected = String(request.params.mode);
      if (this.failure === "hold") {
        this.onMode?.();
        return true;
      }
      const target =
        typeof request.params.sessionId === "string" ? request.params.sessionId : this.selected;
      if (target === undefined) this.startupMode = selected;
      else
        this.sessions.set(target, {
          mode: selected,
          status: this.sessions.get(target)?.status ?? "idle",
        });
      result = { ok: true, mode: this.failure === "mode" ? "auto" : selected };
    } else if (request.method === "session/start" || request.method === "session/resume") {
      const id = request.method === "session/start" ? sessionId : String(request.params.sessionId);
      this.selected = id;
      if (!this.sessions.has(id))
        this.sessions.set(id, { mode: this.startupMode ?? "confirm", status: "idle" });
      this.startupMode = undefined;
      result =
        request.method === "session/start"
          ? { sessionId: id }
          : { sessionId: id, restored: 1, preview: [] };
    } else if (request.method === "session/attach") {
      const id = String(request.params.sessionId);
      const session = this.sessions.get(id);
      if (session === undefined) return external.deny();
      this.selected = id;
      result = { sessionId: id, ...session };
    } else if (request.method === "session/send")
      result = {
        status: "completed",
        reply: "蚁群回复",
        receipt: {
          version: 1,
          status: "accepted",
          sessionId,
          submissionId: request.params.submissionId,
          taskId,
          rootTaskId: taskId,
          createdAt: 1,
        },
      };
    else if (request.method === "swarm/snapshot")
      result = { seq: 1, ants: [], tasks: [], pheromones: [] };
    else if (request.method === "task/submit") result = { taskId, rootTaskId: taskId };
    else if (request.method === "task/artifactList")
      result = {
        source: "retained-hunt-artifact-inventory",
        version: 1,
        metadata: "bounded-inventory-projection",
        namespaceSHA256: "1".repeat(64),
        prefix: {
          source: "task-store-journal",
          version: 1,
          throughSeq: 0,
          fingerprint: "2".repeat(64),
        },
        data: [],
        complete: true,
      };
    else return external.deny();
    return this.reply({ jsonrpc: "2.0", id: request.id, result });
  }
  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    if (this.failure !== "close") queueMicrotask(() => this.confirmClose());
    return this;
  }
  confirmClose(): void {
    this.physicallyClosed = true;
    this.emit("close");
  }
}
interface Fixture {
  input: PassThrough;
  output: Writable;
  socket: MemorySocket;
  selectors: MemorySocket[];
  sessions: Map<string, { mode: string; status: "idle" | "busy" }>;
  selectionFailure?: "instance" | "mode" | "hold" | "close";
  onSelectionMode?: () => void;
  frames: McpServerReply[];
  replies: Map<McpServerId, (reply: McpServerReply) => void>;
  finishes: Map<McpServerId, () => void>;
  io: Set<Promise<unknown>>;
  owner?: McpDaemonOwner;
  run?: Promise<void>;
  expectedRunError?: McpStdioLifecycleError;
  cwd: string;
}
let active: Fixture | undefined;
let retained: AggregateError | undefined;
function own<T>(f: Fixture, original: Promise<T>): Promise<T> {
  f.io.add(original);
  void original.catch(() => undefined);
  return original;
}
beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(active).toBeUndefined();
  expect(external.failures).toEqual([]);
  vi.useFakeTimers();
  vi.stubGlobal("fetch", external.deny);
  external.createConnection.mockReset().mockImplementation(external.deny);
  const write = McpStdioOutput.prototype.write;
  vi.spyOn(McpStdioOutput.prototype, "write").mockImplementation(function (
    this: McpStdioOutput,
    ...args
  ) {
    if (!active) return external.deny();
    return own(active, write.apply(this, args));
  });
  const finish = McpServerProtocol.prototype.finish;
  vi.spyOn(McpServerProtocol.prototype, "finish").mockImplementation(function (
    this: McpServerProtocol,
    ...args
  ) {
    finish.apply(this, args);
    active?.finishes.get(args[0].id)?.();
    active?.finishes.delete(args[0].id);
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const f = active;
  try {
    if (f) {
      f.input.end();
      if (f.run)
        await f.run.catch((error: unknown) => {
          if (error !== f.expectedRunError) throw error;
        });
      else await f.owner?.close();
      const results = await Promise.allSettled([...f.io].filter((p) => p !== f.run));
      for (const result of results) if (result.status === "rejected") throw result.reason;
      f.input.resume();
      f.output.end();
      await Promise.all([
        finished(f.input, { cleanup: true }),
        finished(f.output, { cleanup: true }),
      ]);
      expect(f.socket.destroyed).toBe(true);
      expect(f.socket.physicallyClosed).toBe(true);
      expect(f.socket.pendingCallbacks.size).toBe(0);
      expect(f.owner?.isCurrent()).toBe(false);
      expect(f.replies.size + f.finishes.size).toBe(0);
      expect(f.input.destroyed && f.output.destroyed).toBe(true);
      for (const socket of f.selectors) {
        expect(socket.destroyed && socket.physicallyClosed).toBe(true);
        expect(socket.pendingCallbacks.size).toBe(0);
      }
      expect(external.createConnection).toHaveBeenCalledTimes(1 + f.selectors.length);
      expect(new Set(external.createConnection.mock.calls.map(([path]) => path)).size).toBe(1);
    }
    expect(external.failures).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } catch (cause) {
    retained = new AggregateError([cause], "Original MCP server fixture resources retained", {
      cause,
    });
    throw retained;
  }
  active = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function fixture(
  huntVersion?: "0.13" | "0.14",
  supportsExec = false,
  startupDiagnostics: readonly unknown[] = [],
): Promise<Fixture> {
  const frames: McpServerReply[] = [];
  const replies = new Map<McpServerId, (reply: McpServerReply) => void>();
  const sessions: Fixture["sessions"] = new Map();
  const f: Fixture = {
    input: new PassThrough(),
    output: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        try {
          for (const text of chunk.toString("utf8").trimEnd().split("\n")) {
            const frame = JSON.parse(text) as McpServerReply;
            frames.push(frame);
            if (frame.id !== undefined && frame.id !== null) {
              replies.get(frame.id)?.(frame);
              replies.delete(frame.id);
            }
          }
          callback();
        } catch (cause) {
          callback(cause instanceof Error ? cause : new Error("Invalid original frame", { cause }));
        }
      },
    }),
    socket: new MemorySocket(
      sessions,
      undefined,
      undefined,
      huntVersion,
      supportsExec,
      startupDiagnostics,
    ),
    selectors: [],
    sessions,
    frames,
    replies,
    finishes: new Map(),
    io: new Set(),
    cwd: join(process.env["CODANT_ACCEPTANCE_FIXTURE"] ?? tmpdir(), "workspace"),
  };
  active = f;
  external.createConnection.mockImplementationOnce(() => {
    queueMicrotask(() => f.socket.emit("connect"));
    return f.socket;
  });
  external.createConnection.mockImplementation(() => {
    const original = new MemorySocket(sessions, f.selectionFailure, f.onSelectionMode);
    f.selectors.push(original);
    queueMicrotask(() => original.emit("connect"));
    return original;
  });
  f.owner = await own(
    f,
    connectMcpDaemon({
      dataDirectory: join(process.env["CODANT_ACCEPTANCE_FIXTURE"] ?? tmpdir(), "data"),
    }),
  );
  const call = f.owner.call.bind(f.owner);
  vi.spyOn(f.owner, "call").mockImplementation((...args) => own(f, call(...args)));
  f.run = own(f, runMcpServer({ input: f.input, output: f.output, owner: f.owner }));
  return f;
}
async function exchange(
  f: Fixture,
  id: McpServerId,
  method: string,
  params: Record<string, unknown> = {},
  admitted = true,
): Promise<McpServerReply> {
  const reply = new Promise<McpServerReply>((resolve) => f.replies.set(id, resolve));
  const settled = admitted
    ? new Promise<void>((resolve) => f.finishes.set(id, resolve))
    : Promise.resolve();
  f.input.write(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
  const result = await Promise.race([
    reply,
    f.run?.then(() => {
      throw new Error("Original server stopped before its reply");
    }) ?? Promise.reject(new Error("Missing original server")),
  ]);
  await settled;
  return result;
}
async function initialize(f: Fixture): Promise<McpServerReply> {
  return exchange(f, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "acceptance", version: "1" },
  });
}
function initialized(f: Fixture): void {
  f.input.write(
    Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }) + "\n",
    ),
  );
}

describe("DDD29 Hunt shared initialization", () => {
  it.each(["0.13", "0.14"] as const)(
    "%s submits through the original capped MCP owner",
    async (version) => {
      const f = await fixture(version);
      expect(f.owner?.initialization).toMatchObject({
        protocolVersion: version,
        permissionCeiling: { version: 1 },
      });
      await initialize(f);
      initialized(f);
      const reply = await exchange(f, 2, "tools/call", {
        name: "codant_hunt",
        arguments: {
          action: "submit",
          title: "只需回答",
          deliverable: "answer",
          cwd: f.cwd,
          wait: false,
        },
      });

      expect(reply.error).toBeUndefined();
      expect(reply.result).not.toHaveProperty("isError", true);
      expect(
        f.socket.requests.filter((request) => request.method !== "daemon/initialize"),
      ).toMatchObject([
        {
          method: "task/submit",
          params: { real: true, deliverable: "answer", permissionCeiling: "confirm" },
        },
      ]);
    },
  );

  it.each(["0.13", "0.14"] as const)(
    "%s lists artifacts on the original MCP owner",
    async (version) => {
      const f = await fixture(version);
      expect(f.owner?.initialization).toMatchObject({
        protocolVersion: version,
        permissionCeiling: { version: 1 },
      });
      await initialize(f);
      initialized(f);
      const reply = await exchange(f, 2, "tools/call", {
        name: "codant_hunt",
        arguments: { action: "artifacts", taskId, limit: 1 },
      });

      expect(reply.error).toBeUndefined();
      expect(reply.result).not.toHaveProperty("isError", true);
      expect(
        f.socket.requests.filter((request) => request.method !== "daemon/initialize"),
      ).toMatchObject([{ method: "task/artifactList", params: { taskId, limit: 1 } }]);
    },
  );

  it("refuses operations whose capability is absent from the original MCP owner", async () => {
    const f = await fixture();
    await initialize(f);
    initialized(f);
    const list = await exchange(f, 2, "tools/call", {
      name: "codant_hunt",
      arguments: { action: "artifacts" },
    });
    const submit = await exchange(f, 3, "tools/call", {
      name: "codant_hunt",
      arguments: {
        action: "submit",
        title: "只需回答",
        deliverable: "answer",
        cwd: f.cwd,
        wait: false,
      },
    });

    expect(list.result?.isError).toBe(true);
    expect(submit.result?.isError).toBe(true);
    expect(f.socket.requests.every((request) => request.method === "daemon/initialize")).toBe(true);
  });
});

describe("DDD31 A：MCP 帧协议", () => {
  it("DDD31 clean EOF flushes the admitted legacy initialize response", async () => {
    const f = await fixture();
    f.input.end(
      Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "acceptance", version: "1" },
          },
        }) + "\n",
      ),
    );

    await f.run;
    expect(f.frames).toMatchObject([{ id: 1, result: { protocolVersion: "2025-06-18" } }]);
    expect(f.socket.physicallyClosed).toBe(true);
  });

  it("DDD31 clean EOF flushes modern control replies and stops dispatch at EOF", async () => {
    const f = await fixture();
    const metadata = {
      [MCP_META.version]: MCP_MODERN_PROTOCOL_VERSION,
      [MCP_META.capabilities]: {},
    };
    const requests = [
      { id: 1, method: "server/discover", params: { _meta: metadata } },
      { id: 2, method: "tools/list", params: { _meta: metadata } },
      { id: 3, method: "ping", params: { _meta: metadata } },
      {
        id: 4,
        method: "tools/call",
        params: { _meta: metadata, name: "codant_swarm", arguments: {} },
      },
    ];
    let beforeEof: Call[] | undefined;
    f.input.prependOnceListener("end", () => {
      beforeEof = [...f.socket.requests];
    });
    f.input.end(
      Buffer.from(
        requests.map((request) => JSON.stringify({ jsonrpc: "2.0", ...request }) + "\n").join(""),
      ),
    );

    await f.run;
    expect(f.frames).toHaveLength(3);
    expect(f.frames.find((frame) => frame.id === 1)?.result?.supportedVersions).toEqual([
      MCP_MODERN_PROTOCOL_VERSION,
    ]);
    expect(f.frames.find((frame) => frame.id === 2)?.result?.tools).toHaveLength(5);
    expect(f.frames.find((frame) => frame.id === 3)?.result?.resultType).toBe("complete");
    expect(beforeEof).toBeDefined();
    expect(f.socket.requests).toEqual(beforeEof);
    const business = f.socket.requests.filter((request) => request.method !== "daemon/initialize");
    expect(business.length).toBeLessThanOrEqual(1);
    expect(business.every((request) => request.method === "swarm/snapshot")).toBe(true);
    expect(f.socket.physicallyClosed).toBe(true);
  });

  it("DDD31 truncated EOF still reports the original framing failure", async () => {
    const f = await fixture();
    f.input.end(Buffer.from("{"));

    await f.run?.catch((error: unknown) => {
      if (!(error instanceof McpStdioLifecycleError)) throw error;
      f.expectedRunError = error;
    });
    expect(f.expectedRunError?.errors).toEqual([
      expect.objectContaining({ message: "MCP stdin ended with an incomplete UTF-8/JSON frame" }),
    ]);
    expect(f.frames).toEqual([]);
    expect(f.socket.physicallyClosed).toBe(true);
  });

  it("initialize：2025-06-18 协商+tools 能力+serverInfo", async () => {
    const f = await fixture();
    const parsed = await initialize(f);
    expect(parsed.result?.protocolVersion).toBe("2025-06-18");
    expect(parsed.result?.capabilities).toMatchObject({ tools: {} });
    expect(parsed.result?.serverInfo).toMatchObject({
      name: "codant",
      version: expect.any(String),
    });
    expect(f.socket.requests.every((call) => call.method === "daemon/initialize")).toBe(true);
  });

  it("notifications/initialized 不响应；未知方法 -32601", async () => {
    const f = await fixture();
    await initialize(f);
    initialized(f);
    const err = await exchange(f, 2, "nope", {}, false);
    expect(err.error?.code).toBe(-32601);
    expect(f.frames.map((frame) => frame.id)).toEqual([1, 2]);
  });

  it("tools/list：五工具+完整定义及使用约束", async () => {
    const f = await fixture();
    await initialize(f);
    initialized(f);
    const parsed = await exchange(f, 3, "tools/list");
    const tools = parsed.result?.tools;
    expect(tools).toEqual([
      mcpSessionDefinition,
      mcpHuntDefinition,
      mcpExecDefinition,
      mcpContextDefinition,
      mcpSwarmDefinition,
    ]);
    if (!Array.isArray(tools)) throw new Error("Missing complete original catalog");
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual([
      "codant_session",
      "codant_hunt",
      "codant_exec",
      "codant_context",
      "codant_swarm",
    ]);
    expect(mcpSessionDefinition.description).toContain("未知结果不能重发");
    expect(mcpHuntDefinition.description).toContain("mode 不受支持");
    expect(mcpExecDefinition.description).toContain("缺省 confirm");
  });

  it("tools/call：session start→send→reply 封装；工具层错误=isError 非协议错误", async () => {
    const f = await fixture();
    await initialize(f);
    initialized(f);
    const start = await exchange(f, 4, "tools/call", {
      name: "codant_session",
      arguments: { action: "start", cwd: f.cwd },
    });
    expect(JSON.stringify(start.result)).toContain(sessionId);
    expect(f.socket.requests.filter((call) => call.method === "session/start")).toHaveLength(0);
    expect(
      f.selectors[0]?.requests.filter((call) => call.method !== "daemon/initialize"),
    ).toMatchObject([
      { method: "mode/set", params: { mode: "confirm" } },
      { params: { cwd: f.cwd } },
    ]);
    expect(f.selectors[0]?.physicallyClosed).toBe(true);
    expect(f.socket.requests.filter((call) => call.method === "session/attach")).toHaveLength(1);
    const send = await exchange(f, 5, "tools/call", {
      name: "codant_session",
      arguments: { action: "send", sessionId, submissionId, text: "hi" },
    });
    expect(send.error).toBeUndefined();
    expect(send.result).not.toHaveProperty("isError", true);
    const content = send.result?.content as { type: string; text: string }[] | undefined;
    expect(content).toHaveLength(1);
    const result = JSON.parse(content?.[0]?.text ?? "{}") as Record<string, unknown>;
    expect(result).toMatchObject({
      status: "completed",
      reply: "蚁群回复",
      receipt: { sessionId, submissionId, taskId, rootTaskId: taskId, status: "accepted" },
    });
    expect(f.socket.requests.filter((call) => call.method === "session/send")).toMatchObject([
      { params: { sessionId, submissionId, text: "hi", permissionCeiling: "confirm" } },
    ]);
    const bad = await exchange(f, 6, "tools/call", {
      name: "codant_session",
      arguments: { action: "send", text: "缺 id" },
    });
    expect(bad.error).toBeUndefined();
    expect(bad.result?.isError).toBe(true);
    expect(f.socket.requests.filter((call) => call.method === "session/send")).toHaveLength(1);
  });

  it("shows only bounded configuration warnings after MCP session startup succeeds", async () => {
    const messages = Array.from(
      { length: 16 },
      (_, index) => `hooks.turn_start[${index}] 命令、参数、matcher或超时无效，已停用`,
    );
    const rejection = { at: 1, phase: "rejected" };
    const tableWarning = "hooks 必须是事件表，已停用";
    const f = await fixture(undefined, false, [
      { ...rejection, seq: 0, message: tableWarning },
      { ...rejection, seq: 1, message: "an unrelated approval observation failed" },
      { ...rejection, seq: 2, message: tableWarning, sessionId: "other-session" },
      { ...rejection, seq: 3, message: tableWarning, event: "turn_start" },
      ...messages.map((message, index) => ({ ...rejection, seq: index + 4, message })),
      { ...rejection, seq: 20, message: messages[0] },
      { ...rejection, seq: 21, message: tableWarning },
    ]);
    await initialize(f);
    initialized(f);
    const response = await exchange(f, 4, "tools/call", {
      name: "codant_session",
      arguments: { action: "start", cwd: f.cwd, mode: "plan" },
    });
    expect(response.result?.isError).toBeUndefined();
    expect(JSON.parse(String(response.result?.content?.[0]?.text))).toEqual({
      action: "start",
      sessionId,
      mode: "plan",
      hookConfigWarnings: { messages, truncated: true },
    });
    expect(f.selectors[0]?.physicallyClosed).toBe(true);
    expect(f.socket.selected).toBe(sessionId);
  });

  it("reports the trusted host limit without dispatching a session operation", async () => {
    const f = await fixture();
    await initialize(f);
    initialized(f);
    f.sessions.set(sessionId, { mode: "plan", status: "idle" });
    await f.owner?.call("session/attach", { sessionId });
    const callsBefore = f.socket.requests.length;
    const framesBefore = f.frames.length;
    const attempts = [
      { args: { action: "start", cwd: f.cwd }, identity: {} },
      {
        args: { action: "resume", cwd: f.cwd, sessionId: resumedId },
        identity: { sessionId: resumedId },
      },
      {
        args: { action: "send", sessionId, submissionId, text: "synthetic request" },
        identity: { sessionId, submissionId },
      },
    ];
    for (const [index, { args, identity }] of attempts.entries()) {
      const reply = await exchange(f, 4 + index, "tools/call", {
        name: "codant_session",
        arguments: { ...args, mode: "auto" },
        _meta: { progressToken: "session-mode-test" },
      });
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).toBe(true);
      expect(JSON.parse(String(reply.result?.content?.[0]?.text))).toEqual({
        phase: "admission",
        outcome: "not_sent",
        reason:
          'Session mode "auto" exceeds the trusted MCP host limit "confirm". Choose "confirm" or a less permissive mode.',
        ...identity,
      });
    }
    expect(f.selectors).toHaveLength(0);
    expect(f.socket.requests).toHaveLength(callsBefore);
    expect(f.socket.selected).toBe(sessionId);
    expect(f.sessions.get(sessionId)?.mode).toBe("plan");
    expect(f.frames).toHaveLength(framesBefore + attempts.length);
  });

  it("reports the trusted host limit without dispatching exec", async () => {
    const f = await fixture(undefined, true);
    await initialize(f);
    initialized(f);
    expect(f.owner?.negotiated.supportsExec).toBe(true);
    const requestsBefore = f.socket.requests.length;
    const framesBefore = f.frames.length;
    for (const [index, providedId] of [submissionId, undefined].entries()) {
      const reply = await exchange(f, 4 + index, "tools/call", {
        name: "codant_exec",
        arguments: {
          text: "synthetic permission check",
          cwd: f.cwd,
          mode: "auto",
          ...(providedId === undefined ? {} : { submissionId: providedId }),
        },
        _meta: { progressToken: "exec-mode-test" },
      });
      expect(reply.error).toBeUndefined();
      expect(reply.result?.isError).toBe(true);
      expect(JSON.parse(String(reply.result?.content?.[0]?.text))).toEqual({
        phase: "admission",
        outcome: "not_sent",
        submissionId:
          providedId ??
          expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
          ),
        reason:
          'Exec mode "auto" exceeds the trusted MCP host limit "confirm". Choose "confirm" or a less permissive mode.',
      });
    }
    expect(f.socket.requests).toHaveLength(requestsBefore);
    expect(f.selectors).toHaveLength(0);
    expect(f.frames).toHaveLength(framesBefore + 2);
  });

  it("tools/call：codant_swarm 走 swarm/snapshot；未知工具 -32602", async () => {
    const f = await fixture();
    await initialize(f);
    initialized(f);
    const snapshot = await exchange(f, 7, "tools/call", { name: "codant_swarm", arguments: {} });
    expect(snapshot.error).toBeUndefined();
    expect(snapshot.result).not.toHaveProperty("isError", true);
    expect(f.socket.requests.filter((call) => call.method === "swarm/snapshot")).toHaveLength(1);
    const before = f.socket.requests.length;
    const unknown = await exchange(f, 8, "tools/call", { name: "nope_tool", arguments: {} });
    expect(unknown.result).toBeUndefined();
    expect(unknown.error?.code).toBe(-32602);
    expect(unknown.error?.message).toContain("Unknown MCP tool");
    expect(f.socket.requests).toHaveLength(before);
  });

  it("keeps each startup mode on its own unbound selection socket", async () => {
    const f = await fixture();
    await initialize(f);
    initialized(f);
    const previouslySelected = "prior-session";
    f.sessions.set(previouslySelected, { mode: "confirm", status: "idle" });
    await f.owner?.call("session/attach", { sessionId: previouslySelected });
    const [start, resume] = await Promise.all([
      exchange(f, 4, "tools/call", {
        name: "codant_session",
        arguments: { action: "start", cwd: f.cwd, mode: "plan" },
      }),
      exchange(f, 5, "tools/call", {
        name: "codant_session",
        arguments: { action: "resume", sessionId: resumedId, cwd: f.cwd },
      }),
    ]);
    expect(start.result?.isError).toBe(true);
    expect(JSON.parse(String(start.result?.content?.[0]?.text))).toMatchObject({
      phase: "mode",
      sessionId,
      acquiredAction: "start",
      acquired: { sessionId },
    });
    expect(resume.result?.isError).toBeUndefined();
    expect(f.owner?.selectedSessionId).toBe(resumedId);
    expect(f.sessions.get(previouslySelected)?.mode).toBe("confirm");
    expect(f.sessions.get(sessionId)?.mode).toBe("plan");
    expect(f.sessions.get(resumedId)?.mode).toBe("confirm");
    expect(f.socket.requests.filter((call) => call.method === "mode/set")).toHaveLength(0);
    expect(
      f.selectors.map((peer) =>
        peer.requests.filter((call) => call.method !== "daemon/initialize"),
      ),
    ).toMatchObject([
      [{ method: "mode/set", params: { mode: "plan" } }, { method: "session/start" }],
      [{ method: "mode/set", params: { mode: "confirm" } }, { method: "session/resume" }],
    ]);
  });

  it.each(["instance", "mode"] as const)(
    "does not select on an unconfirmed startup %s",
    async (failure) => {
      const f = await fixture();
      f.selectionFailure = failure;
      await initialize(f);
      initialized(f);
      const reply = await exchange(f, 4, "tools/call", {
        name: "codant_session",
        arguments: { action: "start", cwd: f.cwd, mode: "plan" },
      });
      expect(reply.result?.isError).toBe(true);
      expect(JSON.stringify(reply.result)).toContain("not_sent");
      expect(f.sessions.size).toBe(0);
      expect(f.selectors[0]?.physicallyClosed).toBe(true);
      expect(f.selectors[0]?.requests.some((request) => request.method === "session/start")).toBe(
        false,
      );
      expect(f.owner?.isCurrent()).toBe(true);
    },
  );

  it("only closes the original selection socket on startup cancellation", async () => {
    const f = await fixture();
    f.selectionFailure = "hold";
    await initialize(f);
    initialized(f);
    const pending = new Promise<void>((resolve) => {
      f.onSelectionMode = resolve;
    });
    const settled = new Promise<void>((resolve) => f.finishes.set(4, resolve));
    f.input.write(
      Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "codant_session",
            arguments: { action: "start", cwd: f.cwd, mode: "plan" },
          },
        }) + "\n",
      ),
    );
    await pending;
    f.input.write(
      Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 4 },
        }) + "\n",
      ),
    );
    await settled;
    expect(f.frames.some((frame) => frame.id === 4)).toBe(false);
    expect(f.sessions.size).toBe(0);
    expect(f.selectors[0]?.physicallyClosed).toBe(true);
    expect(f.owner?.isCurrent()).toBe(true);
  });

  it("retains the acquired session and close owner after an unconfirmed selection close", async () => {
    const f = await fixture();
    f.selectionFailure = "close";
    await initialize(f);
    initialized(f);
    const reply = exchange(f, 4, "tools/call", {
      name: "codant_session",
      arguments: { action: "start", cwd: f.cwd, mode: "plan" },
    });
    await vi.advanceTimersByTimeAsync(0);
    const selection = f.selectors[0];
    if (selection === undefined) throw new Error("Expected the original selection socket");
    try {
      expect(selection.destroyed).toBe(true);
      expect(selection.physicallyClosed).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      const failed = (await reply).result;
      expect(failed?.isError).toBe(true);
      expect(JSON.parse(String(failed?.content?.[0]?.text))).toMatchObject({
        phase: "selectionClose",
        sessionId,
        acquiredAction: "start",
        acquired: { sessionId },
      });
      expect(f.socket.requests.some((request) => request.method === "session/attach")).toBe(false);
      const error = await f.run?.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(McpStdioLifecycleError);
      f.expectedRunError = error as McpStdioLifecycleError;
      expect(f.expectedRunError.closeOriginal).toHaveLength(2);
      const confirmed = Promise.all(f.expectedRunError.closeOriginal.map((close) => close()));
      selection.confirmClose();
      await confirmed;
    } finally {
      if (!selection.physicallyClosed) selection.confirmClose();
    }
  });

  it("preserves the known resume receipt when a busy session refuses a mode change", async () => {
    const f = await fixture();
    await initialize(f);
    initialized(f);
    f.sessions.set(resumedId, { mode: "confirm", status: "busy" });
    const resume = await exchange(f, 6, "tools/call", {
      name: "codant_session",
      arguments: { action: "resume", sessionId: resumedId, cwd: f.cwd, mode: "plan" },
    });
    expect(resume.result?.isError).toBe(true);
    const result = JSON.stringify(resume.result);
    expect(result).toContain("acquiredAction");
    expect(result).toContain(resumedId);
    expect(f.sessions.get(resumedId)?.mode).toBe("confirm");
    expect(f.socket.requests.filter((call) => call.method === "mode/set")).toHaveLength(0);
    expect(f.selectors[0]?.physicallyClosed).toBe(true);
  });
});
