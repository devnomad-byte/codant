import { once } from "node:events";
import { modelListFixture } from "./model-list-fixture.js";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { createConnection, createServer, Socket, type Server } from "node:net";
import type * as Net from "node:net";
import type * as Crypto from "node:crypto";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createElement } from "react";
import { render, Text } from "ink";
import { daemonPaths } from "@codant/api/client";
import { JsonLineDecoder } from "@codant/api/framing";
import { modelCapacityResponseSchema } from "@codant/api/model-capacity-protocol";
import {
  SESSION_OUTPUT_CHUNK_BYTES,
  SESSION_OUTPUT_NOTICE,
  SESSION_OUTPUT_UNAVAILABLE,
  SESSION_OUTPUT_UNAVAILABLE_CODE,
} from "@codant/api/session-output-protocol";
import {
  initializeV10ResponseSchema,
  sessionSendV6ParamsSchema,
  sessionSendV6ResponseSchema,
} from "@codant/api/protocol";
import type { SessionSendV6Params, SessionTaskAcceptedNotification } from "@codant/api/protocol";
import {
  sessionInputOpenParamsSchema,
  sessionInputAppendParamsSchema,
  sessionInputCloseParamsSchema,
  sessionSendTransferParamsSchema,
} from "@codant/api/session-input-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TuiDaemonClient, type SessionState } from "../../src/tui/connection.js";
import * as Bootstrap from "../../src/tui/daemon-bootstrap.js";
import { useDaemon } from "../../src/tui/useDaemon.js";
import { capacityProbeText } from "../../src/capacity-display.js";
import { useDaemonMessages } from "../../src/tui/daemon-messages.js";
import { useDaemonSessions } from "../../src/tui/daemon-sessions.js";
import type { DaemonHook, TuiDaemonEvent } from "../../src/tui/daemon-types.js";
import { fakeStdin, StandardTarget } from "./streams.js";

const io = vi.hoisted(() => ({
  endpoints: new Set<string>(),
  failures: [] as unknown[],
  nonce: 0,
  uuid: () => `00000000-0000-4000-8000-${(++io.nonce).toString(16).padStart(12, "0")}`,
  deny: (): never => {
    const error = new Error("Unexpected external IO in daemon sessions fixture");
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
interface Request {
  peer: Socket;
  rpc: { id: string; method: string; params: Record<string, unknown> };
}
interface Submission {
  request: Request;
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
  rejected: boolean;
  closed: boolean;
  consumed: boolean;
}
const submitted = new Map<Request, Submission>();
const appended = new Map<Request, Upload>();
const swarmPeers = new Map<Socket, { swarmSeq: number }>();
const clients = new Set<TuiDaemonClient>(),
  sockets: Socket[] = [],
  servers: Server[] = [];
const cleanups: (() => Promise<void>)[] = [];
const releases = new Set<() => void>();
const operations: { original: Promise<unknown>; outcome?: PromiseSettledResult<unknown> }[] = [];
type StreamOwner = Socket | NodeJS.ReadStream | StandardTarget;
const closes = new Map<StreamOwner, { closed: boolean; original: Promise<void> }>();
const disconnects = new Set<TuiDaemonClient>();
const serverCloses = new Map<Server, Promise<void>>();
let retained: AggregateError | undefined;
let cleanupInProgress: Error | undefined;
const actualConnect = TuiDaemonClient.prototype.connect;
const actualCall = TuiDaemonClient.prototype.call;
const actualDisconnect = TuiDaemonClient.prototype.disconnect;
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
function gate(): { held: Promise<void>; release: () => void } {
  let settle!: () => void;
  const held = own(
    new Promise<void>((done) => {
      settle = done;
    }),
  );
  const release = () => {
    releases.delete(release);
    settle();
  };
  releases.add(release);
  return { held, release };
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
    retained ??= new AggregateError([cleanupInProgress], "Original cleanup ownership is unknown");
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
  cleanupInProgress = new Error("Original daemon sessions cleanup is still in progress");
  const failures: unknown[] = [];
  const stopping = cleanups.map((cleanup) => own(cleanup()));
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
      closing = new Promise<void>((done, fail) => {
        try {
          server.close((error) => (error ? fail(error) : done()));
        } catch (error) {
          fail(error);
        }
      });
      serverCloses.set(server, closing);
    }
    try {
      await closing;
      if (server.listening) throw new Error("Original server still listening");
    } catch (error) {
      failures.push(error);
    }
  }
  if ([...closes].some(([stream, state]) => !state.closed || !stream.closed || !stream.destroyed))
    failures.push(new Error("Original stream close is not confirmed"));
  if (operations.some((operation) => operation.outcome === undefined) || releases.size !== 0)
    failures.push(new Error("Original operation or gate is not settled"));
  failures.push(...io.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Daemon sessions fixture retains original owners");
    throw retained;
  }
  if (retained !== undefined) throw retained;
  clients.clear();
  closes.clear();
  disconnects.clear();
  serverCloses.clear();
  submitted.clear();
  appended.clear();
  swarmPeers.clear();
  sockets.length = 0;
  servers.length = 0;
  cleanups.length = 0;
  operations.length = 0;
  io.endpoints.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(createConnection).mockClear();
  ensure.mockClear();
  cleanupInProgress = undefined;
});
function respond(request: Request, result: unknown, error = false, code = -32000): void {
  const upload = appended.get(request);
  if (error && upload !== undefined) upload.rejected = true;
  const submission = submitted.get(request);
  if (!error && submission !== undefined) {
    if (
      typeof result !== "object" ||
      result === null ||
      !("reply" in result) ||
      typeof result.reply !== "string"
    )
      throw new Error("Modern submission requires its actual typed terminal reply");
    result = sessionSendV6ResponseSchema.parse({
      status: "completed",
      reply: result.reply,
      receipt: submission.receipt,
    });
    if (!submission.notified) {
      submission.notified = true;
      notify(request.peer, "session/taskAccepted", submission.receipt);
    }
  }
  if (request.rpc.method === "model/list" && !error)
    result = modelListFixture(result, request.rpc.params);
  request.peer.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: request.rpc.id,
      ...(error ? { error: { code, message: result } } : { result }),
    }) + "\n",
  );
}
async function fixture() {
  const root = await mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "c08c-")),
    paths = daemonPaths(root);
  await mkdir(paths.directory, { recursive: true });
  io.endpoints.add(paths.endpoint);
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.toml"));
  const requests: Request[] = [];
  const wire: Request[] = [];
  const uploads = new Map<string, Upload>();
  const activeUploads = new Map<Socket, Upload>();
  const decoded: Submission[] = [];
  const modes = new Map<string, string>();
  let starts = 0;
  const f = {
    requests,
    wire,
    uploads,
    decoded,
    root,
    endpoint: paths.endpoint,
    version: "0.4" as "0.1" | "0.2" | "0.4" | "0.10" | "0.14",
    attachment: false,
    instanceId: root,
    holdExit: false,
    holdCompact: false,
    holdApproval: false,
    holdSend: false,
    holdAppend: false,
    holdClose: false,
    holdAttach: false,
    holdFirstStart: false,
    holdResumeSelection: false,
    holdWorkspaceMatch: false,
    holdOutputReads: false,
    holdCapacity: false,
    swarmSeq: 0,
    holdControls: false,
    holdInventory: false,
    contextCount: undefined as number | undefined,
    list: (method: string) => requests.filter(({ rpc }) => rpc.method === method),
    input: (request: Request) => {
      const submission = submitted.get(request);
      if (submission === undefined) throw new Error("Original modern submission is not decoded");
      return submission.input;
    },
  };
  const server = createServer((peer) => {
    observeClose(peer);
    swarmPeers.set(peer, f);
    peer.on("close", () => {
      if (!peer.closed) return;
      const upload = activeUploads.get(peer);
      if (upload !== undefined) {
        upload.closed = true;
        activeUploads.delete(peer);
      }
    });
    sockets.push(peer);
    const decoder = new JsonLineDecoder();
    peer.on("data", (bytes: Buffer) => {
      for (const frame of decoder.push(bytes)) {
        const rpc = JSON.parse(frame) as Request["rpc"],
          request = { peer, rpc };
        wire.push(request);
        if (rpc.method === "daemon/initialize" && rpc.params.protocolVersion !== f.version) {
          peer.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32001, message: "fixture version rejected" },
            }) + "\n",
          );
          continue; // Controller fixture tracks accepted initialization; handshake suite tracks all attempts.
        }
        requests.push(request);
        if (rpc.method === "session/input/open") {
          const source = sessionInputOpenParamsSchema.parse(rpc.params);
          if (activeUploads.has(peer)) throw new Error("Original peer already has an upload");
          const upload: Upload = {
            peer,
            transferId: randomUUID(),
            source,
            parts: [],
            offset: 0,
            rejected: false,
            closed: false,
            consumed: false,
          };
          uploads.set(upload.transferId, upload);
          activeUploads.set(peer, upload);
          respond(request, { transferId: upload.transferId, offset: 0 });
          continue;
        }
        if (rpc.method === "session/input/append") {
          const part = sessionInputAppendParamsSchema.parse(rpc.params);
          const upload = uploads.get(part.transferId);
          if (
            upload === undefined ||
            upload.peer !== peer ||
            upload.closed ||
            upload.consumed ||
            upload.rejected ||
            part.offset !== upload.offset
          )
            throw new Error("Original upload identity or offset changed");
          const bytes = Buffer.from(part.dataB64, "base64");
          if (
            bytes.toString("base64") !== part.dataB64 ||
            bytes.length > 32768 ||
            upload.parts.length >= 1024 ||
            upload.offset + bytes.length > upload.source.bytes
          )
            throw new Error("Original upload chunk is not bounded canonical data");
          upload.parts.push(bytes);
          upload.offset += bytes.length;
          if (upload.offset === upload.source.bytes) {
            const body = Buffer.concat(upload.parts);
            if (createHash("sha256").update(body).digest("hex") !== upload.source.sha256)
              throw new Error("Original upload digest changed");
            const input = sessionSendV6ParamsSchema.parse(
              JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
            );
            if (
              input.sessionId !== upload.source.sessionId ||
              input.submissionId !== upload.source.submissionId
            )
              throw new Error("Original upload ownership changed");
            upload.input = input;
          }
          appended.set(request, upload);
          if (!f.holdAppend)
            respond(request, { transferId: upload.transferId, offset: upload.offset });
          continue;
        }
        if (rpc.method === "session/input/close") {
          const { transferId } = sessionInputCloseParamsSchema.parse(rpc.params);
          const upload = uploads.get(transferId);
          if (upload === undefined || upload.peer !== peer || upload.closed || upload.consumed)
            throw new Error("Original upload close does not own this peer");
          upload.closed = true;
          activeUploads.delete(peer);
          if (!f.holdClose) respond(request, { ok: true });
          continue;
        }
        if (rpc.method === "session/send" && f.version === "0.10") {
          let input: SessionSendV6Params;
          if (Object.hasOwn(rpc.params, "transferId")) {
            const final = sessionSendTransferParamsSchema.parse(rpc.params);
            const upload = uploads.get(final.transferId);
            if (
              upload === undefined ||
              upload.peer !== peer ||
              upload.closed ||
              upload.rejected ||
              upload.consumed ||
              upload.input === undefined ||
              upload.offset !== upload.source.bytes ||
              upload.source.sessionId !== rpc.params.sessionId ||
              upload.source.submissionId !== rpc.params.submissionId
            )
              throw new Error("Original final transfer is not complete or owned");
            expect(Object.keys(rpc.params).sort()).toEqual([
              "sessionId",
              "submissionId",
              "transferId",
            ]);
            input = upload.input;
            upload.consumed = true;
            activeUploads.delete(peer);
          } else input = sessionSendV6ParamsSchema.parse(rpc.params);
          if (decoded.some((entry) => entry.input.submissionId === input.submissionId))
            throw new Error("Attempted submission was replayed");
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
          const submission = { request, input, receipt, notified: false };
          submitted.set(request, submission);
          decoded.push(submission);
        }
        if (rpc.method === "session/attach") {
          if (f.version !== "0.10" || f.holdAttach) continue;
          const sessionId = String(rpc.params.sessionId);
          respond(request, { sessionId, status: "idle", mode: modes.get(sessionId) ?? "confirm" });
          continue;
        }
        if (rpc.method === "session/inputViewObserve" || rpc.method === "session/workspaceMatch") {
          if (rpc.method !== "session/workspaceMatch" || !f.holdWorkspaceMatch)
            respond(request, "Method not found", true, -32601);
          continue;
        }
        if (rpc.method === "session/outputEnable") {
          if (f.holdOutputReads) respond(request, { version: 1 });
          else respond(request, "Method not found", true, -32601);
          continue;
        }
        if (rpc.method === "session/outputRead" && f.holdOutputReads) continue;
        if (rpc.method === "session/resumeSelection") {
          if (!f.holdResumeSelection) respond(request, "Method not found", true, -32601);
          continue;
        }
        if (rpc.method === "session/resume" || (rpc.method === "session/exit" && f.holdExit))
          continue;
        if (rpc.method === "session/start" && (++starts > 1 || f.holdFirstStart)) continue;
        if (
          (rpc.method === "session/compact" && f.holdCompact) ||
          (rpc.method === "approval/respond" && f.holdApproval) ||
          (rpc.method === "session/send" && f.holdSend) ||
          (rpc.method === "model/capacity" && f.holdCapacity) ||
          ((rpc.method === "mode/set" || rpc.method === "session/refresh") && f.holdControls) ||
          (f.holdInventory && ["mcp/status", "skills/list"].includes(rpc.method))
        )
          continue;
        if (rpc.method === "mode/set")
          modes.set(String(rpc.params.sessionId), String(rpc.params.mode));
        if (rpc.method === "session/context" && f.contextCount !== undefined) {
          respond(request, {
            systemEstimate: 1,
            historyTokens: 1,
            toolResults: 0,
            clearedResults: 0,
            usedTokens: 2,
            contextWindow: 128000,
            ratio: 2 / 128000,
            source: "estimate",
            compactCount: f.contextCount,
          });
          continue;
        }
        respond(
          request,
          rpc.method === "daemon/initialize"
            ? f.version === "0.14"
              ? {
                  protocolVersion: "0.14",
                  serverVersion: "fixture",
                  instanceId: f.instanceId,
                  permissionCeiling: { version: 1 },
                  searchStatusEvents: 1,
                  capabilities: [
                    "bus/subscribe",
                    "model/list",
                    "session/start",
                    "session/resume",
                    "session/resume-cwd",
                    "session/attach",
                    "session/state",
                    "session/exit",
                    "model/capacity",
                    "model/capacityProbe",
                    "model/capacityProbeStatus",
                    "model/capacityChanged",
                    "model/setup",
                    "session/modelQuery",
                    "session/modelSelect",
                    "session/modelTarget",
                    "session/modelChanged",
                  ],
                }
              : f.version === "0.10"
                ? initializeV10ResponseSchema.parse({
                    protocolVersion: "0.10",
                    serverVersion: "fixture",
                    instanceId: f.instanceId,
                    capabilities: [
                      "bus/subscribe",
                      "model/list",
                      "session/start",
                      "session/send",
                      "session/event",
                      "session/resume",
                      "session/resume-cwd",
                      "session/attach",
                      "session/state",
                      "session/compact",
                      "session/context",
                      "session/refresh",
                      "session/exit",
                      "approval/respond",
                      "mode/set",
                      "mcp/status",
                      "skills/list",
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
                    protocolVersion: f.version,
                    serverVersion: "0.0.1",
                    instanceId: f.instanceId,
                    capabilities:
                      f.version === "0.4"
                        ? [
                            "bus/subscribe",
                            "session/resume",
                            "session/resume-cwd",
                            ...(f.attachment ? ["session/attach", "session/state"] : []),
                          ]
                        : f.version === "0.2"
                          ? ["bus/subscribe", "session/attach", "session/state"]
                          : ["bus/subscribe"],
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
                          reply: `reply ${String(submitted.get(request)?.input.text ?? rpc.params.text)}`,
                        }
                      : rpc.method === "swarm/snapshot"
                        ? { seq: f.swarmSeq, ants: [], tasks: [], pheromones: [] }
                        : rpc.method === "swarm/subscribe"
                          ? { subscribed: true, fromSeq: rpc.params.fromSeq ?? 0, replay: [] }
                          : rpc.method === "mcp/status"
                            ? { servers: [] }
                            : rpc.method === "skills/list"
                              ? { skills: [] }
                              : { ok: true },
        );
      }
    });
  });
  servers.push(server);
  server.listen(f.endpoint);
  await once(server, "listening");
  return f;
}
async function request(f: Awaited<ReturnType<typeof fixture>>, method: string, index = 0) {
  await vi.waitFor(() => expect(f.list(method)[index], `${method} [${index}]`).toBeDefined());
  const value = f.list(method)[index];
  if (!value) throw new Error("fixture request missing");
  return value;
}
function connectedClient(): TuiDaemonClient {
  const client = [...clients].find((candidate) => candidate.connected);
  if (!client) throw new Error("connected fixture client missing");
  return client;
}
function renderTracked(element: Parameters<typeof render>[0]) {
  const input = fakeStdin(),
    output = new StandardTarget(160, 30),
    errors = new StandardTarget(160, 30);
  for (const stream of [input, output, errors]) observeClose(stream);
  const app = render(element, {
    stdin: input,
    stdout: output as unknown as NodeJS.WriteStream,
    stderr: errors as unknown as NodeJS.WriteStream,
    interactive: false,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  const exited = own(app.waitUntilExit());
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= own(
      (async () => {
        app.unmount();
        await exited;
        input.destroy();
        output.destroy();
        errors.destroy();
        await Promise.all([input, output, errors].map((stream) => closes.get(stream)?.original));
      })(),
    );
    return closing;
  };
  cleanups.push(close);
  return { app, close, output, errors };
}
function mount(
  endpoint: string,
  showApproval = false,
  continueLast = false,
  initialMode?: string,
  ascii = false,
  maxTranscriptLines?: number,
) {
  let hook!: DaemonHook, messages!: ReturnType<typeof useDaemonMessages>;
  function Probe({ address }: { address: string }) {
    messages = useDaemonMessages(ascii);
    hook = useDaemon(
      messages.onDaemonEvent,
      address,
      initialMode,
      continueLast,
      undefined,
      undefined,
      undefined,
      ascii,
    );
    const transcript = messages.messages.map((item) => item.text).join("\n");
    const visibleTranscript =
      maxTranscriptLines === undefined
        ? transcript
        : transcript.split("\n").slice(-maxTranscriptLines).join("\n");
    return createElement(
      Text,
      {},
      `busy ${String(hook.state.busy)}\n${visibleTranscript}${
        showApproval ? `\napproval ${String(hook.approval?.approvalId)}` : ""
      }`,
    );
  }
  const { app, close, output, errors } = renderTracked(createElement(Probe, { address: endpoint }));
  return {
    get: (): DaemonHook => {
      const current = hook;
      return {
        ...current,
        newSession: () => own(current.newSession()),
        resumeSession: (...args) => own(current.resumeSession(...args)),
        exitSession: () => own(current.exitSession()),
        submit: (...args) => own(current.submit(...args)),
        compactNow: (...args) => own(current.compactNow(...args)),
        contextBreakdown: () => own(current.contextBreakdown()),
        capacityCommand: (text) => own(current.capacityCommand(text)),
        setMode: (...args) => own(current.setMode(...args)),
        refresh: () => own(current.refresh()),
        mcpStatus: () => own(current.mcpStatus()),
        skillsList: (...args) => own(current.skillsList(...args)),
      };
    },
    log: () => messages.messages.map((item) => item.text).join("\n"),
    toolRows: () => messages.messages.filter((item) => item.kind === "tool"),
    add: () => messages.addMessage("ORIGINAL"),
    output,
    errors,
    close,
    replace: (address: string) => app.rerender(createElement(Probe, { address })),
  };
}
const commands = ["new", "resume"] as const;

it.each(["plan", "auto"])(
  "confirms explicit startup mode %s before the first session",
  async (mode) => {
    const f = await fixture();
    f.holdControls = true;
    f.holdFirstStart = true;
    const p = mount(f.endpoint, false, false, mode);

    const preparation = await request(f, "mode/set");
    expect(preparation.rpc.params).toEqual({ mode });
    expect(f.list("session/start")).toHaveLength(0);
    expect(p.get().state.permissionMode).toBe("confirm");
    respond(preparation, { ok: true, mode });

    const first = await request(f, "session/start");
    expect(first.peer).toBe(preparation.peer);
    expect(p.get().state.permissionMode).toBe("confirm");
    respond(first, { sessionId: f.root });
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
    expect(p.get().state.permissionMode).toBe(mode);
    expect(f.list("mode/set")).toHaveLength(1);

    const creating = p.get().newSession();
    const next = await request(f, "session/start", 1);
    respond(next, { sessionId: "next-default" });
    await creating;
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe("next-default"));
    expect(p.get().state.permissionMode).toBe("confirm");
    expect(f.list("mode/set")).toHaveLength(1);
  },
);

it.each(["unavailable", "unconfirmed", "disconnect"])(
  "keeps the first session unstarted when startup mode is %s",
  async (failure) => {
    const f = await fixture();
    f.holdControls = true;
    const p = mount(f.endpoint, false, false, "plan");
    const preparation = await request(f, "mode/set");
    const retired = own(once(preparation.peer, "close"));
    if (failure === "unavailable") respond(preparation, "Method not found", true, -32601);
    else if (failure === "unconfirmed") respond(preparation, { ok: true, mode: "confirm" });
    else preparation.peer.destroy();
    await retired;
    expect(f.list("session/start")).toHaveLength(0);
    expect(p.get().state.sessionId).toBeUndefined();
    if (failure === "unavailable")
      await vi.waitFor(() => expect(p.log()).toContain("请升级 daemon"));
    if (failure === "unconfirmed")
      await vi.waitFor(() => expect(p.log()).toContain("启动模式准备回执未确认"));

    if (failure !== "disconnect") return;
    await request(f, "daemon/initialize", 1);
    await vi.waitFor(() => expect(p.get().state.status).toBe("connected"));
    const retrying = p.get().newSession();
    const retry = await request(f, "mode/set", 1);
    expect(retry.peer).not.toBe(preparation.peer);
    expect(retry.rpc.params).toEqual({ mode: "plan" });
    expect(f.list("session/start")).toHaveLength(0);
    respond(retry, { ok: true, mode: "plan" });
    expect((await request(f, "session/start")).peer).toBe(retry.peer);
    await retrying;
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
    expect(p.get().state.permissionMode).toBe("plan");
  },
);

it("falls back to legacy resume on the same unbound connection only after mode and method-not-found replies", async () => {
  const f = await fixture();
  f.version = "0.10";
  f.holdControls = true;
  f.holdResumeSelection = true;
  f.holdAttach = true;
  const p = mount(f.endpoint, false, true, "plan");

  const mode = await request(f, "mode/set");
  expect(mode.rpc.params).toEqual({ mode: "plan" });
  expect(f.list("session/resumeSelection")).toHaveLength(0);
  expect(f.list("session/resume")).toHaveLength(0);
  expect(f.list("session/start")).toHaveLength(0);
  respond(mode, { ok: true, mode: "plan" });

  const selection = await request(f, "session/resumeSelection");
  expect(selection.peer).toBe(mode.peer);
  expect(selection.rpc.params).toEqual({ cwd: process.cwd() });
  expect(f.list("session/resume")).toHaveLength(0);
  respond(selection, "Method not found", true, -32601);

  const legacy = await request(f, "session/resume");
  expect(legacy.peer).toBe(mode.peer);
  expect(legacy.rpc.params).toEqual({ cwd: process.cwd() });
  respond(legacy, {
    sessionId: "legacy-history-session",
    restored: 1,
    preview: [{ role: "user", text: "LEGACY_HISTORY" }],
  });
  const attach = await request(f, "session/attach");
  expect(attach.peer).toBe(mode.peer);
  expect(attach.rpc.params).toEqual({ sessionId: "legacy-history-session" });
  respond(attach, { sessionId: "legacy-history-session", status: "idle", mode: "plan" });
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe("legacy-history-session"));
  await vi.waitFor(() => expect(p.get().state.permissionMode).toBe("plan"));
  await vi.waitFor(() => expect(p.log()).toContain("LEGACY_HISTORY"));
  await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
  expect(f.list("session/start")).toHaveLength(0);
  expect(f.list("session/exit")).toHaveLength(0);
  expect(f.list("session/resumeSelection")).toHaveLength(1);
  expect(f.list("session/resume")).toHaveLength(1);
  expect(ensure).not.toHaveBeenCalled();
});

it("refuses legacy resume for a bound connection and preserves the original session and input", async () => {
  const f = await fixture();
  f.version = "0.10";
  f.holdResumeSelection = true;
  f.holdAttach = true;
  const p = mount(f.endpoint);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
  await p.get().setMode("plan");
  await vi.waitFor(() => expect(p.get().state.permissionMode).toBe("plan"));
  p.add();

  const changing = p.get().resumeSession("legacy-target");
  const selection = await request(f, "session/resumeSelection");
  expect(selection.peer).toBe((await request(f, "session/start")).peer);
  await p.get().submit("preserve original input", [{ mime: "image/png", dataB64: "YQ==" }]);
  expect(f.list("session/send")).toHaveLength(0);
  respond(selection, "Method not found", true, -32601);
  expect(await changing).toBe(false);
  expect(f.list("session/resume")).toHaveLength(0);
  expect(f.list("session/exit")).toHaveLength(0);
  expect(p.get().state.sessionId).toBe(f.root);
  await vi.waitFor(() => expect(p.log()).toContain("不支持安全选择活动会话"));
  expect(p.log()).toContain("ORIGINAL");

  const reattach = await request(f, "session/attach");
  expect(reattach.rpc.params).toEqual({ sessionId: f.root });
  expect(f.list("session/send")).toHaveLength(0);
  respond(reattach, { sessionId: f.root, status: "idle", mode: "plan" });
  const sent = await request(f, "session/send");
  expect(f.input(sent)).toMatchObject({
    sessionId: f.root,
    text: "preserve original input",
    images: [{ mime: "image/png", dataB64: "YQ==" }],
  });
  await vi.waitFor(() => expect(p.get().state.permissionMode).toBe("plan"));
  await vi.waitFor(() => expect(p.log()).toContain("reply preserve original input"));
  await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
  expect(p.get().state.sessionId).toBe(f.root);
  expect(f.list("session/send")).toHaveLength(1);
  expect(f.list("session/resume")).toHaveLength(0);
  expect(f.list("session/exit")).toHaveLength(0);
  expect(ensure).not.toHaveBeenCalled();
});

it("commits the resumed identity and preview before later events in the same socket batch", async () => {
  const f = await fixture();
  f.version = "0.10";
  f.holdAttach = true;
  f.holdResumeSelection = true;
  const p = mount(f.endpoint);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const changing = p.get().resumeSession("saved-session");
  const resume = await request(f, "session/resumeSelection");
  const turn = (sessionId: string, turnId: string, seq: number, reply: string) => ({
    jsonrpc: "2.0",
    method: "session/event",
    params: { sessionId, turnId, seq, at: 1, type: "turn/completed", reply },
  });
  resume.peer.write(
    [
      turn("saved-session", "before-ack", 1, "UNCONFIRMED_EVENT"),
      {
        jsonrpc: "2.0",
        id: resume.rpc.id,
        result: {
          sessionId: "saved-session",
          restored: 1,
          preview: [{ role: "user", text: "SAVED_PREVIEW" }],
          selection: "live",
        },
      },
      turn("saved-session", "after-ack", 1, "LIVE_AFTER_ACK"),
      turn("foreign-session", "foreign-turn", 1, "FOREIGN_EVENT"),
    ]
      .map((frame) => JSON.stringify(frame) + "\n")
      .join(""),
  );
  barrier(resume.peer, "resume-same-batch");
  await vi.waitFor(() => expect(p.log()).toContain("已登记 resume-same-batch"));
  expect(p.get().state.sessionId).toBe("saved-session");
  expect(p.log()).toContain("SAVED_PREVIEW");
  expect(p.log()).toContain("内存");
  expect(p.log()).toContain("LIVE_AFTER_ACK");
  expect(p.log().indexOf("SAVED_PREVIEW")).toBeLessThan(p.log().indexOf("LIVE_AFTER_ACK"));
  expect(p.log()).not.toContain("UNCONFIRMED_EVENT");
  expect(p.log()).not.toContain("FOREIGN_EVENT");
  const attached = await request(f, "session/attach");
  expect(attached.rpc.params).toEqual({ sessionId: "saved-session" });
  respond(attached, { sessionId: "saved-session", status: "idle", mode: "confirm" });
  expect(await changing).toBe(true);
  await vi.waitFor(() => expect(p.get().state.busy).toBe(false));

  const rejected = p.get().resumeSession("requested-session");
  const wrong = await request(f, "session/resumeSelection", 1);
  wrong.peer.write(
    [
      {
        jsonrpc: "2.0",
        id: wrong.rpc.id,
        result: { sessionId: "wrong-session", restored: 0, preview: [], selection: "live" },
      },
      turn("wrong-session", "wrong-ack", 1, "WRONG_ACK_EVENT"),
    ]
      .map((frame) => JSON.stringify(frame) + "\n")
      .join(""),
  );
  expect(await rejected).toBe(false);
  expect(p.get().state.sessionId).toBe("saved-session");
  await vi.waitFor(() => expect(p.log()).toContain("原恢复连接或会话归属已变化"));
  expect(p.log()).not.toContain("WRONG_ACK_EVENT");
  await p.close();
  const frame = p.output.bytes;
  const acceptance = process.env.CODANT_ACCEPTANCE_FIXTURE;
  if (acceptance !== undefined && acceptance.length > 0) {
    const child = relative(resolve(acceptance), resolve(f.root));
    if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child))
      throw new Error("Original rendered fixture is outside the acceptance directory");
    if (Buffer.byteLength(frame, "utf8") > 64 * 1024)
      throw new Error("Original rendered fixture frame exceeds 64 KiB");
    let visible = stripVTControlCharacters(frame).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "");
    const privatePaths = [f.endpoint, f.root, process.cwd()]
      .flatMap((path) => [path, path.replaceAll("\\", "/")])
      .filter((path) => path.length > 0)
      .sort((left, right) => right.length - left.length);
    for (const path of privatePaths) visible = visible.replaceAll(path, "<fixture-path>");
    await writeFile(join(f.root, "live-resume-ink-frame.txt"), visible, {
      encoding: "utf8",
      flag: "wx",
    });
  }
  expect(frame).toContain("内存");
  expect(frame).toContain("SAVED_PREVIEW");
  expect(frame).toContain("LIVE_AFTER_ACK");
  expect(frame).not.toContain("请求收尾未确认");
  expect(frame.indexOf("SAVED_PREVIEW")).toBeLessThan(frame.indexOf("LIVE_AFTER_ACK"));
  expect(frame).not.toContain("UNCONFIRMED_EVENT");
  expect(frame).not.toContain("FOREIGN_EVENT");
  expect(frame).not.toContain("WRONG_ACK_EVENT");
  expect(p.errors.bytes).toBe("");
  expect(ensure).not.toHaveBeenCalled();
});

it("renders shared capacity in ASCII and preserves the original JSON response", async () => {
  const f = await fixture();
  f.version = "0.14";
  f.holdCapacity = true;
  const p = mount(f.endpoint, false, false, undefined, true);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));

  const snapshot = modelCapacityResponseSchema.parse({
    instanceId: f.instanceId,
    snapshotId: randomUUID(),
    seq: "1",
    configRevision: 1,
    observedAt: 1_700_000_000,
    startupUntilAt: 1_700_000_060,
    status: "ready",
    totals: { groups: 1, requests: 0 },
    bodies: { count: 0, bytes: 0 },
    data: [
      {
        kind: "group",
        id: "fixture-quota",
        scope: "account",
        metadata: "current",
        configuration: {
          maxConcurrency: 1,
          rpm: 20,
          tpm: null,
          inputTpm: null,
          outputTpm: null,
          sourceKind: "user",
          source: "容量 🚀\\policy",
          observedAt: null,
        },
        effectiveConcurrency: 1,
        blockedReason: "quota",
        blockRevision: "1",
        cooldown: null,
        counts: { held: 0, sent: 0, queued: 0, closing: 0 },
        window: {
          rpmUsed: "0",
          inputTokens: "0",
          outputTokens: "0",
          unknownRequests: "0",
          nextChangeAt: null,
        },
      },
    ],
    nextCursor: null,
  });

  const read = p.get().capacityCommand("");
  const original = await request(f, "model/capacity");
  respond(original, snapshot);
  await read;
  await vi.waitFor(() => {
    const frame = p.log();
    expect(frame).toContain("Shared capacity");
    expect(frame).toContain("Unknown does not mean unlimited.");
    expect(frame).toContain("Startup protection until");
    expect(frame).toContain("Hard block");
    expect(p.log()).not.toContain("容量 🚀");
  });

  notify(original.peer, "model/capacityChanged", { instanceId: f.instanceId, seq: "2" });
  await vi.waitFor(() => expect(p.log()).toContain("Refresh required"));
  await p.get().capacityCommand("help");
  await vi.waitFor(() => {
    expect(p.log()).toContain("may incur charges");
    expect(p.log()).toContain("do not resend");
  });
  expect(f.list("model/capacity")).toHaveLength(1);
  expect(f.list("model/capacityProbe")).toHaveLength(0);
  expect(f.list("model/capacityProbeStatus")).toHaveLength(0);

  const json = p.get().capacityCommand("--json");
  const page = { ...snapshot, seq: "2" };
  respond(await request(f, "model/capacity", 1), page);
  await json;
  const expected = JSON.stringify({ ...page, nextCursor: undefined }, null, 2);
  await vi.waitFor(() => expect(p.log()).toContain(expected));
  const operationId = randomUUID();
  const lookup = capacityProbeText(
    { instanceId: f.instanceId, operationId, status: "unknown", reason: "operation-not-found" },
    true,
  );
  expect(lookup).toContain(
    `Check again with /capacity status ${JSON.stringify(f.instanceId)} ${operationId}`,
  );
});

it("keeps capacity activity with the confirmed session across switching and failed attach", async () => {
  const f = await fixture();
  f.version = "0.14";
  f.holdAttach = true;
  f.holdResumeSelection = true;
  f.holdExit = true;
  const p = mount(f.endpoint);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const peer = (await request(f, "session/start")).peer;
  const a = f.root,
    b = "capacity-session-B";
  let seq = 0;
  const capacity = (sessionId: string, taskId: string) => ({
    jsonrpc: "2.0",
    method: "model/capacityChanged",
    params: {
      instanceId: f.instanceId,
      seq: String(++seq),
      activity: { sessionId, taskId, phase: "queued", untilAt: null },
    },
  });
  const publish = async (sessionId: string, taskId: string): Promise<void> => {
    const marker = `capacity-barrier-${seq + 1}`;
    peer.write(JSON.stringify(capacity(sessionId, taskId)) + "\n");
    barrier(peer, marker);
    await vi.waitFor(() => expect(p.log()).toContain(`已登记 ${marker}`));
  };
  const finishAttach = (attach: Request, sessionId: string, taskId: string): void => {
    attach.peer.write(
      [
        {
          jsonrpc: "2.0",
          id: attach.rpc.id,
          result: { sessionId, status: "busy", mode: "confirm" },
        },
        capacity(sessionId, taskId),
      ]
        .map((frame) => JSON.stringify(frame) + "\n")
        .join(""),
    );
  };
  const idle = async (sessionId: string): Promise<void> => {
    notify(peer, "session/state", { sessionId, status: "idle", mode: "confirm" });
    await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
  };

  await publish(a, "old-A");
  const toB = p.get().resumeSession(b);
  const resumeB = await request(f, "session/resumeSelection");
  await publish(a, "late-A-during-switch");
  expect(p.get().state.phase).not.toContain("late-A-during-switch");
  respond(resumeB, { sessionId: b, restored: 1, preview: [], selection: "live" });
  const attachB = await request(f, "session/attach");
  finishAttach(attachB, b, "new-B");
  expect(await toB).toBe(true);
  expect(f.list("session/exit")).toHaveLength(0);
  await vi.waitFor(() => expect(p.get().state.phase).toContain("new-B"));
  expect(p.get().state.sessionId).toBe(b);

  await idle(b);
  const toA = p.get().resumeSession(a);
  const resumeA = await request(f, "session/resumeSelection", 1);
  await publish(b, "late-B-during-switch");
  expect(p.get().state.phase).not.toContain("late-B-during-switch");
  respond(resumeA, { sessionId: a, restored: 1, preview: [], selection: "live" });
  const attachA = await request(f, "session/attach", 1);
  await publish(a, "old-A-before-ack");
  expect(p.get().state.phase).not.toContain("old-A-before-ack");
  finishAttach(attachA, a, "new-A");
  expect(await toA).toBe(true);
  expect(f.list("session/exit")).toHaveLength(0);
  await vi.waitFor(() => expect(p.get().state.phase).toContain("new-A"));

  await idle(a);
  await publish(a, "old-same-session");
  const retryA = p.get().resumeSession(a);
  const resumeAgain = await request(f, "session/resumeSelection", 2);
  respond(resumeAgain, { sessionId: a, restored: 1, preview: [], selection: "live" });
  const attachAgain = await request(f, "session/attach", 2);
  await publish(a, "late-same-session");
  expect(p.get().state.phase).not.toContain("late-same-session");
  respond(attachAgain, "attach unavailable", true);
  expect(await retryA).toBe(false);
  const recovered = await request(f, "session/attach", 3);
  expect(recovered.rpc.params).toEqual({ sessionId: a });
  respond(recovered, { sessionId: a, status: "idle", mode: "confirm" });
  await vi.waitFor(() => expect(p.log()).toContain("活动会话已恢复"));
  notify(recovered.peer, "session/event", {
    sessionId: a,
    turnId: "next-turn",
    seq: 1,
    at: 1,
    type: "turn/started",
  });
  await vi.waitFor(() => expect(p.get().state.busy).toBe(true));
  expect(p.get().state.phase).not.toContain("late-same-session");
  expect(p.get().state.phase).not.toContain("old-same-session");
  notify(recovered.peer, "session/event", {
    sessionId: a,
    turnId: "next-turn",
    seq: 2,
    at: 2,
    type: "turn/completed",
  });
  notify(recovered.peer, "session/state", { sessionId: a, status: "idle", mode: "confirm" });
  await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
});

it.each(commands)(
  "preserves the old session and drains its queue when %s fails",
  async (command) => {
    const f = await fixture();
    f.version = "0.10";
    f.holdResumeSelection = true;
    const p = mount(f.endpoint);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
    p.add();
    const pending =
      command === "new"
        ? expect(p.get().newSession()).rejects.toThrow("新会话未确认")
        : expect(p.get().resumeSession("missing")).resolves.toBe(false);
    const candidate = await request(
      f,
      command === "new" ? "session/start" : "session/resumeSelection",
      command === "new" ? 1 : 0,
    );
    await p.get().submit("retained", [{ mime: "image/png", dataB64: "YQ==" }]);
    respond(candidate, "CANDIDATE_FAILED", true);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
    await pending;
    expect((await request(f, "session/attach")).rpc.params).toEqual({ sessionId: f.root });
    const sent = await request(f, "session/send");
    expect(f.input(sent)).toMatchObject({
      sessionId: f.root,
      text: "retained",
      images: [{ mime: "image/png", dataB64: "YQ==" }],
    });
    expect(f.list("session/exit")).toHaveLength(0);
    expect(f.list("session/start")).toHaveLength(command === "new" ? 2 : 1);
    expect(p.log()).toContain("ORIGINAL");
    expect(p.log()).toContain("CANDIDATE_FAILED");
    expect(ensure).not.toHaveBeenCalled();
  },
);

it.each(["busy-idle", "idle-busy"])(
  "activity recovery keeps the pending FIFO paused through %s frames",
  async (order) => {
    const f = await fixture();
    f.version = "0.10";
    f.holdSend = true;
    f.holdAttach = true;
    const p = mount(f.endpoint);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
    p.add();
    const attempted = p.get().submit("unknown outcome");
    const first = await request(f, "session/send");
    const image = { mime: "image/png" as const, dataB64: "YQ==" },
      images = [image];
    await p.get().submit("retained", images);
    first.peer.destroy();
    await attempted;
    const attach = await request(f, "session/attach");
    await p.get().submit("recovery input", [{ mime: "image/png", dataB64: "Yg==" }]);
    expect(f.list("session/send")).toHaveLength(1);
    const state = { sessionId: f.root, status: "idle", mode: "plan" };
    const frames: unknown[] = [
      { id: attach.rpc.id, result: { ...state, status: order === "busy-idle" ? "busy" : "idle" } },
      {
        method: "session/state",
        params: { ...state, status: order === "busy-idle" ? "idle" : "busy" },
      },
    ];
    if (order === "idle-busy")
      frames.push(
        ...["turn/started", "turn/completed"].map((type, index) => ({
          method: "session/event",
          params: {
            sessionId: f.root,
            turnId: "original",
            seq: index + 1,
            at: 1,
            type,
            ...(type === "turn/completed" ? { reply: "original reply" } : {}),
          },
        })),
      );
    attach.peer.write(frames.map((frame) => JSON.stringify(frame) + "\n").join(""));
    barrier(attach.peer, "auto-attached");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 auto-attached"));
    await vi.waitFor(() => expect(p.get().state.permissionMode).toBe("plan"));
    if (order === "idle-busy") {
      expect(p.get().state.busy).toBe(true);
      expect(f.list("session/send")).toHaveLength(1);
      attach.peer.write(JSON.stringify({ method: "session/state", params: state }) + "\n");
    }
    await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
    expect(f.list("session/send")).toHaveLength(1);

    // A live selection and even a subsequent idle notification do not settle the unknown send.
    f.holdResumeSelection = true;
    const liveConfirming = p.get().resumeSession();
    const liveResume = await request(f, "session/resumeSelection");
    expect(liveResume.rpc.params).toEqual({ sessionId: f.root, cwd: process.cwd() });
    respond(liveResume, {
      sessionId: f.root,
      restored: 1,
      preview: [{ role: "user", text: "ORIGINAL" }],
      selection: "live",
    });
    const liveAttach = await request(f, "session/attach", 1);
    respond(liveAttach, state);
    expect(await liveConfirming).toBe(true);
    notify(liveAttach.peer, "session/state", state);
    barrier(liveAttach.peer, "live-idle-held");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 live-idle-held"));
    expect(f.list("session/send")).toHaveLength(1);
    expect(f.decoded.map(({ input }) => input.text)).toEqual(["unknown outcome"]);

    const coldConfirming = p.get().resumeSession();
    const coldResume = await request(f, "session/resumeSelection", 1);
    expect(coldResume.rpc.params).toEqual({ sessionId: f.root, cwd: process.cwd() });
    respond(coldResume, {
      sessionId: f.root,
      restored: 1,
      preview: [{ role: "user", text: "ORIGINAL" }],
      selection: "cold",
    });
    const coldAttach = await request(f, "session/attach", 2);
    expect(coldAttach.rpc.params).toEqual({ sessionId: f.root });
    respond(coldAttach, state);
    expect(await coldConfirming).toBe(true);
    notify(coldAttach.peer, "session/state", state);
    barrier(coldAttach.peer, "cold-idle-held");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 cold-idle-held"));
    expect(f.list("session/send")).toHaveLength(1);
    expect(f.decoded.map(({ input }) => input.text)).toEqual(["unknown outcome"]);
    await p.get().submit("after recovery");
    expect(f.list("session/send")).toHaveLength(1);
    await vi.waitFor(() => expect(p.log()).toContain("请求收尾未确认，消息已保留（第 3 条）"));
    expect(p.log()).toContain("原请求或历史收束仍未确认");
    expect(f.list("session/start")).toHaveLength(1);
    expect(f.list("session/resume")).toHaveLength(0);
    expect(f.decoded[0]?.input).toEqual({
      sessionId: f.root,
      text: "unknown outcome",
      submissionId: expect.any(String),
      intent: "message",
    });
    expect(f.list("mode/set")).toHaveLength(0);
    expect(p.log()).toContain("ORIGINAL");
    await p.close();
    if (order === "idle-busy") expect(p.output.bytes).toMatchSnapshot();
    expect(p.errors.bytes).toBe("");
    expect(ensure).not.toHaveBeenCalled();
  },
);

it("keeps the original TUI binding after a confirmed cold workspace rejection", async () => {
  const f = await fixture();
  f.holdResumeSelection = true;
  const client = new TuiDaemonClient(f.endpoint);
  await client.connect();
  await client.initialize();
  await client.busSubscribe();
  expect(client.supportsSessionResumeCwd).toBe(true);
  const state: Partial<SessionState> = { permissionMode: "confirm" };
  const sessionIdRef = { current: undefined as string | undefined };
  const onEventRef: { current: (event: TuiDaemonEvent) => void } = { current: () => {} };
  const startInputViews = vi.fn();
  const untouched = vi.fn();
  const options: Parameters<typeof useDaemonSessions>[0] = {
    clientRef: { current: client },
    sessionIdRef,
    sessionChangeRef: { current: undefined },
    recoveryRef: { current: undefined },
    busyRef: { current: false },
    requestInFlightRef: { current: false },
    onEventRef,
    updateState: (partial) => {
      Object.assign(state, partial);
      if ("sessionId" in partial) sessionIdRef.current = partial.sessionId;
    },
    startInputViews,
    setBusy: (phase) => {
      options.busyRef.current = phase !== undefined;
    },
    discardDelta: untouched,
    resetSender: untouched,
    drainQueue: () => {},
    hasHeld: () => false,
    notifyHeld: untouched,
    getQueueHold: () => undefined,
    ensureQueueHold: () => ({}),
    releaseQueueHold: () => false,
    pauseQueue: untouched,
  };
  let sessions!: ReturnType<typeof useDaemonSessions>;
  let messages!: ReturnType<typeof useDaemonMessages>;
  let asciiMessages!: ReturnType<typeof useDaemonMessages>;
  function Probe() {
    messages = useDaemonMessages();
    asciiMessages = useDaemonMessages(true);
    onEventRef.current = (event) => {
      messages.onDaemonEvent(event);
      asciiMessages.onDaemonEvent(event);
    };
    sessions = useDaemonSessions(options);
    return createElement(
      Text,
      {},
      [...messages.messages, ...asciiMessages.messages].map((item) => item.text).join("\n"),
    );
  }
  const p = renderTracked(createElement(Probe));
  await vi.waitFor(() => expect(sessions).toBeDefined());
  await own(sessions.startSession());
  const original = await request(f, "session/start");
  messages.addMessage("ORIGINAL");
  const previous = sessions.sessionOwner();
  untouched.mockClear();
  const selecting = own(sessions.resumeSession("other-project-history"));
  const selection = await Promise.race([
    request(f, "session/resumeSelection"),
    selecting.then((result) => {
      throw new Error("Resume settled before receiving a workspace reply: " + String(result));
    }),
  ]);
  expect(selection.peer).toBe(original.peer);
  selection.peer.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: selection.rpc.id,
      error: {
        code: -32022,
        message:
          "会话的原工作目录是 /projects/original。请在原项目中打开 Codant，再从 /sessions 选择该会话。",
        data: { kind: "session-resume-workspace-rejected" },
      },
    }) + "\n",
  );
  expect(await selecting).toBe(false);
  await vi.waitFor(() =>
    expect(messages.messages.some((item) => item.text.includes("/projects/original"))).toBe(true),
  );
  const ascii = asciiMessages.messages.find((item) =>
    item.text.includes("Could not restore"),
  )?.text;
  expect(ascii).toMatch(/\/sessions.*original workspace.*\/new/u);
  expect(ascii).toMatch(/^[\x20-\x7e]+$/u);
  expect(messages.messages.some((item) => item.text === "ORIGINAL")).toBe(true);
  expect(state.sessionId).toBe(f.root);
  expect(state.permissionMode).toBe("confirm");
  expect(previous.isCurrent()).toBe(true);
  expect(startInputViews.mock.calls).toEqual([
    [client, f.root, true],
    [client, f.root, false],
  ]);
  expect(untouched).not.toHaveBeenCalled();
  expect(f.list("session/attach")).toHaveLength(0);
  expect(f.list("session/exit")).toHaveLength(0);
  expect(f.list("session/start")).toHaveLength(1);
  expect(original.peer.destroyed).toBe(false);
  await p.close();
  const frame = stripVTControlCharacters(p.output.bytes);
  expect(frame).toContain("/projects/original");
  expect(frame).toContain("Could not restore the saved session here.");
  await writeFile(join(f.root, "workspace-rejection.tty.txt"), frame, { flag: "wx" });
});

it("activity recovery observes the original physical idle while a session change fails", async () => {
  const f = await fixture();
  f.version = "0.10";
  f.holdAttach = true;
  f.holdResumeSelection = true;
  const p = mount(f.endpoint);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  (await request(f, "session/start")).peer.destroy();
  const attach = await request(f, "session/attach");
  respond(attach, { sessionId: f.root, status: "idle", mode: "confirm" });
  await vi.waitFor(() => expect(p.log()).toContain("活动会话已恢复"));
  const changing = p.get().resumeSession("missing");
  const candidate = await request(f, "session/resumeSelection");
  await p.get().submit("after failed switch", [{ mime: "image/png", dataB64: "YQ==" }]);
  candidate.peer.write(
    [
      {
        method: "session/event",
        params: { sessionId: f.root, turnId: "other", seq: 1, at: 1, type: "turn/started" },
      },
      { method: "session/state", params: { sessionId: f.root, status: "idle", mode: "confirm" } },
    ]
      .map((frame) => JSON.stringify(frame) + "\n")
      .join(""),
  );
  barrier(candidate.peer, "physical-idle");
  await vi.waitFor(() => expect(p.log()).toContain("已登记 physical-idle"));
  expect(p.get().state.busy).toBe(true);
  expect(f.list("session/send")).toHaveLength(0);
  respond(candidate, "MISSING_CANDIDATE", true);
  expect(await changing).toBe(false);
  const reattach = await request(f, "session/attach", 1);
  expect(reattach.rpc.params).toEqual({ sessionId: f.root });
  expect(f.list("session/send")).toHaveLength(0);
  respond(reattach, { sessionId: f.root, status: "idle", mode: "confirm" });
  const sent = await request(f, "session/send");
  expect(f.input(sent)).toMatchObject({
    sessionId: f.root,
    text: "after failed switch",
    images: [{ mime: "image/png", dataB64: "YQ==" }],
  });
  await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
  expect(p.get().state.sessionId).toBe(f.root);
  expect(ensure).not.toHaveBeenCalled();
});

it.each(["match", "different-root", "old-daemon", "stale"])(
  "restores the original workspace only after matching the attached session (%s)",
  async (outcome) => {
    const f = await fixture();
    f.version = "0.10";
    f.holdAttach = true;
    f.holdWorkspaceMatch = true;
    const p = mount(f.endpoint);
    const original = await request(f, "session/start");
    const root = original.rpc.params.cwd;
    expect(typeof root).toBe("string");
    await vi.waitFor(() => expect(p.get().workspaceRoot?.(), p.log()).toBe(root));
    const originalQueue = connectedClient().inputQueue;

    original.peer.destroy();
    const attach = await request(f, "session/attach");
    expect(attach.rpc.params).toEqual({ sessionId: f.root });
    expect(attach.peer).not.toBe(original.peer);
    expect(connectedClient().inputQueue).not.toBe(originalQueue);
    expect(p.get().workspaceRoot?.()).toBeUndefined();

    respond(attach, { sessionId: f.root, status: "idle", mode: "confirm" });
    const match = await request(f, "session/workspaceMatch");
    expect(match.rpc.params).toEqual({ sessionId: f.root, workspaceRoot: root });
    expect(match.peer).toBe(attach.peer);
    expect(p.get().workspaceRoot?.()).toBeUndefined();
    await vi.waitFor(() => expect(p.log()).toContain("活动会话已恢复"));

    const detach = async () => {
      notify(attach.peer, "session/state", { sessionId: f.root, status: "unavailable" });
      await vi.waitFor(() => expect(p.log()).toContain("会话未恢复"));
    };
    if (outcome === "stale") await detach();
    if (outcome === "old-daemon") respond(match, "Method not found", true, -32601);
    else respond(match, { matches: outcome !== "different-root" });
    if (outcome === "match") {
      await vi.waitFor(() => expect(p.get().workspaceRoot?.()).toBe(root));
      await detach();
    }
    barrier(attach.peer, "workspace-proof-settled");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 workspace-proof-settled"));
    expect(p.get().workspaceRoot?.()).toBeUndefined();
    expect(p.get().state.status).toBe("connected");
    expect(f.list("session/start")).toHaveLength(1);
    expect(f.list("session/send")).toHaveLength(0);
  },
);

it.each(["restart", "legacy", "missing"])(
  "activity recovery keeps new input paused when %s cannot attach",
  async (failure) => {
    const f = await fixture();
    f.version = "0.10";
    f.holdSend = true;
    f.holdAttach = true;
    const p = mount(f.endpoint);
    const start = await request(f, "session/start");
    await vi.waitFor(() => expect(p.get().workspaceRoot?.()).toBe(start.rpc.params.cwd));
    p.add();
    const attempted = p.get().submit("unknown outcome");
    const first = await request(f, "session/send");
    if (failure === "restart") f.instanceId = "fresh-instance";
    if (failure === "legacy") f.version = "0.1";
    first.peer.destroy();
    await attempted;
    if (failure === "missing") respond(await request(f, "session/attach"), "fixture missing", true);
    await vi.waitFor(() => expect(p.log()).toContain("会话未恢复"));
    expect(p.get().workspaceRoot?.()).toBeUndefined();
    if (failure === "legacy") {
      const accepted = vi.fn();
      await p
        .get()
        .submit("after recovery failed", [{ mime: "image/png", dataB64: "YQ==" }], accepted);
      expect(accepted).not.toHaveBeenCalled();
    } else {
      await p.get().submit("after recovery failed", [{ mime: "image/png", dataB64: "YQ==" }]);
    }
    const peer = (await request(f, "daemon/initialize", 1)).peer;
    barrier(peer, "recovery-paused");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 recovery-paused"));
    expect(f.list("session/send")).toHaveLength(1);
    expect(f.list("session/attach")).toHaveLength(failure === "missing" ? 1 : 0);
    expect(f.list("session/start")).toHaveLength(1);
    expect(f.list("session/resume")).toHaveLength(0);
    expect(f.list("mode/set")).toHaveLength(0);
    expect(p.get().state.sessionId).toBe(f.root);
    expect(p.log()).toContain("ORIGINAL");
    if (failure === "legacy")
      expect(p.log()).toContain(
        "提交需要就绪的原会话及对应操作/附件受理能力，请升级daemon并重新连接，草稿及附件保留",
      );
    else expect(p.log()).toContain("消息已保留");
    expect(ensure).not.toHaveBeenCalled();
  },
);

it.each(["endpoint", "session"])(
  "activity recovery ignores old ACK continuations and callbacks after %s changes",
  async (change) => {
    const f = await fixture(),
      current = change === "endpoint" ? await fixture() : f;
    f.version = "0.2";
    current.version = "0.2";
    const p = mount(f.endpoint);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
    let release!: () => void,
      oldCallback!: () => void,
      ready = false;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const actual = TuiDaemonClient.prototype.sessionAttach;
    vi.spyOn(TuiDaemonClient.prototype, "sessionAttach").mockImplementationOnce(async function (
      this: TuiDaemonClient,
      id,
      apply,
    ) {
      const result = await actual.call(this, id, (state) => {
        apply(state);
        oldCallback = () => apply(state);
      });
      ready = true;
      await held;
      return result;
    });
    (await request(f, "session/start")).peer.destroy();
    respond(await request(f, "session/attach"), {
      sessionId: f.root,
      status: "idle",
      mode: "confirm",
    });
    await vi.waitFor(() => expect(ready).toBe(true));
    if (change === "endpoint") {
      p.replace(current.endpoint);
      await vi.waitFor(() => expect(p.get().state.sessionId).toBe(current.root));
    } else {
      const changing = p.get().newSession();
      respond(await request(f, "session/start", 1), { sessionId: "fresh-session" });
      await changing;
    }
    await p.get().setMode("plan");
    await vi.waitFor(() => expect(p.get().state.permissionMode).toBe("plan"));
    const id = p.get().state.sessionId,
      log = p.log();
    oldCallback();
    release();
    await connectedClient().swarmSnapshot();
    expect(p.get().state.sessionId).toBe(id);
    expect(p.get().state.permissionMode).toBe("plan");
    expect(p.log()).toBe(log);
    expect(current.list("session/send")).toHaveLength(0);
    expect(ensure).not.toHaveBeenCalled();
  },
);
it.each(commands)(
  "commits %s without exiting the old session and keeps both queues with their owners",
  async (command) => {
    const f = await fixture();
    f.version = "0.10";
    f.holdResumeSelection = true;
    f.holdAttach = true;
    const p = mount(f.endpoint),
      nextId = command === "new" ? "fresh" : "saved";
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
    await p.get().setMode("auto");
    f.holdExit = true;
    const pending = command === "new" ? p.get().newSession() : p.get().resumeSession("saved");
    await vi.waitFor(() =>
      expect(
        f.requests.filter(({ rpc }) => /^session\/(start|resumeSelection|exit)$/.test(rpc.method)),
      ).toHaveLength(2),
    );
    expect(f.requests.at(-1)?.rpc.method).toBe(
      command === "new" ? "session/start" : "session/resumeSelection",
    );
    await p.get().submit("before");
    await expect(p.get().newSession()).rejects.toThrow("新会话未确认");
    await p.get().compactNow();
    expect(f.list("session/start")).toHaveLength(command === "new" ? 2 : 1);
    expect(f.list("session/compact")).toHaveLength(0);
    respond(
      await request(
        f,
        command === "new" ? "session/start" : "session/resumeSelection",
        command === "new" ? 1 : 0,
      ),
      command === "new"
        ? { sessionId: "fresh" }
        : {
            sessionId: "saved",
            restored: 1,
            preview: [{ role: "user", text: "SAVED" }],
            selection: "live",
          },
    );
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(nextId));
    if (command === "resume") {
      const attach = await request(f, "session/attach");
      expect(attach.rpc.params).toEqual({ sessionId: nextId });
      await p.get().submit("after");
      expect(f.list("session/send")).toHaveLength(0);
      respond(attach, { sessionId: nextId, status: "idle", mode: "confirm" });
    }
    expect(await pending).toBe(command === "new" ? undefined : true);
    expect(p.get().state.permissionMode).toBe("confirm");
    expect(f.list("session/exit")).toHaveLength(0);
    if (command === "new") await p.get().submit("after");
    expect(f.input(await request(f, "session/send"))).toMatchObject({
      sessionId: nextId,
      text: "after",
    });
    await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
    expect(f.list("session/send")).toHaveLength(1);
    expect(p.get().state.sessionId).toBe(nextId);

    const returning = p.get().resumeSession(f.root);
    const restore = await request(f, "session/resumeSelection", command === "new" ? 0 : 1);
    expect(restore.rpc.params).toEqual({ sessionId: f.root, cwd: process.cwd() });
    respond(restore, { sessionId: f.root, restored: 0, preview: [], selection: "live" });
    const attachOld = await request(f, "session/attach", command === "new" ? 0 : 1);
    expect(attachOld.rpc.params).toEqual({ sessionId: f.root });
    expect(f.list("session/send")).toHaveLength(1);
    respond(attachOld, { sessionId: f.root, status: "idle", mode: "confirm" });
    expect(await returning).toBe(true);
    expect(f.input(await request(f, "session/send", 1))).toMatchObject({
      sessionId: f.root,
      text: "before",
    });
    expect(f.list("session/send")).toHaveLength(2);
    expect(f.list("session/exit")).toHaveLength(0);
    await vi.waitFor(() => expect(p.log()).toContain("reply before"));
    await p.close();
    expect(p.output.bytes).toContain("reply before");
    expect(p.errors.bytes).toBe("");
    expect(ensure).not.toHaveBeenCalled();
  },
);
it("does not take the successful-exit path after an exit RPC error", async () => {
  const f = await fixture(),
    p = mount(f.endpoint);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  f.holdExit = true;
  let exited = false;
  const pending = p
    .get()
    .exitSession()
    .then(
      () => {
        exited = true;
      },
      () => undefined,
    );
  respond(await request(f, "session/exit"), "EXIT_FAILED", true);
  await pending;
  expect(exited).toBe(false);
  expect(p.get().state.sessionId).toBe(f.root);
  await vi.waitFor(() => expect(p.log()).toContain("EXIT_FAILED"));
  await p.get().submit("still here");
  expect((await request(f, "session/send")).rpc.params.sessionId).toBe(f.root);
});
it.each(["endpoint", "same-client"])(
  "ignores a late candidate after %s changes",
  async (change) => {
    const old = await fixture(),
      current = change === "endpoint" ? await fixture() : old,
      p = mount(old.endpoint);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(old.root));
    let resultReady!: () => void;
    const { held, release } = gate();
    const ready = own(
        new Promise<void>((done) => {
          resultReady = done;
        }),
      ),
      actualStart = TuiDaemonClient.prototype.sessionStart;
    vi.spyOn(TuiDaemonClient.prototype, "sessionStart").mockImplementation(async function (
      this: TuiDaemonClient,
      ...args
    ) {
      const result = await actualStart.apply(this, args);
      if (result.sessionId === "late") {
        resultReady();
        await held;
      }
      return result;
    });
    p.add();
    const pending = expect(p.get().newSession()).rejects.toThrow("新会话未确认");
    const candidate = await request(old, "session/start", 1);
    respond(candidate, { sessionId: "late" });
    await ready;
    const exits = old.list("session/exit").length;
    if (change === "endpoint") {
      p.replace(current.endpoint);
      await vi.waitFor(() => expect(p.get().state.sessionId).toBe(current.root));
      current.requests.at(-1)?.peer.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/event",
          params: {
            sessionId: current.root,
            turnId: "fresh",
            seq: 1,
            type: "turn/started",
            at: 1,
          },
        }) + "\n",
      );
      await vi.waitFor(() => expect(p.get().state.busy).toBe(true));
    } else {
      candidate.peer.destroy();
      await vi.waitFor(() => expect(old.list("daemon/initialize")).toHaveLength(2));
      await vi.waitFor(() => expect(p.get().state.status).toBe("connected"));
      expect(clients.size).toBe(1);
    }
    const id = p.get().state.sessionId,
      busy = p.get().state.busy,
      log = p.log();
    release();
    await pending;
    const peer = current.requests.at(-1)?.peer;
    if (!peer) throw new Error("current fixture peer missing");
    barrier(peer, "settled");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 settled"));
    expect(p.get().state.sessionId).toBe(id);
    expect(p.get().state.busy).toBe(busy);
    expect(p.log()).toBe(`${log}\n已登记 settled（scout · 深度1；任务派发状态见 /ants）`);
    expect(old.list("session/exit")).toHaveLength(exits);
    expect(current.list("session/start")).toHaveLength(change === "endpoint" ? 1 : 2);
    expect(ensure).not.toHaveBeenCalled();
  },
);
it("delivers verified long session output in order and preserves a partial reply on read failure", async () => {
  const f = await fixture();
  f.version = "0.10";
  f.holdOutputReads = true;
  // Render a terminal viewport while asserting the complete transcript through p.log().
  const p = mount(f.endpoint, false, false, undefined, false, 12);
  const { peer } = await request(f, "session/start");
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const reply = '完整回执🙂 "text" \\\n'.repeat(3500);
  const offer = (turnId: string, seq: number) => {
    const turn = { sessionId: f.root, turnId, seq, type: "turn/completed", at: 1 };
    const token = randomUUID();
    const frame = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", method: "session/event", params: { ...turn, reply } }) +
        "\n",
    );
    notify(peer, "session/outputReady", {
      token,
      bytes: frame.length,
      sha256: createHash("sha256").update(frame).digest("hex"),
      fallback: {
        jsonrpc: "2.0",
        method: "session/event",
        params: { ...turn, summary: SESSION_OUTPUT_UNAVAILABLE },
      },
    });
    return { token, frame };
  };
  const { token, frame } = offer("long-turn", 1);
  notify(peer, "session/event", {
    sessionId: f.root,
    turnId: "next-turn",
    seq: 1,
    type: "turn/completed",
    at: 1,
    reply: "NEXT TURN",
  });
  let reads = 0;
  for (let offset = 0; offset < frame.length; offset += SESSION_OUTPUT_CHUNK_BYTES) {
    const part = await request(f, "session/outputRead", reads++);
    expect(part.rpc.params).toEqual({ token, offset });
    expect(p.log()).not.toContain("NEXT TURN");
    const dataB64 = frame.subarray(offset, offset + SESSION_OUTPUT_CHUNK_BYTES).toString("base64");
    respond(part, { token, offset, dataB64 });
  }
  await vi.waitFor(() => expect(p.log()).toContain(`${reply}\nNEXT TURN`));
  notify(peer, "session/event", {
    sessionId: f.root,
    turnId: "partial-turn",
    seq: 1,
    type: "model/text-delta",
    at: 1,
    delta: "保留的回复片段",
  });
  offer("partial-turn", 2);
  respond(
    await request(f, "session/outputRead", reads),
    "Expired",
    true,
    SESSION_OUTPUT_UNAVAILABLE_CODE,
  );
  await vi.waitFor(() => expect(p.log()).toContain("完整回复未交付"));
  expect(peer.destroyed).toBe(false);
  await p.close();
  const rendered = stripVTControlCharacters(p.output.bytes);
  expect(
    rendered
      .split("\n")
      .filter((line) => /保留的回复片段|完整回复未交付/u.test(line))
      .slice(-2),
  ).toMatchInlineSnapshot(`
      [
        "保留的回复片段",
        "本轮已完成，完整回复未交付。请在会话历史中查看原文。",
      ]
    `);
  expect(f.list("session/send")).toHaveLength(0);
});

it.each(["0.4", "0.10"] as const)(
  "continues the original input queue after confirmed reply delivery failure on %s",
  async (version) => {
    const f = await fixture();
    f.version = version;
    f.holdSend = true;
    const p = mount(f.endpoint);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
    const first = p.get().submit("first original input");
    const send = await request(f, "session/send");
    await p.get().submit("second queued input");
    expect(f.list("session/send")).toHaveLength(1);

    const receipt = f.decoded[0]?.receipt;
    if (version === "0.10") expect(receipt).toBeDefined();
    send.peer.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: send.rpc.id,
        error: {
          code: SESSION_OUTPUT_UNAVAILABLE_CODE,
          message: SESSION_OUTPUT_NOTICE,
          ...(receipt === undefined ? {} : { data: { receipt } }),
        },
      }) + "\n",
    );
    await first;
    const next = await request(f, "session/send", 1);
    expect(next.peer).toBe(send.peer);
    expect(next.rpc.params.text).toBe("second queued input");
    respond(next, { reply: "SECOND DONE" });
    await vi.waitFor(() => expect(p.log()).toContain("SECOND DONE"));
    expect(p.log()).toContain("完整回复未交付");
    expect(f.list("session/send")).toHaveLength(2);
  },
);

it("DDD09 keeps observed tool results and closes unconfirmed rows after reconnect", async () => {
  const f = await fixture();
  f.version = "0.10";
  f.holdAttach = true;
  const p = mount(f.endpoint);
  const start = await request(f, "session/start");
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const activity = (peer: Socket, turnId: string, seq: number, type: string, data: object) =>
    notify(peer, "session/event", { sessionId: f.root, turnId, seq, type, at: 1, ...data });
  activity(start.peer, "second-turn", 1, "tool/started", { tool: "grep", summary: "other turn" });
  activity(start.peer, "observed-turn", 1, "tool/started", {
    tool: "read_file",
    summary: "workspace/README.txt",
    antId: "ant-first",
  });
  await vi.waitFor(() => expect(p.toolRows()).toHaveLength(2));
  const original = p.toolRows()[1];
  start.peer.destroy();
  const attach = await request(f, "session/attach");
  respond(attach, { sessionId: f.root, status: "busy", mode: "confirm" });
  await vi.waitFor(() => expect(p.log()).toContain("活动会话已恢复"));

  activity(attach.peer, "observed-turn", 4, "tool/completed", {
    tool: "read_file",
    preview: "file conflict",
    isError: true,
    antId: "ant-second",
  });
  activity(attach.peer, "observed-turn", 5, "tool/completed", { tool: "grep", preview: "one hit" });
  activity(attach.peer, "observed-turn", 6, "tool/completed", { tool: "glob", isError: false });
  activity(attach.peer, "observed-turn", 7, "turn/completed", { reply: "TURN DONE" });
  await vi.waitFor(() => expect(p.log()).toContain("TURN DONE"));
  expect(p.toolRows()[1]?.id).toBe(original?.id);
  expect(p.toolRows().map(({ text, turnId, toolState }) => ({ text, turnId, toolState })))
    .toMatchInlineSnapshot(`
      [
        {
          "text": "[工具] grep other turn",
          "toolState": "running",
          "turnId": "second-turn",
        },
        {
          "text": "[工具] read_file workspace/README.txt · 工具结果未确认",
          "toolState": undefined,
          "turnId": "observed-turn",
        },
        {
          "text": "[ant-second] read_file
      file conflict",
          "toolState": "error",
          "turnId": "observed-turn",
        },
        {
          "text": "[工具] grep · 工具结果未确认
      one hit",
          "toolState": undefined,
          "turnId": "observed-turn",
        },
        {
          "text": "[工具] glob",
          "toolState": "done",
          "turnId": "observed-turn",
        },
      ]
    `);
  await p.close();
  const frame = stripVTControlCharacters(p.output.bytes);
  expect(frame).toContain("file conflict");
  expect(frame).toContain("工具结果未确认");
  await writeFile(join(f.root, "reconnected-tools.tty.txt"), frame, { flag: "wx" });
  expect(f.list("session/send")).toHaveLength(0);
});

it("DDD09 preserves another client's active turn after compact failure", async () => {
  const f = await fixture();
  const p = mount(f.endpoint);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const start = await request(f, "session/start");
  const sendEvent = (turnId: string, seq: number, type: string, extra = {}) =>
    notify(start.peer, "session/event", {
      sessionId: f.root,
      turnId,
      seq,
      type,
      at: 1,
      ...extra,
    });
  sendEvent("other-turn", 1, "turn/started");
  sendEvent("compact-turn", 1, "compact/started", { reason: "auto" });
  await vi.waitFor(() => expect(p.get().state.phase).toContain("压缩"));
  sendEvent("compact-turn", 2, "compact/failed", { reason: "auto", error: "COMPACT_FAILED" });
  await vi.waitFor(() => expect(p.log()).toContain("COMPACT_FAILED"));
  expect(p.get().state.busy).toBe(true);
  expect(p.get().state.phase).toBe("正在处理…");
  sendEvent("other-turn", 2, "turn/completed", { reply: "OTHER DONE" });
  await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
  sendEvent("compact-turn", 3, "compact/failed", { error: "LATE_FAILURE" });
  await vi.waitFor(() => expect(p.log()).toContain("LATE_FAILURE"));
  expect(p.get().state.busy).toBe(false);
  expect(f.list("session/send")).toHaveLength(0);
});

it("DDD09 keeps manual compact busy until its RPC settles after failure", async () => {
  const f = await fixture();
  f.version = "0.10";
  f.holdCompact = true;
  const p = mount(f.endpoint);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const pending = p.get().compactNow();
  const compact = await request(f, "session/compact");
  await p.get().submit("queued while compacting");
  for (const [index, type] of ["compact/started", "compact/failed"].entries())
    notify(compact.peer, "session/event", {
      sessionId: f.root,
      turnId: "compact-failed",
      seq: index + 1,
      type,
      at: 1,
      reason: "manual",
      error: "COMPACT_FAILED_EVENT",
    });
  await vi.waitFor(() => expect(p.log()).toContain("COMPACT_FAILED_EVENT"));
  expect(p.get().state.busy).toBe(true);
  expect(f.list("session/send")).toHaveLength(0);
  respond(compact, "COMPACT_FAILED", true);
  await pending;
  await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
  expect(p.log()).toContain("后续发送已暂停");
  expect(f.list("session/send")).toHaveLength(0);
  await p.close();
});

it.each([false, true])(
  "manual compact preserves the FIFO and handles unknown result after error=%s",
  async (error) => {
    const f = await fixture();
    f.version = "0.10";
    const p = mount(f.endpoint);
    f.holdCompact = true;
    f.contextCount = 1;
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
    const pending = p.get().compactNow("keep facts");
    const compact = await request(f, "session/compact");
    expect(compact.rpc.params).toEqual({ sessionId: f.root, instructions: "keep facts" });
    await vi.waitFor(() => expect(p.get().state.busy).toBe(true));
    await p.get().submit("first", [{ mime: "image/png", dataB64: "YQ==" }]);
    await p.get().submit("second");
    await p.get().compactNow();
    await expect(p.get().newSession()).rejects.toThrow("新会话未确认");
    expect(f.list("session/compact")).toHaveLength(1);
    expect(f.list("session/start")).toHaveLength(1);
    expect(f.list("session/send")).toHaveLength(0);
    if (!error) {
      for (const [index, type] of ["compact/started", "compact/completed"].entries())
        compact.peer.write(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "session/event",
            params: {
              sessionId: f.root,
              turnId: "compact",
              seq: index + 1,
              type,
              at: 1,
              beforeMessages: 10,
              keptMessages: 2,
            },
          }) + "\n",
        );
      await vi.waitFor(() => expect(p.log()).toContain("上下文已压缩 10→2 条"));
      expect(f.list("session/send")).toHaveLength(0);
    }
    respond(compact, error ? "COMPACT_FAILED" : { compacted: true, note: "COMPACT_OK" }, error);
    await pending;
    if (error) {
      expect(f.list("session/send")).toHaveLength(0);
      await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
      f.holdResumeSelection = true;
      const confirming = p.get().resumeSession();
      const resume = await request(f, "session/resumeSelection");
      expect(resume.rpc.params).toEqual({ sessionId: f.root, cwd: process.cwd() });
      respond(resume, { sessionId: f.root, restored: 0, preview: [], selection: "live" });
      expect((await request(f, "session/attach")).rpc.params).toEqual({ sessionId: f.root });
      expect(await confirming).toBe(true);
      expect(p.log()).toContain("原请求或历史收束仍未确认");
      expect(p.log()).toContain("已保留 2 条未发送消息");
      expect(f.decoded).toHaveLength(0);
      await p.get().submit("third");
      await vi.waitFor(() => expect(p.log()).toContain("请求收尾未确认，消息已保留（第 3 条）"));
      expect(f.list("session/send")).toHaveLength(0);
      expect(f.list("session/resume")).toHaveLength(0);
    } else {
      await request(f, "session/send", 1);
      expect(f.decoded.map(({ input }) => input)).toEqual([
        {
          sessionId: f.root,
          submissionId: expect.any(String),
          intent: "message",
          text: "first",
          images: [{ mime: "image/png", dataB64: "YQ==" }],
        },
        { sessionId: f.root, submissionId: expect.any(String), intent: "message", text: "second" },
      ]);
      expect(new Set(f.decoded.map(({ input }) => input.submissionId)).size).toBe(2);
      expect(f.list("session/send")[0]?.rpc.params).toEqual({
        sessionId: f.root,
        submissionId: f.decoded[0]?.input.submissionId,
        transferId: expect.any(String),
      });
    }
    await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
    expect(p.log()).toContain(error ? "COMPACT_FAILED" : "COMPACT_OK");
    expect((await p.get().contextBreakdown())?.compactCount).toBe(1);
    await p.close();
    if (!error) {
      expect(p.output.bytes.length).toBeGreaterThan(0);
      // Model metadata arrives asynchronously and is unrelated to compact/FIFO behavior.
      expect(p.output.bytes.replace(/^模型 fixture：.*\r?\n/m, "")).toMatchSnapshot();
    }
    expect(p.errors.bytes).toBe("");
    expect(ensure).not.toHaveBeenCalled();
  },
);
it.each(["endpoint", "same-client"])(
  "manual compact ignores late results after %s changes",
  async (change) => {
    const old = await fixture(),
      current = change === "endpoint" ? await fixture() : old;
    old.version = current.version = "0.10";
    const p = mount(old.endpoint);
    old.holdCompact = true;
    old.contextCount = 1;
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(old.root));
    const { held, release } = gate();
    let readyCount = 0;
    const actualCompact = TuiDaemonClient.prototype.sessionCompact,
      actualContext = TuiDaemonClient.prototype.sessionContext;
    vi.spyOn(TuiDaemonClient.prototype, "sessionCompact").mockImplementation(async function (
      this: TuiDaemonClient,
      ...args
    ) {
      const result = await actualCompact.apply(this, args);
      readyCount++;
      await held;
      return result;
    });
    vi.spyOn(TuiDaemonClient.prototype, "sessionContext").mockImplementation(async function (
      this: TuiDaemonClient,
      ...args
    ) {
      const result = await actualContext.apply(this, args);
      readyCount++;
      await held;
      return result;
    });
    const oldHook = p.get(),
      context = oldHook.contextBreakdown(),
      pending = own(oldHook.compactNow().then(() => oldHook.contextBreakdown()));
    const compact = await request(old, "session/compact");
    respond(compact, { compacted: true, note: "LATE_COMPACT" });
    await vi.waitFor(() => expect(readyCount).toBe(2));
    if (change === "endpoint") {
      p.replace(current.endpoint);
      await vi.waitFor(() => expect(p.get().state.sessionId).toBe(current.root));
    } else {
      compact.peer.destroy();
      await vi.waitFor(() => expect(old.list("daemon/initialize")).toHaveLength(2));
      await vi.waitFor(() => expect(p.get().state.status).toBe("connected"));
      await vi.waitFor(() => expect(p.log()).toContain("活动会话已恢复"));
      expect(clients.size).toBe(1);
      await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
      expect(old.list("session/send")).toHaveLength(0);
      old.holdResumeSelection = true;
      const confirming = p.get().resumeSession();
      const resume = await request(old, "session/resumeSelection");
      expect(resume.rpc.params).toEqual({ sessionId: old.root, cwd: process.cwd() });
      respond(resume, { sessionId: old.root, restored: 0, preview: [], selection: "live" });
      expect((await request(old, "session/attach", 1)).rpc.params).toEqual({ sessionId: old.root });
      expect(await confirming).toBe(true);
      await p.get().submit("retained compact input");
      await vi.waitFor(() => expect(p.log()).toContain("请求收尾未确认，消息已保留（第 1 条）"));
      expect(old.list("session/send")).toHaveLength(0);
      const changing = p.get().newSession();
      respond(await request(old, "session/start", 1), { sessionId: "fresh-after-compact" });
      await changing;
    }
    current.contextCount = 2;
    current.holdSend = true;
    const fresh = p.get().submit("fresh");
    const sending = await request(current, "session/send");
    await vi.waitFor(() => expect(p.get().state.busy).toBe(true));
    const id = p.get().state.sessionId,
      log = p.log(),
      count = current.list("session/context").length;
    release();
    expect(await context).toBeUndefined();
    expect(await pending).toBeUndefined();
    barrier(sending.peer, "settled");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 settled"));
    expect(p.get().state.sessionId).toBe(id);
    expect(p.get().state.busy).toBe(true);
    expect(p.log()).toBe(`${log}\n已登记 settled（scout · 深度1；任务派发状态见 /ants）`);
    expect(current.list("session/context")).toHaveLength(count);
    expect((await p.get().contextBreakdown())?.compactCount).toBe(2);
    expect(current.list("session/context").at(-1)?.rpc.params.sessionId).toBe(id);
    respond(sending, { reply: "fresh result" });
    await fresh;
    if (change === "same-client") {
      await vi.waitFor(() => expect(p.get().state.busy).toBe(false));
      const returning = p.get().resumeSession(old.root);
      const resume = await request(old, "session/resumeSelection", 1);
      respond(resume, { sessionId: old.root, restored: 0, preview: [], selection: "live" });
      expect((await request(old, "session/attach", 2)).rpc.params).toEqual({ sessionId: old.root });
      expect(await returning).toBe(true);
      expect(p.log()).toContain("原请求或历史收束仍未确认");
      expect(p.log()).toContain("已保留 1 条未发送消息");
      expect(old.list("session/send")).toHaveLength(1);
      expect(old.decoded[0]?.input.text).toBe("fresh");
    }
    expect(ensure).not.toHaveBeenCalled();
  },
);
function notify(peer: Socket, method: string, params: unknown): void {
  peer.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}
function ask(peer: Socket, ...ids: string[]): void {
  for (const approvalId of ids)
    notify(peer, "approval/request", { approvalId, tool: "write_file", path: "fixture.txt" });
}
function barrier(peer: Socket, antId: string): void {
  const owner = swarmPeers.get(peer);
  if (owner === undefined) throw new Error("Original swarm peer is missing");
  notify(peer, "swarm/event", {
    seq: ++owner.swarmSeq,
    type: "ant/spawned",
    antId,
    caste: "scout",
    depth: 1,
    agentPath: "fixture",
  });
}
it("approval queue preserves choices until confirmed and handles failed or unavailable decisions", async () => {
  const f = await fixture(),
    p = mount(f.endpoint, true);
  f.holdApproval = true;
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const peer = (await request(f, "session/start")).peer;
  ask(peer, "A", "A", "B", "C");
  barrier(peer, "queued");
  await vi.waitFor(() => expect(p.log()).toContain("已登记 queued"));
  expect(p.get().approval?.approvalId).toBe("A");
  const firstHook = p.get();
  firstHook.respondApproval("approved");
  firstHook.respondApproval("approved");
  const first = await request(f, "approval/respond");
  expect(first.rpc.params).toEqual({ approvalId: "A", decision: "approved" });
  expect(p.get().approval?.approvalId).toBe("A");
  expect(f.list("approval/respond")).toHaveLength(1);
  respond(first, "RETRY_FAILED", true);
  await vi.waitFor(() => expect(p.log()).toContain("RETRY_FAILED"));
  expect(p.get().approval?.approvalId).toBe("A");
  p.get().respondApproval("denied");
  respond(await request(f, "approval/respond", 1), { ok: true });
  await vi.waitFor(() => expect(p.get().approval?.approvalId).toBe("B"));
  firstHook.respondApproval("approved");
  barrier(peer, "checked");
  await vi.waitFor(() => expect(p.log()).toContain("已登记 checked"));
  expect(f.list("approval/respond")).toHaveLength(2);
  expect(p.get().approval?.approvalId).toBe("B");
  p.get().respondApproval("abort");
  respond(await request(f, "approval/respond", 2), "EXPIRED", true, -32012);
  await vi.waitFor(() => expect(p.get().approval?.approvalId).toBe("C"));
  expect(p.log()).toContain("审批已不可用");
  expect(p.log()).not.toContain("→ abort");
  p.get().respondApproval("denied");
  respond(await request(f, "approval/respond", 3), { ok: true });
  await vi.waitFor(() => expect(p.get().approval).toBeUndefined());
  await p.close();
  expect(p.output.bytes.length).toBeGreaterThan(0);
  expect(p.output.bytes).toMatchSnapshot();
  expect(p.errors.bytes).toBe("");
  expect(ensure).not.toHaveBeenCalled();
});
it("approval queue delays typing and discards an old delayed request on reconnect", async () => {
  const f = await fixture(),
    p = mount(f.endpoint, true);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  const peer = (await request(f, "session/start")).peer;
  p.get().noteKeystroke();
  ask(peer, "A", "B");
  barrier(peer, "typing");
  await vi.waitFor(() => expect(p.log()).toContain("已登记 typing"));
  expect(p.get().approval).toBeUndefined();
  await vi.waitFor(() => expect(p.get().approval?.approvalId).toBe("A"), { timeout: 2000 });
  p.get().respondApproval("denied");
  await vi.waitFor(() => expect(p.get().approval?.approvalId).toBe("B"));
  p.get().respondApproval("denied");
  await vi.waitFor(() => expect(p.get().approval).toBeUndefined());
  p.get().noteKeystroke();
  ask(peer, "OLD_DELAYED");
  barrier(peer, "delayed");
  await vi.waitFor(() => expect(p.log()).toContain("已登记 delayed"));
  expect(p.get().approval).toBeUndefined();
  peer.destroy();
  await request(f, "daemon/initialize", 1);
  await vi.waitFor(() => expect(p.get().state.status).toBe("connected"));
  ask((await request(f, "daemon/initialize", 1)).peer, "FRESH");
  await vi.waitFor(() => expect(p.get().approval?.approvalId).toBe("FRESH"), { timeout: 2000 });
  expect(f.list("approval/respond").map(({ rpc }) => rpc.params.approvalId)).toEqual(["A", "B"]);
  expect(ensure).not.toHaveBeenCalled();
});
it.each(["endpoint", "same-client"])(
  "approval queue ignores a late decision after %s changes",
  async (change) => {
    const old = await fixture(),
      current = change === "endpoint" ? await fixture() : old,
      p = mount(old.endpoint, true);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(old.root));
    let ready = false;
    const { held, release } = gate(),
      actual = TuiDaemonClient.prototype.approvalRespond;
    vi.spyOn(TuiDaemonClient.prototype, "approvalRespond").mockImplementation(function (
      this: TuiDaemonClient,
      ...args
    ) {
      return own(
        (async () => {
          await actual.apply(this, args);
          ready = true;
          await held;
        })(),
      );
    });
    const peer = (await request(old, "session/start")).peer;
    ask(peer, "OLD", "OLD_QUEUED");
    await vi.waitFor(() => expect(p.get().approval).toBeDefined());
    const oldHook = p.get();
    oldHook.respondApproval("approved");
    await vi.waitFor(() => expect(ready).toBe(true));
    if (change === "endpoint") {
      p.replace(current.endpoint);
      await vi.waitFor(() => expect(p.get().state.sessionId).toBe(current.root));
    } else {
      peer.destroy();
      await request(old, "daemon/initialize", 1);
      await vi.waitFor(() => expect(p.get().state.status).toBe("connected"));
      expect(clients.size).toBe(1);
    }
    expect(p.get().approval).toBeUndefined();
    const freshPeer = (await request(current, "daemon/initialize", change === "endpoint" ? 0 : 1))
      .peer;
    current.holdApproval = true;
    ask(freshPeer, "FRESH");
    await vi.waitFor(() => expect(p.get().approval?.approvalId).toBe("FRESH"));
    const log = p.log(),
      count = current.list("approval/respond").length;
    release();
    oldHook.respondApproval("approved");
    barrier(freshPeer, "settled");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 settled"));
    expect(p.get().approval?.approvalId).toBe("FRESH");
    expect(p.log()).toBe(
      `${log.length > 0 ? `${log}\n` : ""}已登记 settled（scout · 深度1；任务派发状态见 /ants）`,
    );
    expect(current.list("approval/respond")).toHaveLength(count);
    p.get().respondApproval("denied");
    const responding = await request(current, "approval/respond", count);
    expect(responding.rpc.params).toEqual({ approvalId: "FRESH", decision: "denied" });
    respond(responding, { ok: true });
    await vi.waitFor(() => expect(p.get().approval).toBeUndefined());
    expect(p.log()).toContain("→ denied");
    expect(ensure).not.toHaveBeenCalled();
  },
);

it("renders ASCII refresh and reconnect receipts from the actual IPC hook", async () => {
  const f = await fixture();
  f.version = "0.10";
  f.holdFirstStart = true;
  f.holdControls = true;
  f.holdAttach = true;
  const p = mount(f.endpoint, false, false, undefined, true);
  const start = await request(f, "session/start");
  await vi.waitFor(() => expect(p.get().state.status).toBe("connected"));
  await p.get().refresh();
  await vi.waitFor(() => expect(p.log()).toContain("Refresh skipped."));
  expect(f.list("session/refresh")).toHaveLength(0);
  respond(start, { sessionId: f.root });
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));

  const refused = p.get().refresh();
  respond(await request(f, "session/refresh"), "拒绝\u001b[2J", true);
  await refused;
  await vi.waitFor(() => expect(p.log()).toContain("Refresh failed."));
  expect(p.log()).not.toContain("File read cache cleared.");
  const refreshed = p.get().refresh();
  const refresh = await request(f, "session/refresh", 1);
  expect(p.log()).not.toContain("File read cache cleared.");
  respond(refresh, { ok: true });
  await refreshed;
  await vi.waitFor(() => expect(p.log()).toContain("File read cache cleared."));

  start.peer.destroy();
  const reattach = await request(f, "session/attach");
  respond(reattach, { sessionId: f.root, status: "idle", mode: "confirm" });
  await vi.waitFor(() => expect(p.log()).toContain("Active session restored."));
  notify(reattach.peer, "session/state", { sessionId: f.root, status: "unavailable" });
  await vi.waitFor(() => expect(p.log()).toContain("Unsent messages are retained."));
  expect(p.log()).not.toContain("刷新失败");
  expect(p.log()).not.toContain("会话未恢复");
  await p.close();
  const frame = stripVTControlCharacters(p.output.bytes);
  expect(frame).toContain("File read cache cleared.");
  const receipts = p
    .log()
    .split("\n")
    .filter((line) =>
      /^(Refresh|File read cache|Active session restored|Session recovery failed)/u.test(line),
    );
  expect(receipts).toMatchInlineSnapshot(`
    [
      "Refresh failed. Cache clearing was not confirmed. (-32000): \\u62d2\\u7edd\\u001b[2J",
      "File read cache cleared.",
      "Active session restored. Previously attempted inputs were not resent.",
      "Session recovery failed. The original session is unavailable. Unsent messages are retained.",
    ]
  `);
  await writeFile(join(f.root, "ascii-refresh-reconnect.tty.txt"), frame, { flag: "wx" });
});

it("keeps a startup Hook warning across session opening without carrying old session diagnostics", async () => {
  const f = await fixture();
  f.version = "0.10";
  f.holdFirstStart = true;
  const tui = mount(f.endpoint, false, false, undefined, true);
  const first = await request(f, "session/start");
  const warning = "hooks.turn_start[0] 命令、参数、matcher或超时无效，已停用";
  const expected =
    "[hooks] hooks.turn_start[0]. Invalid command, arguments, matcher, or timeout. This entry was disabled. Check your user config.toml.";
  notify(first.peer, "hook/diagnostic", { seq: 1, at: 1, phase: "rejected", message: warning });
  respond(first, { sessionId: f.root });
  await vi.waitFor(() => expect(tui.log()).toContain("New session opened"));
  expect(
    tui
      .log()
      .split("\n")
      .filter((line) => line === expected),
  ).toHaveLength(1);

  const oldScope = "old session hook diagnostic";
  notify(first.peer, "hook/diagnostic", {
    seq: 2,
    at: 2,
    phase: "unknown",
    event: "session_end",
    sessionId: f.root,
    message: oldScope,
  });
  await vi.waitFor(() => expect(tui.log()).toContain(oldScope));
  const nextSession = tui.get().newSession();
  const next = await request(f, "session/start", 1);
  respond(next, { sessionId: "next-hook-session" });
  await nextSession;
  await vi.waitFor(() => expect(tui.log()).not.toContain(oldScope));
  expect(
    tui
      .log()
      .split("\n")
      .filter((line) => line === expected),
  ).toHaveLength(1);
  expect(f.list("session/send")).toHaveLength(0);

  const replacement = await fixture();
  replacement.version = "0.10";
  tui.replace(replacement.endpoint);
  await vi.waitFor(() => expect(tui.get().state.sessionId).toBe(replacement.root));
  expect(tui.log()).not.toContain(expected);
});

it("renders ASCII Hook diagnostics from the same IPC notifications as the Unicode view", async () => {
  const f = await fixture();
  f.version = "0.10";
  const configured = "已配置1类/总2条hooks，尚未执行验证";
  const rejected = "hooks.session_start[0] 命令、参数、matcher或超时无效，已停用";
  const unknown = "执行未确认 😀，保留原详情 \\u65e7 与 C:\\fixture。";
  const invalidPayload = "Malformed diagnostic payload sentinel";
  const sendDiagnostics = (peer: Socket): void => {
    notify(peer, "hook/diagnostic", { seq: 1, at: 1, phase: "configured", message: configured });
    notify(peer, "hook/diagnostic", { seq: 2, at: 1, phase: "rejected", message: rejected });
    notify(peer, "hook/diagnostic", {
      seq: 3,
      at: 1,
      phase: "unknown",
      event: "session_start",
      sessionId: f.root,
      message: unknown,
    });
    notify(peer, "hook/diagnostic", {
      seq: 4,
      at: 1,
      phase: "unknown",
      message: invalidPayload,
      unexpected: true,
    });
  };

  const ascii = mount(f.endpoint, false, false, undefined, true);
  const first = await request(f, "session/start");
  await vi.waitFor(() => expect(ascii.get().state.sessionId).toBe(f.root));
  sendDiagnostics(first.peer);
  await vi.waitFor(() =>
    expect(ascii.log()).toMatch(/Invalid diagnostic notification\.|hook 状态通知无效/u),
  );
  const diagnostics = ascii
    .log()
    .split("\n")
    .filter((line) => line.startsWith("[hooks]"));
  const detailLabel = "Details (JSON): ";
  const unknownLine = diagnostics.find((line) => line.includes(detailLabel));
  expect(diagnostics).toHaveLength(4);
  expect(diagnostics.every((line) => /^[ -~]+$/u.test(line))).toBe(true);
  expect(JSON.parse(unknownLine?.split(detailLabel)[1] ?? "null")).toBe(unknown);
  expect(diagnostics.filter((line) => line !== unknownLine)).toMatchInlineSnapshot(`
    [
      "[hooks] Configured 2 hooks across 1 event type. Execution has not been verified.",
      "[hooks] hooks.session_start[0]. Invalid command, arguments, matcher, or timeout. This entry was disabled. Check your user config.toml.",
      "[hooks] Invalid diagnostic notification. Check daemon logs.",
    ]
  `);
  expect(ascii.log()).not.toContain(invalidPayload);
  await ascii.close();
  const asciiFrame = stripVTControlCharacters(ascii.output.bytes);
  expect(asciiFrame).toContain(diagnostics[0]);
  expect(asciiFrame).toContain(diagnostics[1]);
  expect(asciiFrame).toContain(detailLabel);
  expect(asciiFrame).toContain(diagnostics[3]);

  const unicode = mount(f.endpoint);
  const second = await request(f, "session/start", 1);
  respond(second, { sessionId: f.root });
  await vi.waitFor(() => expect(unicode.get().state.sessionId).toBe(f.root));
  sendDiagnostics(second.peer);
  await vi.waitFor(() => expect(unicode.log()).toContain("hook 状态通知无效"));
  for (const message of [configured, rejected, unknown]) {
    expect(unicode.log()).toContain(`[hooks] ${message}`);
  }
  expect(unicode.log()).not.toContain(invalidPayload);
  await unicode.close();
  expect(stripVTControlCharacters(unicode.output.bytes)).toContain(`[hooks] ${unknown}`);
  expect(f.list("session/send")).toHaveLength(0);
  expect(f.list("task/submit")).toHaveLength(0);
  expect(ensure).not.toHaveBeenCalled();
});

it("daemon controls reports refresh failure and confirms mode only after an ACK", async () => {
  const f = await fixture(),
    p = mount(f.endpoint);
  await vi.waitFor(() => expect(p.get().state.sessionId).toBe(f.root));
  f.holdControls = true;
  const failedRefresh = p.get().refresh();
  respond(await request(f, "session/refresh"), "REFRESH_FAILED", true);
  await failedRefresh;
  await vi.waitFor(() => expect(p.log()).toMatch(/刷新失败：.*REFRESH_FAILED/));
  expect(p.log()).not.toContain("已清除已读缓存");
  const refresh = p.get().refresh(),
    refreshRequest = await request(f, "session/refresh", 1);
  expect(p.log()).not.toContain("已清除已读缓存");
  respond(refreshRequest, { ok: true });
  await refresh;
  await vi.waitFor(() => expect(p.log()).toContain("已清除已读缓存"));
  const failedMode = expect(p.get().setMode("auto")).rejects.toThrow("MODE_FAILED");
  respond(await request(f, "mode/set"), "MODE_FAILED", true);
  await failedMode;
  expect(p.get().state.permissionMode).toBe("confirm");
  expect(p.log()).not.toContain("权限模式已切换");
  const mode = p.get().setMode("plan"),
    modeRequest = await request(f, "mode/set", 1);
  expect(p.get().state.permissionMode).toBe("confirm");
  respond(modeRequest, { ok: true, mode: "plan" });
  await mode;
  await vi.waitFor(() => expect(p.get().state.permissionMode).toBe("plan"));
  expect(p.log()).toContain("权限模式已切换为 plan。");
  await p.close();
  expect(p.output.bytes.length).toBeGreaterThan(0);
  expect(p.output.bytes).toMatchSnapshot();
  expect(p.errors.bytes).toBe("");
  expect(ensure).not.toHaveBeenCalled();
});

it.each(["endpoint", "same-client"])(
  "daemon controls discards late ACKs and old callbacks after %s changes",
  async (change) => {
    const old = await fixture(),
      current = change === "endpoint" ? await fixture() : old,
      p = mount(old.endpoint);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(old.root));
    let ready = 0;
    const { held, release } = gate(),
      actualMode = TuiDaemonClient.prototype.modeSet,
      actualRefresh = TuiDaemonClient.prototype.sessionRefresh;
    vi.spyOn(TuiDaemonClient.prototype, "modeSet").mockImplementation(async function (
      this: TuiDaemonClient,
      ...args
    ) {
      await actualMode.apply(this, args);
      if (args[0] === "auto") {
        ready++;
        await held;
      }
    });
    vi.spyOn(TuiDaemonClient.prototype, "sessionRefresh").mockImplementation(async function (
      this: TuiDaemonClient,
      ...args
    ) {
      await actualRefresh.apply(this, args);
      ready++;
      await held;
    });
    const oldHook = p.get(),
      pending = own(Promise.all([oldHook.setMode("auto"), oldHook.refresh()]));
    await vi.waitFor(() => expect(ready).toBe(2));
    if (change === "endpoint") {
      p.replace(current.endpoint);
      await vi.waitFor(() => expect(p.get().state.sessionId).toBe(current.root));
    } else {
      (await request(old, "session/start")).peer.destroy();
      await request(old, "daemon/initialize", 1);
      await vi.waitFor(() => expect(p.get().state.status).toBe("connected"));
      expect(clients.size).toBe(1);
    }
    await p.get().setMode("plan");
    await vi.waitFor(() => expect(p.get().state.permissionMode).toBe("plan"));
    const log = p.log(),
      counts = [old, current].map((f) => [
        f.list("mode/set").length,
        f.list("session/refresh").length,
      ]);
    release();
    await pending;
    expect(p.get().state.permissionMode).toBe("plan");
    expect(p.log()).toBe(log);
    await oldHook.setMode("full");
    await oldHook.refresh();
    const freshPeer = (await request(current, "daemon/initialize", change === "endpoint" ? 0 : 1))
      .peer;
    barrier(freshPeer, "settled");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 settled"));
    expect(p.get().state.permissionMode).toBe("plan");
    expect(p.log()).toBe(
      `${log.length > 0 ? `${log}\n` : ""}已登记 settled（scout · 深度1；任务派发状态见 /ants）`,
    );
    expect(
      [old, current].map((f) => [f.list("mode/set").length, f.list("session/refresh").length]),
    ).toEqual(counts);
    expect(ensure).not.toHaveBeenCalled();
  },
);

it.each(["endpoint", "same-client"])(
  "daemon inventory isolates old results and callbacks after %s changes",
  async (change) => {
    const old = await fixture(),
      current = change === "endpoint" ? await fixture() : old,
      p = mount(old.endpoint);
    await vi.waitFor(() => expect(p.get().state.sessionId).toBe(old.root));
    let ready = 0,
      holding = true;
    const { held, release } = gate(),
      actualMcp = TuiDaemonClient.prototype.mcpStatus,
      actualSkills = TuiDaemonClient.prototype.skillsList;
    vi.spyOn(TuiDaemonClient.prototype, "mcpStatus").mockImplementation(async function (
      this: TuiDaemonClient,
    ) {
      const result = await actualMcp.call(this);
      if (holding) {
        ready++;
        await held;
      }
      return result;
    });
    vi.spyOn(TuiDaemonClient.prototype, "skillsList").mockImplementation(async function (
      this: TuiDaemonClient,
      ...args
    ) {
      const result = await actualSkills.apply(this, args);
      if (holding) {
        ready++;
        await held;
      }
      return result;
    });
    old.holdInventory = true;
    const oldHook = p.get(),
      pending = own(Promise.all([oldHook.mcpStatus(), oldHook.skillsList(old.root)]));
    const servers = [
        { name: "fixture-mcp", transport: "stdio", status: "connected", toolCount: 2 },
      ],
      skills = [{ name: "fixture-skill", scope: "project", description: "fixture", enabled: true }];
    respond(await request(old, "mcp/status"), { servers });
    respond(await request(old, "skills/list"), { skills });
    await vi.waitFor(() => expect(ready).toBe(2));
    holding = false;
    if (change === "endpoint") {
      p.replace(current.endpoint);
      await vi.waitFor(() => expect(p.get().state.sessionId).toBe(current.root));
    } else {
      (await request(old, "session/start")).peer.destroy();
      await request(old, "daemon/initialize", 1);
      await vi.waitFor(() => expect(p.get().state.status).toBe("connected"));
      expect(clients.size).toBe(1);
    }
    current.holdInventory = true;
    const fresh = own(Promise.all([p.get().mcpStatus(), p.get().skillsList(current.root)])),
      index = change === "endpoint" ? 0 : 1;
    respond(await request(current, "mcp/status", index), { servers });
    respond(await request(current, "skills/list", index), { skills });
    expect(await fresh).toEqual([servers, skills]);
    expect((await request(current, "skills/list", index)).rpc.params).toEqual({
      workspaceRoot: current.root,
    });
    const log = p.log(),
      counts = [old, current].map((f) => [
        f.list("mcp/status").length,
        f.list("skills/list").length,
      ]);
    release();
    expect(await pending).toEqual([undefined, undefined]);
    current.holdInventory = false;
    expect(await Promise.all([oldHook.mcpStatus(), oldHook.skillsList(old.root)])).toEqual([
      undefined,
      undefined,
    ]);
    const freshPeer = (await request(current, "daemon/initialize", index)).peer;
    barrier(freshPeer, "settled");
    await vi.waitFor(() => expect(p.log()).toContain("已登记 settled"));
    expect(p.log()).toBe(
      `${log.length > 0 ? `${log}\n` : ""}已登记 settled（scout · 深度1；任务派发状态见 /ants）`,
    );
    expect(
      [old, current].map((f) => [f.list("mcp/status").length, f.list("skills/list").length]),
    ).toEqual(counts);
    expect(ensure).not.toHaveBeenCalled();
  },
);
