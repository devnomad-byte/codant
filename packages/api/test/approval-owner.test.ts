import { Duplex } from "node:stream";
import type { Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import type { ModelClient } from "@codant/core/model";
import { acceptConnection } from "../src/connection.js";
import { ScoutApprovals } from "../src/scout-approvals.js";
import type { ScoutRuntimeLike } from "../src/connection-types.js";

vi.mock("@codant/core/hooks", () => ({ hookEngine: () => ({ emit() {} }) }));
const streams: Duplex[] = [];
const managers: ScoutApprovals[] = [];
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop();
  for (const stream of streams.splice(0)) stream.destroy();
  vi.useRealTimers();
});
interface Frame {
  id?: string;
  method?: string;
  params?: { approvalId: string };
  result?: unknown;
  error?: { code: number };
}
function fixture(pause?: Promise<void>) {
  const approvals = new ScoutApprovals();
  managers.push(approvals);
  const request = (approvalId: string) =>
    approvals.requestApproval({ approvalId, tool: "write_file", path: "fixture.txt" });
  const connect = () => {
    const frames: Frame[] = [];
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        frames.push(JSON.parse(chunk.toString("utf8")));
        done();
      },
    });
    streams.push(stream);
    acceptConnection(stream as unknown as Socket, "instance", {
      bus: new PheromoneBus(new FakeClock()),
      modelClient: {} as ModelClient,
      scoutRuntime: {
        approvals,
        resolveApproval: approvals.resolveApproval,
        sessions: {
          send: async (_session: string, id: string) => {
            await pause;
            return request(id);
          },
          exit: async () => undefined,
        },
      } as unknown as ScoutRuntimeLike,
    });
    const send = (id: string, method: string, params: unknown) =>
      stream.push(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    send("init", "daemon/initialize", { protocolVersion: "0.1" });
    return {
      frames,
      stream,
      send,
      ask: (id: string) => send(id, "session/send", { sessionId: "same-session", text: id }),
      decide: (id: string, approvalId: string, decision = "approved") =>
        send(id, "approval/respond", { approvalId, decision }),
    };
  };
  return { approvals, request, connect };
}

it("routes only to the submitting connection and rejects another connection's response", async () => {
  const f = fixture();
  const a = f.connect(),
    b = f.connect();
  a.ask("ask-a");
  await flush();
  b.decide("wrong", "ask-a");
  await flush();
  expect(b.frames.find((frame) => frame.id === "wrong")?.error).toMatchObject({ code: -32012 });
  expect(a.frames.filter((frame) => frame.method === "approval/request")).toHaveLength(1);
  expect(b.frames.filter((frame) => frame.method === "approval/request")).toHaveLength(0);
  expect(a.frames.find((frame) => frame.id === "ask-a")).toBeUndefined();
  a.decide("right", "ask-a");
  await flush();
  expect(a.frames.find((frame) => frame.id === "right")?.result).toEqual({ ok: true });
  expect(a.frames.find((frame) => frame.id === "ask-a")?.result).toEqual({ reply: "approved" });
  a.decide("duplicate", "ask-a");
  await flush();
  expect(a.frames.find((frame) => frame.id === "duplicate")?.error).toBeDefined();
});

it("refuses a future ask created by accepted work after EOF", async () => {
  let resume: () => void = () => undefined;
  const pause = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const f = fixture(pause);
  const a = f.connect();
  a.ask("later");
  await flush();
  a.stream.push(null);
  await flush();
  resume();
  await flush();
  expect(a.frames.filter((frame) => frame.method === "approval/request")).toEqual([]);
  expect(a.frames.find((frame) => frame.id === "later")?.result).toEqual({ reply: "abort" });
});

it("settles notification failure and reentrant decisions without leaking timers or replacing requests", async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.approvals.connect("owner", (request) => {
    if (request.approvalId === "throws") throw new Error("notification failed");
    if (request.approvalId === "sync") f.approvals.resolveApproval("sync", "approved", "owner");
  });
  const ask = (id: string) => f.approvals.run("owner", () => f.request(id));
  await expect(ask("throws")).resolves.toBe("abort");
  await expect(ask("sync")).resolves.toBe("approved");
  const first = ask("same");
  await expect(ask("same")).resolves.toBe("abort");
  expect(f.approvals.resolveApproval("same", "invalid", "owner")).toBe(false);
  expect(f.approvals.resolveApproval("same", "denied", "owner")).toBe(true);
  await expect(first).resolves.toBe("denied");
  const timeout = ask("timeout");
  await vi.advanceTimersByTimeAsync(120_000);
  await expect(timeout).resolves.toBe("abort");
  expect(vi.getTimerCount()).toBe(0);
});

it("revokes EOF approvals before drain and leaves other connections working", async () => {
  const f = fixture();
  const a = f.connect(),
    b = f.connect();
  a.ask("ask-a");
  b.ask("ask-b");
  await flush();
  a.stream.push(null);
  await flush();
  expect(a.frames.find((frame) => frame.id === "ask-a")?.result).toEqual({ reply: "abort" });
  expect(b.frames.find((frame) => frame.id === "ask-b")).toBeUndefined();
  b.decide("decide-b", "ask-b", "denied");
  await flush();
  expect(b.frames.find((frame) => frame.id === "ask-b")?.result).toEqual({ reply: "denied" });
});

it("fails closed without an owner and rejects expired responses even before timer dispatch", async () => {
  const f = fixture();
  const a = f.connect();
  a.ask("expired");
  await flush();
  const date = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
  a.decide("late", "expired");
  await flush();
  date.mockRestore();
  expect(a.frames.find((frame) => frame.id === "late")?.error).toBeDefined();
  expect(a.frames.find((frame) => frame.id === "expired")?.result).toEqual({ reply: "abort" });
  await expect(f.request("no-owner")).resolves.toBe("abort");
});

it("does not settle another session's approval when one session exits", async () => {
  const f = fixture();
  const a = f.connect(),
    b = f.connect();
  a.ask("a");
  b.ask("b");
  await flush();
  a.send("exit", "session/exit", { sessionId: "different-idle-session" });
  await flush();
  expect(a.frames.find((frame) => frame.id === "a")).toBeUndefined();
  expect(b.frames.find((frame) => frame.id === "b")).toBeUndefined();
  a.decide("da", "a");
  b.decide("db", "b");
  await flush();
  expect(a.frames.find((frame) => frame.id === "a")?.result).toEqual({ reply: "approved" });
  expect(b.frames.find((frame) => frame.id === "b")?.result).toEqual({ reply: "approved" });
});
