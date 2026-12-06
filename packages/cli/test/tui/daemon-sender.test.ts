import { once } from "node:events";
import { modelListFixture } from "./model-list-fixture.js";
import { mkdtemp, mkdir } from "node:fs/promises";
import { createConnection, createServer, type Server, Socket } from "node:net";
import type * as Net from "node:net";
import type * as Crypto from "node:crypto";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, useState } from "react";
import { render, renderToString, Text } from "ink";
import { daemonPaths } from "@codant/api/client";
import { JsonLineDecoder } from "@codant/api/framing";
import {
  initializeV10ResponseSchema,
  sessionSendV6ParamsSchema,
  sessionSendV6ResponseSchema,
} from "@codant/api/protocol";
import type { SessionSendV6Params, SessionTaskAcceptedNotification } from "@codant/api/protocol";
import type { InputImage } from "@codant/api/image-input-protocol";
import {
  sessionInputOpenParamsSchema,
  sessionInputAppendParamsSchema,
  sessionInputCloseParamsSchema,
  sessionSendTransferParamsSchema,
} from "@codant/api/session-input-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TuiDaemonClient } from "../../src/tui/connection.js";
import * as Bootstrap from "../../src/tui/daemon-bootstrap.js";
import { useDaemon } from "../../src/tui/useDaemon.js";
import type { DaemonHook, TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { fakeStdin, StandardTarget } from "./streams.js";

const io = vi.hoisted(() => ({
  endpoints: new Set<string>(),
  failures: [] as unknown[],
  nonce: 0,
  uuid: () => `00000000-0000-4000-8000-${(++io.nonce).toString(16).padStart(12, "0")}`,
  deny: (): never => {
    const error = new Error("Unexpected external IO in sender fixture");
    io.failures.push(error);
    throw error;
  },
}));
vi.mock("node:crypto", async (original) => ({
  ...(await original<typeof Crypto>()),
  randomUUID: io.uuid,
}));
vi.mock("node:net", async (original) => {
  const actual = await original<typeof Net>();
  return {
    ...actual,
    createConnection: vi.fn((endpoint: unknown) => {
      if (typeof endpoint !== "string" || !io.endpoints.has(endpoint)) return io.deny();
      const socket = actual.createConnection(endpoint);
      observeClose(socket);
      return socket;
    }),
  };
});
vi.mock("node:child_process", () => ({
  spawn: io.deny,
  spawnSync: io.deny,
  exec: io.deny,
  execSync: io.deny,
  execFile: io.deny,
  execFileSync: io.deny,
  fork: io.deny,
}));
const { ensure } = vi.hoisted(() => ({ ensure: vi.fn().mockResolvedValue("failed") }));
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: ensure }));
interface Rpc {
  id: string;
  method: string;
  params: Record<string, unknown>;
}
interface Submission {
  peer: Socket;
  rpc: Rpc;
  input: SessionSendV6Params;
  receipt: SessionTaskAcceptedNotification;
  notified: boolean;
}
interface Upload {
  peer: Socket;
  transferId: string;
  source: ReturnType<typeof sessionInputOpenParamsSchema.parse>;
  parts: Buffer[];
  offset: number;
  input?: SessionSendV6Params;
  closed: boolean;
  consumed: boolean;
}
const submissions = new Map<Rpc, Submission>();
const clients = new Set<TuiDaemonClient>();
const sockets: Socket[] = [];
const servers: Server[] = [];
const cleanups: (() => Promise<void>)[] = [];
const releases = new Set<() => void>();
const operations: { original: Promise<unknown>; outcome?: PromiseSettledResult<unknown> }[] = [];
type StreamOwner = Socket | NodeJS.ReadStream | StandardTarget;
const closes = new Map<StreamOwner, { closed: boolean; original: Promise<void> }>();
const serverCloses = new Map<Server, Promise<void>>();
const disconnects = new Set<TuiDaemonClient>();
let retained: AggregateError | undefined, cleanupInProgress: Error | undefined;
const actualConnect = TuiDaemonClient.prototype.connect;
const actualCall = TuiDaemonClient.prototype.call;
const actualDisconnect = TuiDaemonClient.prototype.disconnect;
const actualSend = TuiDaemonClient.prototype.sessionSend;
const actualSubmission = TuiDaemonClient.prototype.sessionSendSubmission;
const actualBootstrap = Bootstrap.bootstrapDaemon;
function own<T>(original: Promise<T>): Promise<T> {
  const operation: (typeof operations)[number] = { original };
  operations.push(operation);
  void original.then(
    (value) => {
      operation.outcome = { status: "fulfilled", value };
    },
    (reason: unknown) => {
      operation.outcome = { status: "rejected", reason };
    },
  );
  return original;
}
function observeClose(stream: StreamOwner): void {
  if (closes.has(stream)) return;
  const state = { closed: false, original: Promise.resolve() };
  state.original = new Promise<void>((done) => {
    const onClose = () => {
      if (!stream.closed) return;
      stream.off("close", onClose);
      state.closed = true;
      done();
    };
    stream.on("close", onClose);
  });
  closes.set(stream, state);
}
beforeEach(() => {
  if (cleanupInProgress !== undefined)
    retained ??= new AggregateError([cleanupInProgress], "Original sender cleanup is unknown");
  if (retained !== undefined) throw retained;
  expect(clients.size + closes.size + cleanups.length + operations.length + releases.size).toBe(0);
  expect(io.failures).toHaveLength(0);
  io.nonce = 0;
  vi.stubGlobal("fetch", io.deny);
  vi.spyOn(Bootstrap, "bootstrapDaemon").mockImplementation((options) =>
    own(actualBootstrap(options)),
  );
  vi.spyOn(TuiDaemonClient.prototype, "connect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    clients.add(this);
    return own(actualConnect.call(this));
  });
  vi.spyOn(TuiDaemonClient.prototype, "call").mockImplementation(function <T>(
    this: TuiDaemonClient,
    ...args: Parameters<TuiDaemonClient["call"]>
  ): Promise<T> {
    return own(actualCall.apply(this, args) as Promise<T>);
  });
  vi.spyOn(TuiDaemonClient.prototype, "sessionSend").mockImplementation(function (
    this: TuiDaemonClient,
    ...args
  ) {
    return own(actualSend.apply(this, args));
  });
  vi.spyOn(TuiDaemonClient.prototype, "sessionSendSubmission").mockImplementation(function (
    this: TuiDaemonClient,
    ...args
  ) {
    return own(actualSubmission.apply(this, args));
  });
  vi.spyOn(TuiDaemonClient.prototype, "disconnect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    disconnects.add(this);
    try {
      actualDisconnect.call(this);
    } catch (error) {
      io.failures.push(error);
      throw error;
    }
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  if (cleanupInProgress !== undefined) throw cleanupInProgress;
  cleanupInProgress = new Error("Original sender cleanup is still in progress");
  const failures: unknown[] = [],
    stopping = cleanups.map((cleanup) => cleanup());
  for (const release of [...releases]) release();
  for (const client of clients)
    if (!disconnects.has(client)) {
      try {
        client.disconnect();
      } catch (error) {
        failures.push(error);
      }
    }
  for (const stream of closes.keys())
    if (stream instanceof Socket && !stream.destroyed) stream.destroy();
  for (const result of await Promise.allSettled(stopping))
    if (result.status === "rejected") failures.push(result.reason);
  await Promise.allSettled(operations.map(({ original }) => original));
  await Promise.all([...closes.values()].map(({ original }) => original));
  for (const server of servers) {
    let closing = serverCloses.get(server);
    if (closing === undefined) {
      closing = new Promise<void>((done, reject) => {
        try {
          server.close((error) => (error ? reject(error) : done()));
        } catch (error) {
          reject(error);
        }
      });
      serverCloses.set(server, closing);
    }
    try {
      await closing;
      if (server.listening) throw new Error("Original sender server is still listening");
    } catch (error) {
      failures.push(error);
    }
  }
  if ([...closes].some(([stream, state]) => !state.closed || !stream.closed || !stream.destroyed))
    failures.push(new Error("Original sender stream close is not confirmed"));
  if (operations.some((operation) => operation.outcome === undefined) || releases.size !== 0)
    failures.push(new Error("Original sender work or gate is not settled"));
  if (vi.isFakeTimers() && vi.getTimerCount() !== 0)
    failures.push(new Error("Original sender timer remains"));
  failures.push(...io.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Sender fixture retains original owners");
    throw retained;
  }
  if (retained !== undefined) throw retained;
  clients.clear();
  submissions.clear();
  closes.clear();
  serverCloses.clear();
  disconnects.clear();
  operations.length = 0;
  sockets.length = 0;
  servers.length = 0;
  cleanups.length = 0;
  io.endpoints.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(createConnection).mockClear();
  ensure.mockClear();
  cleanupInProgress = undefined;
});
function deferred() {
  let finish!: () => void;
  const promise = own(
    new Promise<void>((done) => {
      finish = done;
    }),
  );
  const resolve = () => {
    releases.delete(resolve);
    finish();
  };
  releases.add(resolve);
  return { promise, resolve };
}
function reply(peer: Socket, rpc: Rpc, result: unknown): void {
  const submission = submissions.get(rpc);
  if (submission !== undefined) {
    if (
      typeof result !== "object" ||
      result === null ||
      !("reply" in result) ||
      typeof result.reply !== "string"
    )
      throw new Error("Original modern send requires its typed completed reply");
    result = sessionSendV6ResponseSchema.parse({
      status: "completed",
      reply: result.reply,
      receipt: submission.receipt,
      ...("pressure" in result ? { pressure: result.pressure } : {}),
    });
    if (!submission.notified) {
      submission.notified = true;
      peer.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/taskAccepted",
          params: submission.receipt,
        }) + "\n",
      );
    }
  }
  if (rpc.method === "model/list") result = modelListFixture(result, rpc.params);
  peer.write(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }) + "\n");
}
async function fixture(holdText = "", version: "0.10" | "0.5" = "0.10") {
  const root = await mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "c08s-"));
  const paths = daemonPaths(root);
  await mkdir(paths.directory, { recursive: true });
  io.endpoints.add(paths.endpoint);
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.toml"));
  const requests: { peer: Socket; rpc: Rpc }[] = [];
  const decoded: Submission[] = [],
    uploads = new Map<string, Upload>(),
    active = new Map<Socket, Upload>();
  const server = createServer((peer) => {
    observeClose(peer);
    sockets.push(peer);
    peer.on("close", () => {
      if (!peer.closed) return;
      const upload = active.get(peer);
      if (upload !== undefined) {
        upload.closed = true;
        active.delete(peer);
      }
    });
    const decoder = new JsonLineDecoder();
    peer.on("data", (bytes: Buffer) => {
      for (const frame of decoder.push(bytes)) {
        const rpc = JSON.parse(frame) as Rpc;
        requests.push({ peer, rpc });
        if (rpc.method === "daemon/initialize" && rpc.params.protocolVersion !== version) {
          peer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32001, message: "fixture version rejected" },
            }) + "\n",
          );
          continue;
        }
        if (rpc.method === "session/inputViewObserve") {
          peer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32601, message: "Input view observation is unsupported" },
            }) + "\n",
          );
          continue;
        }
        if (rpc.method === "session/input/open") {
          const source = sessionInputOpenParamsSchema.parse(rpc.params);
          if (version !== "0.10" || active.has(peer))
            throw new Error("Original peer cannot open this upload");
          const upload: Upload = {
            peer,
            transferId: randomUUID(),
            source,
            parts: [],
            offset: 0,
            closed: false,
            consumed: false,
          };
          uploads.set(upload.transferId, upload);
          active.set(peer, upload);
          reply(peer, rpc, { transferId: upload.transferId, offset: 0 });
          continue;
        }
        if (rpc.method === "session/input/append") {
          const part = sessionInputAppendParamsSchema.parse(rpc.params),
            upload = uploads.get(part.transferId);
          if (
            upload === undefined ||
            upload.peer !== peer ||
            upload.closed ||
            upload.consumed ||
            upload.offset !== part.offset
          )
            throw new Error("Original upload identity or offset changed");
          const bytes = Buffer.from(part.dataB64, "base64");
          if (
            bytes.length === 0 ||
            bytes.length > 32768 ||
            bytes.toString("base64") !== part.dataB64 ||
            upload.parts.length >= 1024 ||
            upload.offset + bytes.length > upload.source.bytes
          )
            throw new Error("Original image chunk is not bounded canonical data");
          upload.parts.push(bytes);
          upload.offset += bytes.length;
          if (upload.offset === upload.source.bytes) {
            const body = Buffer.concat(upload.parts);
            if (createHash("sha256").update(body).digest("hex") !== upload.source.sha256)
              throw new Error("Original complete upload SHA changed");
            const input = sessionSendV6ParamsSchema.parse(
              JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
            );
            if (
              input.sessionId !== upload.source.sessionId ||
              input.submissionId !== upload.source.submissionId
            )
              throw new Error("Original upload owner changed");
            upload.input = input;
          }
          reply(peer, rpc, { transferId: upload.transferId, offset: upload.offset });
          continue;
        }
        if (rpc.method === "session/input/close") {
          const { transferId } = sessionInputCloseParamsSchema.parse(rpc.params),
            upload = uploads.get(transferId);
          if (upload === undefined || upload.peer !== peer || upload.closed || upload.consumed)
            throw new Error("Original upload close owner changed");
          upload.closed = true;
          active.delete(peer);
          reply(peer, rpc, { ok: true });
          continue;
        }
        if (rpc.method === "session/send" && version === "0.10") {
          let input: SessionSendV6Params;
          if (Object.hasOwn(rpc.params, "transferId")) {
            const final = sessionSendTransferParamsSchema.parse(rpc.params),
              upload = uploads.get(final.transferId);
            if (
              upload === undefined ||
              upload.peer !== peer ||
              upload.closed ||
              upload.consumed ||
              upload.input === undefined ||
              upload.offset !== upload.source.bytes ||
              final.sessionId !== upload.source.sessionId ||
              final.submissionId !== upload.source.submissionId
            )
              throw new Error("Original final image transfer is not complete and owned");
            input = upload.input;
            upload.consumed = true;
            active.delete(peer);
          } else input = sessionSendV6ParamsSchema.parse(rpc.params);
          if (decoded.some((entry) => entry.input.submissionId === input.submissionId))
            throw new Error("Original attempted UUID replayed");
          const taskId = "task-" + input.submissionId;
          const receipt: SessionTaskAcceptedNotification = {
            version: 1,
            status: "accepted",
            sessionId: input.sessionId,
            submissionId: input.submissionId,
            taskId,
            rootTaskId: taskId,
            createdAt: 1,
          };
          const submission = { peer, rpc, input, receipt, notified: false };
          submissions.set(rpc, submission);
          decoded.push(submission);
        }
        const text = submissions.get(rpc)?.input.text ?? rpc.params.text;
        if (rpc.method === "session/send" && text === holdText) continue;
        const result: unknown =
          rpc.method === "daemon/initialize"
            ? version === "0.10"
              ? initializeV10ResponseSchema.parse({
                  protocolVersion: "0.10",
                  serverVersion: "fixture",
                  instanceId: root,
                  capabilities: [
                    "bus/subscribe",
                    "model/list",
                    "session/start",
                    "session/send",
                    "session/event",
                    "swarm/snapshot",
                    "swarm/subscribe",
                    "session/send-submission",
                    "session/taskAccepted",
                    "session/input/open",
                    "session/input/append",
                    "session/input/close",
                  ],
                })
              : {
                  protocolVersion: "0.5",
                  serverVersion: "0.0.1",
                  instanceId: root,
                  capabilities: ["bus/subscribe"],
                }
            : rpc.method === "approval/subscribe"
              ? { subscribed: true }
              : rpc.method === "bus/subscribe"
                ? { lastSeq: 0 }
                : rpc.method === "model/list"
                  ? { models: [{ alias: "fixture", isDefault: true }] }
                  : rpc.method === "session/start"
                    ? { sessionId: root }
                    : rpc.method === "session/send"
                      ? {
                          reply: `reply ${String(text)}`,
                          pressure: { ratio: 0.9, source: "usage" },
                        }
                      : rpc.method === "swarm/snapshot"
                        ? { seq: 0, ants: [], tasks: [], pheromones: [] }
                        : { subscribed: true, fromSeq: rpc.params.fromSeq ?? 0, replay: [] };
        reply(peer, rpc, result);
      }
    });
  });
  servers.push(server);
  server.listen(paths.endpoint);
  await once(server, "listening");
  return { endpoint: paths.endpoint, root, requests, decoded, uploads };
}
function send(f: Awaited<ReturnType<typeof fixture>>, text: string) {
  const found = f.requests.find(
    ({ rpc }) =>
      rpc.method === "session/send" &&
      (submissions.get(rpc)?.input.text ?? rpc.params.text) === text,
  );
  if (!found) throw new Error("fixture send missing");
  return found;
}
function event(peer: Socket, sessionId: string, type: string, turnId = "turn") {
  peer.write(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/event",
      params: {
        sessionId,
        turnId,
        seq: 1,
        type,
        at: 1,
        ...(type === "turn/completed" ? { reply: "event reply" } : {}),
      },
    }) + "\n",
  );
}
function mount(endpoint: string, currentId: string) {
  let hook!: DaemonHook;
  const events: TuiDaemonEvent[] = [];
  function Probe({ address }: { address: string }) {
    const [notice, setNotice] = useState("none");
    hook = useDaemon((item) => {
      events.push(item);
      if (item.kind === "system" && item.text.includes("保留")) setNotice(item.text);
    }, address);
    return createElement(
      Text,
      {},
      `connection ${hook.state.status}\nsession ${hook.state.sessionId === currentId ? "current" : "other"}\nbusy ${String(hook.state.busy)}\nnotice ${notice}`,
    );
  }
  const input = fakeStdin(),
    output = new StandardTarget(120, 24),
    errors = new StandardTarget(120, 24);
  for (const stream of [input, output, errors]) observeClose(stream);
  const app = render(createElement(Probe, { address: endpoint }), {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const exited = own(app.waitUntilExit());
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= own(
      (async () => {
        app.unmount();
        await exited;
        input.destroy();
        output.destroy();
        errors.destroy();
        await Promise.all([input, output, errors].map((stream) => closes.get(stream)?.original));
      })(),
    ));
  cleanups.push(close);
  return {
    get: (): DaemonHook => {
      const current = hook;
      return { ...current, submit: (...args) => own(current.submit(...args)) };
    },
    events,
    output,
    errors,
    close,
    replace: (address: string) => app.rerender(createElement(Probe, { address })),
  };
}
function holdOld(fail: boolean, modern = false) {
  const resultReady = deferred(),
    release = deferred();
  if (modern) {
    vi.spyOn(TuiDaemonClient.prototype, "sessionSendSubmission").mockImplementation(function (
      this: TuiDaemonClient,
      ...args
    ) {
      return own(
        (async () => {
          const result = await own(actualSubmission.apply(this, args));
          if (args[0].text === "old") {
            resultReady.resolve();
            await release.promise;
            if (fail) throw new Error("old failure");
          }
          return result;
        })(),
      );
    });
    return { resultReady, release };
  }
  vi.spyOn(TuiDaemonClient.prototype, "sessionSend").mockImplementation(async function (
    this: TuiDaemonClient,
    sessionId,
    text,
    ...rest
  ) {
    const result = await own(actualSend.call(this, sessionId, text, ...rest));
    if (text === "old") {
      resultReady.resolve();
      await release.promise;
      if (fail) throw new Error("old failure");
    }
    return result;
  });
  return { resultReady, release };
}

it("keeps FIFO, snapshots queued images and waits for RPC after completion", async () => {
  const f = await fixture("one");
  const p = mount(f.endpoint, f.root);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const first = p.get().submit("one");
  await vi.waitFor(() => expect(send(f, "one")).toBeDefined());
  event(send(f, "one").peer, f.root, "turn/completed");
  await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
  const originalImage: InputImage = { mime: "image/png", dataB64: "YQ==" };
  const images: InputImage[] = [originalImage];
  await p.get().submit("two", images);
  await p.get().submit("three");
  originalImage.dataB64 = "Yg==";
  images.push({ mime: "image/jpeg", dataB64: "Yw==" });
  expect(f.requests.filter(({ rpc }) => rpc.method === "session/send")).toHaveLength(1);
  const held = send(f, "one");
  reply(held.peer, held.rpc, { reply: "one" });
  await first;
  await vi.waitFor(() => expect(send(f, "three")).toBeDefined());
  expect(f.decoded.map(({ input }) => input.text)).toEqual(["one", "two", "three"]);
  expect(f.decoded.map(({ input }) => input)).toEqual([
    { sessionId: f.root, submissionId: expect.any(String), intent: "message", text: "one" },
    {
      sessionId: f.root,
      submissionId: expect.any(String),
      intent: "message",
      text: "two",
      images: [{ mime: "image/png", dataB64: "YQ==" }],
    },
    { sessionId: f.root, submissionId: expect.any(String), intent: "message", text: "three" },
  ]);
  const second = send(f, "two"),
    input = submissions.get(second.rpc)?.input;
  expect(second.rpc.params).toEqual({
    sessionId: f.root,
    submissionId: input?.submissionId,
    transferId: expect.any(String),
  });
  expect(f.uploads.get(String(second.rpc.params.transferId))?.consumed).toBe(true);
  expect(new Set(f.decoded.map(({ input }) => input.submissionId)).size).toBe(3);
  for (const submission of f.decoded) {
    expect(submission.notified).toBe(true);
    expect(submission.receipt).toMatchObject({
      sessionId: f.root,
      submissionId: submission.input.submissionId,
      taskId: "task-" + submission.input.submissionId,
      rootTaskId: "task-" + submission.input.submissionId,
    });
  }
  expect(
    p.events.filter((item) => item.kind === "assistant-final" && item.text === "event reply"),
  ).toHaveLength(1);
  expect(ensure).not.toHaveBeenCalled();
});

it("keeps the current working phase when a plan notification arrives", async () => {
  const f = await fixture("plan-hold"),
    p = mount(f.endpoint, f.root);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const start = f.requests.find(({ rpc }) => rpc.method === "session/start");
  if (!start) throw new Error("Original session peer missing");
  const notify = (turnId: string, seq: number, type: string, extra: object = {}) =>
    start.peer.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/event",
        params: { sessionId: f.root, turnId, seq, type, at: 1, ...extra },
      }) + "\n",
    );
  notify("idle-plan", 1, "plan/updated", { plan: [{ step: "idle step", status: "pending" }] });
  await vi.waitFor(() =>
    expect(
      p.events.some((item) => item.kind === "plan-update" && item.text.includes("idle step")),
    ).toBe(true),
  );
  expect(p.get().state.busy).toBe(false);
  const pending = p.get().submit("plan-hold");
  await vi.waitFor(() => expect(send(f, "plan-hold")).toBeDefined());
  const held = send(f, "plan-hold");
  let replied = false;
  try {
    notify("live-plan", 1, "turn/started");
    await vi.waitFor(() => expect(p.get().state.phase).toBe("蚁群工作中"));
    expect(p.get().state.busy).toBe(true);
    const phase = p.get().state.phase;
    notify("live-plan", 2, "plan/updated", { plan: [{ step: "live step", status: "pending" }] });
    await vi.waitFor(() =>
      expect(
        p.events.some((item) => item.kind === "plan-update" && item.text.includes("live step")),
      ).toBe(true),
    );
    expect(p.get().state.busy).toBe(true);
    expect(p.get().state.phase).toBe(phase);
    expect(
      renderToString(
        createElement(
          Text,
          {},
          `运行：${String(p.get().state.busy)}\n阶段：${p.get().state.phase}`,
        ),
        { columns: 80 },
      ),
    ).toMatchInlineSnapshot(`
      "运行：true
      阶段：蚁群工作中"
    `);
    notify("live-plan", 3, "turn/completed", { reply: "done" });
    await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
    reply(held.peer, held.rpc, { reply: "done" });
    replied = true;
    await pending;
  } finally {
    if (!replied) {
      reply(held.peer, held.rpc, { reply: "done" });
      await pending;
    }
  }
});

it.each([false, true])(
  "isolates late old send (failure=%s) from a working new owner",
  async (fail) => {
    const old = await fixture(),
      current = await fixture("new-first");
    const p = mount(old.endpoint, current.root);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(old.root));
    const held = holdOld(fail, true);
    const pending = p.get().submit("old");
    await held.resultReady.promise;
    await p.get().submit("old-unsent", [{ mime: "image/png", dataB64: "YQ==" }]);
    expect(
      p.events.some((item) => item.kind === "system" && item.text.includes("已排队（第 1 条")),
    ).toBe(true);
    expect(old.decoded.map(({ input }) => input.text)).toEqual(["old"]);
    expect(old.requests.filter(({ rpc }) => rpc.method === "session/input/open")).toHaveLength(0);
    p.replace(current.endpoint);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(current.root));
    expect(p.get().state.busy).toBe(false);
    const fresh = p.get().submit("new-first");
    await vi.waitFor(() => expect(send(current, "new-first")).toBeDefined());
    await p.get().submit("new-second");
    expect(p.get().state.busy).toBe(true);
    held.release.resolve();
    await pending;
    expect(p.get().state.busy).toBe(true);
    expect(p.get().state.contextRatio).toBeUndefined();
    expect(current.requests.filter(({ rpc }) => rpc.method === "session/send")).toHaveLength(1);
    expect(p.events.some((item) => "text" in item && /reply old|old failure/.test(item.text))).toBe(
      false,
    );
    expect(p.events.some((item) => item.kind === "system" && item.text.includes("保留 1 条"))).toBe(
      true,
    );
    const started = send(current, "new-first");
    reply(started.peer, started.rpc, { reply: "new-first" });
    await fresh;
    await vi.waitFor(() => expect(send(current, "new-second")).toBeDefined());
    expect(current.decoded.map(({ input }) => input.text)).toEqual(["new-first", "new-second"]);
    expect(old.decoded.map(({ input }) => input)).toEqual([
      { sessionId: old.root, submissionId: expect.any(String), intent: "message", text: "old" },
    ]);
    expect(current.decoded.map(({ input }) => input)).toEqual([
      {
        sessionId: current.root,
        submissionId: expect.any(String),
        intent: "message",
        text: "new-first",
      },
      {
        sessionId: current.root,
        submissionId: expect.any(String),
        intent: "message",
        text: "new-second",
      },
    ]);
    expect(old.requests.filter(({ rpc }) => rpc.method === "session/input/open")).toHaveLength(0);
    expect(current.requests.filter(({ rpc }) => rpc.method === "session/input/open")).toHaveLength(
      0,
    );
    await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
    await p.close();
    if (!fail)
      expect(p.output.bytes).toMatchInlineSnapshot(`
      "connection connected
      session current
      busy false
      notice 请求收尾未确认：连接变化，已尝试的输入结果未确认。已显示回答保留，后续发送已暂停；已保留 1 条未发送消息。输入
      /resume 查看当前现场；原请求和历史收束确认前保持暂停（不会重发已尝试的输入）。
      "
    `);
    expect(p.errors.bytes).toBe("");
    expect(ensure).not.toHaveBeenCalled();
  },
);

it("invalidates the old request on same-client reconnect and keeps unsent input paused", async () => {
  const f = await fixture("", "0.5"),
    p = mount(f.endpoint, f.root);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const held = holdOld(false);
  const pending = p.get().submit("old");
  await held.resultReady.promise;
  await p.get().submit("unsent");
  send(f, "old").peer.destroy();
  await vi.waitFor(() =>
    expect(
      f.requests.filter(
        ({ rpc }) => rpc.method === "daemon/initialize" && rpc.params.protocolVersion === "0.5",
      ),
    ).toHaveLength(2),
  );
  await vi.waitFor(() => expect(p.get().state.status).toBe("connected"));
  expect(clients.size).toBe(1);
  expect(p.get().state.busy).toBe(false);
  await p.get().submit("reconnect-input");
  const peer = f.requests.at(-1)?.peer;
  if (!peer) throw new Error("reconnected fixture missing");
  event(peer, f.root, "turn/started", "after-reconnect");
  await vi.waitFor(() => expect(p.get().state.busy).toBe(true));
  held.release.resolve();
  await pending;
  expect(p.get().state.busy).toBe(true);
  expect(p.get().state.contextRatio).toBeUndefined();
  expect(f.requests.filter(({ rpc }) => rpc.method === "session/send")).toHaveLength(1);
  expect(p.events.some((item) => "text" in item && item.text === "reply old")).toBe(false);
  expect(p.events.some((item) => item.kind === "system" && item.text.includes("保留"))).toBe(true);
  expect(ensure).not.toHaveBeenCalled();
});
