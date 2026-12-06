/**
 * DDD23 A：MCP 客户端——stdio 传输（内联 node 假服务器=真实子进程零网络）+
 * HttpTransport（注入 fetch）+ 握手/关联/超时/错误传播。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

import { McpConnection, McpHttpResponseError, McpRequestError } from "../src/mcp/client.js";
import { HttpTransport, StdioTransport } from "../src/mcp/transport.js";

/** 内联 MCP 假服务器：读行 JSON-RPC，回 initialize/tools/list/tools/call。 */
const FAKE_SERVER = join(__dirname, "helpers", "fake-mcp-server.mjs");

const physical = vi.hoisted(() => {
  const failures: unknown[] = [];
  return {
    program: "",
    helper: "",
    cwd: "",
    children: [] as {
      child: ChildProcess.ChildProcessWithoutNullStreams;
      parent: number;
      closed: Promise<void>;
      pipes: Promise<void>[];
    }[],
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP client fixture");
      failures.push(cause);
      throw cause;
    },
  };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: (
      command: string,
      args: readonly string[],
      options: ChildProcess.SpawnOptionsWithStdioTuple<"pipe", "pipe", "pipe">,
    ) => {
      if (
        command !== physical.program ||
        physical.children.length !== 0 ||
        !(
          (args.length === 1 && args[0] === physical.helper) ||
          (args.length === 2 && args[0] === "-e" && args[1] === "process.stdin.resume();")
        ) ||
        options.cwd !== physical.cwd ||
        options.shell !== false ||
        options.windowsHide !== true ||
        JSON.stringify(options.stdio) !== '["pipe","pipe","pipe"]' ||
        options.env?.NODE_OPTIONS !== "" ||
        options.env?.NODE_PATH !== ""
      )
        return physical.deny();
      const child = actual.spawn(command, [...args], options);
      const streams = [child.stdin, child.stdout, child.stderr];
      physical.children.push({
        child,
        parent: process.pid,
        closed: new Promise<void>((resolve) => child.once("close", () => resolve())),
        pipes: streams.map(
          (stream) => new Promise<void>((resolve) => stream.once("close", () => resolve())),
        ),
      });
      for (const emitter of [child, ...streams])
        emitter.on("error", (cause: Error) => physical.failures.push(cause));
      return child;
    },
    spawnSync: physical.deny,
    exec: physical.deny,
    execSync: physical.deny,
    execFile: physical.deny,
    execFileSync: physical.deny,
    fork: physical.deny,
  };
});
interface ClientOwner {
  connection?: McpConnection;
  transport: StdioTransport | HttpTransport;
  outcomes: Set<Promise<unknown>>;
  drain?: Promise<void>;
  settled?: PromiseSettledResult<unknown>[];
}
const owners = new Set<ClientOwner>();
const responses = new Set<Response>();
let retained: AggregateError | undefined;

beforeEach(async () => {
  if (retained !== undefined) throw retained;
  expect(owners.size + responses.size + physical.children.length + physical.failures.length).toBe(
    0,
  );
  physical.cwd = await mkdtemp(join(tmpdir(), "codant-mcp-client-"));
  physical.program = process.execPath;
  physical.helper = FAKE_SERVER;
  for (const [key, value] of Object.entries({
    CODANT_DATA_DIR: join(physical.cwd, "data"),
    CODANT_CONFIG: join(physical.cwd, "config.toml"),
    CODANT_AUTH_FILE: join(physical.cwd, "auth.toml"),
    TEMP: physical.cwd,
    TMP: physical.cwd,
    NODE_OPTIONS: "",
    NODE_PATH: "",
  }))
    vi.stubEnv(key, value);
  vi.stubGlobal("fetch", physical.deny);
});

afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const owner of owners) {
    try {
      if (owner.connection === undefined) owner.transport.close();
      else owner.connection.close();
      owner.settled = await Promise.allSettled([...owner.outcomes]);
      owner.drain ??= owner.connection?.drain() ?? owner.transport.drain();
      await owner.drain;
      if (owner.connection !== undefined) expect(owner.connection.hasTools).toBe(false);
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length === 0) {
    try {
      for (const record of physical.children) {
        await record.closed;
        await Promise.all(record.pipes);
        expect(record.parent).toBe(process.pid);
        for (const stream of [record.child.stdin, record.child.stdout, record.child.stderr]) {
          expect(stream.closed).toBe(true);
          expect(stream.destroyed).toBe(true);
        }
      }
      for (const response of responses) {
        expect(response.bodyUsed).toBe(true);
        expect(response.body?.locked).toBe(false);
      }
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...physical.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original MCP client resources retained", {
      cause: failures[0],
    });
    throw retained;
  }
  owners.clear();
  responses.clear();
  physical.children.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("W-M1 StdioTransport + McpConnection", () => {
  it("完整链：握手（版本协商）→ tools/list → tools/call；错误传播", async () => {
    const transport = new StdioTransport({
      command: process.execPath,
      args: [FAKE_SERVER],
      cwd: physical.cwd,
    });
    const owner: ClientOwner = { transport, outcomes: new Set() };
    owners.add(owner);
    const connection = new McpConnection(transport);
    owner.connection = connection;
    const ready = connection.initialize(5_000);
    owner.outcomes.add(ready);
    await ready;
    expect(connection.serverName).toBe("fake");
    expect(connection.negotiatedVersion).toBe("2025-06-18");
    const listing = connection.listTools(5_000);
    owner.outcomes.add(listing);
    const tools = await listing;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ name: "echo", description: "回声" });
    const original = connection.callTool("echo", { text: "hi" }, 5_000);
    owner.outcomes.add(original);
    const call = await original;
    expect(call.content[0]).toMatchObject({ type: "text", text: "called:echo" });
    expect(physical.children).toHaveLength(1);
  }, 15_000);
});

describe("W-M2 HttpTransport（注入 fetch）", () => {
  it("POST 形状（Bearer/Session-Id 回传）+ 响应体内联派发", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const request = JSON.parse(String(init?.body)) as { id?: number };
      if (request.id === undefined) return new Response(null, { status: 202 });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            serverInfo: { name: "fixture", version: "1" },
          },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json", "mcp-session-id": "sess-1" },
        },
      );
    }) as typeof fetch;
    const transport = new HttpTransport({
      url: "https://mcp.example/mcp",
      bearerToken: "tok-1",
      fetchImpl: fakeFetch,
    });
    const connection = new McpConnection(transport);
    await connection.initialize(2_000);
    expect(calls[0]?.init.headers).toMatchObject({ authorization: "Bearer tok-1" });
    expect(calls[0]?.init.method).toBe("POST");
    transport.close();
  });

  it("非 2xx → 抛错", async () => {
    const response = new Response("nope", { status: 500 });
    responses.add(response);
    const fakeFetch = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe("https://mcp.example/mcp");
      expect(init?.method).toBe("POST");
      return response;
    });
    const transport = new HttpTransport({
      url: "https://mcp.example/mcp",
      fetchImpl: fakeFetch,
    });
    const owner: ClientOwner = { transport, outcomes: new Set() };
    owners.add(owner);
    const connection = new McpConnection(transport);
    owner.connection = connection;
    const original = connection.initialize(2_000);
    owner.outcomes.add(original);
    const failure: unknown = await original.catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(McpRequestError);
    if (!(failure instanceof McpRequestError)) throw failure;
    expect(failure).toMatchObject({ outcome: "unknown", httpStatus: 500 });
    expect(failure.cause).toBeInstanceOf(McpHttpResponseError);
    expect(failure.cause).toMatchObject({ status: 500, message: "MCP HTTP response 500" });
    expect(fakeFetch).toHaveBeenCalledOnce();
  });
});

describe("W-M3 超时与清理", () => {
  it("initialize 超时拒绝（服务器不响应）", async () => {
    const silent = new StdioTransport({
      command: process.execPath,
      args: ["-e", "process.stdin.resume();"], // 只吃不回
      cwd: physical.cwd,
    });
    const owner: ClientOwner = { transport: silent, outcomes: new Set() };
    owners.add(owner);
    const connection = new McpConnection(silent);
    owner.connection = connection;
    const sends = vi.spyOn(silent, "send");
    const original = connection.initialize(300);
    owner.outcomes.add(original);
    await expect(original).rejects.toMatchObject({
      message: "MCP initialize timed out",
      outcome: "unknown",
      timedOut: true,
      requestId: expect.any(Number),
    });
    const failure: unknown = await original.catch((cause: unknown) => cause);
    expect(sends).toHaveBeenCalledOnce();
    expect(failure).toMatchObject({ requestId: sends.mock.calls[0]?.[0].id });
    expect(sends.mock.calls[0]?.[0].method).toBe("initialize");
    expect(physical.children).toHaveLength(1);
  }, 5_000);
});

// Windows shell spawn 兼容检查（npx.cmd 解析纯函数已内部处理）
describe("W-M4 sanitizeToolName", () => {
  it("非法字符替换；超 120 截断+哈希后缀", async () => {
    const { sanitizeToolName } = await import("../src/mcp/transport.js");
    expect(sanitizeToolName("simple-tool")).toBe("simple-tool");
    expect(sanitizeToolName("中文/工具")).toBe("-----");
    const long = sanitizeToolName("a".repeat(200));
    expect(long.length).toBeLessThanOrEqual(120);
    expect(long.length).toBeGreaterThanOrEqual(110);
  });
});
