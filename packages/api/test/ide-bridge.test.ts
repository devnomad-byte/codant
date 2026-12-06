/** DDD28 compatibility: pure entry contracts; closed VM fixtures cover actual owner/transport/CLI paths. */
import { describe, expect, it, vi } from "vitest";

import { IdeBridgeStartupError, startIdeBridge } from "../src/ide-bridge.js";
import type { IdeBridgeClosing, IdeBridgeCloseResult } from "../src/ide-bridge.js";

const ownerAttempts = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/ide-bridge-owner.js", () => ({
  // A denied constructor makes rejected-input tests incapable of opening sockets or files.
  IdeBridgeOwner: function deniedOwner(): never {
    ownerAttempts.count++;
    throw new Error("Rejected bridge input must not create an owner");
  },
}));

describe("W-I6 pure IDE bridge entry contracts", () => {
  it.each([0, -1, 1.5, 65536, Number.MAX_SAFE_INTEGER, NaN, Infinity, -Infinity])(
    "rejects port %s before creating the original owner",
    async (port) => {
      await expect(startIdeBridge({ port })).rejects.toThrow(
        "IDE bridge port must be an integer from 1 to 65535",
      );
      expect(ownerAttempts.count).toBe(0);
    },
  );

  it("keeps the original startup cause and closing capability without claiming physical closure", async () => {
    const cause = new Error("original startup failure");
    const physicallyClosed: IdeBridgeCloseResult = { state: "closed" };
    const confirmClose = () => Promise.resolve(physicallyClosed);
    const unknown: IdeBridgeCloseResult = { state: "unknown", error: cause, confirmClose };
    const firstClose = Promise.resolve(unknown);
    const close = vi.fn(() => firstClose);
    const closing: IdeBridgeClosing = {
      closeRequested: Promise.resolve(),
      closed: new Promise<void>(() => {}),
      close,
    };
    const error = new IdeBridgeStartupError(closing, cause);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("IdeBridgeStartupError");
    expect(error.cause).toBe(cause);
    expect(error.closing).toBe(closing);
    expect(error.closing.closed).toBe(closing.closed);
    expect(close).not.toHaveBeenCalled();
    expect(error.closing.close()).toBe(firstClose);
    const result = await firstClose;
    expect(result).toBe(unknown);
    expect(result.state).toBe("unknown");
    if (result.state === "unknown") expect(result.confirmClose).toBe(confirmClose);
  });
});
