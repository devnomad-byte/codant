import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClipboardCommand } from "../src/clipboard-command.js";
import { TerminalClipboard, OSC52_TEXT_BYTES } from "../src/clipboard-terminal.js";
import { TextClipboard } from "../src/clipboard.js";

const ports = vi.hoisted(() => ({
  spawn: vi.fn(),
  exists: vi.fn(),
  nativeWrite: vi.fn(),
  nativeClose: vi.fn(),
}));
vi.mock("node:child_process", () => ({ spawn: ports.spawn }));
vi.mock("node:fs", () => ({ existsSync: ports.exists }));
vi.mock("../src/clipboard-artifact.js", () => ({
  inspectClipboardArtifact: () => {
    throw new Error("Native artifact access is forbidden in this fixture");
  },
}));
vi.mock("../src/clipboard-native.js", async (importOriginal) => ({
  ...(await importOriginal()),
  NativeClipboard: class {
    write = ports.nativeWrite;
    close = ports.nativeClose;
  },
}));

const owners: { close(): Promise<void> }[] = [];
const children: MemoryChild[] = [];
const outputs: MemoryTerminal[] = [];
const plans: { output: string; code: number }[] = [];
const platform = Object.getOwnPropertyDescriptor(process, "platform");

/** Command IO is RAM only. Exit and physical close remain separately controlled. */
class MemoryChild extends EventEmitter {
  readonly pid = 410;
  readonly input: Buffer[] = [];
  readonly stdin = new Writable({
    write: (chunk: Buffer, _encoding, callback) => {
      this.input.push(Buffer.from(chunk));
      callback();
    },
  });
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
  closed = false;

  constructor(plan?: { output: string; code: number }) {
    super();
    children.push(this);
    if (plan)
      this.stdin.once("finish", () => {
        queueMicrotask(() => this.physicalClose(plan.output, plan.code));
      });
  }

  physicalClose(output = "", code = 0): void {
    if (this.closed) return;
    this.closed = true;
    if (output) this.stdout.write(Buffer.from(output));
    this.stdin.destroy();
    this.stdout.destroy();
    this.stderr.destroy();
    this.emit("close", code, null);
  }
}

class MemoryTerminal extends Writable {
  readonly frames: Buffer[] = [];
  readonly callbacks: ((error?: Error | null) => void)[] = [];
  constructor(readonly isTTY = true) {
    super();
    outputs.push(this);
  }
  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.frames.push(Buffer.from(chunk));
    this.callbacks.push(callback);
  }
  complete(): void {
    const callback = this.callbacks.shift();
    if (!callback) throw new Error("No pending RAM terminal callback");
    callback();
  }
}

function keep<T extends { close(): Promise<void> }>(owner: T): T {
  owners.push(owner);
  return owner;
}
function tracked<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined);
  return promise;
}
function child(): MemoryChild {
  const original = children.at(-1);
  if (!original) throw new Error("RAM child was not spawned");
  return original;
}
const flushIO = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  for (const key of [
    "TMUX",
    "TMUX_PANE",
    "SSH_CONNECTION",
    "SSH_TTY",
    "WSL_INTEROP",
    "WSL_DISTRO_NAME",
  ])
    vi.stubEnv(key, "");
  ports.spawn.mockReset().mockImplementation(() => new MemoryChild(plans.shift()));
  ports.exists.mockReset().mockReturnValue(false);
  ports.nativeWrite.mockReset().mockResolvedValue("accepted");
  ports.nativeClose.mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  // All closures below concern EventEmitters and in-memory streams, never OS processes/files.
  for (const original of children.splice(0)) original.physicalClose();
  for (const output of outputs.splice(0)) {
    while (output.callbacks.length) output.complete();
    output.destroy();
  }
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
  plans.length = 0;
  if (platform) Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("WIKI-015 terminal clipboard and original command owners", () => {
  it("keeps the actual command until close and preserves stdout/input without shell interpolation", async () => {
    const owner = keep(new ClipboardCommand());
    const text = "中文\n'$(not a command)'\t";
    const result = tracked(owner.run("/fixed/system/tool", ["literal"], text));
    let settled = false;
    void result.then(
      () => {
        settled = true;
      },
      () => undefined,
    );
    const original = child();
    expect(Buffer.concat(original.input).toString("utf8")).toBe(text);
    expect(ports.spawn).toHaveBeenCalledWith("/fixed/system/tool", ["literal"], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    original.emit("exit", 0, null);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(owner.hasActiveOwner).toBe(true);
    original.physicalClose("ok 中文\n");
    await expect(result).resolves.toBe("ok 中文\n");
    expect(owner.hasActiveOwner).toBe(false);
    expect(original.kill).not.toHaveBeenCalled();
  });

  it("retains a cancelled utility through close timeout and never substitutes another child", async () => {
    const owner = keep(new ClipboardCommand()),
      controller = new AbortController();
    const result = tracked(owner.run("/fixed/system/tool", [], "input", controller.signal));
    const original = child();
    controller.abort();
    const closing = tracked(owner.close());
    original.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).rejects.toThrow("未确认关闭");
    await expect(closing).rejects.toThrow("尚未确认关闭");
    expect(original.kill).toHaveBeenCalledWith("SIGKILL");
    expect(owner.hasActiveOwner).toBe(true);
    await expect(owner.run("/another", [], "new")).rejects.toThrow("未关闭");
    expect(ports.spawn).toHaveBeenCalledTimes(1);
    original.physicalClose();
    await expect(owner.close()).resolves.toBeUndefined();
    expect(owner.hasActiveOwner).toBe(false);
  });

  it("uses the current tmux pane/session and most active matching client with exact stdin", async () => {
    const owner = keep(new TerminalClipboard());
    vi.stubEnv("TMUX_PANE", "%3");
    ports.exists.mockImplementation((path: string) => path === "/usr/local/bin/tmux");
    for (const output of [
      "external\n",
      "$2\n",
      "10\t/dev/pts/old\n20\t/dev/pts/current\n",
      "Ms: (string) \\033]52;%p1%s;%p2%s\\007\n",
      "",
    ])
      plans.push({ output, code: 0 });
    const text = " 原文😀\r\n$(not shell)\n";
    await owner.tmux(text);
    expect(ports.spawn.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["/usr/local/bin/tmux", ["show-options", "-gv", "set-clipboard"]],
      ["/usr/local/bin/tmux", ["display-message", "-p", "-t", "%3", "#{session_id}"]],
      [
        "/usr/local/bin/tmux",
        ["list-clients", "-t", "$2", "-F", "#{client_activity}\t#{client_name}"],
      ],
      ["/usr/local/bin/tmux", ["show-messages", "-T", "-t", "/dev/pts/current"]],
      ["/usr/local/bin/tmux", ["load-buffer", "-w", "-t", "/dev/pts/current", "-"]],
    ]);
    expect(children.map((original) => Buffer.concat(original.input).toString("utf8"))).toEqual([
      "",
      "",
      "",
      "",
      text,
    ]);
    expect(children.every((original) => original.closed)).toBe(true);
    expect(owner.hasPendingWrite).toBe(false);
  });

  it("bounds OSC output, waits for the real callback and retains a cancelled pending write", async () => {
    const owner = keep(new TerminalClipboard()),
      output = new MemoryTerminal();
    const redirected = new MemoryTerminal(false);
    await expect(owner.osc52("source", redirected)).rejects.toThrow("不是终端");
    await expect(owner.osc52("x".repeat(OSC52_TEXT_BYTES + 1), output)).rejects.toThrow(
      "最多100000",
    );
    expect(redirected.frames).toHaveLength(0);
    expect(output.frames).toHaveLength(0);
    const text = "中文😀\n";
    const first = tracked(owner.osc52(text, output));
    expect(output.frames[0]?.toString()).toBe(
      `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`,
    );
    expect(owner.hasPendingWrite).toBe(true);
    await expect(owner.osc52("not queued", output)).rejects.toThrow("仍在发送");
    output.complete();
    await first;
    expect(owner.hasPendingWrite).toBe(false);
    const controller = new AbortController();
    const second = tracked(owner.osc52("cancel", output, controller.signal));
    controller.abort();
    await expect(second).rejects.toThrow("已取消");
    const closing = tracked(owner.close());
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(closing).rejects.toThrow("关闭未确认");
    expect(owner.hasPendingWrite).toBe(true);
    output.complete();
    await expect(owner.close()).resolves.toBeUndefined();
    expect(owner.hasPendingWrite).toBe(false);
    expect(ports.spawn).not.toHaveBeenCalled();
  });

  it("rejects remote oversize before any write and reports remote request despite native acceptance", async () => {
    const owner = keep(new TextClipboard()),
      output = new MemoryTerminal();
    vi.stubEnv("SSH_CONNECTION", "fixture-client fixture-server");
    await expect(
      owner.copy("x".repeat(OSC52_TEXT_BYTES + 1), { terminal: output }),
    ).rejects.toThrow("未截断或复制");
    expect(ports.nativeWrite).not.toHaveBeenCalled();
    expect(ports.spawn).not.toHaveBeenCalled();
    expect(output.frames).toHaveLength(0);
    const result = tracked(owner.copy("copy remotely", { terminal: output }));
    await Promise.resolve();
    await expect(owner.copy("not queued", { terminal: output })).rejects.toThrow("仍在进行");
    output.complete();
    await expect(result).resolves.toMatchObject({ status: "requested", destination: "terminal" });
    expect(ports.nativeWrite).toHaveBeenCalledTimes(1);
  });

  it("falls back after a WSL command failure but suppresses success after host close", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.stubEnv("WSL_INTEROP", "fixture-wsl");
    const executable = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    ports.exists.mockImplementation((path: string) => path === executable);
    ports.nativeWrite.mockResolvedValue("unavailable");
    plans.push({ output: "", code: 1 });
    const owner = keep(new TextClipboard()),
      output = new MemoryTerminal();
    const result = tracked(owner.copy("safe WSL text", { terminal: output }));
    await flushIO();
    expect(ports.spawn.mock.calls[0]?.[0]).toBe(executable);
    expect(ports.spawn.mock.calls[0]?.[1]).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-STA",
      "-Command",
      expect.any(String),
    ]);
    expect(Buffer.concat(child().input).toString()).toBe("safe WSL text");
    expect(output.frames).toHaveLength(1);
    output.complete();
    await expect(result).resolves.toMatchObject({ status: "requested", destination: "terminal" });
    const late = keep(new TextClipboard());
    let complete!: (status: string) => void;
    ports.nativeWrite.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          complete = resolve;
        }),
    );
    const pending = tracked(late.copy("late accepted", { terminal: output }));
    await late.close();
    complete("accepted");
    await expect(pending).rejects.toThrow("客户端已关闭");
    expect(output.frames).toHaveLength(1);
    expect(ports.spawn).toHaveBeenCalledTimes(1);
  });
});
