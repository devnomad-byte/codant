import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { createInterface } from "node:readline/promises";
import type * as Readline from "node:readline/promises";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { runChat, runResume } from "../src/chat.js";
import { handleMcpRequest } from "../src/mcp-server.js";
import { HISTORY_CAPABILITIES } from "../src/protocol.js";

vi.mock("node:net", () => ({ createConnection: vi.fn() }));
vi.mock("node:readline/promises", () => ({ createInterface: vi.fn() }));
afterEach(() => vi.restoreAllMocks()); // In-memory IO only; no daemon, model, command or file tool.

function startFixture(
  failure?: "refuse" | "wrong-mode" | "bad-reply" | "disconnect" | "write" | "scoped-refusal",
  legacyApproval = false,
) {
  const socket = new Duplex({
    read() {},
    write(bytes: Buffer, _encoding, complete) {
      complete(respond(bytes));
    },
  });
  const methods: [string, Record<string, unknown>][] = [];
  vi.mocked(createConnection)
    .mockClear()
    .mockImplementation(() => {
      queueMicrotask(() => socket.emit("connect"));
      return socket as unknown as Socket;
    });
  const question = vi.fn().mockResolvedValue("/exit");
  vi.mocked(createInterface).mockReturnValue({
    question,
    close: vi.fn(),
    on: vi.fn(),
    async *[Symbol.asyncIterator]() {
      for (;;) yield await question();
    },
  } as unknown as ReturnType<typeof createInterface>);
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  function respond(bytes: Buffer): Error | undefined {
    const { id, method, params } = JSON.parse(bytes.toString()) as {
      id: string;
      method?: string;
      params: Record<string, unknown>;
    };
    if (method === undefined) return;
    const reply = (value: object) =>
      socket.push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, ...value }) + "\n"));
    if (method === "daemon/initialize") {
      if (params.protocolVersion !== "0.4")
        reply({ error: { code: -32001, message: "Unsupported" } });
      else
        reply({
          result: {
            protocolVersion: "0.4",
            serverVersion: "fixture",
            instanceId: "fixture",
            capabilities: HISTORY_CAPABILITIES,
          },
        });
      return;
    }
    methods.push([method, params]);
    if (method === "mode/set") {
      if (failure === "write") return new Error("fixture write failure");
      if (failure === "disconnect") socket.destroy();
      else if (failure === "bad-reply") reply({ error: null });
      else if (
        failure === "refuse" ||
        (failure === "scoped-refusal" && params.sessionId !== undefined)
      )
        reply({ error: { code: -32601, message: "Mode unavailable" } });
      else
        reply({ result: { ok: true, mode: failure === "wrong-mode" ? "confirm" : params.mode } });
    } else if (method === "session/start") reply({ result: { sessionId: "chat-created" } });
    else if (method === "session/resume")
      reply({ result: { sessionId: "chat-created", restored: 2, preview: [] } });
    else if (method === "session/send") {
      if (legacyApproval && params.text === "第一问") {
        socket.push(
          Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "approval/request",
              params: { approvalId: "legacy-fixture", tool: "fixture", path: "fixture" },
            }) + "\n",
          ),
        );
      }
      setImmediate(() => reply({ result: { reply: "fixture reply" } }));
    } else if (method === "session/refresh")
      reply({ error: { code: -32022, message: "会话已不可用，未清除文件缓存。" } });
    else if (method === "approval/respond") reply({ result: { ok: true } });
    else if (method === "session/exit") reply({ result: { ok: true } });
    else throw new Error(`Unexpected fixture request ${method}`);
  }
  return { methods, socket, question, stdout, stderr };
}

async function pipeReadline(text: string | Error) {
  const readline = await vi.importActual<typeof Readline>("node:readline/promises");
  const pipe = new PassThrough();
  vi.mocked(createInterface).mockImplementation(() => {
    const rl = readline.createInterface({ input: pipe, terminal: false, crlfDelay: Infinity });
    queueMicrotask(() => {
      if (text instanceof Error) pipe.destroy(text);
      else pipe.end(text);
    });
    return rl;
  });
  return pipe;
}

it("drains all buffered pipe lines in order through explicit exit", async () => {
  const f = startFixture();
  const pipe = await pipeReadline("第一问\r\n\r\n第二问\r\n/exit\r\n跳过尾行");
  try {
    expect(await runChat()).toBe(0);
    expect(f.methods).toEqual([
      ["session/start", { cwd: process.cwd() }],
      ["session/send", { sessionId: "chat-created", text: "第一问" }],
      ["session/send", { sessionId: "chat-created", text: "第二问" }],
      ["session/exit", { sessionId: "chat-created" }],
    ]);
    expect(f.socket.destroyed).toBe(true);
  } finally {
    pipe.destroy();
    f.socket.destroy();
  }
});

it.each([
  { label: "EOF", input: "", code: 0 },
  { label: "read failure", input: new Error("fixture input failure"), code: 1 },
])("finishes an empty pipe at $label without sending session/exit", async ({ input, code }) => {
  const f = startFixture();
  const pipe = await pipeReadline(input);
  try {
    expect(await runResume()).toBe(code);
    expect(f.methods).toEqual([["session/resume", { cwd: process.cwd() }]]);
    expect(f.socket.destroyed).toBe(true);
    if (code !== 0)
      expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining("读取会话输入失败"));
  } finally {
    pipe.destroy();
    f.socket.destroy();
  }
});

it("never treats a piped message as approval on a legacy daemon", async () => {
  const f = startFixture(undefined, true);
  const pipe = await pipeReadline("第一问\nyes");
  try {
    expect(await runResume()).toBe(0);
    expect(f.methods).toEqual([
      ["session/resume", { cwd: process.cwd() }],
      ["session/send", { sessionId: "chat-created", text: "第一问" }],
      ["approval/respond", { approvalId: "legacy-fixture", decision: "denied" }],
      ["session/send", { sessionId: "chat-created", text: "yes" }],
    ]);
    expect(f.socket.destroyed).toBe(true);
  } finally {
    pipe.destroy();
    f.socket.destroy();
  }
});

it("reports a refresh rejection and keeps processing the remaining pipe", async () => {
  const f = startFixture();
  const pipe = await pipeReadline("/refresh\n下一问\n/exit");
  try {
    expect(await runChat()).toBe(0);
    expect(f.methods).toEqual([
      ["session/start", { cwd: process.cwd() }],
      ["session/refresh", { sessionId: "chat-created" }],
      ["session/send", { sessionId: "chat-created", text: "下一问" }],
      ["session/exit", { sessionId: "chat-created" }],
    ]);
    expect(f.stdout).toHaveBeenCalledWith(expect.stringContaining("刷新失败"));
    expect(f.stdout).not.toHaveBeenCalledWith(expect.stringContaining("已清除已读缓存"));
  } finally {
    pipe.destroy();
    f.socket.destroy();
  }
});

it.each([
  ["session/start", runChat],
  ["session/resume", runResume],
] as const)("confirms the startup setting on the original wire before %s", async (method, run) => {
  const f = startFixture();
  try {
    expect(await run("plan")).toBe(0);
    expect(f.methods).toEqual([
      ["mode/set", { mode: "plan" }],
      [method, { cwd: process.cwd() }],
      ...(run === runResume ? [["mode/set", { mode: "plan", sessionId: "chat-created" }]] : []),
      ["session/exit", { sessionId: "chat-created" }],
    ]);
    expect(createConnection).toHaveBeenCalledTimes(1);
  } finally {
    f.socket.destroy();
  }
});

it.each([
  ["refuse", "请升级"],
  ["wrong-mode", "回执"],
  ["bad-reply", "无效的 daemon 回执"],
  ["disconnect", "连接"],
  ["write", "写入请求"],
] as const)("does not start a session when the startup mode is %s", async (failure, message) => {
  const f = startFixture(failure);
  try {
    expect(await runChat("plan")).toBe(1);
    expect(f.methods).toEqual([["mode/set", { mode: "plan" }]]);
    expect(f.question).not.toHaveBeenCalled();
    expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(createConnection).toHaveBeenCalledTimes(1);
  } finally {
    f.socket.destroy();
  }
});

it("retains scoped mode confirmation after resume without reading input on failure", async () => {
  const f = startFixture("scoped-refusal");
  try {
    expect(await runResume("plan")).toBe(1);
    expect(f.methods).toEqual([
      ["mode/set", { mode: "plan" }],
      ["session/resume", { cwd: process.cwd() }],
      ["mode/set", { mode: "plan", sessionId: "chat-created" }],
    ]);
    expect(f.question).not.toHaveBeenCalled();
    expect(f.stderr).toHaveBeenCalledWith(expect.stringContaining("会话已恢复，所请求模式未确认"));
  } finally {
    f.socket.destroy();
  }
});

it("rejects an invalid explicit startup mode before connecting", async () => {
  const f = startFixture();
  try {
    expect(await runResume("unknown")).toBe(1);
    expect(createConnection).not.toHaveBeenCalled();
    expect(f.methods).toEqual([]);
  } finally {
    f.socket.destroy();
  }
});

it("leaves the mode of an ordinary resume to the selected session", async () => {
  const f = startFixture();
  try {
    expect(await runResume()).toBe(0);
    expect(f.methods).toEqual([
      ["session/resume", { cwd: process.cwd() }],
      ["session/exit", { sessionId: "chat-created" }],
    ]);
  } finally {
    f.socket.destroy();
  }
});

it("keeps chat usable after a failed scoped /mode and rejects extra parameters", async () => {
  const f = startFixture("scoped-refusal");
  f.question.mockResolvedValueOnce("/mode auto extra").mockResolvedValueOnce("/mode auto");
  try {
    expect(await runChat()).toBe(0);
    expect(f.methods).toEqual([
      ["session/start", { cwd: process.cwd() }],
      ["mode/set", { mode: "auto", sessionId: "chat-created" }],
      ["session/exit", { sessionId: "chat-created" }],
    ]);
    expect(f.stdout).toHaveBeenCalledWith(expect.stringContaining("Mode unavailable"));
    expect(f.stdout).not.toHaveBeenCalledWith(expect.stringContaining("权限模式已切换"));
  } finally {
    f.socket.destroy();
  }
});

it.each([false, true])(
  "MCP mode is scoped and its failure is not a successful start: %s",
  async (fail) => {
    const call = vi.fn(async (method: string) => {
      if (method === "mode/set" && fail) throw new Error("MCP mode rejected");
      return { sessionId: "mcp-created" };
    });
    const line = await handleMcpRequest(
      {
        id: 1,
        method: "tools/call",
        params: { name: "codant_session", arguments: { action: "start", mode: "plan" } },
      },
      { call, connect: async () => undefined },
    );
    expect(call).toHaveBeenLastCalledWith("mode/set", { mode: "plan", sessionId: "mcp-created" });
    if (line === undefined) throw new Error("Missing MCP response");
    const reply = JSON.parse(line) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    expect(reply.result.isError === true).toBe(fail);
    expect(reply.result.content[0]?.text).toContain(fail ? "MCP mode rejected" : "会话已建立");
  },
);
