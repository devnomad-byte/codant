import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopActionReply } from "../src/desktop/action-protocol.js";
import type { DesktopControlReply } from "../src/desktop/control-schema.js";
import type { DesktopNativeActionOptions } from "../src/desktop/native-channel.js";

const memory = vi.hoisted(() => ({
  owner: false,
  control: vi.fn<() => Promise<DesktopControlReply>>(),
  action:
    vi.fn<(request: unknown, options: DesktopNativeActionOptions) => Promise<DesktopActionReply>>(),
  close: vi.fn<() => Promise<void>>(),
  acquired: vi.fn(),
}));
// Only the original process/OS host is replaced. The production acquisition owner is exercised.
vi.mock("../src/desktop/native-host.js", () => ({
  DesktopNativeHost: class {
    get hasOwner() {
      return memory.owner;
    }
    acquire() {
      memory.owner = true;
      memory.acquired();
      return memory;
    }
    stop() {}
    close() {
      return memory.close();
    }
  },
}));
import { ScreenInputs } from "../src/desktop/screen-input.js";

const targetId = "da7f3a79-1259-4d3a-9e7c-0231bd5af128";
const selectionId = "f95c7235-9b45-436c-9e65-77d390e3d412";
const selected: DesktopControlReply = {
  version: 1,
  id: 1,
  kind: "selected",
  purpose: "attachment",
  selectionId,
  target: { id: targetId, revision: 7, kind: "window", label: "专用窗口" },
};
const image: DesktopActionReply = {
  version: 1,
  id: 2,
  actionId: selectionId,
  targetId,
  outcome: "accepted",
  payload: { kind: "image", mime: "image/png", dataB64: "bWVtb3J5", width: 1, height: 1 },
};
const owners: ScreenInputs[] = [];
function owner() {
  const value = new ScreenInputs();
  owners.push(value);
  return value;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const tick = () => new Promise<void>((done) => setImmediate(done));
beforeEach(() => {
  vi.clearAllMocks();
  memory.owner = false;
  memory.control.mockResolvedValue(selected);
  memory.action.mockImplementation(async (_request, options) => {
    options.dispatch(() => {});
    return image;
  });
  memory.close.mockImplementation(async () => {
    memory.owner = false;
  });
});
afterEach(async () => {
  memory.close.mockImplementation(async () => {
    memory.owner = false;
  });
  for (const value of owners.splice(0)) await value.drain();
});

describe("DDD41 user screenshot acquisition", () => {
  it("uses the exact one-shot selection and withholds pixels until original closure", async () => {
    const value = owner(),
      closing = deferred<undefined>();
    memory.close.mockImplementationOnce(async () => {
      await closing.promise;
      memory.owner = false;
    });
    let delivered = false;
    const pending = value.capture("window").then((result) => {
      delivered = true;
      return result;
    });
    try {
      await tick();
      expect(delivered).toBe(false);
      expect(value.hasActiveWork).toBe(true);
      expect(memory.control).toHaveBeenCalledWith(
        { kind: "select", targetKind: "window", purpose: "attachment" },
        expect.any(AbortSignal),
      );
      expect(memory.action.mock.calls[0]?.[0]).toMatchObject({
        grantId: selectionId,
        targetRevision: 7,
        action: { kind: "capture", targetId },
      });
      closing.resolve(undefined);
      expect(await pending).toMatchObject({ name: "截图 · 专用窗口", mime: "image/png" });
      expect(value.hasActiveWork).toBe(false);
    } finally {
      closing.resolve(undefined);
      await pending.catch(() => undefined);
    }
  });

  it("rejects a late image after original cancellation without granting model authority", async () => {
    const value = owner(),
      late = deferred<DesktopActionReply>();
    memory.action.mockReturnValueOnce(late.promise);
    const controller = new AbortController();
    const pending = value.capture("window", controller.signal);
    const checked = expect(pending).rejects.toThrow();
    try {
      await tick();
      controller.abort(new Error("original draft changed"));
      late.resolve(image);
      await checked;
      expect(memory.close).toHaveBeenCalledTimes(1);
      expect(memory.control).toHaveBeenCalledTimes(1);
    } finally {
      late.resolve(image);
      await pending.catch(() => undefined);
    }
  });

  it("retains unknown closure and only allows new selection after explicit original cancellation", async () => {
    const value = owner();
    memory.close.mockRejectedValueOnce(new Error("original release unknown"));
    await expect(value.capture("window")).rejects.toThrow("original release unknown");
    await expect(value.capture("window")).rejects.toThrow("关闭未确认");
    expect(memory.acquired).toHaveBeenCalledTimes(1);
    expect(memory.close).toHaveBeenCalledTimes(1);
    await value.cancel();
    await expect(value.capture("window")).resolves.toMatchObject({ mime: "image/png" });
    expect(memory.acquired).toHaveBeenCalledTimes(2);
  });
});
