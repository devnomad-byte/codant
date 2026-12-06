import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLIPBOARD_TEXT_BYTES, NativeClipboard } from "../src/clipboard-native.js";

const ports = vi.hoisted(() => ({ spawn: vi.fn(), artifact: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: ports.spawn }));
vi.mock("../src/clipboard-artifact.js", () => ({ inspectClipboardArtifact: ports.artifact }));

const children: MemoryChild[] = [];
const owners: NativeClipboard[] = [];

/** Only in-memory stream callbacks are delayed; no native child or clipboard is created. */
class DeferredInput extends Writable {
  readonly frames: Buffer[] = [];
  readonly callbacks: ((error?: Error | null) => void)[] = [];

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
    if (!callback) throw new Error("No pending fixture stdin callback");
    callback();
  }
}

class MemoryChild extends EventEmitter {
  readonly pid = 420;
  readonly stdin = new DeferredInput();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
  closed = false;

  constructor() {
    super();
    children.push(this);
  }

  ack(id: number, status = "accepted"): void {
    this.stdout.write(Buffer.from(JSON.stringify({ id, status }) + "\n"));
  }

  physicalClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.stdin.destroy();
    this.stdout.destroy();
    this.stderr.destroy();
    this.emit("close", 0, null);
  }
}

function fixture(): NativeClipboard {
  const owner = new NativeClipboard();
  owners.push(owner);
  return owner;
}

function child(): MemoryChild {
  const result = children.at(-1);
  if (!result) throw new Error("Fixture helper was not acquired");
  return result;
}

/** Assertion failures still leave a handled rejection when RAM cleanup closes pending work. */
function tracked<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined);
  return promise;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  ports.spawn.mockReset().mockImplementation(() => new MemoryChild());
  ports.artifact.mockReset().mockReturnValue({ binary: "/fixed-install/codant-clipboard" });
});

afterEach(async () => {
  // These are EventEmitters/streams only: no filesystem, kill command, native program or getter.
  for (const original of children.splice(0)) original.physicalClose();
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
  vi.useRealTimers();
});

describe("WIKI-015 native clipboard owner", () => {
  it("retains exact Unicode/whitespace and requires stdin completion after an early ACK", async () => {
    const owner = fixture();
    const text = "  中文🧭\r\n\t末行\n";
    const copying = tracked(owner.write(text));
    let accepted = false;
    void copying.then(
      () => {
        accepted = true;
      },
      () => undefined,
    );
    const original = child();
    expect(ports.spawn).toHaveBeenCalledWith("/fixed-install/codant-clipboard", [], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(original.stdin.frames).toEqual([
      Buffer.from(JSON.stringify({ id: 1, text }) + "\n", "utf8"),
    ]);
    original.stdout.write(Buffer.from('{"id":1,"sta'));
    original.stdout.write(Buffer.from('tus":"accepted"}\n'));
    await Promise.resolve();
    expect(accepted).toBe(false);
    expect(owner.hasActiveOwner).toBe(true);
    original.stdin.complete();
    await expect(copying).resolves.toBe("accepted");
    expect(owner.hasActiveOwner).toBe(true);
    expect(original.kill).not.toHaveBeenCalled();
  });

  it("rejects concurrent writes, then reuses the same helper with a fresh matching request", async () => {
    const owner = fixture();
    const first = tracked(owner.write("first"));
    const original = child();
    await expect(owner.write("must not be queued")).rejects.toThrow("原复制仍在进行");
    expect(original.stdin.frames).toHaveLength(1);
    original.stdin.complete();
    original.ack(1);
    await expect(first).resolves.toBe("accepted");
    const second = tracked(owner.write("second\n"));
    let returned = false;
    void second.then(
      () => {
        returned = true;
      },
      () => undefined,
    );
    original.stdin.complete();
    await Promise.resolve();
    expect(returned).toBe(false);
    original.ack(2, "occupied");
    await expect(second).resolves.toBe("occupied");
    expect(ports.spawn).toHaveBeenCalledTimes(1);
    expect(ports.artifact).toHaveBeenCalledTimes(1);
    expect(original.stdin.frames[1]?.toString("utf8")).toBe(
      JSON.stringify({ id: 2, text: "second\n" }) + "\n",
    );
    expect(owner.hasActiveOwner).toBe(true);
    expect(original.kill).not.toHaveBeenCalled();
  });

  it("retains a cancelled original across exit/close timeout until physical close is confirmed", async () => {
    const owner = fixture();
    const controller = new AbortController();
    const copying = tracked(owner.write("cancelled payload", controller.signal));
    const original = child();
    controller.abort();
    await expect(copying).rejects.toThrow("复制已取消");
    expect(original.kill).toHaveBeenCalledWith("SIGKILL");
    expect(owner.hasActiveOwner).toBe(true);
    original.stdin.complete();
    original.ack(1); // A late acknowledgement cannot resurrect cancelled work.
    original.emit("exit", 0, null);
    expect(owner.hasActiveOwner).toBe(true);
    const closing = tracked(owner.close());
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(closing).rejects.toThrow("尚未确认关闭");
    expect(owner.hasActiveOwner).toBe(true);
    expect(ports.spawn).toHaveBeenCalledTimes(1);
    original.physicalClose();
    await expect(owner.close()).resolves.toBeUndefined();
    expect(owner.hasActiveOwner).toBe(false);
  });

  it("closes an idle holder by EOF and waits for close, without killing on normal shutdown", async () => {
    const owner = fixture();
    const copying = tracked(owner.write("keep until TUI exit"));
    const original = child();
    original.stdin.complete();
    original.ack(1);
    await copying;
    const closing = tracked(owner.close());
    let closed = false;
    void closing.then(
      () => {
        closed = true;
      },
      () => undefined,
    );
    expect(original.stdin.writableEnded).toBe(true);
    original.emit("exit", 0, null);
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(owner.hasActiveOwner).toBe(true);
    original.physicalClose();
    await expect(closing).resolves.toBeUndefined();
    expect(owner.hasActiveOwner).toBe(false);
    expect(original.kill).not.toHaveBeenCalled();
    await expect(owner.write("after shutdown")).rejects.toThrow("客户端已关闭");
    expect(ports.spawn).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid input before acquiring capability and refuses an unrelated ACK", async () => {
    const owner = fixture();
    for (const text of ["", "left\0right", "\ud800", "x".repeat(CLIPBOARD_TEXT_BYTES + 1)])
      await expect(owner.write(text)).rejects.toBeInstanceOf(Error);
    const controller = new AbortController();
    controller.abort();
    await expect(owner.write("already cancelled", controller.signal)).rejects.toBeDefined();
    expect(ports.artifact).not.toHaveBeenCalled();
    expect(ports.spawn).not.toHaveBeenCalled();
    const copying = tracked(owner.write("real request"));
    const original = child();
    original.stdin.complete();
    original.ack(2);
    await expect(copying).rejects.toThrow("助手通信失败");
    expect(original.kill).toHaveBeenCalledWith("SIGKILL");
    expect(owner.hasActiveOwner).toBe(true);
    await expect(owner.write("not a replacement helper")).rejects.toThrow("关闭未确认");
    expect(ports.spawn).toHaveBeenCalledTimes(1);
  });
});
