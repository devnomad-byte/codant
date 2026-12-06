import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ModelClient } from "@codant/core/model";
import { acceptConnection, type AcceptOptions } from "../src/connection.js";
import { ATTACH_CAPABILITIES, CAPABILITIES } from "../src/protocol.js";
import { SessionEventRouter } from "../src/session-events.js";

class Peer extends Duplex {
  frames: { id: string; result?: { capabilities?: string[] }; error?: { code: number } }[] = [];
  held: ((error?: Error | null) => void)[] = [];
  hold = false;
  _read(): void {}
  _write(bytes: Buffer, _encoding: string, done: (error?: Error | null) => void): void {
    this.frames.push(JSON.parse(bytes.toString()) as (typeof this.frames)[number]);
    if (this.hold) this.held.push(done);
    else done();
  }
  async call(method: string, params: unknown, id = method): Promise<(typeof this.frames)[number]> {
    this.push(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    await vi.waitFor(() => expect(this.frames.some((frame) => frame.id === id)).toBe(true));
    const response = this.frames.find((frame) => frame.id === id);
    if (!response) throw new Error("fixture response missing");
    return response;
  }
}
const peers: Peer[] = [];
afterEach(() => {
  for (const peer of peers.splice(0)) peer.destroy();
  vi.restoreAllMocks();
});
function fixture(options: AcceptOptions = {}) {
  const peer = new Peer();
  peers.push(peer);
  const submit = vi.fn();
  acceptConnection(
    peer as unknown as Socket,
    "current",
    {
      bus: new PheromoneBus(new FakeClock()),
      modelClient: new ModelClient(),
      taskExecutor: { submit },
    },
    options,
  );
  return { peer, submit };
}
it.each(["0.1", "0.2", "0.3"])(
  "shutdown RPC preserves negotiated %s capabilities",
  async (version) => {
    const { peer } = fixture({ requestShutdown: vi.fn().mockResolvedValue(undefined) });
    const reply = await peer.call("daemon/initialize", { protocolVersion: version });
    expect(reply.result?.capabilities).toEqual(
      version === "0.1"
        ? [...CAPABILITIES]
        : version === "0.2"
          ? [...ATTACH_CAPABILITIES]
          : [...ATTACH_CAPABILITIES, "daemon/shutdown"],
    );
    if (version !== "0.3")
      expect((await peer.call("daemon/shutdown", { instanceId: "current" })).error?.code).toBe(
        -32601,
      );
  },
);
it("shutdown RPC rejects uninitialized, malformed, wrong identity and missing owner", async () => {
  const requestShutdown = vi.fn().mockResolvedValue(undefined);
  const { peer } = fixture({ requestShutdown });
  expect(
    (await peer.call("daemon/shutdown", { instanceId: "current" }, "uninit")).error?.code,
  ).toBe(-32002);
  await peer.call("daemon/initialize", { protocolVersion: "0.3" });
  for (const [params, code] of [
    [{ instanceId: "" }, -32602],
    [{ instanceId: "current", pid: 1 }, -32602],
    [{ instanceId: "other" }, -32003],
  ] as const)
    expect((await peer.call("daemon/shutdown", params, JSON.stringify(params))).error?.code).toBe(
      code,
    );
  expect(requestShutdown).not.toHaveBeenCalled();
  const missing = fixture().peer;
  const initialized = await missing.call("daemon/initialize", { protocolVersion: "0.3" });
  expect(initialized.result?.capabilities).not.toContain("daemon/shutdown");
  expect((await missing.call("daemon/shutdown", { instanceId: "current" })).error?.code).toBe(
    -32601,
  );
});
it("shutdown RPC waits for ACK completion, rejects new work and is locally idempotent", async () => {
  const requestShutdown = vi.fn().mockResolvedValue(undefined);
  const { peer, submit } = fixture({ requestShutdown });
  await peer.call("daemon/initialize", { protocolVersion: "0.3" });
  peer.hold = true;
  expect((await peer.call("daemon/shutdown", { instanceId: "current" })).result).toEqual({
    accepted: true,
    instanceId: "current",
  });
  expect(requestShutdown).not.toHaveBeenCalled();
  peer.hold = false;
  peer.held.shift()?.();
  await vi.waitFor(() => expect(requestShutdown).toHaveBeenCalledOnce());
  expect((await peer.call("task/submit", { real: true, title: "must not run" })).error?.code).toBe(
    -32004,
  );
  expect(submit).not.toHaveBeenCalled();
  await peer.call("daemon/shutdown", { instanceId: "current" }, "repeat");
  expect(requestShutdown).toHaveBeenCalledOnce();
});
it("shutdown RPC rejects new work on another connection once the daemon is stopping", async () => {
  const { peer, submit } = fixture({ isStopping: () => true });
  await peer.call("daemon/initialize", { protocolVersion: "0.1" });
  expect((await peer.call("task/submit", { real: true, title: "must not run" })).error?.code).toBe(
    -32004,
  );
  expect(submit).not.toHaveBeenCalled();
});
it("shutdown RPC never closes the owner after ACK write failure", async () => {
  const requestShutdown = vi.fn().mockResolvedValue(undefined);
  const { peer } = fixture({ requestShutdown });
  peer.on("error", () => undefined);
  expect((await peer.call("daemon/initialize", { protocolVersion: "0.3" })).error).toBeUndefined();
  peer.hold = true;
  await peer.call("daemon/shutdown", { instanceId: "current" });
  peer.held.shift()?.(new Error("fake private failure"));
  expect(requestShutdown).not.toHaveBeenCalled();
});
it("shutdown RPC isolates owner failure and emits only a static diagnostic", async () => {
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const { peer } = fixture({
    requestShutdown: async () => {
      throw new Error("fake private failure");
    },
  });
  await peer.call("daemon/initialize", { protocolVersion: "0.3" });
  await peer.call("daemon/shutdown", { instanceId: "current" });
  await vi.waitFor(() => expect(write).toHaveBeenCalled());
  expect(write.mock.calls.flat().join("")).not.toContain("fake private failure");
});
it("shutdown RPC profile retains the inherited active session attachment", async () => {
  const peer = new Peer();
  peers.push(peer);
  const forbidden = async (): Promise<never> => {
    throw new Error("unexpected runtime execution");
  };
  acceptConnection(peer as unknown as Socket, "current", {
    bus: new PheromoneBus(new FakeClock()),
    modelClient: new ModelClient(),
    sessionEvents: new SessionEventRouter(),
    scoutRuntime: {
      memory: undefined,
      runHunt: () => {
        throw new Error("unexpected hunt");
      },
      sessions: {
        start: forbidden,
        send: forbidden,
        exit: forbidden,
        resume: forbidden,
        compact: forbidden,
        refresh: () => false,
        listSaved: async () => [],
        status: (sessionId) => ({ sessionId, busy: false, permissionMode: "confirm" }),
        observe: () => () => undefined,
      },
    },
  });
  expect((await peer.call("daemon/initialize", { protocolVersion: "0.3" })).error).toBeUndefined();
  expect((await peer.call("session/attach", { sessionId: "S" })).result).toMatchObject({
    sessionId: "S",
    status: "idle",
    mode: "confirm",
  });
});
