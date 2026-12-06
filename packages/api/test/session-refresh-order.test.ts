import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import { afterEach, expect, it } from "vitest";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import { acceptConnection } from "../src/connection.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";

const streams: Duplex[] = [];
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
afterEach(() => {
  for (const stream of streams.splice(0)) stream.destroy();
});

it.each(["applied", "unavailable", "rejected"])(
  "waits for refresh settlement before responding (%s)",
  async (outcome) => {
    let resolveRefresh: (value: boolean) => void = () => undefined;
    let rejectRefresh: (error: Error) => void = () => undefined;
    const pending = new Promise<boolean>((resolve, reject) => {
      resolveRefresh = resolve;
      rejectRefresh = reject;
    });
    // Avoid an unhandled rejection on the pre-fix path that ignores this returned Promise.
    void pending.catch(() => undefined);
    const frames: { id?: string; result?: unknown; error?: unknown }[] = [];
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        frames.push(JSON.parse(chunk.toString("utf8")));
        done();
      },
    });
    streams.push(stream);
    acceptConnection(stream as unknown as Socket, "fixture", {
      bus: new PheromoneBus(new FakeClock()),
      modelClient: {} as ModelClient,
      scoutRuntime: { sessions: { refresh: () => pending } } as unknown as ScoutRuntimeLike,
    });
    const request = (id: string, method: string, params: unknown) =>
      stream.push(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    request("init", "daemon/initialize", { protocolVersion: "0.1" });
    request("refresh", "session/refresh", { sessionId: "session" });
    await flush();
    expect(frames.find((frame) => frame.id === "refresh")).toBeUndefined();
    if (outcome === "rejected") rejectRefresh(new Error("refresh failed"));
    else resolveRefresh(outcome === "applied");
    await flush();
    const result = frames.find((frame) => frame.id === "refresh");
    if (outcome === "unavailable") {
      expect(result?.error).toMatchObject({
        code: -32022,
        message: expect.stringContaining("未清除文件缓存"),
      });
      expect(result?.result).toBeUndefined();
    } else if (outcome === "rejected")
      expect(result?.error).toMatchObject({
        code: -32603,
        message: expect.stringContaining("refresh failed"),
      });
    else expect(result?.result).toEqual({ ok: true });
  },
);
