import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Protocol from "@codant/api/protocol";
import { createPlanClient } from "@codant/api/plan-client";
import { LocalImageInputs } from "@codant/api/local-image-input";
import { modelListFixture } from "./model-list-fixture.js";
import type {
  MemoryCatalogParams,
  MemoryCatalogResponse,
  MemoryReadParams,
  MemoryReadResponse,
  SessionEventWire,
} from "@codant/api/protocol";
import type { ScreenModel, ScreenProps } from "../../src/tui/view.js";
import type * as ConnectionModule from "../../src/tui/connection.js";
import type * as DaemonModule from "../../src/tui/useDaemon.js";
import type * as ViewModule from "../../src/tui/view.js";
import type * as OriginalsModule from "../../src/tui/queue-originals.js";
import type * as DraftModule from "../../src/tui/daemon-draft.js";
import type * as ApiOutbox from "@codant/api/sqlite-outbox";
import { restoredLabel } from "../../src/tui/restored-mode.js";
import { ambiguousLocalCommand } from "../../src/tui/root-local-commands.js";
import { createElement } from "react";
import { renderToString } from "ink";

type MemoryFixtureCard = MemoryCatalogResponse["data"][number] & { content: string };

const fake = vi.hoisted(() => ({
  listeners: new Map<string, (payload: unknown) => void>(),
  sends: [] as {
    id: string;
    text: string;
    resolve: (reply: { reply: string }) => void;
    reject: (error: Error) => void;
  }[],
  starts: 0,
  mode: vi.fn<(mode: string, sessionId: string) => Promise<void>>(),
  resumes: 0,
  exits: 0,
  compacts: 0,
  readContext: undefined as (() => Promise<unknown>) | undefined,
  queueCapabilitySupported: false,
  restoredText: undefined as string | undefined,
  restoredMode: "queue" as "queue" | "steer" | "interrupt-send",
  interceptRestored: false,
  restoredSubmissions: [] as string[],
  cards: [] as MemoryFixtureCard[],
  sessions: [] as ScreenProps["sessionList"],
  forgotten: [] as string[],
  resumedIds: [] as (string | undefined)[],
  attached: [] as Protocol.SessionAttachResponse[],
  historyCalls: [] as { method: string; params: unknown }[],
  historyReaders: new Set<string>(),
  readMemory: undefined as (() => Promise<{ cards: MemoryFixtureCard[] }>) | undefined,
  readSessions: undefined as (() => Promise<{ sessions: ScreenProps["sessionList"] }>) | undefined,
  forget: undefined as ((id: string) => Promise<{ ok: boolean }>) | undefined,
  responses: [] as { id: string; decision: string }[],
  approvalWait: undefined as Promise<void> | undefined,
  approvalFailure: undefined as Error | undefined,
  model: undefined as ScreenModel | undefined,
  screenProps: undefined as ScreenProps | undefined,
  failures: [] as unknown[],
  deny: vi.fn((): never => {
    const error = new Error("Unexpected interaction fixture IO");
    fake.failures.push(error);
    throw error;
  }),
  spawn: vi.fn(() => {
    throw new Error("Daemon spawning forbidden");
  }),
}));

vi.mock("node:child_process", () => ({
  spawn: fake.deny,
  spawnSync: fake.deny,
  exec: fake.deny,
  execSync: fake.deny,
  execFile: fake.deny,
  execFileSync: fake.deny,
  fork: fake.deny,
}));
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof Net>()),
  createConnection: fake.deny,
  connect: fake.deny,
}));
vi.mock("@codant/api/client", () => ({
  daemonEndpoint: () => "mock-only",
  pingDaemon: () => own(Promise.resolve({ instanceId: "mock" })),
  SqliteRuntime: class {
    stopped = false;
    constructor() {
      runtimes.add(this);
    }
    assertAvailable = fake.deny;
    assertClosed(): void {}
    stop(): void {
      this.stopped = true;
    }
  },
}));
vi.mock("@codant/api/sqlite-outbox", async (importOriginal) => ({
  ...(await importOriginal<typeof ApiOutbox>()),
  SqliteOutbox: class {
    closed = false;
    constructor() {
      outboxes.add(this);
    }
    create = fake.deny;
    list = fake.deny;
    read = fake.deny;
    confirm = fake.deny;
    discardRefused = fake.deny;
    close(): Promise<void> {
      this.closed = true;
      return own(Promise.resolve());
    }
  },
}));
vi.mock("../../src/daemon-spawn.js", () => ({ ensureDaemon: fake.spawn }));
vi.mock("../../src/tui/view.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ViewModule>();
  return {
    ...actual,
    fitScreenModel: (props: ScreenProps) => {
      fake.screenProps = props;
      return actual.fitScreenModel(props);
    },
    TuiView: (props: Parameters<typeof actual.TuiView>[0]) => {
      fake.model = props.model;
      return actual.TuiView(props);
    },
  };
});
vi.mock("../../src/tui/queue-originals.js", async (importOriginal) => {
  const actual = await importOriginal<typeof OriginalsModule>();
  return {
    ...actual,
    useQueueOriginals: (...args: Parameters<typeof actual.useQueueOriginals>) => {
      const originals = actual.useQueueOriginals(...args);
      if (fake.restoredText === undefined) return originals;
      const restored = {
        composer: args[1].current,
        body: {
          text: fake.restoredText,
          intent: "message" as const,
          permissionCeiling: "plan" as const,
        },
        delivery:
          fake.restoredMode === "queue"
            ? { mode: "queue" as const }
            : {
                mode: fake.restoredMode,
                target: {
                  sessionId: "chat-mock",
                  taskId: "task-A",
                  agentId: "ant-A",
                  generation: 1,
                },
                current: () => true,
              },
        sessionId: "chat-mock",
        instanceId: "mock",
        current: () => true,
      };
      return {
        ...originals,
        restored,
        getRestored: () => restored,
        label: restoredLabel(restored, args[0].inputQueue.state, false),
      };
    },
  };
});
vi.mock("../../src/tui/daemon-draft.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DraftModule>();
  return {
    ...actual,
    useDaemonDraft: (...args: Parameters<typeof actual.useDaemonDraft>) => {
      const submit = actual.useDaemonDraft(...args);
      if (!fake.interceptRestored) return submit;
      return Object.assign(
        () => {
          fake.restoredSubmissions.push(args[0].composerRef.current.text);
          args[0].composerRef.current.clear();
        },
        { hasPending: submit.hasPending },
      );
    },
  };
});
vi.mock("@codant/api/local-clipboard", () => ({
  LocalClipboard: class {
    copy = fake.deny;
    close(): Promise<void> {
      return own(Promise.resolve());
    }
  },
}));
vi.mock("../../src/tui/useDaemon.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DaemonModule>();
  return {
    ...actual,
    useDaemon: (...args: Parameters<typeof actual.useDaemon>) => {
      const hook = actual.useDaemon(...args);
      return {
        ...hook,
        inputQueue: fake.queueCapabilitySupported
          ? { ...hook.inputQueue, capability: true, supported: true }
          : hook.inputQueue,
        setMode: (...values: Parameters<typeof hook.setMode>) => own(hook.setMode(...values)),
        newSession: () => own(hook.newSession()),
        resumeSession: (...values: Parameters<typeof hook.resumeSession>) =>
          own(hook.resumeSession(...values)),
        compactNow: (...values: Parameters<typeof hook.compactNow>) =>
          own(hook.compactNow(...values)),
        contextBreakdown: () => own(hook.contextBreakdown()),
        submit: (...values: Parameters<typeof hook.submit>) => own(hook.submit(...values)),
      };
    },
  };
});
vi.mock("../../src/tui/connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ConnectionModule>()),
  // Independent RAM consumer ports; this fixture does not negotiate a wire version.
  TuiDaemonClient: class {
    connected = false;
    reconnectAttempt = 0;
    supportsSubmissions = false;
    supportsImageInput = false;
    supportsFileInput = false;
    supportsInit = false;
    supportsDesktop = false;
    supportsMcpManagement = false;
    inputQueue = undefined;
    private connection: object | undefined;
    private modes = new Map<string, string>();
    private initialized = false;
    private planClient = createPlanClient({
      call: fake.deny,
      isCurrent: () => this.connected,
      supportsSessionPlan: false,
      supportsTaskPlan: false,
      supportsTaskObservation: false,
    });
    plans = {
      ...this.planClient,
      session: (params: Parameters<ReturnType<typeof createPlanClient>["session"]>[0]) =>
        own(this.planClient.session(params)),
    };
    constructor() {
      clients.add(this);
    }
    get connectionIdentity(): object | undefined {
      return this.connection;
    }
    get instanceId(): string | undefined {
      return this.connected && this.initialized ? "mock" : undefined;
    }
    on(name: string, handler: (payload: unknown) => void): this {
      fake.listeners.set(name, handler);
      return this;
    }
    off(name: string, handler: (payload: unknown) => void): this {
      if (fake.listeners.get(name) === handler) fake.listeners.delete(name);
      return this;
    }
    connect(): Promise<void> {
      return own(
        (async () => {
          this.connection = {};
          this.connected = true;
        })(),
      );
    }
    initialize(): Promise<void> {
      return own(
        (async () => {
          if (!this.connected) throw closureReason;
          this.initialized = true;
        })(),
      );
    }
    busSubscribe(): Promise<void> {
      return own(
        (async () => {
          if (!this.connected || !this.initialized) throw new Error("RAM peer is not initialized");
          Protocol.busSubscribeResponseSchema.parse({ lastSeq: 0 });
          fake.listeners.get("stateChange")?.("connected");
        })(),
      );
    }
    swarmSubscribe(fromSeq?: number): Promise<void> {
      return own(
        (async () => {
          const params = Protocol.swarmSubscribeParamsSchema.parse({ fromSeq });
          if (params.fromSeq !== 0) throw new Error("Unexpected RAM swarm cursor");
        })(),
      );
    }
    swarmSnapshot(): Promise<unknown> {
      return own(Promise.resolve({ ants: [], tasks: [], pheromones: [], seq: 0 }));
    }
    modelList(): Promise<unknown> {
      return own(
        Promise.resolve(
          modelListFixture(
            {
              models: [{ alias: "fixture/model", isDefault: true }],
            },
            {},
          ),
        ),
      );
    }
    sessionStart(cwd: string): Promise<{ sessionId: string }> {
      return own(
        (async () => {
          Protocol.sessionStartParamsSchema.parse({ cwd });
          fake.starts++;
          const id = fake.starts === 1 ? "chat-mock" : `chat-new-${fake.starts}`;
          this.modes.set(id, "confirm");
          return Protocol.sessionStartResponseSchema.parse({ sessionId: id });
        })(),
      );
    }
    sessionExit(sessionId: string): Promise<void> {
      return own(
        (async () => {
          Protocol.sessionExitParamsSchema.parse({ sessionId });
          if (!this.modes.has(sessionId)) throw new Error("Unknown RAM session exit");
          fake.exits++;
        })(),
      );
    }
    modeSet(mode: string, sessionId: string): Promise<void> {
      return own(
        (async () => {
          Protocol.modeSetParamsSchema.parse({ mode, sessionId });
          await own(fake.mode(mode, sessionId));
          Protocol.modeSetResponseSchema.parse({ ok: true, mode });
          this.modes.set(sessionId, mode);
        })(),
      );
    }
    sessionResumeSelection(
      id: string | undefined,
      cwd: string,
      connection: object,
      _allowLegacy: boolean,
      onSelected: (
        value: ReturnType<typeof Protocol.sessionResumeSelectionResponseSchema.parse>,
      ) => void,
    ): Promise<ReturnType<typeof Protocol.sessionResumeSelectionResponseSchema.parse>> {
      return own(
        (async () => {
          if (!this.connected || connection !== this.connection)
            throw new Error("Original RAM connection changed");
          Protocol.sessionResumeV4ParamsSchema.parse({ sessionId: id, cwd });
          fake.resumes++;
          fake.resumedIds.push(id);
          const sessionId = id ?? "chat-resumed";
          if (!this.modes.has(sessionId)) this.modes.set(sessionId, "confirm");
          const result = Protocol.sessionResumeSelectionResponseSchema.parse({
            sessionId,
            restored: 1,
            preview: [{ role: "user", text: "restored" }],
            selection: "cold",
          });
          onSelected(result);
          return result;
        })(),
      );
    }
    sessionAttach(
      sessionId: string,
      onAttached: (state: Protocol.SessionAttachResponse) => void,
    ): Promise<Protocol.SessionAttachResponse> {
      return own(
        (async () => {
          Protocol.sessionAttachParamsSchema.parse({ sessionId });
          const mode = this.modes.get(sessionId);
          if (!this.connected || mode === undefined)
            throw new Error("Unknown RAM attachment owner");
          const state = Protocol.sessionAttachResponseSchema.parse({
            sessionId,
            status: "idle",
            mode,
          });
          fake.attached.push(state);
          onAttached(state);
          return state;
        })(),
      );
    }
    sessionCompact(): Promise<unknown> {
      return own(
        (async () => {
          fake.compacts++;
          return Protocol.sessionCompactResponseSchema.parse({
            compacted: false,
            note: "无需压缩",
          });
        })(),
      );
    }
    sessionContext(): Promise<unknown> {
      if (fake.readContext !== undefined) return own(fake.readContext());
      return own(
        Promise.resolve(
          Protocol.sessionContextResponseSchema.parse({
            systemEstimate: 1,
            historyTokens: 1,
            toolResults: 0,
            clearedResults: 0,
            usedTokens: 1,
            contextWindow: 128_000,
            ratio: 0.01,
            source: "estimate",
            compactCount: 0,
          }),
        ),
      );
    }
    memoryRollback = fake.deny;
    skillsList = fake.deny;
    mcpStatus = fake.deny;
    skillsToggle = fake.deny;
    memory = {
      catalog: (input: MemoryCatalogParams): Promise<MemoryCatalogResponse> =>
        own(
          (async () => {
            const params = Protocol.memoryCatalogParamsSchema.parse(input);
            const { cards } = await (fake.readMemory?.() ?? { cards: fake.cards });
            const start = Number(params.cursor ?? 0);
            if (!Number.isSafeInteger(start) || start < 0 || start > cards.length)
              throw new Error("Invalid RAM memory catalogue cursor");
            const page = cards.slice(start, start + params.limit);
            return Protocol.memoryCatalogResponseSchema.parse({
              data: page.map((card) => {
                const metadata = { ...card };
                Reflect.deleteProperty(metadata, "content");
                return metadata;
              }),
              currentScope:
                params.scope === "all" || params.scope === "user"
                  ? params.scope
                  : "fixture-project",
              ...(start + page.length < cards.length
                ? { nextCursor: String(start + page.length) }
                : {}),
            });
          })(),
        ),
      read: (input: MemoryReadParams): Promise<MemoryReadResponse> =>
        own(
          (async () => {
            const { id, cursor, version } = Protocol.memoryReadParamsSchema.parse(input);
            const card = fake.cards.find((candidate) => candidate.id === id);
            if (!card) return Protocol.memoryReadResponseSchema.parse(null);
            if (version !== undefined && version !== "a".repeat(64))
              throw new Error("Original memory version changed");
            const { content, ...metadata } = card;
            return Protocol.memoryReadResponseSchema.parse({
              id,
              content: content.slice(cursor),
              cursor,
              version: "a".repeat(64),
              totalCharacters: content.length,
              ...(cursor === 0 ? { metadata } : {}),
            });
          })(),
        ),
    };
    private catalogueCursors = new Map<string, number>();
    private historyRows = new Map<string, NonNullable<ScreenProps["sessionList"]>[number]>();
    private readerSequence = 0;
    private readers = new Map<
      string,
      { id: string; source: "sessions" | "archives"; text: string; size: number }
    >();
    historyCatalog(input: Protocol.SessionCatalogParams) {
      return own(
        (async () => {
          if (!this.connected) throw closureReason;
          const params = Protocol.sessionCatalogParamsSchema.parse(input);
          fake.historyCalls.push({ method: "catalog", params });
          const { sessions } = await (fake.readSessions?.() ?? { sessions: fake.sessions });
          if (!this.connected) throw closureReason;
          const rows = params.source === "sessions" ? (sessions ?? []) : [];
          let start = 0;
          if (params.cursor !== undefined) {
            const issued = this.catalogueCursors.get(
              JSON.stringify([params.cursor, params.direction]),
            );
            if (params.cursor.source !== params.source || issued === undefined)
              throw new Error("History catalogue cursor is not owned by this client/source");
            start = issued;
          }
          const data = rows.slice(start, start + params.limit);
          for (const row of data)
            this.historyRows.set(JSON.stringify([params.source, row.id]), { ...row });
          const cursor = (id: string) => ({ source: params.source, id, mtimeMs: 0 });
          const last = data.at(-1),
            first = data[0];
          const nextCursor =
            start + data.length < rows.length && last !== undefined ? cursor(last.id) : undefined;
          const previousCursor = start > 0 && first !== undefined ? cursor(first.id) : undefined;
          if (nextCursor !== undefined)
            this.catalogueCursors.set(JSON.stringify([nextCursor, "older"]), start + data.length);
          if (previousCursor !== undefined)
            this.catalogueCursors.set(
              JSON.stringify([previousCursor, "newer"]),
              Math.max(0, start - params.limit),
            );
          return Protocol.sessionCatalogResponseSchema.parse({
            data,
            ...(nextCursor ? { nextCursor } : {}),
            ...(previousCursor ? { previousCursor } : {}),
          });
        })(),
      );
    }
    historyOpen(id: string, source: "sessions" | "archives") {
      return own(
        (async () => {
          if (!this.connected) throw closureReason;
          const params = Protocol.sessionHistoryOpenParamsSchema.parse({ id, source });
          fake.historyCalls.push({ method: "open", params });
          const row = this.historyRows.get(JSON.stringify([source, id]));
          if (row === undefined)
            throw new Error("History row was not supplied by this original catalogue");
          const text = row.firstUserMessage ?? row.id;
          const handle = `history-${++this.readerSequence}`;
          const size = Buffer.byteLength(text, "utf8");
          this.readers.set(handle, { id, source, text, size });
          fake.historyReaders.add(handle);
          return Protocol.sessionHistoryOpenResponseSchema.parse({
            handle,
            id,
            source,
            size,
            capturedAt: 0,
          });
        })(),
      );
    }
    historyRead(handle: string, cursor: number) {
      return own(
        (async () => {
          if (!this.connected) throw closureReason;
          const params = Protocol.sessionHistoryReadParamsSchema.parse({ handle, cursor });
          fake.historyCalls.push({ method: "read", params });
          const reader = this.readers.get(handle);
          if (reader === undefined || cursor !== 0)
            throw new Error("Unknown original history handle/cursor");
          return Protocol.sessionHistoryReadResponseSchema.parse({
            cursor,
            done: true,
            progress: { readBytes: reader.size, totalBytes: reader.size },
            fragments: [
              {
                kind: "text",
                lineOffset: 0,
                field: "content",
                textOffset: 0,
                text: reader.text,
                role: "user",
              },
              { kind: "record", lineOffset: 0, role: "user", compacted: false, valid: true },
            ],
          });
        })(),
      );
    }
    historyClose(handle: string) {
      return own(
        (async () => {
          if (!this.connected) throw closureReason;
          const params = Protocol.sessionHistoryCloseParamsSchema.parse({ handle });
          fake.historyCalls.push({ method: "close", params });
          if (!this.readers.delete(handle))
            throw new Error("Unknown or duplicate history close owner");
          fake.historyReaders.delete(handle);
          return Protocol.sessionHistoryCloseResponseSchema.parse({ ok: true });
        })(),
      );
    }
    sessionList = fake.deny;
    memoryForget(id: string): Promise<{ ok: boolean }> {
      return own(
        (async () => {
          Protocol.memoryForgetParamsSchema.parse({ id });
          fake.forgotten.push(id);
          return await (fake.forget?.(id) ?? { ok: true });
        })(),
      );
    }
    sessionSend(id: string, text: string): Promise<{ reply: string }> {
      Protocol.sessionSendParamsSchema.parse({ sessionId: id, text });
      if (!this.connected || !this.modes.has(id))
        throw new Error("Invalid original RAM send owner");
      const gate = deferred<{ reply: string }>();
      fake.sends.push({
        id,
        text,
        resolve: (reply) => gate.resolve(Protocol.sessionSendResponseSchema.parse(reply)),
        reject: gate.reject,
      });
      return gate.promise;
    }
    approvalRespond(id: string, decision: string): Promise<void> {
      return own(
        (async () => {
          Protocol.approvalRespondParamsSchema.parse({ approvalId: id, decision });
          fake.responses.push({ id, decision });
          await fake.approvalWait;
          if (fake.approvalFailure) throw fake.approvalFailure;
          Protocol.approvalRespondResponseSchema.parse({ ok: true });
        })(),
      );
    }
    approvalCompleted(): void {}
    noteKeystroke(): void {}
    disconnect(): void {
      this.connected = false;
      this.connection = undefined;
      for (const reject of pending) reject(closureReason);
    }
  },
}));

import * as Bootstrap from "../../src/tui/daemon-bootstrap.js";
import { HistoryBrowser } from "../../src/tui/history-browser.js";
import { ImageDraft } from "../../src/tui/image-draft.js";
import { MemoryBrowser } from "../../src/tui/memory-browser.js";
import { SafeAltStdout, startSession } from "../../src/tui/session.js";
import { TuiView } from "../../src/tui/view.js";
import { fakeStdin, GateTarget } from "./streams.js";

let fixtureRoot: string;
const operations = new Map<Promise<unknown>, { outcome?: PromiseSettledResult<unknown> }>();
const pending = new Set<(reason: Error) => void>();
const clients = new Set<{ connected: boolean; disconnect(): void }>();
const runtimes = new Set<{ stopped: boolean }>();
const outboxes = new Set<{ closed: boolean }>();
const browsers = new Set<HistoryBrowser>();
const disposals = new Map<HistoryBrowser, ReturnType<HistoryBrowser["dispose"]>>();
const closes = new Map<
  NodeJS.ReadStream | GateTarget,
  { closed: boolean; original: Promise<void> }
>();
let retained: AggregateError | undefined, cleanupInProgress: Error | undefined;
let closureReason = new Error("Original RAM interaction client closed");
const actualBootstrap = Bootstrap.bootstrapDaemon;
const actualDispose = HistoryBrowser.prototype.dispose;
const actualCatalog = HistoryBrowser.prototype.loadCatalog;
const actualDrain = ImageDraft.prototype.drain;
function own<T>(original: Promise<T>): Promise<T> {
  if (operations.has(original)) return original;
  const state: { outcome?: PromiseSettledResult<unknown> } = {};
  operations.set(original, state);
  void original.then(
    (value) => {
      state.outcome = { status: "fulfilled", value };
    },
    (reason: unknown) => {
      state.outcome = { status: "rejected", reason };
    },
  );
  return original;
}
function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: Error): void;
} {
  let resolve!: (value: T) => void, reject!: (reason: Error) => void;
  const promise = own(
    new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    }),
  );
  pending.add(reject);
  void promise.then(
    () => pending.delete(reject),
    () => pending.delete(reject),
  );
  return { promise, resolve, reject };
}
function observeClose(stream: NodeJS.ReadStream | GateTarget): void {
  const state = { closed: false, original: Promise.resolve() };
  state.original = own(
    new Promise<void>((done) => {
      stream.once("close", () => {
        state.closed = stream.closed;
        done();
      });
    }),
  );
  stream.on("error", (error: unknown) => fake.failures.push(error));
  closes.set(stream, state);
}
const pause = (ms = 60): Promise<void> => own(new Promise((resolve) => setTimeout(resolve, ms)));
function waitFor(predicate: () => boolean, phase = "unspecified"): Promise<void> {
  return own(
    (async () => {
      for (let n = 0; n < 100; n++) {
        if (predicate()) return;
        await pause(20);
      }
      throw new Error(
        `mock interaction timed out at ${phase}; last frame: ${screen().slice(-1200)}`,
      );
    })(),
  );
}
const screen = (): string =>
  fake.model?.lines.map((row) => row.map((s) => s.text).join("")).join("\n") ?? "";
const event = (partial: Partial<SessionEventWire> & Pick<SessionEventWire, "type">): void => {
  fake.listeners.get("sessionEvent")?.({
    sessionId: "chat-mock",
    turnId: "one",
    seq: 1,
    at: 0,
    ...partial,
  });
};
let cleanup: (() => Promise<void>) | undefined;

async function mount(
  columns = 120,
  rows = 40,
  mode?: string,
  readyText = "chat-mock",
  safeAlt = false,
  ascii = false,
  workdir = "D:\\mock-workspace",
): Promise<{
  input: NodeJS.ReadStream;
  target: GateTarget;
  terminal: SafeAltStdout | GateTarget;
  key: (bytes: string) => Promise<void>;
  handle: ReturnType<typeof startSession>;
  closing: { current: boolean };
}> {
  const input = fakeStdin();
  const target = new GateTarget(columns, rows);
  const adapter = safeAlt ? new SafeAltStdout(target as unknown as NodeJS.WriteStream) : undefined;
  adapter?.on("error", (error: unknown) => fake.failures.push(error));
  observeClose(input);
  observeClose(target);
  const closing = { current: false };
  let handle: ReturnType<typeof startSession>;
  try {
    handle = startSession({
      options: { animation: false, ascii, ...(mode === undefined ? {} : { mode }) },
      version: "fixture",
      stdout: (adapter ?? target) as unknown as NodeJS.WriteStream,
      ...(adapter === undefined
        ? {}
        : { terminalSize: () => ({ columns: target.columns, rows: target.rows }) }),
      stdin: input,
      closing,
      onExit: () => undefined,
      onFatal: (error) => {
        fake.failures.push(error);
      },
      cwd: () => workdir,
    });
  } catch (error) {
    adapter?.release();
    input.destroy();
    target.destroy();
    throw error;
  }
  const exit = own(handle.waitUntilExit());
  let resources: Promise<void> | undefined;
  cleanup = async () => {
    closing.current = true;
    try {
      for (const browser of browsers) {
        const status = await browser.dispose();
        if (status.failures.length)
          throw new AggregateError(status.failures, "History cleanup failed");
      }
      resources ??= own(handle.closeResources());
      await resources;
      handle.unmount();
      for (const reject of pending) reject(closureReason);
      await exit;
      input.destroy();
      target.destroy();
    } finally {
      adapter?.release();
    }
  };
  await own(waitFor(() => screen().includes(readyText), `mount ready (${readyText})`));
  return {
    input,
    target,
    terminal: adapter ?? target,
    handle,
    closing,
    key: (bytes) =>
      own(
        (async () => {
          input.write(bytes);
          await pause();
        })(),
      ),
  };
}

beforeEach(async () => {
  if (cleanupInProgress !== undefined)
    retained ??= new AggregateError([cleanupInProgress], "Original interaction cleanup is unknown");
  if (retained !== undefined) throw retained;
  expect(
    operations.size +
      pending.size +
      clients.size +
      runtimes.size +
      outboxes.size +
      browsers.size +
      disposals.size +
      closes.size,
  ).toBe(0);
  expect(fake.failures).toHaveLength(0);
  expect(fake.historyReaders.size).toBe(0);
  closureReason = new Error("Original RAM interaction client closed");
  fixtureRoot = await own(
    mkdtemp(join(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir(), "interaction-")),
  );
  for (const name of ["TEMP", "TMP", "CODANT_DATA_DIR", "CODANT_CONFIG_DIR"])
    vi.stubEnv(name, fixtureRoot);
  vi.stubEnv("CODANT_CONFIG_FILE", `${fixtureRoot}/config.toml`);
  vi.stubEnv("CODANT_AUTH_FILE", `${fixtureRoot}/auth.toml`);
  vi.stubGlobal("fetch", fake.deny);
  vi.spyOn(Bootstrap, "bootstrapDaemon").mockImplementation((options) =>
    own(actualBootstrap(options)),
  );
  vi.spyOn(ImageDraft.prototype, "drain").mockImplementation(function (this: ImageDraft) {
    return own(actualDrain.call(this));
  });
  vi.spyOn(HistoryBrowser.prototype, "loadCatalog").mockImplementation(function (
    this: HistoryBrowser,
    ...args
  ) {
    browsers.add(this);
    return own(actualCatalog.apply(this, args));
  });
  vi.spyOn(HistoryBrowser.prototype, "dispose").mockImplementation(function (this: HistoryBrowser) {
    let original = disposals.get(this);
    if (original === undefined) {
      original = own(actualDispose.call(this));
      disposals.set(this, original);
    }
    return original;
  });
  fake.listeners.clear();
  fake.sends.length = 0;
  fake.responses.length = 0;
  fake.approvalWait = undefined;
  fake.approvalFailure = undefined;
  fake.model = undefined;
  fake.screenProps = undefined;
  fake.starts = 0;
  fake.mode.mockReset().mockResolvedValue(undefined);
  fake.resumes = 0;
  fake.exits = 0;
  fake.compacts = 0;
  fake.readContext = undefined;
  fake.queueCapabilitySupported = false;
  fake.restoredText = undefined;
  fake.restoredMode = "queue";
  fake.interceptRestored = false;
  fake.restoredSubmissions.length = 0;
  fake.cards = [];
  fake.sessions = [];
  fake.forgotten = [];
  fake.resumedIds = [];
  fake.attached = [];
  fake.historyCalls = [];
  fake.readMemory = undefined;
  fake.readSessions = undefined;
  fake.forget = undefined;
});

it("DDD33 supported queue keeps the restored label and unsent draft", async () => {
  fake.queueCapabilitySupported = true;
  const { key } = await mount(80, 24, undefined, "chat-mock");
  await waitFor(() => screen().includes("排队发送"), "ordinary queue label");
  await key("保留原稿");
  await waitFor(() => screen().includes("保留原稿"), "draft input key");
  fake.restoredText = "保留原稿";
  await key("\u001b[D");
  await waitFor(() => screen().includes("草稿上限 plan · 恢复稿·queue"), "restored label key");
  expect(screen()).toContain("保留原稿");
  expect(fake.sends).toHaveLength(0);
});

describe("DDD07 scoped mode", () => {
  it.each(["plan", "confirm", "auto", "full"])(
    "confirms /mode %s only after scoped RPC succeeds",
    async (mode) => {
      let done: (() => void) | undefined;
      fake.mode.mockImplementation(() =>
        (() => {
          const gate = deferred<undefined>();
          done = () => gate.resolve(undefined);
          return gate.promise;
        })(),
      );
      const { key } = await mount(80, 24);
      await key(`/mode ${mode}`);
      await key("\r");
      expect(fake.mode).toHaveBeenCalledWith(mode, "chat-mock");
      expect(screen()).not.toContain("权限模式已切换");
      done?.();
      await waitFor(() => screen().includes(`权限模式已切换为 ${mode}。`));
      if (mode === "plan" && fake.model !== undefined)
        expect(
          renderToString(createElement(TuiView, { model: fake.model, accent: undefined }), {
            columns: 80,
          }),
        ).toMatchSnapshot();
    },
  );

  it("keeps confirm and reports the rejected mode without a success message", async () => {
    fake.mode.mockRejectedValue(new Error("fixture mode rejected"));
    const { key } = await mount(80, 24);
    await key("/mode full");
    await key("\r");
    expect(fake.mode).toHaveBeenCalledWith("full", "chat-mock");
    expect(screen()).toContain("fixture mode rejected");
    expect(screen()).not.toContain("权限模式已切换");
    expect(screen()).toContain("confirm");
    if (fake.model !== undefined)
      expect(
        renderToString(createElement(TuiView, { model: fake.model, accent: undefined }), {
          columns: 80,
        }),
      ).toMatchSnapshot();
  });

  it("ignores a delayed full response after a new session was created", async () => {
    let done: (() => void) | undefined;
    fake.mode.mockImplementation(() =>
      (() => {
        const gate = deferred<undefined>();
        done = () => gate.resolve(undefined);
        return gate.promise;
      })(),
    );
    const { key } = await mount();
    await key("/mode full");
    await key("\r");
    expect(fake.mode).toHaveBeenCalledWith("full", "chat-mock");
    await key("/new");
    await key("\r");
    expect(fake.starts).toBe(2);
    done?.();
    await pause();
    expect(screen()).toContain("confirm");
    expect(screen()).not.toContain("权限模式已切换为 full");
  });

  it.each(["/new", "/resume"])("resets the displayed mode to confirm on %s", async (command) => {
    const { key } = await mount();
    await key("/mode auto");
    await key("\r");
    await waitFor(() => screen().includes("权限模式已切换为 auto"));
    await key(command);
    await key("\r");
    expect(screen()).toContain("confirm");
    expect(command === "/new" ? fake.starts : fake.resumes).toBe(command === "/new" ? 2 : 1);
  });

  it("does not send missing, invalid, extra or similarly named mode commands", async () => {
    const { key } = await mount();
    for (const command of ["/mode", "/mode invalid", "/mode auto extra", "/modeish auto"]) {
      await key(command);
      await key("\r");
    }
    expect(fake.mode).not.toHaveBeenCalled();
    expect(screen()).toContain("用法: /mode");
  });

  it("reports an initial --mode failure and does not display full", async () => {
    fake.mode.mockRejectedValue(new Error("initial mode rejected"));
    await mount(80, 24, "full");
    await waitFor(() => screen().includes("initial mode rejected"));
    expect(fake.mode).toHaveBeenCalledWith("full", "chat-mock");
    expect(screen()).toContain("confirm");
  });

  it("DDD02 ASCII mode reports usage, rejection, receipt and unavailable session", async () => {
    const { key } = await mount(120, 40, undefined, "chat-mock", false, true);
    const enterCommand = async (command: string) => {
      await key(command);
      await key("\r");
    };
    await enterCommand("/mode invalid");
    expect(fake.mode).not.toHaveBeenCalled();
    expect(screen()).toContain("Usage: /mode <plan|confirm|auto|full>");

    fake.mode.mockRejectedValueOnce(new Error("fixture mode refused"));
    await enterCommand("/mode auto");
    await waitFor(() => screen().includes("Permission mode change was not confirmed."));
    expect(fake.mode).toHaveBeenNthCalledWith(1, "auto", "chat-mock");
    expect(fake.screenProps?.daemon?.permissionMode).toBe("confirm");

    const receipt = deferred<undefined>();
    fake.mode.mockImplementationOnce(() => receipt.promise);
    try {
      await enterCommand("/mode plan");
      expect(fake.mode).toHaveBeenNthCalledWith(2, "plan", "chat-mock");
      expect(screen()).not.toContain("Permission mode changed");
      expect(fake.screenProps?.daemon?.permissionMode).toBe("confirm");
    } finally {
      receipt.resolve(undefined);
    }
    await waitFor(() => screen().includes("Permission mode changed to plan."));
    expect(fake.screenProps?.daemon?.permissionMode).toBe("plan");

    for (const client of clients) if (client.connected) client.disconnect();
    await enterCommand("/mode confirm");
    await waitFor(() => screen().includes("Daemon disconnected or no active session."));
    expect(fake.mode).toHaveBeenCalledTimes(2);
    expect(fake.sends).toHaveLength(0);

    const model = fake.model;
    if (model === undefined) throw new Error("TUI model missing");
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 120,
    });
    expect(
      frame
        .split("\n")
        .filter((line) =>
          /Usage: \/mode|Permission mode change|Daemon disconnected or no active session/u.test(
            line,
          ),
        )
        .join("\n"),
    ).toMatchInlineSnapshot(`
      "- Usage: /mode <plan|confirm|auto|full>
      - Permission mode change was not confirmed. Details: fixture mode refused
      - Permission mode changed to plan. Previously accepted turns remain subject to their original permission ceiling.
      - Cannot change permission mode. Daemon disconnected or no active session."
    `);
  });
});
afterEach(async () => {
  if (retained !== undefined) throw retained;
  if (cleanupInProgress !== undefined) throw cleanupInProgress;
  cleanupInProgress = new Error("Original interaction cleanup is still in progress");
  try {
    await cleanup?.();
    for (const client of clients) if (client.connected) client.disconnect();
    for (const reject of pending) reject(closureReason);
    // Unmount may create the original drain/dispose operations; await that same graph.
    await Promise.allSettled([...operations.keys()]);
    if ([...operations.values()].some(({ outcome }) => outcome === undefined))
      throw new Error("Original interaction operation is not settled");
    if ([...closes].some(([stream, state]) => !state.closed || !stream.closed || !stream.destroyed))
      throw new Error("Original interaction stream first-close is not confirmed");
    if (fake.historyReaders.size !== 0) throw new Error("Original history reader remains open");
    if ([...runtimes].some((runtime) => !runtime.stopped))
      throw new Error("Original RAM SQLite runtime was not stopped");
    if ([...outboxes].some((outbox) => !outbox.closed))
      throw new Error("Original RAM outbox was not closed");
    if (fake.failures.length)
      throw new AggregateError(fake.failures, "Unexpected interaction fixture IO");
  } catch (error) {
    retained = new AggregateError([error], "Interaction fixture retains original owners");
    throw retained;
  }
  expect(fake.spawn).not.toHaveBeenCalled();
  cleanup = undefined;
  operations.clear();
  pending.clear();
  clients.clear();
  runtimes.clear();
  outboxes.clear();
  browsers.clear();
  disposals.clear();
  closes.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  cleanupInProgress = undefined;
});

describe("actual Root + useDaemon, isolated transport", () => {
  it("settles a failed context read and ignores a reply from a closed panel", async () => {
    const obsolete = deferred<unknown>();
    const failing = deferred<unknown>();
    const read = vi
      .fn<() => Promise<unknown>>()
      .mockReturnValueOnce(obsolete.promise)
      .mockResolvedValueOnce(
        Protocol.sessionContextResponseSchema.parse({
          systemEstimate: 2000,
          historyTokens: 1200,
          toolResults: 0,
          clearedResults: 0,
          usedTokens: 3200,
          contextWindow: 130_000,
          ratio: 0.02,
          source: "estimate",
          compactCount: 4,
        }),
      )
      .mockReturnValueOnce(failing.promise);
    fake.readContext = read;
    const { key } = await mount(80, 24, undefined, "chat-mock", false, true);
    const open = async () => {
      await key("/context");
      await key("\r");
    };

    await open();
    await waitFor(() => screen().includes("Loading..."), "first context panel loading");
    await key("\x1b");
    await waitFor(() => !screen().includes("Context breakdown"), "first context panel closes");
    await open();
    await waitFor(() => screen().includes("Window 130000"), "second context panel data");
    obsolete.reject(new Error("old context read failed"));
    await pause();
    expect(screen()).toContain("Window 130000");

    await key("\x1b");
    await waitFor(() => !screen().includes("Context breakdown"), "second context panel closes");
    await open();
    await waitFor(() => screen().includes("Loading..."), "third context panel loading");
    expect(screen()).not.toContain("Window 130000");
    failing.reject(new Error("target model unavailable"));
    await waitFor(
      () => screen().includes("Context breakdown unavailable."),
      "settled context error",
    );
    expect(screen()).not.toContain("Loading...");
    expect(
      screen()
        .split("\n")
        .filter((line) => /Context breakdown|retry \/context/u.test(line))
        .join("\n"),
    ).toMatchInlineSnapshot(`
        "Context breakdown
        Context breakdown unavailable.
        Press Esc and retry /context."
      `);
    expect(read).toHaveBeenCalledTimes(3);
    expect(fake.sends).toHaveLength(0);
  });

  const listCards: MemoryFixtureCard[] = Array.from({ length: 30 }, (_, n) => ({
    id: `memory-${n}`,
    scope: "fixture-project",
    topic: `fixture-${n}`,
    type: "project",
    title: `record-${n}`,
    importance: 7,
    strength: 3,
    created: "2026-09-28",
    modified: "2026-09-28",
    manual: true,
    content: `body-${n}`,
  }));
  const listSessions = listCards.map((card, n) => ({
    id: `session-${n}`,
    messages: 2,
    size: 100,
    updatedAt: 0,
    firstUserMessage: card.title,
  }));
  async function confirmMemoryDelete(key: (bytes: string) => Promise<void>): Promise<void> {
    await key("d");
    await waitFor(() => screen().includes("y删"), "memory deletion confirmation");
    await pause();
    await key("y");
  }
  it("selects and resumes the visible last session after shrinking and expanding", async () => {
    fake.sessions = listSessions;
    const { key, target } = await mount(40, 16);
    await key("/sessions");
    await key("\r");
    await key("\x1b[6~");
    for (let n = 0; n < 9; n++) await key("\x1b[B");
    expect(screen()).toContain("▶ ");
    expect(screen()).toContain("record-29");
    await key("v");
    await key("\x1b[6~");
    expect(screen()).toContain("会话原文 · session-29");
    expect(screen()).toContain("record-29");
    expect(fake.historyCalls).toEqual(
      expect.arrayContaining([
        { method: "open", params: { id: "session-29", source: "sessions" } },
        { method: "read", params: { handle: "history-1", cursor: 0 } },
      ]),
    );
    await key("\x1b");
    target.resize(20, 8);
    await pause();
    await key("\r");
    expect(fake.resumedIds).toEqual([]);
    target.resize(40, 16);
    await pause();
    expect(screen()).toContain("record-29");
    await key("\r");
    expect(fake.resumedIds).toEqual(["session-29"]);
    expect(fake.attached).toEqual([{ sessionId: "session-29", status: "idle", mode: "confirm" }]);
  });

  it("blocks hidden/detail deletes and clamps to the adjacent record after deleting the last item", async () => {
    fake.cards = listCards;
    fake.forget = async (id) => {
      fake.cards = fake.cards.filter((card) => card.id !== id);
      return { ok: true };
    };
    const { key, target } = await mount(40, 16);
    await key("/memory");
    await key("\r");
    await key("\x1b[6~");
    for (let n = 0; n < 9; n++) await key("\x1b[B");
    expect(screen()).toContain("record-29");
    target.resize(20, 8);
    await pause();
    await key("d");
    expect(fake.forgotten).toEqual([]);
    target.resize(40, 16);
    await pause();
    await key("\r");
    await key("\x1b[6~");
    expect(screen()).toContain("body-29");
    await key("\x1b[A");
    await key("d");
    expect(fake.forgotten).toEqual([]);
    await key("\x1b");
    await confirmMemoryDelete(key);
    await waitFor(
      () =>
        fake.screenProps?.memory?.deleting === false &&
        fake.screenProps.memory.catalog.notice?.includes("已确认删除") === true &&
        screen().includes("record-28"),
      "first memory deletion acknowledgement",
    );
    expect(fake.forgotten).toEqual(["memory-29"]);
    expect(screen()).toContain("▶ [project] record-28");

    await key("r");
    await waitFor(
      () =>
        fake.screenProps?.memory?.catalog.loading === false &&
        fake.screenProps.memory.catalog.data[0]?.id === "memory-0" &&
        fake.screenProps.memory.catalog.notice === undefined,
      "memory catalogue refreshed after deletion",
    );
    await key("\x1b[6~");
    await waitFor(
      () =>
        fake.screenProps?.memory?.catalog.loading === false &&
        fake.screenProps.memory.catalog.data.at(-1)?.id === "memory-28",
      "refreshed last memory page",
    );
    for (let n = 0; n < 8; n++) await key("\x1b[B");
    expect(screen()).toContain("▶ [project] record-28");
    await confirmMemoryDelete(key);
    await waitFor(
      () =>
        fake.screenProps?.memory?.deleting === false &&
        fake.screenProps.memory.catalog.notice?.includes("已确认删除") === true &&
        screen().includes("record-27"),
      "second memory deletion acknowledgement",
    );
    expect(fake.forgotten).toEqual(["memory-29", "memory-28"]);
    expect(screen()).toContain("▶ [project] record-27");
  });

  it("keeps records on unconfirmed deletion and serializes repeated d while a request is pending", async () => {
    fake.cards = listCards.slice(0, 2);
    let reply: ((value: { ok: boolean }) => void) | undefined;
    fake.forget = () =>
      (() => {
        const gate = deferred<{ ok: boolean }>();
        reply = gate.resolve;
        return gate.promise;
      })();
    const { key } = await mount();
    await key("/memory");
    await key("\r");
    await key("d");
    await key("d");
    expect(fake.forgotten).toEqual([]);
    await waitFor(() => screen().includes("y删"), "memory deletion confirmation");
    await key("y");
    expect(fake.forgotten).toEqual(["memory-0"]);
    reply?.({ ok: false });
    await pause();
    expect(screen()).toContain("删除结果未确认");
    expect(screen()).toContain("record-0");
    fake.forget = undefined;
    await key("r");
    await confirmMemoryDelete(key);
    expect(screen()).toContain("▶ [project] record-1");
  });

  it.each([
    { ok: true, result: "已确认删除" },
    { ok: false, result: "删除结果未确认" },
  ])("retains the original deletion outcome while closing (ok=$ok)", async ({ ok, result }) => {
    const id = `memory-${"x".repeat(132)}-\u202e-tail`;
    const displayedId = `转义:"memory-${"x".repeat(132)}-\\u202e-tail"`;
    fake.cards = listCards.slice(0, 1).map((card) => ({ ...card, id }));
    const reply = deferred<{ ok: boolean }>();
    fake.forget = () => reply.promise;
    const dispatched = vi.spyOn(MemoryBrowser.prototype, "confirmForget");
    const { key, handle, closing } = await mount();
    await key("/memory");
    await key("\r");
    await confirmMemoryDelete(key);
    expect(fake.forgotten).toEqual([id]);
    expect(dispatched).toHaveBeenCalledTimes(1);
    const original = dispatched.mock.results[0]?.value;
    if (original === undefined) throw new Error("Original deletion was not dispatched");

    await key("\x1b");
    closing.current = true;
    await own(handle.closeResources());
    expect(handle.memoryForgetNotice()).toContain(displayedId);
    expect(handle.memoryForgetNotice()).toContain("退出时删除结果未确认");
    expect(handle.memoryForgetNotice()).toContain("勿盲目重试");
    expect(fake.forgotten).toEqual([id]);

    reply.resolve({ ok });
    await original;
    await own(handle.closeResources());
    expect(handle.memoryForgetNotice()).toContain(displayedId);
    expect(handle.memoryForgetNotice()).toContain(result);
    if (ok) expect(handle.memoryForgetNotice()).not.toContain("未确认");
    expect(fake.forgotten).toEqual([id]);
    expect(dispatched).toHaveBeenCalledTimes(1);
  });

  it.each(["memory", "sessions"])(
    "distinguishes %s loading/failure/empty and ignores stale loads",
    async (kind) => {
      type Reply = { cards: MemoryFixtureCard[] } & { sessions: ScreenProps["sessionList"] };
      const pending: { resolve: (reply: Reply) => void; reject: (error: Error) => void }[] = [];
      const read = (): Promise<Reply> =>
        (() => {
          const gate = deferred<Reply>();
          pending.push({ resolve: gate.resolve, reject: gate.reject });
          return gate.promise;
        })();
      if (kind === "memory") fake.readMemory = read;
      else fake.readSessions = read;
      const { key } = await mount();
      await key(`/${kind}`);
      await key("\r");
      expect(screen()).toContain(kind === "memory" ? "读取中" : "读取会话目录中");
      await key("\x1b");
      await key(`/${kind}`);
      await key("\r");
      pending[1]?.resolve({ cards: listCards.slice(1, 2), sessions: listSessions.slice(1, 2) });
      await pause();
      expect(screen()).toContain("record-1");
      pending[0]?.resolve({ cards: listCards.slice(0, 1), sessions: listSessions.slice(0, 1) });
      await pause();
      expect(screen()).toContain("record-1");
      expect(screen()).not.toContain("record-0");
      await key("\x1b");
      await key(`/${kind}`);
      await key("\r");
      if (kind === "sessions") await key("r");
      pending[2]?.reject(new Error("fixture read failed"));
      await pause();
      expect(screen()).toContain("fixture read failed");
      expect(screen()).not.toContain("（空）");
      await key("\x1b");
      await key(`/${kind}`);
      await key("\r");
      if (kind === "sessions") await key("r");
      pending[3]?.resolve({ cards: [], sessions: [] });
      await pause();
      expect(screen()).toContain("（空）");
    },
  );

  it("does not apply a delayed deletion to a freshly reopened list", async () => {
    fake.cards = listCards.slice(0, 2);
    let reply: ((value: { ok: boolean }) => void) | undefined;
    fake.forget = () =>
      (() => {
        const gate = deferred<{ ok: boolean }>();
        reply = gate.resolve;
        return gate.promise;
      })();
    const { key } = await mount();
    await key("/memory");
    await key("\r");
    await confirmMemoryDelete(key);
    await key("\x1b");
    await key("/memory");
    await key("\r");
    reply?.({ ok: true });
    await pause();
    expect(screen()).toContain("record-0");
    expect(screen()).toContain("record-1");
  });

  it("does not enter a pending-deletion detail and keeps list keys usable after completion", async () => {
    fake.cards = listCards.slice(0, 2);
    let reply: ((value: { ok: boolean }) => void) | undefined;
    fake.forget = () =>
      (() => {
        const gate = deferred<{ ok: boolean }>();
        reply = gate.resolve;
        return gate.promise;
      })();
    const { key } = await mount();
    await key("/memory");
    await key("\r");
    await confirmMemoryDelete(key);
    await key("\r");
    expect(screen()).not.toContain("body-0");
    expect(screen()).toContain("正在删除");
    reply?.({ ok: true });
    await pause();
    expect(screen()).toContain("▶ [project] record-1");
    await key("\r");
    await key("\x1b[6~");
    expect(screen()).toContain("body-1");
  });

  it("does not interpret modified d shortcuts as deletion", async () => {
    fake.cards = listCards.slice(0, 2);
    const { key } = await mount();
    await key("/memory");
    await key("\r");
    for (const shortcut of ["\x04", "\x1bd", "\x1b[100;9u", "\x1b[100;17u"]) await key(shortcut);
    expect(fake.forgotten).toEqual([]);
    await key("d");
    expect(fake.forgotten).toEqual([]);
    await waitFor(() => screen().includes("y删"), "memory deletion confirmation");
    await key("y");
    expect(fake.forgotten).toEqual(["memory-0"]);
    expect(screen()).toContain("record-1");
  });

  it("requires a rendered memory confirmation and invalidates it when the window shrinks", async () => {
    fake.cards = listCards.slice(0, 2);
    const { input, key, target } = await mount(80, 24);
    await key("/memory");
    await key("\r");
    target.auto = false;
    try {
      input.write("d");
      await pause();
      input.write("y");
      await pause();
      expect(fake.forgotten).toEqual([]);
    } finally {
      target.auto = true;
      target.release();
    }
    await waitFor(() => screen().includes("y删"), "visible memory confirmation");
    target.resize(20, 8);
    await waitFor(() => screen().includes("窗口过小"), "critical window");
    await key("y");
    expect(fake.forgotten).toEqual([]);
    target.resize(80, 24);
    await waitFor(() => screen().includes("record-0"), "restored memory list");
    await confirmMemoryDelete(key);
    expect(fake.forgotten).toEqual(["memory-0"]);
  });

  it("rejects memory deletion when the underlying terminal shrinks before resize is reported", async () => {
    fake.cards = listCards.slice(0, 2);
    const acknowledged = vi.spyOn(MemoryBrowser.prototype, "ackForgetFrame");
    const { input, key, target, terminal } = await mount(80, 24, undefined, "chat-mock", true);
    await key("/memory");
    await key("\r");
    await key("d");
    await waitFor(() => {
      const frame = fake.model?.memoryForgetFrame;
      return (
        frame?.canDelete === true &&
        screen().includes("y删") &&
        acknowledged.mock.calls.some(
          ([shown]) =>
            shown.token === frame.token &&
            shown.layoutKey === frame.layoutKey &&
            shown.start === frame.start &&
            shown.end === frame.end &&
            shown.total === frame.total &&
            shown.canDelete,
        )
      );
    }, "Ink acknowledged the visible confirmation after its render flush");

    // An empty write is the same queued stream barrier used by Ink's flush.
    // Hold the actual target callback to prove that the adapter does not report
    // completion before its underlying output has acknowledged the write.
    target.auto = false;
    let barrierCompleted = false;
    const barrier = own(
      new Promise<void>((resolve, reject) => {
        terminal.write("", (error) => {
          if (error) reject(error);
          else {
            barrierCompleted = true;
            resolve();
          }
        });
      }),
    );
    try {
      await waitFor(() => target.pending.length > 0, "underlying output callback is held");
      expect(barrierCompleted).toBe(false);
    } finally {
      target.auto = true;
      target.release();
    }
    await barrier;
    expect(barrierCompleted).toBe(true);
    expect(fake.forgotten).toEqual([]);
    expect(terminal.columns).toBe(80);
    expect(terminal.rows).toBe(24);

    // No resize event: the wrapper still reports the old size until its 500 ms poll.
    target.columns = 20;
    target.rows = 8;
    expect(terminal.columns).toBe(80);
    expect(terminal.rows).toBe(24);
    input.write("y");
    await pause();
    expect(fake.forgotten).toEqual([]);

    target.resize(80, 24);
    await pause();
    if (fake.screenProps?.memory?.confirmation !== undefined) await key("\x1b");
    await waitFor(() => screen().includes("record-0"), "restored memory list");
    await confirmMemoryDelete(key);
    expect(fake.forgotten).toEqual(["memory-0"]);
  });

  it("keeps committed Unicode editing and bracketed multiline paste intact without auto-submit", async () => {
    const { key } = await mount(40, 24);
    await key("中文👩‍💻");
    await key("\x7f");
    expect(screen()).toContain("中文");
    expect(screen()).not.toContain("👩‍💻");
    await key("\x1b[200~第一行\n第二行\x1b[201~");
    expect(fake.sends).toEqual([]);
    expect(screen()).toContain("第一行");
    expect(screen()).toContain("第二行");
    await key("\r");
    expect(fake.sends[0]?.text).toBe("中文第一行\n第二行");
  });

  it("attaches a bracketed absolute image path through Root and keeps an outside path as text", async () => {
    const workspace = join(fixtureRoot, "workspace");
    const inside = join(workspace, "参考 图片.png");
    const outside = join(fixtureRoot, "外部 图片.png");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      "base64",
    );
    await mkdir(workspace);
    await writeFile(inside, png, { flag: "wx" });
    await writeFile(outside, png, { flag: "wx" });
    const { key } = await mount(120, 40, undefined, "chat-mock", false, false, workspace);
    await key("识别颜色 ");
    await key(`\x1b[200~"${inside}"\x1b[201~`);
    await waitFor(() => fake.screenProps?.pendingImages?.length === 1, "local image attached");
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("识别颜色 ");
    expect(
      screen()
        .split("\n")
        .filter((line) => /待发图片|参考 图片/u.test(line)),
    ).toMatchInlineSnapshot(`
        [
          "待发图片 1/4 · Ctrl+D 移除末张",
          "1 参考 图片.png 68B auto",
        ]
      `);
    await key(`\x1b[200~"${outside}"\x1b[201~`);
    await waitFor(() => screen().includes("图片路径必须在当前工作区内"), "workspace rejection");
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("")).toContain(outside);
    expect(fake.screenProps?.pendingImages).toHaveLength(1);
    await key(`\x10\x1b[200~"${inside}"\x1b[201~`);
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("")).toContain(inside);
    expect(fake.screenProps?.pendingImages).toHaveLength(1);
    expect(fake.sends).toHaveLength(0);
    expect(await readFile(inside)).toEqual(png);
    expect(await readFile(outside)).toEqual(png);
  });

  it("shows an ASCII workspace rejection while preserving a pasted image path", async () => {
    const workspace = join(fixtureRoot, "workspace");
    const outside = join(fixtureRoot, "outside.png");
    await mkdir(workspace);
    const { key } = await mount(120, 40, undefined, "chat-mock", false, true, workspace);
    await key(`\x1b[200~"${outside}"\x1b[201~`);
    await waitFor(
      () => screen().includes("The pasted text remains in the draft."),
      "ASCII warning",
    );
    expect(
      screen()
        .split("\n")
        .filter((line) => line.includes("Image not added.")),
    ).toMatchInlineSnapshot(`
      [
        "- Image not added. The image path must be inside the current workspace. The pasted text remains in the draft.",
      ]
    `);
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("")).toContain(outside);
    expect(fake.screenProps?.pendingImages).toHaveLength(0);
    expect(fake.sends).toHaveLength(0);
  });

  it("DDD02 classifies complete command words and line separators", () => {
    for (const [text, expected] of [
      ["/mode\vfull", true],
      ["/mode\ffull", true],
      ["/mode\u2028full", true],
      ["/mode\u2029full", true],
      ["/help\r", true],
      ["/help\n解释这个命令", false],
      ["/queue\n请解释这个单词", false],
      ["/usr/bin/env\n解释这个路径", false],
      ["/task 第一行\n第二行", false],
      ["/skill name\n第二行", false],
      ["/taskX\n第二行", false],
    ] as const)
      expect(ambiguousLocalCommand(text)).toBe(expected);
  });

  it.each([
    "/help\n",
    "/ants changes 1f9c7fa1-6c1a-43a3-b49a-8aedeea0b2fc\n",
    "/computer\nallow observe=window",
    "/queue\nmode interrupt-send",
    "/sandbox\nstatus",
    "/mode\u2028full",
  ])("DDD02 retains ambiguous command without side effects: %j", async (text) => {
    const { key } = await mount(120, 40, undefined, "chat-mock");
    const draft = () => fake.screenProps?.draftLines.map((line) => line.text).join("\n");
    await key(`\x1b[200~${text}\x1b[201~`);
    expect(draft()).toBe(text);
    const cursor = fake.screenProps?.cursorVisual;
    const sendMode = fake.screenProps?.sendMode;
    const images = fake.screenProps?.pendingImages;
    await key("\r");
    expect(screen()).toContain("命令含换行");
    expect(draft()).toBe(text);
    expect(fake.screenProps?.cursorVisual).toEqual(cursor);
    expect(fake.screenProps?.sendMode).toBe(sendMode);
    expect(fake.screenProps?.pendingImages).toEqual(images);
    expect(fake.sends).toHaveLength(0);
    expect(fake.mode).not.toHaveBeenCalled();
    if (text === "/help\n") {
      const model = fake.model;
      if (model === undefined) throw new Error("TUI model missing");
      const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
        columns: 120,
      });
      expect(frame).toMatchInlineSnapshot(`
        "码蚁 / codant · 工作区 D:\\mock-workspace
        会话选模未协商 · confirm · chat-mock
        最近探测成功 · /status

                           ▀▄▄        █      ▄▄▀
                      ▄▄      ▀▀▄    █    ▄▀▀                 ▄   ▄  ▄           ▄  ▄   ▄          ▄   ▄    ▄
                        █  ▄    ▀▄   █   ▄▀  ▄▄▄█▄▄▄      ▀▄   █    █ ▄▄▄    ▀▄   █    █ ▄▄▄    ▀▄  ▀█    █▀▄▄▄
                        ▄█▀███▄  ▀▄▄██▄ ▄▀ ███████████     ████▄████▄█████▄   ████▄████▄█████▄   ████▄████▄█████▄
                       ▀██▀████▀▀▀█████▀█▀▀███████████▀   ▄█▀▀ ▄ ▀  ▄▀▀█▀▀   ▄█▀▀ ▄ ▀  ▄▀▀█▀▀   ▄█▀▀ ▄ ▀  ▄▀▀█▀▀
                        ▄▀▀█▀▀   █  ▀█   █ ▀▀███████▀▀       ▀▀   █  ▀▀          ▀   █  ▀           ▀  █   ▀
                      ▄▄▀       █    █    █     ▀
                            ▄▄▀▀    ▄▀     ▀▀▄▄
                           ▀        ▀          ▀

                                                                ██                              ██
                                                                ██                              ██
                                  ████████    ██████      ████████    ██████    ████████    ██████████
                                ██          ██      ██  ██      ██          ██  ██      ██      ██
                                ██          ██      ██  ██      ██    ████████  ██      ██      ██
                                ██          ██      ██  ██      ██  ██      ██  ██      ██      ██  ██
                                  ████████    ██████      ████████    ████████  ██      ██        ██

        · 已开新会话
        · 🗒 计划来源尚未确认
          该计划能力需要新版daemon，请升级并重新连接。
        · 命令含换行，请删除多余换行后再发送；草稿和附件已保留。








        ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
        队列状态未确认
        > /help

        Ctrl+N 换行 · Ctrl+G 帮助 · /mode 权限 · Ctrl+P 粘贴模式 · Ctrl+R 探测"
      `);
      await key("\x7f");
      expect(draft()).toBe("/help");
      await key("\r");
      expect(fake.screenProps?.helpOpen).toBe(true);
    }
  });

  it("DDD02 ASCII displays the multiline local command guard while retaining the draft", async () => {
    const { key } = await mount(120, 40, undefined, "chat-mock", false, true);
    const text = "/queue\nsaved";
    await key(`\x1b[200~${text}\x1b[201~`);
    const cursor = fake.screenProps?.cursorVisual;
    await key("\r");
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe(text);
    expect(fake.screenProps?.cursorVisual).toEqual(cursor);
    expect(fake.sends).toHaveLength(0);
    const model = fake.model;
    if (model === undefined) throw new Error("TUI model missing");
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 120,
    });
    const warning = frame
      .split("\n")
      .find((line) => line.includes("Command contains line breaks."));
    expect(warning).toMatchInlineSnapshot(
      `"- Command contains line breaks. Remove them before sending. Draft and attachments kept."`,
    );
  });

  it.each([true, false])(
    "DDD02 unknown slash command keeps the editable draft (ASCII: %s)",
    async (ascii) => {
      vi.spyOn(LocalImageInputs.prototype, "readFile").mockResolvedValue({
        image: { mime: "image/png", dataB64: "iVBORw0KGgo=", detail: "auto" },
        name: "fixture.png",
        sizeBytes: 8,
      });
      const { key } = await mount(120, 40, undefined, "chat-mock", false, ascii);
      await key("/image fixture.png");
      await key("\r");
      await waitFor(() => fake.screenProps?.pendingImages?.length === 1);
      const attachments = fake.screenProps?.pendingImages;
      const draft = () => fake.screenProps?.draftLines.map((line) => line.text).join("\n");

      await key("/helxp");
      await key("\x1b[D");
      const cursor = fake.screenProps?.cursorVisual;
      await key("\r");
      expect(draft()).toBe("/helxp");
      expect(fake.screenProps?.cursorVisual).toEqual(cursor);
      expect(fake.screenProps?.pendingImages).toEqual(attachments);
      expect(fake.screenProps?.helpOpen).toBe(false);
      expect(fake.sends).toHaveLength(0);
      expect(fake.restoredSubmissions).toHaveLength(0);

      const model = fake.model;
      if (model === undefined) throw new Error("TUI model missing");
      const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
        columns: 120,
      });
      const warning = frame
        .split("\n")
        .find((line) => line.includes("/helxp") && line.includes("/help "));
      if (ascii)
        expect(warning).toMatchInlineSnapshot(
          `"- Unknown command /helxp. Use /help to see available commands."`,
        );
      else expect(warning).toMatchInlineSnapshot(`"· 未知命令 /helxp · 可用 /help 查看已实现命令"`);

      await key("\x7f");
      expect(draft()).toBe("/help");
      await key("\r");
      expect(draft()).toBe("");
      expect(fake.screenProps?.helpOpen).toBe(true);
      expect(fake.sends).toHaveLength(0);
    },
  );

  it("DDD02 ASCII init in plan mode keeps the original input and attachment", async () => {
    vi.spyOn(LocalImageInputs.prototype, "readFile").mockResolvedValue({
      image: { mime: "image/png", dataB64: "iVBORw0KGgo=", detail: "auto" },
      name: "fixture.png",
      sizeBytes: 8,
    });
    const { key } = await mount(120, 40, undefined, "chat-mock", false, true);
    await key("/mode plan");
    await key("\r");
    await waitFor(() => fake.screenProps?.daemon?.permissionMode === "plan");
    const initialModeCalls = fake.mode.mock.calls.length;
    await key("/image fixture.png");
    await key("\r");
    await waitFor(() => fake.screenProps?.pendingImages?.length === 1);
    const attachments = fake.screenProps?.pendingImages;
    const command = "/init document the build";
    await key(command);
    await key("\x1b[D");
    const cursor = fake.screenProps?.cursorVisual;
    await key("\r");

    const model = fake.model;
    if (model === undefined) throw new Error("TUI model missing");
    const frame = renderToString(createElement(TuiView, { model, accent: undefined }), {
      columns: 120,
    });
    expect(
      frame.split("\n").find((line) => line.includes("Plan mode blocks /init.")),
    ).toMatchInlineSnapshot(
      `"- Plan mode blocks /init. Draft kept. Use /mode confirm or /mode auto, then retry."`,
    );
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe(command);
    expect(fake.screenProps?.cursorVisual).toEqual(cursor);
    expect(fake.screenProps?.pendingImages).toEqual(attachments);
    expect(fake.mode).toHaveBeenCalledTimes(initialModeCalls);
    expect(fake.sends).toHaveLength(0);
    expect(fake.restoredSubmissions).toHaveLength(0);
  });

  it("DDD02 escapes a non-ASCII unknown command only in the warning", async () => {
    const { key } = await mount(120, 40, undefined, "chat-mock", false, true);
    await key("/命令 参数");
    await key("\r");
    expect(screen()).toContain(
      "Unknown command /\\u547d\\u4ee4. Use /help to see available commands.",
    );
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("/命令 参数");
    expect(fake.sends).toHaveLength(0);
  });

  it.each(["/help\n解释这个命令", "/queue\n请解释这个单词", "/usr/bin/env\n解释这个路径"])(
    "DDD02 sends genuine multiline prompt as data: %j",
    async (text) => {
      const { key } = await mount(120, 40, undefined, "chat-mock");
      await key(`\x1b[200~${text}\x1b[201~`);
      await key("\r");
      await waitFor(() => fake.sends.length === 1);
      expect(fake.sends[0]?.text).toBe(text);
    },
  );

  it("DDD02 retains an attached image while rejecting an ambiguous command", async () => {
    vi.spyOn(LocalImageInputs.prototype, "readFile").mockResolvedValue({
      image: { mime: "image/png", dataB64: "iVBORw0KGgo=", detail: "auto" },
      name: "fixture.png",
      sizeBytes: 8,
    });
    const { key } = await mount(120, 40, undefined, "chat-mock");
    await key("/image fixture.png");
    await key("\r");
    await waitFor(() => fake.screenProps?.pendingImages?.length === 1);
    const image = fake.screenProps?.pendingImages?.[0];
    await key("\x1b[200~/help\n\x1b[201~");
    await key("\r");
    expect(screen()).toContain("命令含换行");
    expect(fake.screenProps?.pendingImages).toEqual([image]);
    expect(fake.sends).toHaveLength(0);
  });

  it("DDD02 preserves the multiline /task route and connection refusal", async () => {
    const { key } = await mount(120, 40, undefined, "chat-mock");
    const text = "/task 第一行\n第二行";
    await key(`\x1b[200~${text}\x1b[201~`);
    await key("\r");
    expect(screen()).toContain("并行任务需要连接支持受理回执");
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe(text);
    expect(fake.sends).toHaveLength(0);
  });

  it("DDD02 preserves the multiline /skill route and connection refusal", async () => {
    const { key } = await mount(120, 40, undefined, "chat-mock");
    const text = "/skill create 第一行\n第二行";
    await key(`\x1b[200~${text}\x1b[201~`);
    await key("\r");
    expect(screen()).toContain("技能提交需要连接支持完整受理回执");
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe(text);
    expect(fake.sends).toHaveLength(0);
  });

  it("DDD02 sends an unchanged restored multiline command as original data", async () => {
    const { key } = await mount(120, 40, undefined, "chat-mock");
    fake.restoredText = "/help\n";
    fake.interceptRestored = true;
    await key("\x1b[200~/help\n\x1b[201~");
    await key("\r");
    expect(fake.restoredSubmissions).toEqual(["/help\n"]);
  });

  it("submits unchanged restored slash text as data and retains edited local-command routing", async () => {
    const { key } = await mount(120, 40, undefined, "chat-mock");
    fake.restoredText = "/queue";
    fake.interceptRestored = true;
    await key("/queue");
    await key("\r");
    expect(fake.restoredSubmissions).toEqual(["/queue"]);

    fake.restoredText = "/mode";
    await key("/queue");
    await key("\r");
    expect(fake.restoredSubmissions).toEqual(["/queue"]);
    expect(fake.failures).toHaveLength(0);
  });

  it("keeps input usable, first messages visible and accumulated across rounds", async () => {
    const { key } = await mount();
    const inputY = fake.model?.cursor?.y;
    await key("first question");
    await key("\r");
    await waitFor(() => fake.sends.length === 1);
    event({ type: "model/text-delta", seq: 1, delta: "first " });
    event({ type: "model/text-delta", seq: 2, delta: "answer" });
    await pause(150);
    expect(screen()).toContain("first answer▌");
    event({ type: "turn/completed", seq: 3, reply: "first answer" });
    fake.sends[0]?.resolve({ reply: "first answer" });
    await pause();
    await key("second question");
    await key("\r");
    event({ type: "turn/completed", turnId: "two", reply: "second answer" });
    fake.sends[1]?.resolve({ reply: "second answer" });
    await pause();
    expect(screen()).toContain("first question");
    expect(screen()).toContain("first answer");
    expect(screen()).toContain("second question");
    expect(screen()).toContain("second answer");
    await key("third draft");
    expect(screen()).toContain("third draft");
    expect(fake.model?.cursor?.y).toBe(inputY);
  });

  it("does not let the previous RPC reset the next queued round", async () => {
    const { key } = await mount();
    await key("one");
    await key("\r");
    expect(screen()).toContain("one");
    // The pending legacy RPC has not acknowledged handoff; edit its retained editor explicitly.
    for (let n = 0; n < 3; n++) await key("\x7f");
    await key("two");
    await key("\r");
    expect(fake.sends.map((s) => s.text)).toEqual(["one"]);
    event({ type: "turn/completed", reply: "first" });
    await pause();
    fake.sends[0]?.resolve({ reply: "first" });
    await pause();
    expect(fake.sends.map((s) => s.text)).toEqual(["one", "two"]);
    await key("three");
    await key("\r");
    expect(fake.sends.map((s) => s.text)).toEqual(["one", "two"]);
    event({ type: "turn/completed", turnId: "two", reply: "second" });
    fake.sends[1]?.resolve({ reply: "second" });
    await pause();
    expect(fake.sends.map((s) => s.text)).toEqual(["one", "two", "three"]);
    expect(screen()).toContain("first");
    expect(screen()).toContain("second");
  });

  it("browses early history without being pulled to the tail by new output or resize", async () => {
    const { key, target } = await mount(80, 24);
    for (let id = 0; id < 80; id++)
      event({ type: "turn/completed", turnId: `t${id}`, reply: `answer-${id}` });
    await pause();
    for (let i = 0; i < 35 && !screen().includes("answer-0"); i++) await key("\x1b[5~");
    expect(screen()).toContain("answer-0");
    const anchor = fake.model?.transcript?.rows[fake.model.transcript.start]?.anchor;
    event({ type: "turn/completed", turnId: "latest", reply: "new answer" });
    await pause();
    expect(screen()).toContain("answer-0");
    expect(fake.model?.transcript?.rows[fake.model.transcript.start]?.anchor).toEqual(anchor);
    target.resize(40, 24);
    await pause();
    expect(screen()).toContain("answer-0");
    await key("\x1b");
    expect(screen()).toContain("new answer");
  });

  it("does not switch session or compact until the owning RPC has finished", async () => {
    const { key } = await mount();
    await key("one");
    await key("\r");
    expect(screen()).toContain("one");
    // The pending legacy RPC has not acknowledged handoff; edit its retained editor explicitly.
    for (let n = 0; n < 3; n++) await key("\x7f");
    await key("two");
    await key("\r");
    event({ type: "turn/completed", reply: "first" });
    await pause();
    for (const command of ["/new", "/resume", "/compact"]) {
      await key(command);
      await key("\r");
    }
    expect(fake.starts).toBe(1);
    expect(fake.resumes).toBe(0);
    expect(fake.exits).toBe(0);
    expect(fake.compacts).toBe(0);
    fake.sends[0]?.resolve({ reply: "first" });
    await pause();
    expect(fake.sends.map((s) => [s.id, s.text])).toEqual([
      ["chat-mock", "one"],
      ["chat-mock", "two"],
    ]);
  });

  it.each(["event", "rpc"])(
    "seals a failed streaming reply via %s and keeps the next input usable",
    async (failure) => {
      const { key } = await mount();
      await key("question");
      await key("\r");
      event({ type: "model/text-delta", delta: "partial answer", seq: 1 });
      await pause(150);
      expect(screen()).toContain("partial answer▌");
      if (failure === "event") {
        event({ type: "turn/failed", seq: 2, error: "mock failure" });
      }
      fake.sends[0]?.reject(new Error("mock failure"));
      await pause();
      if (failure === "rpc") {
        // The RPC observation is unknown until this original turn supplies a terminal event.
        expect(screen()).toContain("请求收尾未确认：mock failure");
        expect(screen()).toContain("/resume");
        expect(screen()).toContain("partial answer▌");
        expect(screen()).toContain("question");
        expect(fake.sends).toHaveLength(1);
        event({ type: "turn/failed", seq: 2, error: "mock failure" });
        await pause();
      }
      expect(screen()).toContain("partial answer");
      expect(screen()).not.toContain("partial answer▌");
      expect(screen()).toContain("mock failure");
      event({ type: "model/text-delta", seq: 3, delta: "late chunk" });
      await pause(150);
      expect(screen()).not.toContain("late chunk");
      expect(screen()).toContain("question");
      for (let n = 0; n < 8; n++) await key("\x7f");
      await key("new draft");
      expect(screen()).toContain("new draft");
      expect(screen()).not.toContain("questionnew draft");
      if (failure === "rpc") expect(fake.sends).toHaveLength(1);
    },
  );

  it.each([
    [80, 24],
    [40, 16],
  ])("keeps queue drafting safe while approvals change at %s columns", async (columns, rows) => {
    const { key, input } = await mount(columns, rows);
    await key("first");
    await key("\r");
    await waitFor(() => fake.sends.length === 1, "first pending request");
    for (let index = 0; index < "first".length; index++) await key("\x7f");
    fake.listeners.get("approvalRequest")?.({
      approvalId: "A",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x1b[A");
    await key("\x1b[A");
    expect(screen()).toContain("▶ 本次批准");
    await key("\x05");
    expect(screen()).toContain("审批待处理");
    expect(screen()).toContain("Ctrl+E");
    expect(screen()).toContain("排队发送");
    expect(screen()).toMatch(/共享队列状态未确认|当前连接不支持共享队列/u);
    await key("\x1b[200~second\nline\x1b[201~");
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("second\nline");
    fake.listeners.get("approvalClosed")?.({
      approvalId: "A",
      status: "settled",
      decision: "abort",
    });
    fake.listeners.get("approvalRequest")?.({
      approvalId: "B",
      tool: "edit_file",
      path: "second.txt",
    });
    await pause();
    await key("\r");
    expect(fake.responses).toEqual([]);
    expect(fake.sends.map((entry) => entry.text)).toEqual(["first"]);
    await key("\x05");
    expect(screen()).toContain("审批 B");
    expect(screen()).toContain("▶ 拒绝");
    await key("\x1b[A");
    expect(screen()).toContain("▶ 本会话自动");
    input.write("\x1b[B");
    input.write("\r");
    await pause();
    expect(fake.responses).toEqual([]);
    expect(screen()).toContain("▶ 拒绝");
    await key("\r");
    expect(fake.responses).toEqual([{ id: "B", decision: "denied" }]);
    fake.sends[0]?.resolve({ reply: "first done" });
    await waitFor(() => fake.sends.length === 2, "second queued request");
    expect(fake.sends[1]?.text).toBe("second\nline");
    fake.sends[1]?.resolve({ reply: "second done" });
  });

  it("retains a draft when the approval closes before its Enter arrives", async () => {
    const { key } = await mount(80, 24);
    await key("first");
    await key("\r");
    await waitFor(() => fake.sends.length === 1);
    for (let index = 0; index < "first".length; index++) await key("\x7f");
    fake.listeners.get("approvalRequest")?.({
      approvalId: "closing",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x05");
    await key("unsent draft");
    await key("\x05");
    fake.listeners.get("approvalClosed")?.({
      approvalId: "closing",
      status: "settled",
      decision: "abort",
    });
    await pause();
    expect(screen()).toContain("审批已变化");
    await key("\r");
    expect(fake.responses).toEqual([]);
    expect(fake.sends.map((entry) => entry.text)).toEqual(["first"]);
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("unsent draft");
    await key("\x05");
    expect(screen()).toContain("审批已结束");
    await key("\r");
    fake.sends[0]?.resolve({ reply: "first done" });
    await waitFor(() => fake.sends.length === 2);
    expect(fake.sends[1]?.text).toBe("unsent draft");
    fake.sends[1]?.resolve({ reply: "second done" });
  });

  it("returns to normal input when the visible local approval is confirmed closed", async () => {
    const { key } = await mount(80, 24);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "own",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x05");
    await key("retained draft");
    await key("\x05");
    await key("\r");
    expect(fake.responses).toEqual([{ id: "own", decision: "denied" }]);
    expect(fake.screenProps?.approvalDraftHint).toBeUndefined();
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("retained draft");
    expect(screen()).not.toContain("审批已变化");
  });

  it.each(["denied", "approved"])(
    "matches a closing notice arriving before the original RPC: %s",
    async (decision) => {
      let release = (): void => {};
      fake.approvalWait = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        const { key } = await mount(80, 24);
        fake.listeners.get("approvalRequest")?.({
          approvalId: "notice",
          tool: "write_file",
          path: "fixture.txt",
        });
        await pause();
        await key("\x05");
        await key("retained");
        await key("\x05");
        await key("\r");
        expect(fake.responses).toEqual([{ id: "notice", decision: "denied" }]);
        fake.listeners.get("approvalClosed")?.({
          approvalId: "notice",
          status: "settled",
          decision,
        });
        await pause();
        if (decision === "denied") expect(fake.screenProps?.approvalDraftHint).toBeUndefined();
        else {
          expect(screen()).toContain("审批已变化");
          await key("\r");
          expect(fake.sends).toEqual([]);
        }
        expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("retained");
      } finally {
        release();
      }
    },
  );

  it.each(["failed", "replacement"])(
    "keeps the focus guard after an unconfirmed local response: %s",
    async (kind) => {
      let release = (): void => {};
      fake.approvalWait = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (kind === "failed") fake.approvalFailure = new Error("response failed");
      try {
        const { key } = await mount(80, 24);
        fake.listeners.get("approvalRequest")?.({
          approvalId: "old",
          tool: "write_file",
          path: "fixture.txt",
        });
        await pause();
        await key("\x05");
        await key("retained");
        await key("\x05");
        await key("\r");
        expect(fake.responses).toEqual([{ id: "old", decision: "denied" }]);
        if (kind === "replacement")
          fake.listeners.get("approvalRequest")?.({
            approvalId: "new",
            tool: "edit_file",
            path: "other.txt",
          });
        release();
        await pause();
        if (kind === "failed")
          fake.listeners.get("approvalClosed")?.({
            approvalId: "old",
            status: "settled",
            decision: "denied",
          });
        await pause();
        expect(screen()).toContain("审批已变化");
        await key("\r");
        expect(fake.responses).toEqual([{ id: "old", decision: "denied" }]);
        expect(fake.sends).toEqual([]);
        expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("retained");
      } finally {
        release();
      }
    },
  );

  it("waits for the resumed input frame to flush before Enter or paste", async () => {
    const { key, input, target } = await mount(80, 24);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "flush",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x05");
    await key("retained");
    await key("\x05");
    (target as unknown as { auto: boolean }).auto = false;
    try {
      await key("\r");
      expect(fake.responses).toEqual([{ id: "flush", decision: "denied" }]);
      input.write("\r");
      input.write("\x1b[200~hidden\x1b[201~");
      await pause();
      expect(fake.sends).toEqual([]);
      expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("retained");
      (target as unknown as { auto: boolean }).auto = true;
      target.release();
      await pause(150);
      await key("\r");
      await waitFor(() => fake.sends.length === 1);
      expect(fake.sends[0]?.text).toBe("retained");
      fake.sends[0]?.resolve({ reply: "done" });
    } finally {
      (target as unknown as { auto: boolean }).auto = true;
      target.release();
    }
  });

  it("keeps same-batch typing without sending through a newly opened help panel", async () => {
    const { key, input } = await mount(80, 24);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "batch",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x05");
    await key("retained");
    await key("\x05");
    await key("\r");
    await pause(150);
    input.write("\x1b[97u\x1b[98u");
    await pause();
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("retainedab");
    expect(fake.sends).toEqual([]);
  });

  it("does not act on a restored overlay before its frame is flushed", async () => {
    const { key, input, target } = await mount(80, 24);
    await key("\x07");
    expect(fake.screenProps?.helpOpen).toBe(true);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "overlay",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x05");
    await key("\x05");
    (target as unknown as { auto: boolean }).auto = false;
    try {
      await key("\r");
      expect(fake.responses).toEqual([{ id: "overlay", decision: "denied" }]);
      input.write("\x1b");
      await pause();
      expect(fake.screenProps?.helpOpen).toBe(true);
      (target as unknown as { auto: boolean }).auto = true;
      target.release();
      await pause(150);
      await key("\x1b");
      expect(fake.screenProps?.helpOpen).toBe(false);
    } finally {
      (target as unknown as { auto: boolean }).auto = true;
      target.release();
    }
  });

  it("does not submit a draft from the same input batch that opens help", async () => {
    const { key, input } = await mount(80, 24);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "help-batch",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x05");
    await key("retained");
    await key("\x05");
    await key("\r");
    await pause(150);
    expect(fake.responses).toEqual([{ id: "help-batch", decision: "denied" }]);
    input.write("\x1b[103;5u\x1b[13u");
    await pause();
    expect(fake.sends).toEqual([]);
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("retained");
    expect(fake.screenProps?.helpOpen).toBe(true);
  });

  it("allows a same-batch character followed by Enter after approval", async () => {
    const { key, input } = await mount(80, 24);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "batch-enter",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x05");
    await key("retained");
    await key("\x05");
    await key("\r");
    await pause(150);
    input.write("\x1b[97u\x1b[13u");
    await waitFor(() => fake.sends.length === 1);
    expect(fake.sends[0]?.text).toBe("retaineda");
    fake.sends[0]?.resolve({ reply: "done" });
  });

  it.each([false, true])(
    "keeps a draft when Ctrl+C and Enter arrive together after approval (preceded by typing: %s)",
    async (typed) => {
      const { key, input } = await mount(80, 24);
      fake.listeners.get("approvalRequest")?.({
        approvalId: "exit-batch",
        tool: "write_file",
        path: "fixture.txt",
      });
      await pause();
      await key("\x05");
      await key("retained");
      await key("\x05");
      await key("\r");
      await pause(150);
      input.write(`${typed ? "\x1b[97u" : ""}\x1b[99;5u\x1b[13u`);
      await pause();
      expect(fake.sends).toEqual([]);
      expect(fake.screenProps?.exitConfirm).toBe(true);
      expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe(
        `retained${typed ? "a" : ""}`,
      );
      await key("\x1b");
      expect(fake.screenProps?.exitConfirm).toBe(false);
      await pause(150);
      await key("b");
      expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe(
        `retained${typed ? "a" : ""}b`,
      );
    },
  );

  it("waits for the new focus frame before Enter or Escape can act", async () => {
    const { key, input } = await mount(80, 24);
    await key("saved draft");
    fake.listeners.get("approvalRequest")?.({
      approvalId: "rapid-focus",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    input.write("\x05");
    input.write("\r");
    await pause();
    expect(fake.sends).toEqual([]);
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("saved draft");
    input.write("\x05");
    input.write("\x1b");
    await pause();
    expect(fake.responses).toEqual([]);
    await key("\x1b");
    expect(fake.responses).toEqual([{ id: "rapid-focus", decision: "denied" }]);
  });

  it("shows a restored draft's actual mode in a narrow approval frame", async () => {
    const { key, target } = await mount(80, 24);
    await key("saved draft");
    fake.restoredText = "saved draft";
    fake.restoredMode = "interrupt-send";
    fake.listeners.get("approvalRequest")?.({
      approvalId: "narrow-mode",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x05");
    target.resize(24, 10);
    await pause();
    expect(screen()).toContain("停止后发送");
    expect(fake.model?.approvalDraftReady).toBe(true);
    expect(fake.responses).toEqual([]);
    expect(fake.sends).toEqual([]);
  });

  it("retains the visible draft when approval drafting is resized to critical", async () => {
    const { key, target } = await mount(80, 24);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "resized",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    await key("\x05");
    await key("visible");
    target.resize(20, 8);
    await pause();
    await key("hidden");
    await key("\x1b[200~pasted\ntext\x1b[201~");
    await key("\r");
    expect(fake.responses).toEqual([]);
    expect(fake.sends).toEqual([]);
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("visible");
    target.resize(80, 24);
    await pause();
    expect(screen()).toContain("visible");
  });

  it("does not confirm when the full approval identity cannot be displayed", async () => {
    const { key } = await mount(40, 16);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "oversized-".repeat(100),
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    expect(fake.model?.approvalActionVisible).toBe(false);
    await key("\x1b[A");
    await key("\x1b[A");
    await key("\r");
    expect(fake.responses).toEqual([]);
  });

  it("does not enter invisible approval drafting in a critical window", async () => {
    const { key, target } = await mount(80, 24);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "tiny-draft",
      tool: "write_file",
      path: "fixture.txt",
    });
    await pause();
    target.resize(20, 8);
    await pause();
    await key("\x05");
    await key("hidden text");
    await key("\r");
    expect(screen()).toContain("审批受限");
    expect(fake.responses).toEqual([]);
    expect(fake.sends).toEqual([]);
    expect(fake.screenProps?.draftLines.map((line) => line.text).join("\n")).toBe("");
  });

  it("clamps approval paging at the tail and responds immediately to PageUp", async () => {
    const { key, target } = await mount(40, 24);
    fake.listeners.get("approvalRequest")?.({
      approvalId: "pages",
      tool: "edit_file",
      path: "long-path/".repeat(90),
    });
    await pause();
    for (let n = 0; n < 20; n++) await key("\x1b[6~");
    const tail = fake.model?.approvalViewport?.start ?? 0;
    await key("\x1b[5~");
    expect(fake.model?.approvalViewport?.start).toBe(tail - 3);
    target.resize(80, 24);
    await pause();
    const resized = fake.model?.approvalViewport?.start ?? 0;
    await key("\x1b[5~");
    expect(fake.model?.approvalViewport?.start).toBe(Math.max(0, resized - 3));
  });

  it("offers visible choices, resets every request, preserves draft and blocks paste", async () => {
    const { key } = await mount(40, 24);
    await key("saved draft");
    await key("\x07");
    const request = (id: string): void => {
      fake.listeners.get("approvalRequest")?.({
        approvalId: id,
        tool: "edit_file",
        path: "长路径/".repeat(50),
      });
    };
    request("A");
    await pause();
    expect(screen()).toContain("▶ 拒绝");
    await key("y");
    expect(fake.responses).toEqual([]);
    await key("\x1b[A");
    await key("\x1b[A");
    expect(screen()).toContain("▶ 本次批准");
    request("B");
    await pause();
    expect(screen()).toContain("▶ 拒绝");
    await key("\x1b[200~hidden paste\x1b[201~");
    await key("\x1b[6~");
    expect(screen()).toContain("▶ 拒绝");
    await key("\r");
    expect(fake.responses).toEqual([{ id: "B", decision: "denied" }]);
    await key("\x1b");
    expect(screen()).toContain("saved draft");
    expect(screen()).not.toContain("hidden paste");
    request("C");
    await pause();
    await key("\x1b[A");
    await key("\x1b[A");
    await key("\r");
    expect(fake.responses.at(-1)).toEqual({ id: "C", decision: "approved" });
  });

  it("does not confirm hidden approval in a critical window", async () => {
    const { key, target } = await mount();
    fake.listeners.get("approvalRequest")?.({
      approvalId: "tiny",
      tool: "edit_file",
      path: "fixture.ts",
    });
    await pause();
    await key("\x1b[A");
    await key("\x1b[A");
    target.resize(20, 8);
    await pause();
    expect(screen()).toContain("审批受限");
    await key("\r");
    expect(fake.responses).toEqual([]);
    await key("\x1b");
    expect(fake.responses).toEqual([{ id: "tiny", decision: "denied" }]);
  });

  it("uses the visible 37-column content width for Home, End and Tab in a 40-column window", async () => {
    const { key } = await mount(40, 24);
    await key("x".repeat(40));
    await key("\x1b[H");
    await key("Q");
    expect(screen()).toContain("  Qxxx");
    expect(screen()).not.toContain("  xQ");
    await key("\x1b[F");
    expect(fake.model?.cursor?.x).toBe(6);
    await key("\x1b[H");
    await key("\x1b[3~");
    await key("\x1b[F");
    expect(fake.model?.cursor?.x).toBe(5);
    await key("\t");
    expect(screen()).toContain("  xxx  ");
    expect(fake.model?.cursor?.x).toBe(6);
  });
});
