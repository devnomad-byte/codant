import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HuntOptions } from "@codant/api/hunt";

const calls = vi.hoisted(() => ({ ensure: vi.fn(), hunt: vi.fn() }));
vi.mock("../src/daemon-spawn.js", () => ({ ensureDaemon: calls.ensure }));
vi.mock("@codant/api/chat", () => ({ runRealHunt: calls.hunt }));
const originalArgv = process.argv;
const originalExitCode = process.exitCode;
const descriptors: { target: object; key: string; value: PropertyDescriptor | undefined }[] = [];
let input: EventEmitter;
let errors: EventEmitter;
let raw: boolean;
let paused: boolean;
let frames: string[];
let hold: boolean;
let written: ((error?: Error) => void) | undefined;
let handler: HuntOptions["onApproval"];
let controllers: AbortController[];
function property(target: object, key: string, value: unknown): void {
  descriptors.push({ target, key, value: Object.getOwnPropertyDescriptor(target, key) });
  Object.defineProperty(target, key, { configurable: true, value });
}
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  input = new EventEmitter();
  errors = new EventEmitter();
  raw = false;
  paused = true;
  frames = [];
  hold = false;
  written = undefined;
  controllers = [];
  calls.ensure.mockReset().mockResolvedValue("ready");
  handler = undefined;
  calls.hunt.mockReset().mockImplementation((_title: string, next: HuntOptions["onApproval"]) => {
    handler = next;
    return 0;
  });
  property(process.stdin, "isTTY", true);
  property(process.stderr, "isTTY", true);
  property(process.stdin, "isRaw", false);
  property(process.stdin, "readableFlowing", false);
  property(
    process.stdin,
    "setRawMode",
    vi.fn((value: boolean) => {
      raw = value;
      return process.stdin;
    }),
  );
  vi.spyOn(process.stdin, "isPaused").mockImplementation(() => paused);
  vi.spyOn(process.stdin, "resume").mockImplementation(() => {
    paused = false;
    return process.stdin;
  });
  vi.spyOn(process.stdin, "pause").mockImplementation(() => {
    paused = true;
    return process.stdin;
  });
  for (const method of ["on", "once", "off"] as const) {
    vi.spyOn(process.stdin, method).mockImplementation(
      (name: string | symbol, listener: (...args: unknown[]) => void) => {
        input[method](name, listener);
        return process.stdin;
      },
    );
    vi.spyOn(process.stderr, method).mockImplementation(
      (name: string | symbol, listener: (...args: unknown[]) => void) => {
        errors[method](name, listener);
        return process.stderr;
      },
    );
  }
  vi.spyOn(process.stderr, "write").mockImplementation((chunk, encoding, callback) => {
    frames.push(String(chunk));
    const done = typeof encoding === "function" ? encoding : callback;
    if (hold) written = (error) => done?.(error);
    else done?.();
    return !hold;
  });
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("Unexpected exit");
  });
  const processEvents: EventEmitter = process;
  const emit = processEvents.emit.bind(processEvents);
  vi.spyOn(processEvents, "emit").mockImplementation((name, ...args) =>
    name === "SIGINT" ? true : emit(name, ...args),
  );
});
afterEach(async () => {
  for (const controller of controllers) controller.abort();
  await Promise.resolve();
  vi.restoreAllMocks();
  for (const item of descriptors.splice(0).reverse()) {
    if (item.value) Object.defineProperty(item.target, item.key, item.value);
    else Reflect.deleteProperty(item.target, item.key);
  }
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.clearAllTimers();
  vi.useRealTimers();
});
async function command(): Promise<void> {
  process.argv = [process.execPath, "codant", "hunt", "task"];
  await import("../src/index.js");
}
function start(preview = "preview") {
  if (!handler) throw new Error("Missing interactive handler");
  const controller = new AbortController();
  controllers.push(controller);
  const outcome = Promise.resolve(
    handler(
      { approvalId: String(controllers.length), tool: "edit", path: "a.ts", preview },
      controller.signal,
    ),
  ).catch((error: unknown) => error);
  return { controller, outcome };
}
function key(value: string): void {
  input.emit("data", Buffer.from(value));
}
function cleaned(): void {
  expect(raw).toBe(false);
  expect(paused).toBe(true);
  expect(input.eventNames()).toHaveLength(0);
  expect(errors.eventNames()).toHaveLength(0);
}

it("routes actual TTY hunt to a visible default-denied approval frame", async () => {
  await command();
  expect(handler).toBeTypeOf("function");
  const request = start();
  await Promise.resolve();
  expect(frames.join("")).toMatchInlineSnapshot(`
    "
    审批请求 1
    工具: edit
    路径: a.ts
    预览: preview
      本次批准
      本会话自动
    > 拒绝
      中止
    ↑/↓ 选择，Enter 确认，Esc 拒绝，Ctrl+C 取消围猎
    "
  `);
  key("\r");
  expect(await request.outcome).toBe("denied");
  cleaned();
  expect(process.stdout.write).not.toHaveBeenCalled();
});

it.each(["stdin", "stderr"])("leaves %s non-TTY without an approval handler", async (stream) => {
  property(stream === "stdin" ? process.stdin : process.stderr, "isTTY", false);
  await command();
  expect(handler).toBeUndefined();
  expect(frames).toHaveLength(0);
});

it("uses arrow selection and rejects hidden Enter until the latest frame has flushed", async () => {
  await command();
  hold = true;
  const request = start();
  await Promise.resolve();
  key("\u001b[A\u001b[A\r");
  expect(frames).toHaveLength(1);
  hold = false;
  written?.();
  errors.emit("drain");
  await Promise.resolve();
  expect(frames).toHaveLength(2);
  key("\r");
  expect(await request.outcome).toBe("approved");
  cleaned();
});

it.each(["escape", "interrupt"])("routes %s without sending a host signal", async (kind) => {
  await command();
  const request = start();
  await Promise.resolve();
  key(kind === "escape" ? "\u001b" : "\u0003");
  await vi.advanceTimersByTimeAsync(500);
  expect(await request.outcome).toBe(kind === "escape" ? "denied" : "abort");
  if (kind === "interrupt") expect(process.emit).toHaveBeenCalledWith("SIGINT", "SIGINT");
  cleaned();
});

it("serializes prompts and never opens an expired queued approval", async () => {
  await command();
  const first = start();
  const second = start();
  await Promise.resolve();
  second.controller.abort();
  expect(frames).toHaveLength(1);
  key("\r");
  expect(await first.outcome).toBe("denied");
  expect(await second.outcome).toBe("abort");
  expect(frames).toHaveLength(1);
  cleaned();
});

it("bounds and sanitizes untrusted preview text before rendering choices", async () => {
  await command();
  const request = start("\u001b[31mforged\n\u202E" + "x".repeat(10_000));
  await Promise.resolve();
  expect(frames.join("")).not.toMatch(/\u001b|\u202e/);
  expect(frames.join("").length).toBeLessThan(5000);
  expect(frames.join("")).toContain("truncated");
  key("\r");
  expect(await request.outcome).toBe("denied");
  cleaned();
});

it("retains an already bounded preview tail beyond the old 600 character display cap", async () => {
  await command();
  const request = start("old: " + "x".repeat(1200) + " new: PREVIEW_END");
  await Promise.resolve();
  expect(frames.join("")).toContain("PREVIEW_END");
  key("\r");
  expect(await request.outcome).toBe("denied");
  cleaned();
});

it.each(["end", "error", "abort", "setup", "render"])(
  "restores terminal ownership after %s",
  async (kind) => {
    await command();
    if (kind === "setup")
      vi.mocked(process.stdin.setRawMode).mockImplementationOnce(() => {
        throw new Error("raw mode unavailable");
      });
    if (kind === "render")
      vi.mocked(process.stderr.write).mockImplementationOnce(() => {
        throw new Error("display unavailable");
      });
    const request = start();
    await Promise.resolve();
    if (kind === "abort") request.controller.abort();
    else if (kind !== "setup" && kind !== "render")
      input.emit(kind, new Error("input unavailable"));
    expect(await request.outcome).not.toBe("approved");
    cleaned();
  },
);

it("restores existing raw and flowing state without removing another input listener", async () => {
  property(process.stdin, "isRaw", true);
  property(process.stdin, "readableFlowing", true);
  raw = true;
  paused = false;
  const foreign = vi.fn();
  input.on("data", foreign);
  await command();
  const request = start();
  await Promise.resolve();
  request.controller.abort();
  expect(await request.outcome).toBe("abort");
  expect(raw).toBe(true);
  expect(paused).toBe(false);
  expect(input.listeners("data")).toEqual([foreign]);
  expect(errors.eventNames()).toHaveLength(0);
});

it("pauses initially untouched stdin instead of leaving it flowing", async () => {
  property(process.stdin, "readableFlowing", null);
  paused = false;
  await command();
  const request = start();
  await Promise.resolve();
  request.controller.abort();
  expect(await request.outcome).toBe("abort");
  cleaned();
});

it("restores paused input even when restoring raw mode fails", async () => {
  await command();
  const request = start();
  await Promise.resolve();
  const error = new Error("raw mode restore failed");
  vi.mocked(process.stdin.setRawMode).mockImplementationOnce(() => {
    throw error;
  });
  request.controller.abort();
  expect(await request.outcome).toBe(error);
  expect(paused).toBe(true);
  expect(process.stdin.pause).toHaveBeenCalledOnce();
  expect(input.eventNames()).toHaveLength(0);
  expect(errors.eventNames()).toHaveLength(0);
});

it("retains ownership of a render error arriving after prompt abort", async () => {
  await command();
  hold = true;
  const request = start();
  await Promise.resolve();
  request.controller.abort();
  expect(await request.outcome).toBe("abort");
  const error = new Error("late renderer failure");
  written?.(error);
  expect(() => errors.emit("error", error)).not.toThrow();
  cleaned();
});
