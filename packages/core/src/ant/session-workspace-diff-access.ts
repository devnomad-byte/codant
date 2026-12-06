import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import { SandboxManager } from "../sandbox/manager.js";
import type { SandboxRuntime } from "../sandbox/sandbox-runtime.js";
import { randomUUID } from "node:crypto";

import { ConfigError } from "../model/types.js";
import { runtimePaths } from "../platform.js";
import { workspaceDiffParamsSchema } from "../context/workspace-diff-schema.js";
import type {
  WorkspaceDiffParams,
  WorkspaceDiffPage,
  WorkspaceDiffResponse,
} from "../context/workspace-diff-schema.js";
import type { SessionOperations } from "./session-operations.js";
import type { ToolReadOwner } from "./tool-read.js";
import { WorkspaceDiffCapture } from "./workspace-diff-capture.js";
import { WorkspaceDiffEngine } from "./workspace-diff-engine.js";
import { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import { WorkspaceDiffPages } from "./workspace-diff-pages.js";
import { WorkspaceDiffSource } from "./workspace-diff-source.js";

/** Original transport identity is host-issued and is never part of RPC input. */
export interface WorkspaceDiffOwner {
  readonly signal: AbortSignal;
}
export interface WorkspaceDiffHost {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly scope: object;
  readonly owner: WorkspaceDiffOwner;
  readonly excludedRoots: readonly string[];
  assertCurrent(): void;
}
interface Query {
  readonly id: string;
  readonly version: string;
  readonly capturedAt: number;
  readonly host: WorkspaceDiffHost;
  readonly path: string | undefined;
  readonly stop: AbortController;
  readonly signal: AbortSignal;
  readonly release: () => void;
  readonly confirmClose: () => Promise<void>;
  readonly manager: SandboxManager;
  capture: WorkspaceDiffCapture | undefined;
  source: WorkspaceDiffSource | undefined;
  pages: WorkspaceDiffPages | undefined;
  pending: Promise<WorkspaceDiffPage> | undefined;
  retirement: Promise<void> | undefined;
  first: WorkspaceDiffPage | undefined;
  last: WorkspaceDiffPage | undefined;
  lastCursor: string | undefined;
  physicalClosed: boolean;
}

/** Original Session admission owns capture, source, immutable version and monotonically advanced pages. */
export class SessionWorkspaceDiffAccess {
  readonly #queries = new Map<string, Query>();
  constructor(
    private readonly operations: SessionOperations,
    private readonly reads: ToolReadOwner,
    private readonly signal: AbortSignal,
    private readonly dataDirectory: string | undefined,
    private readonly gitMetadataPolicy?: GitMetadataPolicy,
    private readonly sandbox?: SandboxRuntime,
  ) {}

  get supported(): boolean {
    return this.dataDirectory !== undefined && this.sandbox !== undefined;
  }
  get hasActiveWork(): boolean {
    return this.#queries.size !== 0;
  }

  query(host: WorkspaceDiffHost, input: WorkspaceDiffParams): Promise<WorkspaceDiffResponse> {
    const params = workspaceDiffParamsSchema.parse(input);
    if (params.kind === "close") return this.close(host.sessionId, params.queryId, host.owner);
    this.signal.throwIfAborted();
    host.owner.signal.throwIfAborted();
    host.assertCurrent();
    if (params.kind === "page") {
      const state = this.#owned(host.sessionId, params.queryId, host.owner);
      this.#current(state);
      if (state.version !== params.version)
        throw new ConfigError("差异快照版本不属于原查询，未刷新预算。");
      if (state.pending !== undefined)
        throw new ConfigError("同差异查询已有待确认操作，请等待原请求。");
      if (params.cursor === state.lastCursor && state.last !== undefined)
        return Promise.resolve(state.last);
      const expected = state.last === undefined ? state.first?.nextCursor : state.last.nextCursor;
      if (expected === undefined || params.cursor !== expected)
        throw new ConfigError("差异游标已过期或快照读完，未扫描或重置预算。");
      return this.#run(state, () => {
        this.#current(state);
        if (state.pages === undefined) throw new ConfigError("原差异快照尚未就绪。");
        const page = state.pages.next();
        state.lastCursor = params.cursor;
        state.last = page;
        return page;
      });
    }
    for (const state of this.#queries.values()) {
      if (
        state.host.sessionId !== host.sessionId ||
        state.host.owner !== host.owner ||
        state.path !== params.path
      )
        continue;
      this.#current(state);
      if (state.pending !== undefined || state.first === undefined)
        throw new ConfigError("同范围差异查询正在捕获或关闭未确认，请等待原请求。");
      if (state.lastCursor !== undefined)
        throw new ConfigError("原差异快照已分页，请继续原游标或明确关闭后刷新。");
      return Promise.resolve(state.first);
    }
    if (this.dataDirectory === undefined)
      throw new ConfigError("宿主未装配差异捕获目录，查询不可用。");
    if (this.sandbox === undefined)
      throw new ConfigError("宿主未装配原差异沙箱运行时，未派发来源读取。");
    if (this.#queries.size >= 16)
      throw new ConfigError("差异查询达到16个（含关闭未确认），请关闭原查询。");
    this.reads.assertSettled(host.scope);
    const id = randomUUID(),
      stop = new AbortController();
    const signal = AbortSignal.any([this.signal, host.owner.signal, stop.signal]);
    const state: Query = {
      id,
      version: randomUUID(),
      capturedAt: Math.floor(Date.now() / 1000),
      host,
      path: params.path,
      stop,
      signal,
      release: () => {
        void this.#releaseClosed(state).catch(() => {
          /* Original failure stays in the query/read owner. */
        });
      },
      confirmClose: () => this.#retire(state),
      manager: new SandboxManager({ workspaceRoot: host.workspaceRoot, runtime: this.sandbox }),
      capture: undefined,
      source: undefined,
      pages: undefined,
      pending: undefined,
      retirement: undefined,
      first: undefined,
      last: undefined,
      lastCursor: undefined,
      physicalClosed: false,
    };
    this.#queries.set(id, state);
    signal.addEventListener("abort", state.release, { once: true });
    return this.#run(state, () => this.#build(state));
  }

  #owned(sessionId: string, id: string, owner: object): Query {
    const state = this.#queries.get(id);
    if (state === undefined || state.host.sessionId !== sessionId || state.host.owner !== owner)
      throw new ConfigError("差异查询不属于原会话和连接，未访问快照。");
    return state;
  }
  #current(state: Query): void {
    state.signal.throwIfAborted();
    state.host.assertCurrent();
    if (this.#queries.get(state.id) !== state || state.retirement !== undefined)
      throw new ConfigError("原差异查询正在关闭或已释放。");
  }
  #run(
    state: Query,
    operation: () => WorkspaceDiffPage | Promise<WorkspaceDiffPage>,
  ): Promise<WorkspaceDiffPage> {
    const pending = this.operations.own(operation);
    state.pending = pending;
    const clear = (): void => {
      if (state.pending === pending) state.pending = undefined;
    };
    void pending.then(clear, clear);
    return pending;
  }
  async #build(state: Query): Promise<WorkspaceDiffPage> {
    let failure: unknown;
    try {
      this.#current(state);
      const directory = this.dataDirectory;
      if (directory === undefined) throw new ConfigError("原宿主差异目录不可用。");
      const original = {
        workspaceRoot: state.host.workspaceRoot,
        scope: state.host.scope,
        readOwner: this.reads,
        signal: state.signal,
        excludedRoots: state.host.excludedRoots,
        assertCurrent: () => this.#current(state),
      };
      const capture = (state.capture = new WorkspaceDiffCapture({
        ...original,
        parentDirectory: runtimePaths(directory).directory,
      }));
      const budget = new WorkspaceDiffGitBudget();
      const source = (state.source = new WorkspaceDiffSource({
        gitMetadataPolicy: this.gitMetadataPolicy,
        ...original,
        dataDirectory: directory,
        manager: state.manager,
        capture,
        budget,
        ...(state.path === undefined ? {} : { path: state.path }),
      }));
      const manifest = await new WorkspaceDiffEngine(source, capture, budget).build();
      // Physical settlement precedes publication. Final append provenance comes from the same retained capture.
      await this.#physicalClose(state);
      this.#current(state);
      const records = capture.sourceRecords;
      const confirmed = Object.freeze({
        ...manifest,
        provenance: Object.freeze({
          ...manifest.provenance,
          sourceRecordCount: records.count,
          sourceRecordSHA256: records.sha256,
        }),
      });
      const pages = (state.pages = new WorkspaceDiffPages(
        confirmed,
        {
          sessionId: state.host.sessionId,
          queryId: state.id,
          version: state.version,
          capturedAt: state.capturedAt,
        },
        {
          workspaceRoot: state.host.workspaceRoot,
          ...(state.path === undefined ? {} : { path: state.path }),
        },
      ));
      state.capture = undefined;
      state.source = undefined;
      return (state.first = pages.next());
    } catch (cause) {
      failure = cause;
      try {
        await this.#physicalClose(state);
      } catch (close) {
        this.reads.capture(state.host.scope, {
          cause: new AggregateError([cause, close], "原差异捕获及关闭未确认，保留同查询。", {
            cause,
          }),
          confirmClose: state.confirmClose,
        });
      }
      this.#remove(state);
      throw failure;
    }
  }
  async #physicalClose(state: Query): Promise<void> {
    if (state.physicalClosed) return;
    await state.source?.close();
    await state.capture?.close();
    const failures = await this.reads.settle(
      state.host.scope,
      new Set([...this.#queries.values()].map((query) => query.confirmClose)),
    );
    if (failures.length !== 0) throw new AggregateError(failures, "原差异读取关闭仍未确认。");
    await state.manager.drain();
    state.manager.assertSettled();
    // This query borrows the daemon Runtime; only its own Manager is retired.
    state.manager.dispose();
    state.manager.assertSettled();
    state.physicalClosed = true;
  }
  #remove(state: Query): void {
    state.signal.removeEventListener("abort", state.release);
    state.pages?.close();
    state.pages = undefined;
    state.first = undefined;
    state.last = undefined;
    state.capture = undefined;
    state.source = undefined;
    if (this.#queries.get(state.id) === state) this.#queries.delete(state.id);
  }
  #retire(state: Query): Promise<void> {
    if (state.retirement !== undefined) return state.retirement;
    const retirement = Promise.resolve().then(async () => {
      state.stop.abort(new ConfigError("原差异查询已撤准入。"));
      await Promise.allSettled([state.pending]);
      try {
        await this.#physicalClose(state);
      } catch (cause) {
        this.reads.capture(state.host.scope, { cause, confirmClose: state.confirmClose });
      }
      this.#remove(state);
    });
    state.retirement = retirement;
    const clear = (): void => {
      if (state.retirement === retirement) state.retirement = undefined;
    };
    void retirement.then(clear, clear);
    return retirement;
  }

  async #releaseClosed(state: Query): Promise<void> {
    await this.#retire(state);
    // Base retirement is now physically confirmed; invoke that exact registered callback, never recurse into this wrapper.
    await this.reads.confirm(state.host.scope, state.confirmClose);
  }

  /** Release remains accepted after stop or disappearance; only the original owner can release its query. */
  async close(sessionId: string, queryId: string, owner: object): Promise<WorkspaceDiffResponse> {
    const state = this.#owned(sessionId, queryId, owner);
    await this.#releaseClosed(state);
    return Object.freeze({ kind: "closed", queryId });
  }
  async releaseSession(sessionId: string, owner?: object): Promise<void> {
    const results = await Promise.allSettled(
      [...this.#queries.values()]
        .filter(
          (state) =>
            state.host.sessionId === sessionId &&
            (owner === undefined || state.host.owner === owner),
        )
        .map((state) => this.#releaseClosed(state)),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length !== 0) throw new AggregateError(failures, "原会话差异查询尚未关闭。");
  }
  async drain(): Promise<unknown[]> {
    const results = await Promise.allSettled(
      [...this.#queries.values()].map((state) => this.#releaseClosed(state)),
    );
    return results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
  }
}
