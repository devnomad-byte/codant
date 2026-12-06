import { once } from "node:events";
import { modelListFixture } from "./model-list-fixture.js";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { createServer, Socket, type Server } from "node:net";
import type * as Net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { render, renderToString } from "ink";
import { daemonPaths } from "@codant/api/client";
import { JsonLineDecoder } from "@codant/api/framing";
import type { SessionEventWire } from "@codant/api/protocol";
import {
  initializeResponseSchema,
  initializeV5ResponseSchema,
  initializeV7ResponseSchema,
  initializeV8ResponseSchema,
  initializeV10ResponseSchema,
  initializeCommandRulesResponseSchema,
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
import { MCP_METHODS, mcpListResponseSchema } from "@codant/api/mcp-protocol";
import { skillsCatalogResponseSchema } from "@codant/api/skills-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TuiDaemonClient } from "../../src/tui/connection.js";
import * as Bootstrap from "../../src/tui/daemon-bootstrap.js";
import { ImageDraft } from "../../src/tui/image-draft.js";
import type * as Daemon from "../../src/tui/useDaemon.js";
import type * as ApiClient from "@codant/api/client";
import type { ScreenProps, ScreenModel } from "../../src/tui/view.js";
import type * as View from "../../src/tui/view.js";
import { Root } from "../../src/tui/root.js";
import { CopyController } from "../../src/tui/copy-controller.js";
import { TuiView } from "../../src/tui/view.js";
import { fakeStdin, StandardTarget } from "./streams.js";

const observed = vi.hoisted(() => ({
  props: undefined as ScreenProps | undefined,
  model: undefined as ScreenModel | undefined,
  endpoints: new Set<string>(),
  failures: [] as unknown[],
  deny: (): never => {
    const error = new Error("Unexpected external IO in daemon draft fixture");
    observed.failures.push(error);
    throw error;
  },
  ensure: vi.fn(() => {
    throw new Error("fixture forbids daemon spawn");
  }),
}));
vi.mock("node:net", async (original) => {
  const actual = await original<typeof Net>();
  return {
    ...actual,
    createConnection: (endpoint: unknown) => {
      if (typeof endpoint !== "string" || !observed.endpoints.has(endpoint)) return observed.deny();
      const socket = actual.createConnection(endpoint);
      observeClose(socket);
      return socket;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: observed.deny,
  spawnSync: observed.deny,
  exec: observed.deny,
  execSync: observed.deny,
  execFile: observed.deny,
  execFileSync: observed.deny,
  fork: observed.deny,
}));
vi.mock("@codant/api/client", async (original) => {
  const actual = await original<typeof ApiClient>();
  return {
    ...actual,
    pingDaemon: (...args: Parameters<typeof actual.pingDaemon>) => own(actual.pingDaemon(...args)),
  };
});
vi.mock("../../src/tui/useDaemon.js", async (original) => {
  const actual = await original<typeof Daemon>();
  return {
    ...actual,
    useDaemon: (...args: Parameters<typeof actual.useDaemon>) => {
      const hook = actual.useDaemon(...args);
      return {
        ...hook,
        submit: (...input: Parameters<typeof hook.submit>) => own(hook.submit(...input)),
        showUsage: () => own(hook.showUsage()),
      };
    },
  };
});
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: observed.ensure }));
vi.mock("../../src/tui/view.js", async (original) => {
  const actual = await original<typeof View>();
  return {
    ...actual,
    fitScreenModel: (props: ScreenProps) => {
      observed.props = props;
      // Keep the temporary workspace namespace stable only at the displayed label.
      observed.model = actual.fitScreenModel({ ...props, cwd: "fixture" });
      return observed.model;
    },
  };
});
interface Request {
  peer: Socket;
  rpc: { id: string; method: string; params: Record<string, unknown> };
}
interface Submission {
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
  consumed: boolean;
  closed: boolean;
}
const submissions = new Map<Request, Submission>();
const sockets: Socket[] = [],
  servers: Server[] = [],
  cleanups: (() => Promise<void>)[] = [];
const clients = new Set<TuiDaemonClient>();
const disconnects = new Set<TuiDaemonClient>();
const operations: { original: Promise<unknown>; outcome?: PromiseSettledResult<unknown> }[] = [];
type StreamOwner = Socket | NodeJS.ReadStream | StandardTarget;
const closes = new Map<StreamOwner, { closed: boolean; original: Promise<void> }>();
const serverCloses = new Map<Server, Promise<void>>();
let retained: AggregateError | undefined;
let cleanupInProgress: Error | undefined;
const actualConnect = TuiDaemonClient.prototype.connect;
const actualCall = TuiDaemonClient.prototype.call;
const actualSend = TuiDaemonClient.prototype.sessionSend;
const actualSubmission = TuiDaemonClient.prototype.sessionSendSubmission;
const actualDisconnect = TuiDaemonClient.prototype.disconnect;
const actualBootstrap = Bootstrap.bootstrapDaemon;
const actualDrain = ImageDraft.prototype.drain;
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
    retained ??= new AggregateError([cleanupInProgress], "Original draft cleanup is unknown");
  if (retained !== undefined) throw retained;
  expect(clients.size + closes.size + cleanups.length + operations.length).toBe(0);
  expect(observed.failures).toHaveLength(0);
  vi.stubGlobal("fetch", observed.deny);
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
    ...args: Parameters<TuiDaemonClient["sessionSend"]>
  ) {
    return own(actualSend.apply(this, args));
  });
  vi.spyOn(TuiDaemonClient.prototype, "sessionSendSubmission").mockImplementation(function (
    this: TuiDaemonClient,
    ...args: Parameters<TuiDaemonClient["sessionSendSubmission"]>
  ) {
    return own(actualSubmission.apply(this, args));
  });
  vi.spyOn(TuiDaemonClient.prototype, "disconnect").mockImplementation(function (
    this: TuiDaemonClient,
  ) {
    disconnects.add(this);
    actualDisconnect.call(this);
  });
  vi.spyOn(ImageDraft.prototype, "drain").mockImplementation(function (this: ImageDraft) {
    return own(actualDrain.call(this));
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  if (cleanupInProgress !== undefined) throw cleanupInProgress;
  cleanupInProgress = new Error("Original daemon draft cleanup is still in progress");
  const failures: unknown[] = [];
  const stopping = cleanups.map((cleanup) => own(cleanup()));
  for (const client of clients) if (!disconnects.has(client)) client.disconnect();
  for (const stream of closes.keys())
    if (stream instanceof Socket && !stream.destroyed) stream.destroy();
  for (const result of await Promise.allSettled(stopping))
    if (result.status === "rejected") failures.push(result.reason);
  await Promise.allSettled(operations.map(({ original }) => original));
  await Promise.all([...closes.values()].map(({ original }) => original));
  for (const server of servers) {
    let closing = serverCloses.get(server);
    if (closing === undefined) {
      closing = own(
        new Promise<void>((done, fail) => {
          try {
            server.close((error) => (error ? fail(error) : done()));
          } catch (error) {
            fail(error);
          }
        }),
      );
      serverCloses.set(server, closing);
    }
    try {
      await closing;
      if (server.listening) throw new Error("Original server remains listening");
    } catch (error) {
      failures.push(error);
    }
  }
  if ([...closes].some(([stream, state]) => !state.closed || !stream.closed || !stream.destroyed))
    failures.push(new Error("Original stream closure is not confirmed"));
  if (operations.some((operation) => operation.outcome === undefined))
    failures.push(new Error("Original operation is not settled"));
  failures.push(...observed.failures);
  if (failures.length > 0) {
    retained = new AggregateError(failures, "Daemon draft fixture retains original owners");
    throw retained;
  }
  expect(observed.ensure).not.toHaveBeenCalled();
  clients.clear();
  disconnects.clear();
  closes.clear();
  serverCloses.clear();
  operations.length = 0;
  cleanups.length = 0;
  sockets.length = 0;
  servers.length = 0;
  observed.endpoints.clear();
  submissions.clear();
  observed.ensure.mockClear();
  observed.props = undefined;
  observed.model = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cleanupInProgress = undefined;
});
function reply(request: Request, result: unknown, error = false): void {
  const submission = submissions.get(request);
  if (submission !== undefined && !error) {
    if (typeof result !== "object" || result === null)
      throw new Error("Modern send requires a typed response");
    if ("status" in result && result.status === "pending") {
      result = sessionSendV6ResponseSchema.parse(result);
    } else {
      if (!("reply" in result) || typeof result.reply !== "string")
        throw new Error("Modern send requires its typed completion");
      accept(request);
      result = sessionSendV6ResponseSchema.parse({
        status: "completed",
        reply: result.reply,
        receipt: submission.receipt,
      });
    }
  }
  if (request.rpc.method === "model/list" && !error)
    result = modelListFixture(result, request.rpc.params);
  request.peer.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: request.rpc.id,
      ...(error ? { error: { code: -32000, message: result } } : { result }),
    }) + "\n",
  );
}
function accept(request: Request): void {
  const submission = submissions.get(request);
  if (submission === undefined) throw new Error("Original typed submission is missing");
  if (submission.notified) return;
  submission.notified = true;
  request.peer.write(
    JSON.stringify({ jsonrpc: "2.0", method: "session/taskAccepted", params: submission.receipt }) +
      "\n",
  );
}
async function fixture(
  version: "0.5" | "0.7" | "0.8" | "0.10" | "0.14" = "0.5",
  approvalSubscriptionError: -32601 | -32001 = -32601,
) {
  const initializeSchema = {
    "0.5": initializeV5ResponseSchema,
    "0.7": initializeV7ResponseSchema,
    "0.8": initializeV8ResponseSchema,
    "0.10": initializeV10ResponseSchema,
    "0.14": initializeCommandRulesResponseSchema,
  }[version];
  const parent = process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir();
  const root = await mkdtemp(join(parent, "c08draft-")),
    paths = daemonPaths(root);
  await mkdir(paths.directory, { recursive: true });
  observed.endpoints.add(paths.endpoint);
  vi.stubEnv("CODANT_DATA_DIR", root);
  vi.stubEnv("CODANT_CONFIG_FILE", join(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.toml"));
  vi.stubEnv("TEMP", root);
  vi.stubEnv("TMP", root);
  vi.stubEnv("NO_COLOR", "1");
  vi.spyOn(process, "cwd").mockReturnValue(root);
  const requests: Request[] = [];
  const wire: Request[] = [];
  const uploads = new Map<string, Upload>();
  const activeUploads = new Map<Socket, Upload>();
  const decoded: Submission[] = [];
  const f = {
    root,
    wire,
    uploads,
    decoded,
    swarmSeq: 0,
    holdInventory: false,
    holdApprovalSubscription: false,
    list: (method: string) => requests.filter(({ rpc }) => rpc.method === method),
    input: (request: Request) => {
      const submission = submissions.get(request);
      if (submission === undefined) throw new Error("Original wire input was not reassembled");
      return submission.input;
    },
  };
  const server = createServer((peer) => {
    observeClose(peer);
    peer.on("close", () => {
      if (!peer.closed) return;
      const upload = activeUploads.get(peer);
      if (upload !== undefined) {
        upload.closed = true;
        activeUploads.delete(peer);
      }
    });
    sockets.push(peer);
    let firstFrame = true;
    let health = false;
    const decoder = new JsonLineDecoder();
    peer.on("data", (bytes: Buffer) => {
      try {
        for (const frame of decoder.push(bytes)) {
          const rpc = JSON.parse(frame) as Request["rpc"],
            request = { peer, rpc };
          wire.push(request);
          if (firstFrame) {
            health = rpc.method === "daemon/initialize" && rpc.params.protocolVersion === "0.1";
            firstFrame = false;
          }
          if (health) {
            requests.push(request);
            if (rpc.method === "daemon/initialize") {
              expect(rpc.params).toEqual({ protocolVersion: "0.1" });
              reply(
                request,
                initializeResponseSchema.parse({
                  protocolVersion: "0.1",
                  serverVersion: "fixture",
                  instanceId: root,
                  capabilities: ["daemon/ping"],
                }),
              );
            } else if (rpc.method === "daemon/ping") {
              expect(rpc.params).toEqual({});
              reply(request, { instanceId: root });
            } else throw new Error("Health peer attempted a non-health operation");
            continue;
          }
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
          requests.push(request);
          if (
            version === "0.14" &&
            rpc.method === "daemon/initialize" &&
            (rpc.params.requestModelSetup === true || rpc.params.requestSessionModel === true)
          ) {
            peer.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                error: { code: -32001, message: "fixture opt-in unavailable" },
              }) + "\n",
            );
            continue;
          }
          if (rpc.method === "approval/subscribe") {
            if (f.holdApprovalSubscription) continue;
            peer.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                error: { code: approvalSubscriptionError, message: "remote-private-fixture" },
              }) + "\n",
            );
            continue;
          }
          if (rpc.method === "session/inputViewObserve") {
            peer.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                error: { code: -32601, message: "Method not found" },
              }) + "\n",
            );
            continue;
          }
          if (rpc.method === "session/input/open") {
            if (version !== "0.10" || activeUploads.has(peer))
              throw new Error("Original peer cannot open another upload");
            const source = sessionInputOpenParamsSchema.parse(rpc.params);
            const upload: Upload = {
              peer,
              transferId: randomUUID(),
              source,
              parts: [],
              offset: 0,
              consumed: false,
              closed: false,
            };
            uploads.set(upload.transferId, upload);
            activeUploads.set(peer, upload);
            reply(request, { transferId: upload.transferId, offset: 0 });
            continue;
          }
          if (rpc.method === "session/input/append") {
            const part = sessionInputAppendParamsSchema.parse(rpc.params);
            const upload = uploads.get(part.transferId);
            if (
              upload === undefined ||
              upload.peer !== peer ||
              upload.consumed ||
              upload.closed ||
              activeUploads.get(peer) !== upload ||
              part.offset !== upload.offset
            )
              throw new Error("Original upload identity or offset changed");
            const body = Buffer.from(part.dataB64, "base64");
            if (
              body.toString("base64") !== part.dataB64 ||
              body.length > 32768 ||
              upload.parts.length >= 1024 ||
              upload.offset + body.length > upload.source.bytes
            )
              throw new Error("Original upload is not bounded canonical data");
            upload.parts.push(body);
            upload.offset += body.length;
            if (upload.offset === upload.source.bytes) {
              const full = Buffer.concat(upload.parts);
              if (createHash("sha256").update(full).digest("hex") !== upload.source.sha256)
                throw new Error("Original upload digest changed");
              const input = sessionSendV6ParamsSchema.parse(
                JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(full)),
              );
              if (
                input.sessionId !== upload.source.sessionId ||
                input.submissionId !== upload.source.submissionId
              )
                throw new Error("Original upload ownership changed");
              upload.input = input;
            }
            reply(request, { transferId: upload.transferId, offset: upload.offset });
            continue;
          }
          if (rpc.method === "session/input/close") {
            const { transferId } = sessionInputCloseParamsSchema.parse(rpc.params);
            const upload = uploads.get(transferId);
            if (
              upload === undefined ||
              upload.peer !== peer ||
              upload.consumed ||
              upload.closed ||
              activeUploads.get(peer) !== upload
            )
              throw new Error("Original upload close does not own this peer");
            upload.closed = true;
            activeUploads.delete(peer);
            reply(request, { ok: true });
            continue;
          }
          if (rpc.method === "session/send" && version === "0.10") {
            const final = sessionSendTransferParamsSchema.parse(rpc.params);
            const upload = uploads.get(final.transferId);
            if (
              upload === undefined ||
              upload.peer !== peer ||
              upload.consumed ||
              upload.closed ||
              upload.input === undefined ||
              activeUploads.get(peer) !== upload ||
              upload.offset !== upload.source.bytes ||
              final.sessionId !== upload.source.sessionId ||
              final.submissionId !== upload.source.submissionId
            )
              throw new Error("Original final transfer is not complete or owned");
            const input = upload.input;
            if (decoded.some((entry) => entry.input.submissionId === input.submissionId))
              throw new Error("Attempted submission was replayed");
            upload.consumed = true;
            activeUploads.delete(peer);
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
            const submission = { input, receipt, notified: false };
            submissions.set(request, submission);
            decoded.push(submission);
          }
          if (rpc.method === "session/attach") {
            reply(request, {
              sessionId: String(rpc.params.sessionId),
              status: "idle",
              mode: "confirm",
            });
            continue;
          }
          if (
            ["session/start", "session/resume", "session/resumeSelection", "session/send"].includes(
              rpc.method,
            ) ||
            (f.holdInventory && ["mcp/list", "skills/catalog"].includes(rpc.method))
          )
            continue;
          if (rpc.method.startsWith("mcp/") || rpc.method.startsWith("skills/")) {
            const error = new Error(
              "Fixture forbids unselected inventory operation: " + rpc.method,
            );
            observed.failures.push(error);
            reply(request, error.message, true);
            continue;
          }
          reply(
            request,
            rpc.method === "daemon/initialize"
              ? initializeSchema.parse({
                  protocolVersion: version,
                  serverVersion: "0.0.1",
                  instanceId: root,
                  ...(version === "0.14" ? { permissionCeiling: { version: 1 } } : {}),
                  capabilities: [
                    "bus/subscribe",
                    "session/resume",
                    "session/resume-cwd",
                    "session/attach",
                    "session/state",
                    ...(version === "0.14" ? ["session/activity"] : []),
                    ...(version === "0.8" ? MCP_METHODS : []),
                    ...(version === "0.7" ? ["skills/catalog", "skills/set"] : []),
                    ...(version === "0.10"
                      ? [
                          "session/send-submission",
                          "session/taskAccepted",
                          "session/input/open",
                          "session/input/append",
                          "session/input/close",
                        ]
                      : []),
                  ],
                })
              : rpc.method === "daemon/ping"
                ? { instanceId: root }
                : rpc.method === "bus/subscribe"
                  ? { lastSeq: 0 }
                  : rpc.method === "swarm/snapshot"
                    ? { seq: f.swarmSeq, ants: [], tasks: [], pheromones: [] }
                    : rpc.method === "swarm/subscribe"
                      ? { subscribed: true, fromSeq: rpc.params.fromSeq ?? 0, replay: [] }
                      : rpc.method === "model/list"
                        ? { models: [{ alias: "fixture-model", isDefault: true }] }
                        : rpc.method === "mode/set"
                          ? { ok: true, mode: String(rpc.params.mode) }
                          : { ok: true },
          );
        }
      } catch (error) {
        observed.failures.push(error);
        peer.destroy();
      }
    });
  });
  servers.push(server);
  server.listen(paths.endpoint);
  await own(once(server, "listening"));
  return f;
}
async function request(f: Awaited<ReturnType<typeof fixture>>, method: string, index = 0) {
  await vi.waitFor(() =>
    expect(
      f.list(method)[index],
      `fixture waiting for ${method}[${index}]; received ${f.wire.length} RPCs; recent: ${f.wire
        .slice(-8)
        .map(({ rpc }) =>
          rpc.method === "daemon/initialize"
            ? `${rpc.method}(${String(rpc.params.protocolVersion)})`
            : rpc.method,
        )
        .join(", ")}`,
    ).toBeDefined(),
  );
  const value = f.list(method)[index];
  if (!value) throw new Error("fixture request missing");
  return value;
}
const draft = () => observed.props?.draftLines.map((line) => line.text).join("\n");
const messages = () => observed.props?.messages ?? [];
function mount(continueLast = false, rows = 24, workspaceRoot = "fixture", ascii = true) {
  const copy = new CopyController({
    copy: async () => {
      throw new Error("copy is not requested by this fixture");
    },
    close: async () => {},
  });
  const input = fakeStdin(),
    output = new StandardTarget(80, rows),
    errors = new StandardTarget(80, rows);
  for (const stream of [input, output, errors]) observeClose(stream);
  const closing = { current: false };
  const computerClose = { current: undefined as (() => Promise<void>) | undefined };
  const app = render(
    createElement(Root, {
      options: { animation: false, ascii, continueLast },
      version: "fixture",
      cwd: () => workspaceRoot,
      closing,
      computerClose,
      copy,
      onExit: () => undefined,
      onFatal: (error: unknown) => {
        observed.failures.push(error);
      },
    }),
    {
      stdin: input,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: errors as unknown as NodeJS.WriteStream,
      interactive: false,
      patchConsole: false,
      exitOnCtrlC: false,
    },
  );
  const exited = own(app.waitUntilExit());
  let stopped: Promise<void> | undefined;
  cleanups.push(
    () =>
      (stopped ??= own(
        (async () => {
          closing.current = true;
          app.unmount();
          const copyClosed = own(copy.close());
          const computerClosed =
            computerClose.current === undefined ? undefined : own(computerClose.current());
          await exited;
          for (const stream of [input, output, errors]) stream.destroy();
          await Promise.all([copyClosed, computerClosed]);
        })(),
      )),
  );
  return {
    type: async (text: string) => {
      input.write(text);
      await vi.waitFor(() => expect(draft()).toBe(text));
    },
    enter: () => {
      input.write("\r");
    },
    key: (key: string) => {
      input.write(key);
    },
  };
}
it.each([false, true])("Root continue sends resume, keeps failure honest: %s", async (fail) => {
  const f = await fixture(),
    ui = mount(true, 24, "fixture", !fail);
  await vi.waitFor(() =>
    expect(f.list("session/start").length + f.list("session/resumeSelection").length).toBe(1),
  );
  expect(f.list("session/resumeSelection")).toHaveLength(1);
  expect(f.list("session/resume")).toHaveLength(0);
  expect(f.list("session/start")).toHaveLength(0);
  const resume = await request(f, "session/resumeSelection");
  expect(resume.rpc.params).toEqual({ cwd: f.root });
  reply(
    resume,
    fail
      ? "fixture resume rejected"
      : {
          sessionId: "restored-session",
          restored: 1,
          preview: [{ role: "user", text: "PRIOR" }],
          selection: "cold",
        },
    fail,
  );
  await vi.waitFor(() =>
    expect(messages().some((m) => m.text.includes(fail ? "恢复会话失败" : "PRIOR"))).toBe(true),
  );
  await ui.type("NEXT DRAFT");
  ui.enter();
  if (fail) {
    await vi.waitFor(() =>
      expect(messages().some((m) => m.text.includes("草稿已保留"))).toBe(true),
    );
    expect(draft()).toBe("NEXT DRAFT");
    expect(f.list("session/send")).toHaveLength(0);
    expect(observed.props?.daemon?.sessionId).toBeUndefined();
    expect(f.list("session/attach")).toHaveLength(0);
  } else {
    const attached = await request(f, "session/attach");
    expect(attached.rpc.params).toEqual({ sessionId: "restored-session" });
    expect(observed.props?.daemon?.sessionId).toBe("restored-session");
    const send = await request(f, "session/send");
    expect(send.rpc.params).toEqual({ sessionId: "restored-session", text: "NEXT DRAFT" });
    reply(send, { reply: "DONE" });
    await vi.waitFor(() => expect(messages().some((m) => m.text === "DONE")).toBe(true));
  }
  expect(f.list("session/start")).toHaveLength(0);
});
it("Root retains startup text and image, transfers once, and never clears a later draft", async () => {
  const f = await fixture("0.10"),
    ui = mount(false, 24, f.root),
    start = await request(f, "session/start");
  expect(observed.props?.cwd).toBe(f.root);
  // Complete PNG shared with image-paste-entry.test.tsx; the original signature stays exact.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "base64",
  );
  expect(png.subarray(0, 8)).toEqual(Buffer.from("89504e470d0a1a0a", "hex"));
  const image = {
    mime: "image/png" as const,
    dataB64: png.toString("base64"),
    detail: "auto" as const,
  };
  const attachment = { ...image, name: "image.png", label: "image.png", sizeBytes: png.length };
  await writeFile(join(f.root, "image.png"), png, { flag: "wx" });
  await ui.type("/image image.png");
  ui.enter();
  await vi.waitFor(() => expect(observed.props?.pendingImages).toEqual([attachment]));
  await ui.type("FIRST DRAFT");
  ui.enter();
  await vi.waitFor(() =>
    expect(messages().some((m) => /草稿(?:已|及附件)保留|无法发送/.test(m.text))).toBe(true),
  );
  expect(draft()).toBe("FIRST DRAFT");
  expect(observed.props?.pendingImages).toEqual([attachment]);
  expect(messages().filter((m) => m.kind === "user")).toHaveLength(0);
  expect(f.list("session/send")).toHaveLength(0);
  const model = observed.model;
  if (!model) throw new Error("actual Root frame missing");
  const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
    columns: 80,
  });
  expect(frame).toContain("FIRST DRAFT");
  expect(frame).toMatchSnapshot();
  reply(start, { sessionId: "active-session" });
  await vi.waitFor(() => expect(observed.props?.daemon?.sessionId).toBe("active-session"));
  ui.enter();
  const first = await request(f, "session/send");
  const firstInput = f.input(first);
  expect(Object.keys(first.rpc.params).sort()).toEqual(["sessionId", "submissionId", "transferId"]);
  expect(first.rpc.params).toMatchObject({
    sessionId: "active-session",
    submissionId: firstInput.submissionId,
  });
  expect(firstInput).toEqual({
    sessionId: "active-session",
    submissionId: firstInput.submissionId,
    intent: "message",
    text: "FIRST DRAFT",
    images: [image],
  });
  expect(draft()).toBe("FIRST DRAFT");
  expect(messages().filter((m) => m.kind === "user")).toHaveLength(0);
  expect(Buffer.from(firstInput.images?.[0]?.dataB64 ?? "", "base64")).toEqual(png);
  accept(first);
  await vi.waitFor(() => expect(draft()).toBe(""));
  expect(observed.props?.pendingImages).toEqual([]);
  expect(messages().filter((m) => m.kind === "user" && m.text === "FIRST DRAFT")).toHaveLength(1);
  await ui.type("/image image.png");
  ui.enter();
  await vi.waitFor(() => expect(observed.props?.pendingImages).toEqual([attachment]));
  await ui.type("SECOND DRAFT");
  ui.enter();
  await vi.waitFor(() =>
    expect(messages().some((m) => m.text === "SECOND DRAFT" && m.kind === "user")).toBe(true),
  );
  expect(draft()).toBe("");
  expect(observed.props?.pendingImages).toEqual([]);
  expect(f.list("session/send")).toHaveLength(1);
  await ui.type("UNSENT DRAFT");
  reply(first, { reply: "FIRST DONE" });
  const second = await request(f, "session/send", 1);
  const secondInput = f.input(second);
  expect(Object.keys(second.rpc.params).sort()).toEqual([
    "sessionId",
    "submissionId",
    "transferId",
  ]);
  expect(second.rpc.params).toMatchObject({
    sessionId: "active-session",
    submissionId: secondInput.submissionId,
  });
  expect(secondInput).toEqual({
    sessionId: "active-session",
    submissionId: secondInput.submissionId,
    intent: "message",
    text: "SECOND DRAFT",
    images: [image],
  });
  expect(secondInput.submissionId).not.toBe(firstInput.submissionId);
  expect(second.rpc.params.transferId).not.toBe(first.rpc.params.transferId);
  expect(Buffer.from(secondInput.images?.[0]?.dataB64 ?? "", "base64")).toEqual(png);
  reply(second, { reply: "SECOND DONE" });
  await vi.waitFor(() => expect(messages().some((m) => m.text === "SECOND DONE")).toBe(true));
  expect(draft()).toBe("UNSENT DRAFT");
  expect(f.list("session/send")).toHaveLength(2);
  expect(f.list("session/input/open")).toHaveLength(2);
  expect(f.list("session/input/append")).toHaveLength(2);
  expect(f.decoded).toHaveLength(2);
  expect([...f.uploads.values()].every((upload) => upload.consumed)).toBe(true);
  expect(messages().filter((m) => m.kind === "user")).toHaveLength(2);
});

it.each(["mcp", "skills"])(
  "daemon inventory Root distinguishes %s failures from true empty lists",
  async (kind) => {
    const f = await fixture(kind === "mcp" ? "0.8" : "0.7"),
      ui = mount(false, 24, f.root);
    reply(await request(f, "session/start"), { sessionId: "inventory-session" });
    await vi.waitFor(() => expect(observed.props?.daemon?.sessionId).toBe("inventory-session"));
    f.holdInventory = true;
    const method = kind === "mcp" ? "mcp/list" : "skills/catalog",
      empty = kind === "mcp" ? "未配置MCP服务器" : "当前范围没有技能";
    const state = () => (kind === "mcp" ? observed.props?.mcp?.state : observed.props?.skills);
    const data = () =>
      kind === "mcp"
        ? observed.props?.mcp?.state.servers.data
        : observed.props?.skills?.catalog?.data;
    const hash = "a".repeat(64);
    const catalog = {
      version: hash,
      configVersion: "1",
      globalEnabled: true,
      complete: true,
      namespaces: [
        { scope: "project", enumerated: true },
        { scope: "user", enumerated: true },
        { scope: "builtin", enumerated: true },
      ],
    };
    const emptyPage =
      kind === "mcp"
        ? mcpListResponseSchema.parse({ data: [], viewHash: hash, total: 0 })
        : skillsCatalogResponseSchema.parse({ ...catalog, data: [] });
    const validPage =
      kind === "mcp"
        ? mcpListResponseSchema.parse({
            data: [
              {
                serverId: "fixture-mcp",
                name: "VISIBLE_MCP",
                nameTruncated: false,
                transport: "stdio",
                status: "connected",
                enabled: true,
                operation: 0,
                inspectionOnly: false,
                counts: {
                  discovered: 2,
                  headerRejected: 0,
                  schemaRejected: 0,
                  filtered: 0,
                  nameRejected: 0,
                  available: 2,
                },
              },
            ],
            viewHash: hash,
            total: 1,
          })
        : skillsCatalogResponseSchema.parse({
            ...catalog,
            data: [
              {
                kind: "skill",
                recordId: hash,
                name: "VISIBLE_SKILL",
                scope: "project",
                description: "fixture skill",
                allowImplicit: false,
                sourcePath: join(f.root, "fixture-skill", "SKILL.md"),
                status: "active",
                enabled: true,
                configuredDisabled: false,
              },
            ],
          });
    await ui.type(`/${kind}`);
    ui.enter();
    const first = await request(f, method);
    expect(first.rpc.params).toEqual(
      kind === "mcp" ? { limit: 20 } : { workspaceRoot: f.root, limit: 20 },
    );
    reply(first, "INVENTORY_FAILED", true);
    await vi.waitFor(() =>
      expect(state()).toMatchObject({
        loading: false,
        stale: true,
        notice:
          kind === "mcp"
            ? "daemon返回MCP管理错误；按r核实当前状态、配置和原连接，不自动重发"
            : expect.stringContaining("INVENTORY_FAILED"),
      }),
    );
    expect(kind === "mcp" ? observed.props?.mcpOpen : observed.props?.skillOpen).toBe(true);
    expect(
      kind === "mcp" ? observed.props?.mcp?.state.servers.total : observed.props?.skills?.catalog,
    ).toBeUndefined();
    const errorFrame = frame();
    expect(errorFrame).toContain(kind === "mcp" ? "daemon返回MCP管理错误" : "INVENTORY_FAILED");
    expect(errorFrame).not.toContain(empty);
    const firstNotice = state()?.notice;
    ui.key("r");
    reply(
      await request(f, method, 1),
      kind === "mcp"
        ? { data: [{ name: "DO_NOT_RENDER_RAW" }], viewHash: hash, total: 1 }
        : { ...catalog, data: [{ name: "DO_NOT_RENDER_RAW" }] },
    );
    await vi.waitFor(() => {
      expect(state()).toMatchObject({ loading: false, stale: true });
      expect(state()?.notice).not.toBe(firstNotice);
    });
    if (kind === "mcp")
      expect(state()?.notice).toBe("MCP视图或响应已变化；按Home重新取得完整当前视图");
    expect(
      kind === "mcp" ? observed.props?.mcp?.state.servers.total : observed.props?.skills?.catalog,
    ).toBeUndefined();
    expect(frame()).not.toContain("DO_NOT_RENDER_RAW");
    expect(frame()).not.toContain(empty);
    ui.key("r");
    reply(await request(f, method, 2), emptyPage);
    await vi.waitFor(() => expect(state()).toMatchObject({ loading: false, stale: false }));
    expect(data()).toEqual([]);
    if (kind === "mcp") expect(observed.props?.mcp?.state.servers.total).toBe(0);
    else expect(observed.props?.skills?.catalog?.complete).toBe(true);
    expect(frame()).toContain(empty);
    ui.key("r");
    reply(await request(f, method, 3), validPage);
    await vi.waitFor(() =>
      expect(data()).toMatchObject([{ name: kind === "mcp" ? "VISIBLE_MCP" : "VISIBLE_SKILL" }]),
    );
    expect(state()).toMatchObject({ loading: false, stale: false });
    expect(frame()).toContain(kind === "mcp" ? "VISIBLE_MCP" : "VISIBLE_SKILL");
    expect(f.list(method)).toHaveLength(4);
    expect(f.list("mcp/status")).toHaveLength(0);
    expect(f.list("skills/list")).toHaveLength(0);
    expect(
      f.wire.filter(
        ({ rpc }) =>
          (rpc.method.startsWith("mcp/") || rpc.method.startsWith("skills/")) &&
          rpc.method !== method,
      ),
    ).toHaveLength(0);
    expect(f.list("session/send")).toHaveLength(0);
    expect(errorFrame).toMatchSnapshot();
  },
);

function notify(
  request: Request,
  turnId: string,
  seq: number,
  type: SessionEventWire["type"],
  fields: Partial<SessionEventWire> = {},
): void {
  request.peer.write(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/event",
      params: {
        sessionId: "event-session",
        turnId,
        seq,
        type,
        at: 1,
        ...fields,
      },
    }) + "\n",
  );
}
async function beginTurn() {
  const f = await fixture(),
    ui = mount(false, 16);
  reply(await request(f, "session/start"), { sessionId: "event-session" });
  await vi.waitFor(() => expect(observed.props?.daemon?.sessionId).toBe("event-session"));
  expect((await request(f, "swarm/subscribe")).rpc.params).toEqual({ fromSeq: 0 });
  await ui.type("QUESTION");
  ui.enter();
  return { f, ui, sending: await request(f, "session/send") };
}
function frame(): string {
  const model = observed.model;
  if (!model) throw new Error("actual Root event frame missing");
  return renderToString(createElement(TuiView, { model, accent: undefined }), { columns: 80 });
}

it("DDD31 Root shows approval subscription failure and preserves the unsent draft", async () => {
  const f = await fixture("0.5", -32001);
  const ui = mount(false, 24, "fixture", false);
  await ui.type("原草稿保留");
  await vi.waitFor(
    () =>
      expect(messages().some((message) => message.text.includes("审批终态订阅未确认"))).toBe(true),
    { timeout: 5000 },
  );
  await vi.waitFor(() => expect(observed.props?.daemon?.status).toBe("disconnected"));
  expect(draft()).toBe("原草稿保留");
  expect(f.list("bus/subscribe")).toHaveLength(0);
  expect(f.list("session/start")).toHaveLength(0);
  expect(f.list("session/send")).toHaveLength(0);
  const output = frame();
  expect(output).toContain("审批终态订阅未确认");
  expect(output).not.toContain("remote-private-fixture");
  expect(output).toMatchInlineSnapshot(`
    "码蚁 / codant · 工作区 fixture
    daemon 已断开 · /status
    最近探测成功 · /status
         ▄    ▄   ▄          ▄   ▄  ▄           ▄  ▄   ▄          ▄   ▄    ▄
      ▀▄  ▀█    █▀▄▄▄    ▀▄   █    █ ▄▄▄    ▀▄   █    █ ▄▄▄    ▀▄  ▀█    █▀▄▄▄
       ████▄████▄█████▄   ████▄████▄█████▄   ████▄████▄█████▄   ████▄████▄█████▄
      ▄█▀▀ ▄ ▀  ▄▀▀█▀▀   ▄█▀▀ ▄ ▀  ▄▀▀█▀▀   ▄█▀▀ ▄ ▀  ▄▀▀█▀▀   ▄█▀▀ ▄ ▀  ▄▀▀█▀▀
         ▀▀  █   ▀▀         ▀▀   █  ▀▀          ▀   █  ▀           ▀  █   ▀

                                          █               █
                                          █               █
                           ████  ███   ████  ███  ████  █████
                          █     █   █ █   █     █ █   █   █
                          █     █   █ █   █  ████ █   █   █
                          █     █   █ █   █ █   █ █   █   █ █
                           ████  ███   ████  ████ █   █    █

    · 连接失败：审批终态订阅未确认；请检查后台服务后重试。

    ───────────────────────────────────────────────────────────────────────────────
    队列状态未确认
    > 原草稿保留
    Ctrl+N 换行 · Ctrl+G 帮助 · /mode 权限 · Ctrl+P 粘贴模式 · Ctrl+R 探测"
  `);
  ui.enter();
  await vi.waitFor(() =>
    expect(messages().some((message) => message.text.includes("内容未发送，草稿已保留"))).toBe(
      true,
    ),
  );
  expect(draft()).toBe("原草稿保留");
  expect(f.list("session/send")).toHaveLength(0);
});

it("DDD02 ASCII displays a disconnected send refusal and keeps the original draft", async () => {
  const f = await fixture("0.5", -32001),
    ui = mount(false, 24, f.root);
  await vi.waitFor(() => expect(observed.props?.daemon?.status).toBe("disconnected"));
  const original = "原草稿保留";
  await ui.type(original);
  ui.enter();
  const notice = "Daemon is disconnected. Message not sent. Draft kept.";
  await vi.waitFor(() => expect(frame()).toContain(notice));
  const output = frame();
  expect(output.split("\n").find((line) => line.includes(notice))).toMatchInlineSnapshot(
    `"- Daemon is disconnected. Message not sent. Draft kept."`,
  );
  expect(output).toContain(`> ${original}`);
  expect(draft()).toBe(original);
  expect(messages().filter((message) => message.kind === "user")).toHaveLength(0);
  for (const method of ["session/start", "session/send", "session/input", "session/input/open"])
    expect(f.list(method)).toHaveLength(0);
});

async function beginImageSubmission(original: string) {
  const f = await fixture("0.10"),
    ui = mount(false, 24, f.root);
  reply(await request(f, "session/start"), { sessionId: "active-session" });
  await vi.waitFor(() => expect(observed.props?.daemon?.sessionId).toBe("active-session"));
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    "base64",
  );
  await writeFile(join(f.root, "image.png"), png, { flag: "wx" });
  await ui.type("/image image.png");
  ui.enter();
  await vi.waitFor(() => expect(observed.props?.pendingImages).toHaveLength(1));
  const attachments = observed.props?.pendingImages;
  await ui.type(original);
  ui.enter();
  const sending = await request(f, "session/send");
  const input = f.input(sending);
  expect(input.text).toBe(original);
  expect(input.images?.[0]?.dataB64).toBe(png.toString("base64"));
  return { f, ui, sending, input, attachments };
}

it("DDD09 sender ASCII displays unknown acceptance and never resends the original draft", async () => {
  const original = "请保留这份原稿";
  const { f, ui, sending, input, attachments } = await beginImageSubmission(original);
  const waiting = "Waiting for daemon acceptance.";
  await vi.waitFor(() => expect(frame()).toContain(waiting));
  const waitingFrame = frame(),
    waitingLines = waitingFrame.split("\n"),
    waitingIndex = waitingLines.findIndex((line) => line.includes(waiting));
  expect(waitingLines[waitingIndex + 1]?.trim()).toBe(`Submission: ${input.submissionId}`);
  expect(waitingFrame).not.toContain("Accepted by daemon.");
  expect(observed.props?.daemon?.busy).toBe(true);
  reply(sending, "FIXTURE_UNKNOWN", true);

  const notice = "Submission result unknown. Draft and attachments kept. No automatic resend.";
  const hold = "Daemon acceptance is unknown. An empty lookup does not confirm failure.";
  const lookup = `Check: /ants --submission ${input.submissionId}`;
  await vi.waitFor(() => expect(frame()).toContain(hold));
  const output = frame();
  const lines = output.split("\n");
  expect(lines.find((line) => line.includes(notice))).toMatchInlineSnapshot(
    `"- Submission result unknown. Draft and attachments kept. No automatic resend."`,
  );
  const holdIndex = lines.findIndex((line) => line.includes(hold));
  expect(lines[holdIndex]).toMatchInlineSnapshot(
    `"- Daemon acceptance is unknown. An empty lookup does not confirm failure."`,
  );
  expect(lines[holdIndex + 1]?.trim()).toBe(lookup);
  expect(output).toContain("/resume");
  expect(output).not.toContain("原会话提交结果未确认");
  expect(output).toContain(`> ${original}`);

  ui.enter();
  await vi.waitFor(() =>
    expect(frame()).toContain("Previous submission is unconfirmed. It will not be resent."),
  );
  expect(frame()).toContain(lookup);
  expect(draft()).toBe(original);
  expect(observed.props?.pendingImages).toEqual(attachments);
  expect(messages().filter((message) => message.kind === "user")).toHaveLength(0);
  expect(f.list("session/send")).toHaveLength(1);
  expect(f.list("session/input/open")).toHaveLength(1);
  expect(f.list("session/input/close")).toHaveLength(0);
  expect([...f.uploads.values()].every((upload) => upload.consumed)).toBe(true);
});

it("DDD09 sender ASCII keeps the confirmed task identity when final status is unknown", async () => {
  const original = "已经受理的原稿";
  const { f, sending } = await beginImageSubmission(original);
  const receipt = submissions.get(sending)?.receipt;
  if (receipt === undefined) throw new Error("fixture did not record the original receipt");
  accept(sending);
  await vi.waitFor(() => expect(frame()).toContain(`View: /ants ${receipt.taskId}`));
  expect(draft()).toBe("");

  reply(sending, "FIXTURE_UNKNOWN", true);
  const hold = "Task accepted. Final status is unconfirmed.";
  await vi.waitFor(() => expect(frame()).toContain(hold));
  const output = frame(),
    lines = output.split("\n"),
    holdIndex = lines.findIndex((line) => line.includes(hold));
  expect(lines[holdIndex]).toMatchInlineSnapshot(`"- Task accepted. Final status is unconfirmed."`);
  expect(lines[holdIndex + 1]?.trim()).toBe(`Check: /ants ${receipt.taskId}`);
  expect(output).toContain("/resume");
  expect(output).not.toContain("Daemon acceptance is unknown.");
  expect(output).not.toContain(`Check: /ants --submission ${receipt.submissionId}`);
  expect(draft()).toBe("");
  expect(observed.props?.pendingImages).toHaveLength(0);
  expect(
    messages()
      .filter((message) => message.kind === "user")
      .map((message) => message.text),
  ).toEqual([original]);
  expect(f.list("session/send")).toHaveLength(1);
});

it("DDD09 sender ASCII distinguishes a pending receipt from unknown acceptance", async () => {
  const original = "等待后台受理的原稿";
  const { f, sending, input, attachments } = await beginImageSubmission(original);
  reply(sending, {
    status: "pending",
    sessionId: input.sessionId,
    submissionId: input.submissionId,
  });

  const notice = "The daemon has not returned a task ID yet.";
  await vi.waitFor(() => expect(frame()).toContain(notice));
  const output = frame(),
    lines = output.split("\n"),
    noticeIndex = lines.findIndex((line) => line.includes(notice));
  expect(lines[noticeIndex]).toMatchInlineSnapshot(
    `"- The daemon has not returned a task ID yet."`,
  );
  expect(lines[noticeIndex + 1]?.trim()).toBe(`Check: /ants --submission ${input.submissionId}`);
  expect(output).toContain("Original submission is waiting for daemon acceptance.");
  expect(output).not.toContain("Daemon acceptance is unknown.");
  expect(output).not.toContain("Submission result unknown.");
  expect(output).not.toContain("Accepted by daemon.");
  expect(draft()).toBe(original);
  expect(observed.props?.pendingImages).toEqual(attachments);
  expect(messages().filter((message) => message.kind === "user")).toHaveLength(0);
  expect(f.list("session/send")).toHaveLength(1);
});

it("DDD33 0.14 partial queue capability stays accurate in the actual queue panel on disconnect", async () => {
  const f = await fixture("0.14"),
    ui = mount(false, 24);
  const start = await request(f, "session/start");
  reply(start, { sessionId: "queue-capability-session" });
  await vi.waitFor(() =>
    expect(observed.props?.daemon?.sessionId).toBe("queue-capability-session"),
  );
  expect(
    f.list("daemon/initialize").some((entry) => entry.rpc.params.protocolVersion === "0.14"),
  ).toBe(true);
  expect(observed.props?.daemon?.permissionMode).toBe("confirm");
  await ui.type("/queue");
  ui.enter();
  await vi.waitFor(() => expect(frame()).toContain("共享输入队列 · 当前连接"));
  expect(frame()).toContain("当前连接未提供完整共享队列能力");
  expect(frame()).not.toContain("queue-capability-session");
  expect(frame()).not.toContain("旧版");
  expect(frame()).not.toContain("原现场已变化");
  expect(frame()).toMatchInlineSnapshot(`
    "共享输入队列 · 当前连接
    当前连接未提供完整共享队列能力
    当前无可用队列操作。

    当前连接未提供完整共享队列能力
    > 输入任务草稿或 /help
    Esc返回"
  `);
  expect(f.list("session/activity")).toHaveLength(0);

  const originalPeer = (await request(f, "bus/subscribe")).peer;
  f.holdApprovalSubscription = true;
  originalPeer.destroy();
  await vi.waitFor(() => expect(observed.props?.daemon?.status).not.toBe("connected"));
  await vi.waitFor(() => expect(frame()).not.toContain("当前连接未提供完整共享队列能力"));
  expect(observed.props?.daemon?.permissionMode).toBe("confirm");
  for (const method of ["session/send", "session/input", "session/inputUpload/open"])
    expect(f.list(method)).toHaveLength(0);
});

it("DDD33 unavailable queue mode keeps the exact command draft and permissions", async () => {
  const f = await fixture("0.14"),
    ui = mount(false, 24);
  reply(await request(f, "session/start"), { sessionId: "queue-capability-session" });
  await vi.waitFor(() =>
    expect(observed.props?.daemon?.sessionId).toBe("queue-capability-session"),
  );
  const command = "/queue mode steer";
  await ui.type(command);
  ui.enter();
  await vi.waitFor(() => expect(frame()).toContain("当前队列未就绪，发送方式未改变；原稿保留"));
  expect(draft()).toBe(command);
  expect(observed.props?.daemon?.permissionMode).toBe("confirm");
  expect(f.list("session/activity")).toHaveLength(0);
  for (const method of ["session/send", "session/input", "session/inputUpload/open"])
    expect(f.list(method)).toHaveLength(0);
});

it("DDD09 Root reports missing process events during a failed turn", async () => {
  const { sending } = await beginTurn();
  const sendPromise = vi.mocked(TuiDaemonClient.prototype.sessionSend).mock.results.at(-1)?.value;
  if (sendPromise === undefined) throw new Error("original session send promise missing");
  const warning = "部分过程事件未收到；请在任务结束后查看状态或会话历史";
  notify(sending, "gap-turn", 1, "turn/started");
  notify(sending, "gap-turn", 3, "model/text-delta", { delta: "PARTIAL" });
  notify(sending, "gap-turn", 5, "tool/started", { tool: "read_file" });
  await vi.waitFor(() =>
    expect(
      messages().some((message) => message.kind === "tool" && message.text.includes("read_file")),
    ).toBe(true),
  );
  expect(observed.props?.daemon?.busy).toBe(true);
  expect(messages().filter((message) => message.text.includes(warning))).toHaveLength(1);
  const output = frame();
  expect(output).toContain(warning);
  expect(output).not.toContain("最终回复不受影响");
  expect(output).toMatchSnapshot();
  notify(sending, "gap-turn", 6, "turn/failed", { error: "MODEL_FAILED" });
  await vi.waitFor(() =>
    expect(messages().some((message) => message.text.includes("轮次失败：MODEL_FAILED"))).toBe(
      true,
    ),
  );
  expect(frame()).toContain("轮次失败：MODEL_FAILED");
  expect(messages().find((message) => message.kind === "tool")).toMatchObject({
    toolState: "error",
  });
  reply(sending, "MODEL_FAILED", true);
  await expect(sendPromise).rejects.toThrow("MODEL_FAILED");
  await vi.waitFor(() => expect(observed.props?.daemon?.busy).toBe(false));
  expect(messages().filter((message) => message.text.includes(warning))).toHaveLength(1);
  expect(
    messages().filter((message) => message.text.includes("轮次失败：MODEL_FAILED")),
  ).toHaveLength(1);
});

it("DDD09 Root seals interrupted text and tools before its marker and ignores late events", async () => {
  const { f, ui, sending } = await beginTurn();
  notify(sending, "interrupted", 1, "turn/started");
  notify(sending, "interrupted", 2, "model/text-delta", { delta: "BEFORE TOOL" });
  notify(sending, "interrupted", 3, "tool/started", { tool: "read_file" });
  notify(sending, "interrupted", 4, "model/text-delta", { delta: "LAST PARTIAL" });
  notify(sending, "interrupted", 5, "turn/interrupted");
  await vi.waitFor(() => expect(messages().some((m) => m.text.includes("轮次已中断"))).toBe(true));
  expect(messages().filter((m) => m.streaming || m.toolState === "running")).toHaveLength(0);
  expect(messages().find((m) => m.kind === "tool")).toMatchObject({ toolState: "interrupted" });
  expect(messages().findIndex((m) => m.text === "LAST PARTIAL")).toBeLessThan(
    messages().findIndex((m) => m.text.includes("轮次已中断")),
  );
  const output = frame();
  expect(output).toContain("LAST PARTIAL");
  expect(output).toContain("已中断");
  expect(output).not.toContain("▌");
  expect(output).not.toContain("read_file…");
  expect(output).toMatchSnapshot();
  reply(sending, { reply: "DO_NOT_RENDER" });
  await vi.waitFor(() => expect(observed.props?.daemon?.busy).toBe(false));
  expect(draft()).toBe("QUESTION");
  for (let index = 0; index < "QUESTION".length; index += 1) ui.key("\u007f");
  await vi.waitFor(() => expect(draft()).toBe(""));
  await ui.type("NEXT");
  ui.enter();
  const next = await request(f, "session/send", 1);
  for (const [index, type] of [
    "turn/interrupted",
    "turn/completed",
    "search/started",
    "tool/started",
    "model/text-delta",
  ].entries())
    notify(next, "interrupted", index + 6, type as SessionEventWire["type"], {
      reply: "LATE",
      tool: "late",
      delta: "LATE",
    });
  reply(next, { reply: "NEXT DONE" });
  await vi.waitFor(() => expect(messages().some((m) => m.text === "NEXT DONE")).toBe(true));
  expect(messages().filter((m) => m.text.includes("轮次已中断"))).toHaveLength(1);
  expect(messages().some((m) => /DO_NOT_RENDER|LATE|late/.test(m.text))).toBe(false);
  expect(observed.props?.daemon?.busy).toBe(false);
});

it.each(["auto", undefined] as const)(
  "DDD09 Root keeps the original request busy after compact failure (reason=%s)",
  async (reason) => {
    const { sending } = await beginTurn();
    notify(sending, "original-turn", 1, "turn/started");
    notify(sending, "compact-turn", 1, "compact/started", { reason });
    await vi.waitFor(() => expect(observed.props?.daemon?.phase).toContain("压缩"));
    notify(sending, "compact-turn", 2, "compact/failed", { reason, error: "COMPACT_FAILED" });
    await vi.waitFor(() =>
      expect(messages().some((message) => message.text.includes("COMPACT_FAILED"))).toBe(true),
    );
    expect(observed.props?.daemon?.busy).toBe(true);
    expect(observed.props?.daemon?.phase).toBe("正在处理…");
    const output = frame();
    expect(output).toContain("COMPACT_FAILED");
    expect(output).toMatchSnapshot();
    notify(sending, "original-turn", 2, "model/started");
    reply(sending, { reply: "ORIGINAL CONTINUED" });
    await vi.waitFor(() => expect(observed.props?.daemon?.busy).toBe(false));
    expect(messages().some((message) => message.text === "ORIGINAL CONTINUED")).toBe(true);
  },
);

it.each([false, true])(
  "DDD09 Root uses RPC authority after partial events (empty completion=%s)",
  async (completion) => {
    const { f, ui, sending } = await beginTurn();
    notify(sending, "partial", 1, "turn/started");
    notify(sending, "partial", 2, "model/text-delta", { delta: "DRAFT" });
    notify(sending, "compact", 1, "compact/started");
    notify(sending, "compact", 2, "compact/completed");
    notify(sending, "partial", 3, "model/completed", {
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    notify(sending, "partial", 3, "model/completed", {
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    if (completion) notify(sending, "partial", 4, "turn/completed");
    reply(sending, { reply: "AUTHORITATIVE" });
    await vi.waitFor(() => expect(messages().some((m) => m.text === "AUTHORITATIVE")).toBe(true));
    const assistants = messages().filter((m) => m.kind === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({
      text: "AUTHORITATIVE",
      turnId: "partial",
      streaming: false,
      turnClosed: true,
    });
    expect(messages().some((m) => m.text.includes("部分过程事件未收到"))).toBe(false);
    if (!completion) {
      const output = frame();
      expect(output).toContain("AUTHORITATIVE");
      expect(output).not.toContain("DRAFT");
      expect(output).not.toContain("▌");
      expect(output).toMatchSnapshot();
    }
    await ui.type("/usage");
    ui.enter();
    const unsupported = "daemon未支持原票据用量，请升级并重新连接。";
    await vi.waitFor(() => expect(messages().some((m) => m.text.includes(unsupported))).toBe(true));
    expect(messages().find((m) => m.text.includes(unsupported))?.text).toContain(
      "未取得原用量快照；输入、输出和额度未知。",
    );
    expect(messages().some((m) => /本轮\/累计|输入 10 · 输出 5 · 1 轮/u.test(m.text))).toBe(false);
    expect(f.list("session/usage")).toHaveLength(0);
    notify(sending, "partial", 5, "turn/completed", { reply: "LATE" });
    notify(sending, "partial", 6, "search/started", { query: "LATE" });
    f.swarmSeq = 1;
    sending.peer.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "swarm/event",
        params: {
          seq: 1,
          type: "ant/spawned",
          antId: "BARRIER",
          caste: "scout",
          depth: 1,
          agentPath: "fixture",
        },
      }) + "\n",
    );
    await vi.waitFor(() => expect(messages().some((m) => m.text.includes("BARRIER"))).toBe(true));
    expect(messages().some((m) => m.text.includes("LATE"))).toBe(false);
    expect(observed.props?.daemon?.busy).toBe(false);
  },
);

it("DDD09 Root keeps hosted search inside the same model draft without duplicate text", async () => {
  const { sending } = await beginTurn();
  notify(sending, "search", 1, "turn/started");
  notify(sending, "search", 2, "model/text-delta", { delta: "BEFORE " });
  notify(sending, "search", 3, "search/started", { query: "fixture" });
  notify(sending, "search", 4, "search/completed", {
    query: "fixture",
    resultCount: 1,
    searchStatus: "ok",
  });
  notify(sending, "search", 5, "model/text-delta", { delta: "AFTER" });
  notify(sending, "search", 6, "model/completed");
  notify(sending, "search", 7, "turn/completed", { reply: "BEFORE AFTER" });
  reply(sending, { reply: "BEFORE AFTER" });
  await vi.waitFor(() =>
    expect(
      messages()
        .filter((m) => m.kind === "assistant")
        .map((m) => m.text)
        .join(""),
    ).toBe("BEFORE AFTER"),
  );
  expect(messages().filter((m) => m.kind === "assistant")).toHaveLength(2);
  expect(messages().findIndex((m) => m.kind === "assistant")).toBeLessThan(
    messages().findIndex((m) => m.kind === "tool"),
  );
  expect(messages().find((m) => m.kind === "tool")?.toolState).toBeUndefined();
  expect(
    messages()
      .filter((m) => m.kind === "tool")
      .at(-1),
  ).toMatchObject({ toolState: "done" });
  expect(observed.props?.daemon?.busy).toBe(false);
  const output = frame();
  expect(output.match(/BEFORE/g)).toHaveLength(1);
  expect(output).toContain("1 条结果");
  expect(output).not.toContain("▌");
  expect(output).toMatchSnapshot();
});

it("renders an old daemon search failure as failed or unconfirmed, not certain failure", async () => {
  const { sending } = await beginTurn();
  notify(sending, "legacy-search", 1, "turn/started");
  notify(sending, "legacy-search", 2, "search/completed", {
    query: "fixture",
    searchStatus: "failed",
    error: "旧结果",
  });
  notify(sending, "legacy-search", 3, "turn/completed", { reply: "done" });
  reply(sending, { reply: "done" });
  await vi.waitFor(() =>
    expect(messages().some((message) => message.text.includes("失败或状态未确认"))).toBe(true),
  );
  const row = messages().find((message) => message.text.includes("失败或状态未确认"));
  expect(row?.toolState).toBeUndefined();
});
