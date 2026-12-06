import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DesktopNativeChannel } from "../src/desktop/native-channel.js";
import { desktopActionRequestSchema } from "../src/desktop/action-protocol.js";
import type { DesktopActionRequest } from "../src/desktop/action-protocol.js";
import type { DesktopAction } from "../src/desktop/action-schema.js";
import type { DesktopActionOutcome, DesktopTarget } from "../src/desktop/grant-schema.js";

const targetId = "11111111-1111-4111-8111-111111111111";
const actionId = "22222222-2222-4222-8222-222222222222";
const grantId = "33333333-3333-4333-8333-333333333333";
const selectionId = "44444444-4444-4444-8444-444444444444";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZfQAAAAASUVORK5CYII=";

/** Real Node streams, with RAM-only write completions controlled independently from replies. */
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
    if (!callback) throw new Error("No pending RAM write");
    callback();
  }

  completeAll(): void {
    while (this.callbacks.length > 0) this.complete();
  }
}

class MemoryChild extends EventEmitter {
  readonly stdin = new DeferredInput();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
  closed = false;

  reply(frame: object): void {
    this.stdout.write(Buffer.from(JSON.stringify(frame) + "\n"));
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

const fixtures: { child: MemoryChild; channel: DesktopNativeChannel }[] = [];
function fixture(wayland = false) {
  const child = new MemoryChild();
  // Only stdio/events/kill are consumed. There is no spawn, native artifact, OS process or PID.
  const channel = new DesktopNativeChannel(
    child as unknown as ChildProcessWithoutNullStreams,
    wayland,
  );
  const result = { child, channel };
  fixtures.push(result);
  return result;
}
type Fixture = ReturnType<typeof fixture>;
function tracked<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined);
  return promise;
}
function streamTurn(): Promise<void> {
  // setImmediate remains real: allow Writable's own finish callback to run, with no external IO.
  return new Promise((resolve) => setImmediate(resolve));
}
function target(kind: DesktopTarget["kind"] = "window"): DesktopTarget {
  return { id: targetId, revision: 1, kind, label: "RAM 测试目标" };
}
async function confirm(f: Fixture, kind: DesktopTarget["kind"] = "window"): Promise<void> {
  const confirming = tracked(
    f.channel.control({
      kind: "confirm",
      grantId,
      targets: [target(kind)],
      request: {
        scope: "session",
        durationSeconds: 30,
        permissions: [{ capability: kind === "desktop" ? "desktopInput" : "observe", targetId }],
      },
    }),
  );
  f.child.stdin.complete();
  f.child.reply({ version: 1, id: 2, kind: "confirmed", grantId, approved: true });
  await confirming;
}
async function selected(
  kind: DesktopTarget["kind"] = "window",
  purpose: "attachment" | "modelAccess" = "modelAccess",
): Promise<Fixture> {
  const f = fixture();
  const selecting = tracked(f.channel.control({ kind: "select", targetKind: kind, purpose }));
  f.child.stdin.complete();
  f.child.reply({
    version: 1,
    id: 1,
    kind: "selected",
    target: target(kind),
    selectionId,
    purpose,
  });
  await selecting;
  if (purpose === "modelAccess") await confirm(f, kind);
  return f;
}
function action(
  f: Fixture,
  input: DesktopAction = { kind: "capture", targetId },
  permit = grantId,
) {
  const controller = new AbortController();
  const onOutcome = vi.fn<(outcome: DesktopActionOutcome) => void>();
  const dispatch = vi.fn((send: () => void) => send());
  const response = tracked(
    f.channel.action(
      { actionId, grantId: permit, targetRevision: 1, action: input },
      {
        signal: controller.signal,
        dispatch,
        onOutcome,
      },
    ),
  );
  const bytes = f.child.stdin.frames.at(-1);
  if (!bytes) throw new Error("Missing original RAM request");
  const request = desktopActionRequestSchema.parse(JSON.parse(bytes.toString("utf8")));
  return { controller, onOutcome, dispatch, response, request };
}
function result(request: DesktopActionRequest, fields: object): object {
  return {
    version: 1,
    id: request.id,
    actionId: request.actionId,
    targetId: request.action.targetId,
    ...fields,
  };
}
function settled(request: DesktopActionRequest): object {
  return {
    version: 1,
    id: request.id,
    kind: "actionSettled",
    actionId: request.actionId,
    actionClosed: true,
    inputsReleased: true,
  };
}
function stopped(id: number, throughId: number, inputsReleased = true): object {
  return { version: 1, id, kind: "stopped", throughId, resourcesClosed: true, inputsReleased };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
});
afterEach(async () => {
  try {
    const originals = fixtures.splice(0);
    for (const f of originals) f.child.stdin.completeAll();
    await streamTurn();
    for (const f of originals) f.child.physicalClose();
    // Broken/release-unconfirmed fixtures deliberately reject drain, after all RAM work closes.
    await Promise.allSettled(originals.map((f) => f.channel.drain()));
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it("requires original write completion, matching ACK and action settlement as separate facts", async () => {
  const f = fixture();
  const selecting = tracked(
    f.channel.control({ kind: "select", targetKind: "window", purpose: "modelAccess" }),
  );
  let selectedDelivered = false;
  void selecting.then(
    () => {
      selectedDelivered = true;
    },
    () => undefined,
  );
  const selection = Buffer.from(
    JSON.stringify({
      version: 1,
      id: 1,
      kind: "selected",
      target: target(),
      selectionId,
      purpose: "modelAccess",
    }) + "\n",
  );
  f.child.stdout.write(selection.subarray(0, 40));
  f.child.stdout.write(selection.subarray(40));
  await Promise.resolve();
  expect(selectedDelivered).toBe(false);
  expect(() => f.channel.assertTarget(targetId, 1)).toThrow();
  f.child.stdin.complete();
  await expect(selecting).resolves.toMatchObject({ kind: "selected", target: { id: targetId } });
  expect(() => f.channel.assertTarget(targetId, 1)).not.toThrow();
  await confirm(f);

  const a = action(f, { kind: "inspect", targetId });
  let actionDelivered = false;
  void a.response.then(
    () => {
      actionDelivered = true;
    },
    () => undefined,
  );
  expect(a.request).toMatchObject({ version: 1, id: 3, actionId, grantId, targetRevision: 1 });
  f.child.reply(
    result(a.request, { outcome: "accepted", payload: { kind: "tree", elements: [], omitted: 0 } }),
  );
  expect(a.onOutcome).toHaveBeenCalledExactlyOnceWith("accepted");
  await Promise.resolve();
  expect(actionDelivered).toBe(false);
  f.child.stdin.complete();
  await Promise.resolve();
  expect(actionDelivered).toBe(false);
  expect(() => f.channel.assertActionSettled(actionId)).toThrow();
  f.child.reply(settled(a.request));
  await expect(a.response).resolves.toMatchObject({
    outcome: "accepted",
    payload: { kind: "tree" },
  });
  expect(() => f.channel.assertActionSettled(actionId)).not.toThrow();
  expect(() => f.channel.assertActionSettled(grantId)).toThrow();
  expect(a.dispatch).toHaveBeenCalledOnce();
  expect(f.channel.hasActiveWork).toBe(true);
  expect(f.child.kill).not.toHaveBeenCalled();
});

it("rejects cancelled delivery but preserves the original late image outcome until real close", async () => {
  const f = await selected();
  const a = action(f);
  const delivered = vi.fn();
  void a.response.then(delivered, () => undefined);
  a.controller.abort();
  await expect(a.response).rejects.toThrow("取消");
  f.child.stdin.completeAll();
  f.child.reply(
    result(a.request, {
      outcome: "accepted",
      payload: { kind: "image", mime: "image/png", dataB64: png, width: 1, height: 1 },
    }),
  );
  f.child.reply(settled(a.request));
  expect(a.onOutcome).toHaveBeenCalledExactlyOnceWith("accepted");
  expect(f.channel.lastActionReply?.outcome).toBe("accepted");
  expect(() => f.channel.assertActionSettled(actionId)).not.toThrow();
  expect(delivered).not.toHaveBeenCalled();
  await expect(f.channel.control({ kind: "targets", targetKind: "window" })).rejects.toThrow();
  expect(f.child.stdin.frames).toHaveLength(4); // select, confirm, original action, stop.
  let closed = false;
  const drain = tracked(
    f.channel.drain().then(() => {
      closed = true;
    }),
  );
  f.child.reply(stopped(a.request.id + 1, a.request.id));
  await streamTurn();
  expect(f.child.stdin.writableEnded).toBe(true);
  f.child.emit("exit", 0, null);
  await Promise.resolve();
  expect(closed).toBe(false);
  expect(f.channel.hasActiveWork).toBe(true);
  f.child.physicalClose();
  await drain;
  expect(f.channel.hasActiveWork).toBe(false);
  expect(delivered).not.toHaveBeenCalled();
  expect(f.child.kill).not.toHaveBeenCalled();

  const attachment = await selected("window", "attachment");
  await expect(
    attachment.channel.control({
      kind: "confirm",
      grantId,
      targets: [target()],
      request: {
        scope: "session",
        durationSeconds: 30,
        permissions: [{ capability: "observe", targetId }],
      },
    }),
  ).rejects.toThrow();
  expect(attachment.child.stdin.frames).toHaveLength(1);
  const once = action(attachment, { kind: "capture", targetId }, selectionId);
  attachment.child.stdin.complete();
  attachment.child.reply(
    result(once.request, {
      outcome: "accepted",
      payload: { kind: "image", mime: "image/png", dataB64: png, width: 1, height: 1 },
    }),
  );
  attachment.child.reply(settled(once.request));
  await expect(once.response).resolves.toMatchObject({ outcome: "accepted" });
  await expect(
    attachment.channel.action(
      { actionId, grantId: selectionId, targetRevision: 1, action: { kind: "capture", targetId } },
      {
        signal: new AbortController().signal,
        dispatch: (send) => send(),
        onOutcome: () => undefined,
      },
    ),
  ).rejects.toThrow();
  expect(attachment.child.stdin.frames).toHaveLength(3); // Two calls plus stop, no second capture.
  expect(attachment.child.stdin.frames.at(-1)?.toString("utf8")).toContain('"kind":"stop"');
});

it("keeps partial input unknown without replay and refuses a mismatched action frame", async () => {
  const partial = await selected("desktop");
  const a = action(partial, { kind: "key", targetId, key: "Tab", modifiers: [] });
  partial.child.stdin.complete();
  partial.child.reply(
    result(a.request, { outcome: "unknown", reason: "partialInput", accepted: 1, requested: 2 }),
  );
  partial.child.reply(settled(a.request));
  await expect(a.response).resolves.toMatchObject({
    outcome: "unknown",
    accepted: 1,
    requested: 2,
  });
  expect(a.onOutcome).toHaveBeenCalledExactlyOnceWith("unknown");
  expect(partial.child.stdin.frames).toHaveLength(3);

  const invalid = await selected();
  const b = action(invalid, { kind: "inspect", targetId });
  invalid.child.stdin.complete();
  invalid.child.reply(
    result(b.request, {
      id: b.request.id + 1,
      outcome: "accepted",
      payload: { kind: "tree", elements: [], omitted: 0 },
    }),
  );
  await expect(b.response).rejects.toThrow("回执无效");
  expect(invalid.channel.lastActionReply).toBeUndefined();
  expect(() => invalid.channel.assertActionSettled(actionId)).toThrow();
  invalid.child.stdin.completeAll();
  invalid.child.physicalClose();
  expect(b.onOutcome).toHaveBeenCalledExactlyOnceWith("unknown");
  await expect(invalid.channel.drain()).rejects.toThrow("释放未确认");
  expect(invalid.channel.hasActiveWork).toBe(true);
});

it("retains an expired original across close timeouts and requires stopped release plus physical close", async () => {
  const f = await selected();
  const a = action(f, { kind: "inspect", targetId });
  f.child.stdin.complete();
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(a.response).rejects.toThrow("超时");
  f.child.stdin.completeAll();
  expect(f.child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000); // stop owns its watchdog even before drain is called.
  expect(f.child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  const firstDrain = tracked(f.channel.drain());
  await vi.advanceTimersByTimeAsync(5000);
  await expect(firstDrain).rejects.toThrow("原owner保留");
  expect(f.child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL"); // RAM spy, no process.
  expect(f.channel.hasActiveWork).toBe(true);
  expect(a.onOutcome).not.toHaveBeenCalled();
  f.child.reply(stopped(a.request.id + 1, a.request.id));
  await streamTurn();
  expect(() => f.channel.assertSettled()).toThrow();
  f.child.physicalClose();
  await expect(f.channel.drain()).resolves.toBeUndefined();
  expect(a.onOutcome).toHaveBeenCalledExactlyOnceWith("unknown");
  expect(f.channel.hasActiveWork).toBe(false);

  const unreleased = await selected();
  const closing = tracked(unreleased.channel.drain());
  unreleased.child.stdin.completeAll();
  unreleased.child.reply(stopped(3, 2, false));
  await streamTurn();
  unreleased.child.physicalClose();
  await expect(closing).rejects.toThrow("释放未确认");
  expect(() => unreleased.channel.assertSettled()).toThrow();
  expect(unreleased.channel.hasActiveWork).toBe(true);
});

it("keeps the first Wayland clipboard selection alive for the original late Stop receipt", async () => {
  const f = fixture(true);
  const selecting = tracked(
    f.channel.control({ kind: "select", targetKind: "clipboard", purpose: "modelAccess" }),
  );
  f.child.stdin.completeAll();
  expect(f.channel.retainPendingClipboardClose()).toBe(true);
  const closing = tracked(f.channel.drain());
  f.child.stdin.completeAll();
  await expect(selecting).rejects.toThrow("正在关闭");
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.child.kill).not.toHaveBeenCalled();
  expect(f.channel.hasActiveWork).toBe(true);
  await expect(f.channel.control({ kind: "targets", targetKind: "clipboard" })).rejects.toThrow();

  f.child.reply(stopped(2, 1));
  await streamTurn();
  expect(() => f.channel.assertSettled()).toThrow();
  f.child.physicalClose();
  await expect(closing).resolves.toBeUndefined();
  expect(f.channel.hasActiveWork).toBe(false);
  expect(f.child.stdin.frames).toHaveLength(2);
});

it.each(["disconnect", "deadline"] as const)(
  "bounds the retained Wayland clipboard selection at %s without a release receipt",
  async (reason) => {
    const f = fixture(true);
    const selecting = tracked(
      f.channel.control({ kind: "select", targetKind: "clipboard", purpose: "modelAccess" }),
    );
    f.child.stdin.completeAll();
    expect(f.channel.retainPendingClipboardClose()).toBe(true);
    const closing = tracked(f.channel.drain());
    f.child.stdin.completeAll();
    await expect(selecting).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.child.kill).not.toHaveBeenCalled();
    if (reason === "disconnect") {
      f.channel.limitCloseWait();
      await vi.advanceTimersByTimeAsync(5000);
      await expect(closing).rejects.toThrow("原owner保留");
    } else {
      expect(f.channel.retainPendingClipboardClose()).toBe(true);
      await vi.advanceTimersByTimeAsync(19000);
    }
    expect(f.child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    f.child.physicalClose();
    await expect(f.channel.drain()).rejects.toThrow("释放未确认");
    expect(f.channel.hasActiveWork).toBe(true);
  },
);
