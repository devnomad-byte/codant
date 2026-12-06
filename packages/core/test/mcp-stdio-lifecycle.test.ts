import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { McpConnection } from "../src/mcp/client.js";
import { StdioTransport } from "../src/mcp/transport.js";
import { MCP_PROTOCOL_VERSION } from "../src/mcp/protocol.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP stdio fixture");
      failures.push(cause);
      throw cause;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: vi.fn(external.deny),
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
const call = { jsonrpc: "2.0" as const, id: 1, method: "tools/call" };
type WriteCallback = (error?: Error | null) => void;
type Pipe = EventEmitter & { destroyed: boolean };
interface StdioOwner {
  child: EventEmitter & {
    stdin: Pipe & {
      write: Mock<(text: string, callback: WriteCallback) => boolean>;
      end: Mock<() => void>;
    };
    stdout: Pipe;
    stderr: Pipe;
    kill: Mock<() => boolean>;
  };
  transport: StdioTransport;
  connection?: McpConnection;
  write: Mock<(text: string, callback: WriteCallback) => boolean>;
  callbacks: WriteCallback[];
  pending: Set<WriteCallback>;
  operations: Set<Promise<unknown>>;
  drains: Set<Promise<void>>;
  callbackErrors: Error[];
  faults: Error[];
  drain?: Promise<void>;
  settlement?: Promise<PromiseSettledResult<void>[]>;
  failure?: unknown;
  closed: boolean;
  close: () => void;
  written: (count: number) => Promise<void>;
}
const owners = new Set<StdioOwner>(),
  retainedFaults: StdioOwner[] = [];
let retained: AggregateError | undefined;

function fixture(selected = true): StdioOwner {
  const callbacks: WriteCallback[] = [],
    callbackErrors: Error[] = [];
  const pending = new Set<WriteCallback>();
  const waiters = new Map<number, () => void>();
  const write = vi.fn((_text: string, callback: (error?: Error | null) => void) => {
    const original: WriteCallback = (error) => {
      if (!pending.delete(original)) throw new Error("Original write callback repeated");
      if (error) callbackErrors.push(error);
      callback(error);
    };
    callbacks.push(original);
    pending.add(original);
    waiters.get(callbacks.length)?.();
    waiters.delete(callbacks.length);
    return false;
  });
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { write, end: vi.fn<() => void>(), destroyed: false }),
    stdout: Object.assign(new EventEmitter(), { destroyed: false }),
    stderr: Object.assign(new EventEmitter(), { destroyed: false }),
    kill: vi.fn(() => true),
  });
  vi.mocked(spawn).mockImplementation((command, args, options) => {
    if (
      command !== process.execPath ||
      !Array.isArray(args) ||
      args.length !== 0 ||
      options?.shell !== false ||
      options.windowsHide !== true
    )
      return external.deny();
    return child as unknown as ReturnType<typeof spawn>;
  });
  const transport = new StdioTransport({ command: process.execPath, args: [] });
  const owner: StdioOwner = {
    child,
    transport,
    write,
    callbacks,
    pending,
    callbackErrors,
    operations: new Set(),
    drains: new Set(),
    faults: [],
    closed: false,
    close: () => {
      if (owner.closed) return;
      owner.closed = true;
      for (const pipe of [child.stdin, child.stdout, child.stderr]) {
        pipe.destroyed = true;
        pipe.emit("close");
      }
      child.emit("close", 0, null);
    },
    written: (count) =>
      callbacks.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.set(count, resolve);
          }),
  };
  owners.add(owner);
  const send = transport.send.bind(transport);
  vi.spyOn(transport, "send").mockImplementation((...args) => {
    const original = send(...args);
    owner.operations.add(original);
    void original.catch(() => undefined);
    return original;
  });
  const drain = transport.drain.bind(transport);
  vi.spyOn(transport, "drain").mockImplementation(() => {
    const original = drain();
    owner.drains.add(original);
    owner.drain ??= original;
    void original.catch(() => undefined);
    return original;
  });
  if (selected)
    transport.configureProtocol({
      era: "legacy",
      version: MCP_PROTOCOL_VERSION,
      phase: "selected",
    });
  return owner;
}

beforeEach(() => {
  if (retained !== undefined) throw retained;
  expect(owners.size + external.failures.length).toBe(0);
  vi.useFakeTimers();
  vi.stubGlobal("fetch", external.deny);
  vi.mocked(spawn).mockReset().mockImplementation(external.deny);
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  const failures: unknown[] = [];
  for (const owner of owners) {
    try {
      if (owner.connection === undefined) owner.transport.close();
      else owner.connection.close();
      for (const callback of [...owner.pending]) callback(new Error("fixture write close"));
      owner.close();
      await Promise.allSettled([...owner.operations]);
      owner.drain ??= owner.connection?.drain() ?? owner.transport.drain();
      owner.settlement ??= Promise.allSettled([owner.drain]);
      const [result] = await owner.settlement;
      if (owner.faults.length === 0) {
        if (result?.status !== "fulfilled") throw result?.reason;
      } else {
        if (result?.status !== "rejected") throw new Error("Missing original close failure");
        owner.failure = result.reason;
        const original: unknown = result.reason;
        if (!(original instanceof AggregateError)) throw original;
        expect(original.errors).toEqual(owner.faults);
        owner.faults.forEach((cause, index) => expect(original.errors[index]).toBe(cause));
        retainedFaults.push(owner);
      }
      expect(owner.pending.size).toBe(0);
      expect(owner.child.stdin.end).toHaveBeenCalledOnce();
      for (const pipe of [owner.child.stdin, owner.child.stdout, owner.child.stderr])
        expect(pipe.destroyed).toBe(true);
    } catch (cause) {
      failures.push(cause);
    }
  }
  failures.push(...external.failures);
  try {
    expect(vi.getTimerCount()).toBe(0);
  } catch (cause) {
    failures.push(cause);
  }
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Original MCP stdio resources retained", {
      cause: failures[0],
    });
    throw retained;
  }
  owners.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["error", "exit"])(
  "%s rejects requests but only actual close proves local drain",
  async (event) => {
    const f = fixture(false),
      connection = new McpConnection(f.transport);
    f.connection = connection;
    const ready = connection.initialize();
    f.operations.add(ready);
    await f.written(1);
    const firstWrite = f.write.mock.calls[0];
    if (firstWrite === undefined) throw new Error("Missing original initialize write");
    const request = JSON.parse(firstWrite[0]) as { id: number };
    f.callbacks[0]?.();
    f.child.stdin.emit("drain");
    f.child.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "stdio-fixture", version: "1" },
          },
        }) + "\n",
      ),
    );
    await f.written(2);
    f.callbacks[1]?.();
    f.child.stdin.emit("drain");
    await ready;
    const original = connection.callTool("write", {});
    f.operations.add(original);
    const result = expect(original).rejects.toMatchObject({
      outcome: "unknown",
    });
    await f.written(3);
    if (event === "error") f.child.emit("error", new Error("fixture failure"));
    else f.child.emit("exit", 1, null);
    await result;
    const done = vi.fn();
    f.drain = connection.drain();
    f.settlement = Promise.allSettled([f.drain]);
    void f.drain.then(done, done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    const late = [new Error("late stdin"), new Error("late stdout"), new Error("late stderr")];
    f.faults.push(...late);
    expect(() => {
      f.child.stdin.emit("error", late[0]);
      f.child.stdout.emit("error", late[1]);
      f.child.stderr.emit("error", late[2]);
    }).not.toThrow();
    f.close();
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    f.callbacks[2]?.();
    expect((await f.settlement)[0]?.status).toBe("rejected");
    expect(done).toHaveBeenCalledOnce();
  },
);

it.each(["callback", "drain"])(
  "serializes writes across both backpressure gates, %s first",
  async (first) => {
    const f = fixture();
    const p1 = f.transport.send(call),
      p2 = f.transport.send({ ...call, id: 2 });
    await f.written(1);
    expect(f.write).toHaveBeenCalledTimes(1);
    if (first === "callback") f.callbacks[0]?.();
    else f.child.stdin.emit("drain");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.write).toHaveBeenCalledTimes(1);
    if (first === "callback") f.child.stdin.emit("drain");
    else f.callbacks[0]?.();
    await p1;
    await f.written(2);
    expect(f.write).toHaveBeenCalledTimes(2);
    f.callbacks[1]?.();
    f.child.stdin.emit("drain");
    await p2;
    f.transport.close();
    f.close();
    await f.transport.drain();
  },
);

it("checks the original guard after waiting for another write and preserves its cause", async () => {
  const f = fixture(),
    cause = new Error("lost lease");
  const first = f.transport.send(call);
  const guard = vi.fn(() => {
    throw cause;
  });
  const queued = expect(f.transport.send({ ...call, id: 2 }, { beforeSend: guard })).rejects.toBe(
    cause,
  );
  await f.written(1);
  expect(guard).not.toHaveBeenCalled();
  f.callbacks[0]?.();
  f.child.stdin.emit("drain");
  await first;
  await queued;
  expect(f.write).toHaveBeenCalledTimes(1);
  f.transport.close();
  f.close();
  await f.transport.drain();
});

it("close rejects active and queued sends without treating kill success as close", async () => {
  const f = fixture();
  const first = expect(f.transport.send(call)).rejects.toThrow();
  const queued = expect(f.transport.send({ ...call, id: 2 })).rejects.toThrow();
  await f.written(1);
  f.transport.close();
  await first;
  await queued;
  expect(f.child.stdin.end).toHaveBeenCalledOnce();
  expect(f.child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(249);
  expect(f.child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.child.kill).toHaveBeenCalledOnce();
  const done = vi.fn(),
    original = f.transport.drain();
  f.settlement = Promise.allSettled([original]);
  void original.then(done, done);
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  f.callbacks[0]?.(new Error("late write"));
  const late = new Error("late event");
  f.faults.push(late);
  expect(() => f.child.stdin.emit("error", late)).not.toThrow();
  f.close();
  expect((await f.settlement)[0]?.status).toBe("rejected");
});

it("keeps UTF-8 across stdout chunks and rejects oversized frames", async () => {
  const f = fixture(),
    receive = vi.fn();
  f.transport.onMessage(receive);
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "蚁" }) + "\n");
  const split = body.indexOf(Buffer.from("蚁")) + 1;
  f.child.stdout.emit("data", body.subarray(0, split));
  f.child.stdout.emit("data", body.subarray(split));
  expect(receive).toHaveBeenCalledWith({ jsonrpc: "2.0", id: 1, result: "蚁" });
  f.child.stdout.emit("data", Buffer.alloc(4 * 1024 * 1024 + 1, 65));
  await expect(f.transport.send(call)).rejects.toThrow();
  f.close();
  await f.transport.drain();
});

it("retains no unbounded write queue and aborts a waiting write", async () => {
  const f = fixture(),
    controller = new AbortController();
  const first = expect(f.transport.send(call, { signal: controller.signal })).rejects.toThrow();
  await f.written(1);
  controller.abort();
  const next = f.transport.send({ ...call, id: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.write).toHaveBeenCalledTimes(1);
  f.callbacks[0]?.();
  f.child.stdin.emit("drain");
  await first;
  await f.written(2);
  f.callbacks[1]?.();
  f.child.stdin.emit("drain");
  await next;
  const requests = Array.from({ length: 257 }, (_, index) =>
    f.transport.send({ ...call, id: index }).then(
      () => true,
      () => false,
    ),
  );
  expect(await requests[256]).toBe(false);
  await f.written(3);
  f.transport.close();
  f.callbacks[2]?.();
  f.close();
  await Promise.all(requests);
  await f.transport.drain();
});

it.each(["oversized", "malformed"])(
  "contains kill failure in the %s input callback",
  async (kind) => {
    const f = fixture();
    const cause = new Error("kill failed");
    f.child.kill.mockImplementation(() => {
      throw cause;
    });
    const chunk = kind === "oversized" ? Buffer.alloc(4 * 1024 * 1024 + 1, 65) : Buffer.from("{\n");
    expect(() => f.child.stdout.emit("data", chunk)).not.toThrow();
    await expect(f.transport.send(call)).rejects.toThrow();
    expect(f.child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(f.child.kill).toHaveBeenCalledOnce();
    f.faults.push(cause);
    f.close();
    f.drain = f.transport.drain();
    f.settlement = Promise.allSettled([f.drain]);
    const [result] = await f.settlement;
    expect(result?.status).toBe("rejected");
    if (result?.status !== "rejected") throw new Error("Missing original kill failure");
    expect(result.reason).toBeInstanceOf(AggregateError);
    if (!(result.reason instanceof AggregateError)) throw result.reason;
    expect(result.reason.errors).toEqual([cause]);
    expect(result.reason.errors[0]).toBe(cause);
  },
);
