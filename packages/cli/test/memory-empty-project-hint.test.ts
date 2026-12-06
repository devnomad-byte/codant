import type * as ChildProcess from "node:child_process";
import type * as Net from "node:net";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const ports = vi.hoisted(() => ({
  request: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  ensure: vi.fn<() => Promise<"existing" | "failed">>(),
  denied: vi.fn((): never => {
    throw new Error("Unexpected external access in memory CLI fixture");
  }),
}));
vi.mock("../src/daemon-spawn.js", () => ({
  ensureDaemon: ports.ensure,
  probeDaemonEndpoint: ports.denied,
}));
vi.mock("@codant/api/client", () => ({
  daemonPaths: ports.denied,
  requestMemory: ports.request,
  requestMemoryUsage: ports.denied,
  requestOfflineMemoryUsage: ports.denied,
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("node:net", async (original) => ({
  ...(await original<typeof Net>()),
  connect: ports.denied,
  createConnection: ports.denied,
  createServer: ports.denied,
}));

import { runMemoryCommand } from "../src/memory.js";

const emptyPage = { data: [], currentScope: "v2-test" };
const streams = [process.stdin, process.stdout, process.stderr];
let descriptors: (PropertyDescriptor | undefined)[];
let output: string;
let hint: string;
let order: string[];
let stderrMode: "normal" | "throw" | "error";

beforeEach(() => {
  descriptors = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
  for (const stream of streams)
    Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
  ports.request.mockReset().mockResolvedValue(emptyPage);
  ports.ensure.mockReset().mockResolvedValue("existing");
  ports.denied.mockClear();
  output = "";
  hint = "";
  order = [];
  stderrMode = "normal";
  vi.stubGlobal("fetch", ports.denied);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk, encodingOrCallback, callback) => {
    output += String(chunk);
    order.push("stdout");
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    done?.();
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk, encodingOrCallback, callback) => {
    if (stderrMode === "throw") throw new Error("stderr write failed");
    hint += String(chunk);
    order.push("stderr");
    const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    if (stderrMode === "error") {
      const failure = new Error("stderr emitted failure");
      queueMicrotask(() => {
        done?.(failure);
        process.stderr.emit("error", failure);
      });
    } else done?.();
    return true;
  });
});

afterEach(() => {
  try {
    expect(ports.denied).not.toHaveBeenCalled();
  } finally {
    for (const [index, stream] of streams.entries()) {
      const descriptor = descriptors[index];
      if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
      else Object.defineProperty(stream, "isTTY", descriptor);
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("prints original JSON before a recovery hint for an empty interactive project homepage", async () => {
  await runMemoryCommand(["list"]);
  expect(output).toBe(JSON.stringify(emptyPage, null, 2) + "\n");
  expect(order).toEqual(["stdout", "stderr"]);
  expect(hint).toContain("codant memory list --scope all");
  expect(hint).toContain("codant memory show <完整ID>");
  expect(hint).toContain("核对所属项目");
  expect(hint).toMatchInlineSnapshot(`
    "目录身份未确认，当前按路径原拼写查找。
    当前项目没有显示记忆。可运行 codant memory list --scope all，
    再用 codant memory show <完整ID> 查看并核对所属项目。
    "
  `);
});

it.for([
  { args: ["list", "--scope", "user"], tty: -1, more: false },
  { args: ["list", "--scope", "all"], tty: -1, more: false },
  { args: ["list", "--cursor", "next"], tty: -1, more: false },
  { args: ["list"], tty: 0, more: false },
  { args: ["list"], tty: 1, more: false },
  { args: ["list"], tty: 2, more: false },
  { args: ["list"], tty: -1, more: true },
])(
  "does not hint outside an empty interactive project homepage: $args, $tty, $more",
  async (item) => {
    if (item.tty >= 0) {
      const stream = streams[item.tty];
      if (stream === undefined) throw new Error("Invalid fixture stream");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: false });
    }
    if (item.more) ports.request.mockResolvedValue({ ...emptyPage, nextCursor: "next" });
    await runMemoryCommand(item.args);
    expect(hint).toBe("");
  },
);

it.for(["user", "all"])("does not treat a mismatched %s response as a project", async (scope) => {
  ports.request.mockResolvedValue({ ...emptyPage, currentScope: scope });
  await runMemoryCommand(["list"]);
  expect(hint).toBe("");
});

it.for(["throw", "error"] as const)(
  "keeps the successful JSON result when optional stderr fails: %s",
  async (mode) => {
    stderrMode = mode;
    await expect(runMemoryCommand(["list"])).resolves.toBeUndefined();
    await Promise.resolve();
    expect(output).toBe(JSON.stringify(emptyPage, null, 2) + "\n");
  },
);

it.for(["destroyed", "writableEnded"] as const)(
  "does not write a hint when stderr is already %s",
  async (property) => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stderr, property);
    Object.defineProperty(process.stderr, property, { configurable: true, value: true });
    try {
      await expect(runMemoryCommand(["list"])).resolves.toBeUndefined();
      expect(output).toBe(JSON.stringify(emptyPage, null, 2) + "\n");
      expect(hint).toBe("");
      expect(order).toEqual(["stdout"]);
    } finally {
      if (descriptor === undefined) Reflect.deleteProperty(process.stderr, property);
      else Object.defineProperty(process.stderr, property, descriptor);
    }
  },
);

it("does not print a hint when the RPC fails", async () => {
  ports.request.mockRejectedValue(new Error("RPC failure"));
  await expect(runMemoryCommand(["list"])).rejects.toThrow("RPC failure");
  expect(output).toBe("");
  expect(hint).toBe("");
});
