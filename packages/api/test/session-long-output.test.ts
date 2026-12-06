import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rmdir } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SessionEvent, SessionTaskReceipt } from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { expect, test, vi } from "vitest";

import { DaemonChannel } from "../src/chat.js";
import { acceptConnection, type ScoutRuntimeLike, type SwarmDeps } from "../src/connection.js";
import { JsonLineDecoder, MAX_FRAME_BYTES } from "../src/framing.js";
import { SCHEDULER_PROTOCOL_VERSION, sessionStartResponseSchema } from "../src/protocol.js";
import { SessionEventRouter } from "../src/session-events.js";
import {
  SESSION_OUTPUT_NOTICE,
  SESSION_OUTPUT_UNAVAILABLE,
  SESSION_OUTPUT_UNAVAILABLE_CODE,
  sessionOutputReadResponseSchema,
  sessionOutputReadyNotificationSchema,
} from "../src/session-output-protocol.js";
import { SessionOutputBudget } from "../src/session-output.js";
import { sessionSendV6ResponseSchema } from "../src/submission-protocol.js";

type Envelope = {
  id?: string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};
type SessionLookup = NonNullable<ScoutRuntimeLike["sessions"]["get"]>;
const instanceId = "long-output-fixture";
const protocolVersion = SCHEDULER_PROTOCOL_VERSION;
const reply = '首行 "quoted" 😃 \\\n'.repeat(3500) + "末行";
const shortReply = "短回复";

test("preserves long session events and send receipts over real local IPC", async () => {
  const root = await mkdtemp(
    join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "long-output-"),
  );
  const endpoint =
    process.platform === "win32" ? `\\\\.\\pipe\\codant-${randomUUID()}` : join(root, "wire.sock");
  const router = new SessionEventRouter();
  const budget = new SessionOutputBudget();
  const sockets = new Map<Socket, Promise<void>>();
  const errors: unknown[] = [];
  const physicalSizes: number[] = [];
  const entries = new Map<string, NonNullable<ReturnType<SessionLookup>>>();
  const bus = new PheromoneBus(new FakeClock());
  const heldSend = Promise.withResolvers<undefined>();
  let seq = 0;

  function complete(sessionId: string, text: string, turnId = randomUUID()): SessionEvent {
    const event: SessionEvent = {
      sessionId,
      turnId,
      seq: ++seq,
      at: 1000 + seq,
      type: "turn/completed",
      durationMs: 20,
      antId: "fixture-ant",
      reply: text,
    };
    router.sinkFor(sessionId).emit(event);
    return event;
  }

  function makeReceipt(sessionId: string, submissionId: string): SessionTaskReceipt {
    return {
      version: 1,
      status: "accepted",
      sessionId,
      submissionId,
      taskId: "root-task",
      rootTaskId: "root-task",
      createdAt: 1000,
    };
  }

  const runtime: ScoutRuntimeLike = {
    memory: undefined,
    runHunt: () => {
      throw new Error("The IPC fixture must not run a hunt");
    },
    sessions: {
      async start(workspaceRoot) {
        const id = randomUUID();
        entries.set(id, {
          session: { workspaceRoot, history: [], lastUsage: undefined, lastUsageMessageCount: 0 },
        });
        return { id };
      },
      get: (id) => entries.get(id),
      async send(sessionId, text) {
        const result = text === "short" ? shortReply : reply;
        complete(sessionId, result);
        return result;
      },
      async sendSubmission(sessionId, text, options) {
        const receipt = makeReceipt(sessionId, options.submissionId);
        options.onTaskAccepted?.(receipt);
        if (text === "held") await heldSend.promise;
        complete(sessionId, reply);
        return { status: "completed", reply, receipt };
      },
      refresh: () => false,
      async exit() {
        throw new Error("The IPC fixture must not exit a session through RPC");
      },
      async resume() {
        throw new Error("The IPC fixture must not resume a session");
      },
      async listSaved() {
        return [];
      },
      async compact() {
        return { compacted: false };
      },
    },
  };

  function observe(socket: Socket): Envelope[] {
    sockets.set(socket, new Promise<void>((resolve) => socket.once("close", () => resolve())));
    socket.on("error", (error) => errors.push(error));
    const frames: Envelope[] = [];
    const decoder = new JsonLineDecoder();
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const line of decoder.push(chunk)) {
          physicalSizes.push(Buffer.byteLength(line, "utf8") + 1);
          frames.push(JSON.parse(line) as Envelope);
        }
      } catch (error) {
        errors.push(error);
      }
    });
    return frames;
  }

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    observe(socket);
    acceptConnection(
      socket,
      instanceId,
      {
        bus,
        modelClient: {} as SwarmDeps["modelClient"],
        scoutRuntime: runtime,
        sessionEvents: router,
      },
      { sessionOutputBudget: budget },
    );
  });

  async function rawPeer() {
    const socket = createConnection(endpoint);
    const frames = observe(socket);
    await once(socket, "connect");
    let requestId = 0;
    const waitFor = (match: (frame: Envelope) => boolean) =>
      vi.waitFor(() => {
        const frame = frames.find(match);
        if (frame === undefined) throw new Error("Expected local IPC frame was not received");
        return frame;
      });
    function request(method: string, params: object = {}) {
      const id = `wire-${++requestId}`;
      socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return id;
    }
    function rpc(method: string, params?: object) {
      const id = request(method, params);
      return waitFor((frame) => frame.id === id);
    }
    expect((await rpc("daemon/initialize", { protocolVersion })).result).toMatchObject({
      protocolVersion,
    });
    return { frames, request, rpc, waitFor };
  }

  try {
    server.listen(endpoint);
    await once(server, "listening");

    const eventPeer = await rawPeer();
    expect((await eventPeer.rpc("session/outputEnable", { version: 1 })).result).toEqual({
      version: 1,
    });
    const { sessionId } = sessionStartResponseSchema.parse(
      (await eventPeer.rpc("session/start", { cwd: root })).result,
    );
    const turnId = randomUUID();
    const sink = router.sinkFor(sessionId);
    sink.emit({
      sessionId,
      turnId,
      seq: ++seq,
      at: 1000 + seq,
      type: "model/text-delta",
      delta: "控制帧",
    });
    sink.emit({
      sessionId,
      turnId,
      seq: ++seq,
      at: 1000 + seq,
      type: "model/text-delta",
      delta: reply,
    });
    const event = complete(sessionId, reply, turnId);
    const { params: output } = sessionOutputReadyNotificationSchema.parse(
      await eventPeer.waitFor((frame) => frame.method === "session/outputReady"),
    );
    const expectedEvent = { jsonrpc: "2.0", method: "session/event", params: event };
    const metadata = { ...event, summary: SESSION_OUTPUT_UNAVAILABLE };
    delete metadata.reply;
    expect(output.fallback).toEqual({ ...expectedEvent, params: metadata });

    const channel = new DaemonChannel(endpoint);
    const channelFrames = observe(channel.socket);
    await channel.connect();
    await channel.call("daemon/initialize", { protocolVersion }, 2000);
    await channel.enableSessionOutput();
    await expect(
      channel.call("session/outputRead", { token: output.token, offset: 0 }, 2000),
    ).rejects.toMatchObject({ code: SESSION_OUTPUT_UNAVAILABLE_CODE });

    const chunks: Buffer[] = [];
    for (let offset = 0; offset < output.bytes;) {
      const page = sessionOutputReadResponseSchema.parse(
        (await eventPeer.rpc("session/outputRead", { token: output.token, offset })).result,
      );
      expect(page).toMatchObject({ token: output.token, offset });
      const chunk = Buffer.from(page.dataB64, "base64");
      expect(chunk.length).toBeGreaterThan(0);
      chunks.push(chunk);
      offset += chunk.length;
    }
    const restored = Buffer.concat(chunks);
    expect(chunks.length).toBeGreaterThan(1);
    expect(restored.byteLength).toBe(output.bytes);
    expect(restored.at(-1)).toBe(10);
    expect(createHash("sha256").update(restored).digest("hex")).toBe(output.sha256);
    expect(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(restored))).toEqual(
      expectedEvent,
    );
    expect((await eventPeer.rpc("daemon/ping")).result).toEqual({ instanceId });
    expect(
      eventPeer.frames
        .filter((frame) => frame.method === "session/event")
        .map((frame) => frame.params),
    ).toEqual([{ sessionId, turnId, seq: 1, at: 1001, type: "model/text-delta", delta: "控制帧" }]);

    const channelSession = sessionStartResponseSchema.parse(
      await channel.call("session/start", { cwd: root }, 2000),
    ).sessionId;
    await expect(
      channel.call("session/send", { sessionId: channelSession, text: "legacy" }, 2000),
    ).resolves.toEqual({ reply });
    const submissionId = randomUUID();
    const receipt = makeReceipt(channelSession, submissionId);
    expect(
      sessionSendV6ResponseSchema.parse(
        await channel.call(
          "session/send",
          { sessionId: channelSession, text: "correlated", submissionId },
          2000,
        ),
      ),
    ).toEqual({ status: "completed", reply, receipt });
    expect(channelFrames.find((frame) => frame.method === "session/taskAccepted")?.params).toEqual(
      receipt,
    );
    await expect(channel.call("daemon/ping", {}, 2000)).resolves.toEqual({ instanceId });

    const beforeSwitch = eventPeer.frames.length;
    const heldSubmission = randomUUID();
    const heldReceipt = makeReceipt(sessionId, heldSubmission);
    const heldId = eventPeer.request("session/send", {
      sessionId,
      text: "held",
      submissionId: heldSubmission,
    });
    expect(
      (await eventPeer.waitFor((frame) => frame.method === "session/taskAccepted")).params,
    ).toEqual(heldReceipt);
    const switchedSession = sessionStartResponseSchema.parse(
      (await eventPeer.rpc("session/start", { cwd: root })).result,
    ).sessionId;
    expect(switchedSession).not.toBe(sessionId);
    heldSend.resolve(undefined);
    expect(await eventPeer.waitFor((frame) => frame.id === heldId)).toEqual({
      jsonrpc: "2.0",
      id: heldId,
      error: {
        code: SESSION_OUTPUT_UNAVAILABLE_CODE,
        message: SESSION_OUTPUT_NOTICE,
        data: { receipt: heldReceipt },
      },
    });
    expect((await eventPeer.rpc("daemon/ping")).result).toEqual({ instanceId });
    expect(
      eventPeer.frames.slice(beforeSwitch).some((frame) => frame.method === "session/outputReady"),
    ).toBe(false);

    const old = await rawPeer();
    const oldSession = sessionStartResponseSchema.parse(
      (await old.rpc("session/start", { cwd: root })).result,
    ).sessionId;
    const oldSubmission = randomUUID();
    const oldReceipt = makeReceipt(oldSession, oldSubmission);
    const rejected = await old.rpc("session/send", {
      sessionId: oldSession,
      text: "correlated",
      submissionId: oldSubmission,
    });
    expect(rejected).not.toHaveProperty("result");
    expect(rejected.error).toEqual({
      code: SESSION_OUTPUT_UNAVAILABLE_CODE,
      message: SESSION_OUTPUT_NOTICE,
      data: { receipt: oldReceipt },
    });
    const terminal = await old.waitFor((frame) => frame.method === "session/event");
    expect(terminal.params).toMatchObject({
      sessionId: oldSession,
      type: "turn/completed",
      durationMs: 20,
      summary: SESSION_OUTPUT_UNAVAILABLE,
    });
    expect(terminal.params).not.toHaveProperty("reply");
    expect(old.frames.find((frame) => frame.method === "session/taskAccepted")?.params).toEqual(
      oldReceipt,
    );
    expect(old.frames.some((frame) => frame.method === "session/outputReady")).toBe(false);
    expect((await old.rpc("daemon/ping")).result).toEqual({ instanceId });
    expect(
      (await old.rpc("session/send", { sessionId: oldSession, text: "short" })).result,
    ).toEqual({ reply: shortReply });
  } finally {
    heldSend.resolve(undefined);
    for (const socket of sockets.keys()) socket.destroy();
    await Promise.all(sockets.values());
    if (server.listening)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    // This empty directory was created by this test; Unix removes its socket when the listener closes.
    await rmdir(root);
  }
  expect(errors).toEqual([]);
  expect(Math.max(...physicalSizes)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
});
