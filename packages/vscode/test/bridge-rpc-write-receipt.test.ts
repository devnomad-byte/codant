import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestSchema, responseSchema } from "../../api/src/protocol.js";
import { BridgeCallError, BridgeRpcOwner } from "../src/bridge-rpc-owner.js";

/** Only the original socket IO is RAM; owner, schemas and receipt gates are production. */
class RamSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  closeRequests = 0;
  write: { frame: string; callback: (cause?: Error | null) => void; returned: boolean } | undefined;

  send(
    frame: string,
    options: { binary: boolean; compress: boolean },
    callback: (cause?: Error | null) => void,
  ): void {
    expect(this.write).toBeUndefined();
    expect(options).toEqual({ binary: false, compress: false });
    this.write = { frame, callback, returned: false };
  }

  finishWrite(cause?: Error | null): void {
    const write = this.write;
    if (write === undefined || write.returned) throw new Error("RAM write is not pending");
    write.returned = true;
    write.callback(cause);
  }

  close(): void {
    this.closeRequests++;
    this.readyState = WebSocket.CLOSING;
  }

  confirmClose(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}

const owners: { socket: RamSocket; owner: BridgeRpcOwner }[] = [];
function fixture() {
  const socket = new RamSocket();
  const unavailable: unknown[] = [];
  const drained: unknown[] = [];
  const owner = new BridgeRpcOwner(
    socket as unknown as WebSocket, // Explicit RAM transport; never creates a socket.
    { requestSchema, responseSchema },
    65_536,
    {
      notification: () => {
        throw new Error("Unexpected notification in write-receipt fixture");
      },
      unavailable: (cause) => unavailable.push(cause),
      drained: (_reconnect, cause) => drained.push(cause),
    },
  );
  owners.push({ socket, owner });
  return { socket, owner, unavailable, drained };
}

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  for (const { socket, owner } of owners) {
    if (socket.write !== undefined && !socket.write.returned)
      socket.finishWrite(new Error("Owned RAM write cleanup"));
    const closing = owner.close();
    socket.confirmClose();
    await closing;
  }
  owners.length = 0;
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe("DDD31 original WS write receipts", () => {
  it("retirement preserves the original cause and waits for its socket close", async () => {
    const { socket, owner, unavailable, drained } = fixture();
    const cause = new Error("Original input observation could not be confirmed");
    const closing = owner.retire(cause);
    expect(owner.alive).toBe(false);
    expect(unavailable).toEqual([cause]);
    expect(owner.close()).toBe(closing);
    expect(socket.closeRequests).toBe(1);
    expect(drained).toEqual([]);
    socket.confirmClose();
    await closing;
    expect(drained).toEqual([cause]);
  });

  it("waits for callback(null) after an early response without faulting the owner", async () => {
    const { socket, owner, unavailable, drained } = fixture();
    let returned = false;
    const request = owner.call("daemon/ping", {});
    void request.then(
      () => (returned = true),
      () => (returned = true),
    );
    const write = socket.write;
    if (write === undefined) throw new Error("Original RAM send was not registered");
    const input = requestSchema.parse(JSON.parse(write.frame));
    expect(input.id).toBeTypeOf("string");
    const result = { instanceId: "same-original-instance" };
    socket.emit(
      "message",
      Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: input.id, result })),
      false,
    );
    await Promise.resolve();
    expect(returned).toBe(false);
    expect(unavailable).toEqual([]);
    socket.finishWrite(null);
    await expect(request).resolves.toEqual(result);
    expect(returned).toBe(true);
    expect(owner.alive).toBe(true);
    expect(unavailable).toEqual([]);
    expect(socket.closeRequests).toBe(0);

    const closing = owner.close();
    expect(owner.close()).toBe(closing);
    let closed = false;
    void closing.then(() => (closed = true));
    await Promise.resolve();
    expect(closed).toBe(false);
    socket.confirmClose();
    await closing;
    expect(closed).toBe(true);
    expect(drained).toHaveLength(1);
  });

  it("does not send a queued call when its beforeSend condition is revoked", async () => {
    const { socket, owner, unavailable } = fixture();
    const send = vi.spyOn(socket, "send");
    const first = owner.call("daemon/ping", {});
    const firstWrite = socket.write;
    if (firstWrite === undefined) throw new Error("Original RAM send was not registered");
    const input = requestSchema.parse(JSON.parse(firstWrite.frame));

    let allowed = true;
    const revoked = new Error("Original authority was revoked");
    const beforeSend = vi.fn(() => {
      if (!allowed) throw revoked;
    });
    const second = owner.call("session/attach", { sessionId: "original-session" }, 30_000, beforeSend);
    const secondOutcome = second.then(
      () => {
        throw new Error("A revoked queued call must not resolve");
      },
      (cause: unknown) => cause,
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(beforeSend).not.toHaveBeenCalled();

    allowed = false;
    socket.finishWrite(null);
    const error = await secondOutcome;
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(BridgeCallError);
    expect((error as BridgeCallError).kind).toBe("not_sent");
    expect((error as BridgeCallError).cause).toBe(revoked);
    expect(send).toHaveBeenCalledTimes(1);
    expect(socket.write).toBe(firstWrite);
    expect(owner.alive).toBe(true);
    expect(unavailable).toEqual([]);

    const result = { instanceId: "same-original-instance" };
    socket.emit(
      "message",
      Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: input.id, result })),
      false,
    );
    await expect(first).resolves.toEqual(result);
  });

  it("retains an Error callback as the original unknown cause and waits for socket close", async () => {
    const { socket, owner, unavailable, drained } = fixture();
    const request = owner.call("daemon/ping", {});
    const outcome = request.then(
      () => {
        throw new Error("Failed RAM write must not resolve");
      },
      (cause: unknown) => cause,
    );
    const failure = new Error("Original RAM send failed");
    socket.finishWrite(failure);
    const error = await outcome;
    expect(error).toBeInstanceOf(BridgeCallError);
    expect((error as BridgeCallError).kind).toBe("unknown");
    expect((error as BridgeCallError).cause).toBe(failure);
    expect(unavailable).toEqual([failure]);
    expect(owner.alive).toBe(false);
    expect(socket.closeRequests).toBe(1);

    const closing = owner.close();
    let closed = false;
    void closing.then(() => (closed = true));
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(drained).toEqual([]);
    socket.confirmClose();
    await closing;
    expect(closed).toBe(true);
    expect(drained).toEqual([failure]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
