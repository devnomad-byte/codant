import { ConfigError, ModelFailure } from "../model/types.js";
import type { BoundModel } from "../model/types.js";
import { ModelTargetChangedError } from "../model/client.js";
import type { ModelClient, ModelTargetIdentity } from "../model/client.js";
import { sessionModelRecordSchema } from "../context/session-model-selection-schema.js";
import type { SessionModelRecord } from "../context/session-model-selection-schema.js";
import { encodeSessionModelRecord } from "./session-model-history.js";
import type { RecoveredSessionModel } from "./session-model-history.js";
import type { SessionEntry } from "./session-types.js";
import type { SessionHistoryWriter } from "./session-history-writer.js";
import type { SessionOperation, SessionOperations } from "./session-operations.js";
import type { SessionOperationAdmission } from "./session-operation-admission.js";
import { SessionUnavailableError } from "./session-permission-modes.js";
import { resolveCasteAlias } from "./worker-role.js";

type RecordAt<P extends SessionModelRecord["phase"]> = Extract<SessionModelRecord, { phase: P }>;
export type SessionModelChoice = SessionModelRecord["choice"];
export interface SessionModelSelectionInput {
  readonly selectionId: string;
  readonly expectedCurrentId: string | null;
  readonly choice: SessionModelChoice;
}
export class SessionModelSelectionError extends ConfigError {
  constructor(
    readonly failureCode: RecordAt<"failed">["failureCode"],
    message: string,
  ) {
    super(message);
  }
}
type SelectionStatus = "queued" | "applied" | "failed" | "unconfirmed";
export interface SessionModelSelectionView {
  readonly sessionId: string;
  readonly current: RecordAt<"applied"> | null;
  readonly pending: {
    readonly status: "queued" | "unconfirmed";
    readonly record: RecordAt<"requested">;
  } | null;
  readonly failure: RecordAt<"failed"> | null;
  readonly selection?: { readonly status: SelectionStatus; readonly record: SessionModelRecord };
}
export interface SessionModelTargetView {
  readonly sessionId: string;
  readonly target: ModelTargetIdentity;
  readonly source: "session" | "project" | "global" | "configured";
}
interface Selection {
  readonly request: RecordAt<"requested">;
  record: SessionModelRecord;
  status: SelectionStatus;
  operation?: SessionOperation<void>;
  writer?: SessionHistoryWriter;
  payload?: string;
  saving?: SessionModelRecord;
  cause?: unknown;
  resultFailure?: unknown;
  recovery?: Promise<void>;
  readonly confirmed: Promise<void>;
  confirm(): void;
}
interface State {
  readonly selections: Map<string, Selection>;
  pending?: Selection;
}

/** A recovered unconfirmed control never licenses another model request. */
export function getSessionModelTarget(entry: SessionEntry): ModelTargetIdentity | undefined {
  if (entry.modelSelection?.pending !== undefined)
    throw new ConfigError("原模型选择写入尚未确认；原现场保留，请按原选择ID确认，勿重发。");
  const choice = entry.modelSelection?.current?.choice;
  return choice?.kind === "alias" ? choice.sourceIdentity : undefined;
}

/** One session-local control in the original input FIFO; never performs inference. */
export class SessionModelSelections {
  readonly #states = new WeakMap<SessionEntry, State>();
  constructor(
    private readonly host: {
      readonly signal: AbortSignal;
      readonly entries: ReadonlyMap<string, SessionEntry>;
      readonly exits: ReadonlyMap<string, Promise<void>>;
      readonly operations: SessionOperations;
      readonly admission: SessionOperationAdmission;
      readonly modelClient: ModelClient;
      readonly assertSettled: (entry: SessionEntry) => void;
      readonly validate: (
        entry: SessionEntry,
        target: ModelTargetIdentity,
        bound: BoundModel,
      ) => Promise<"context" | "capability" | undefined>;
    },
  ) {}

  #entry(sessionId: string, admission = false): SessionEntry {
    if (admission) this.host.admission.assertReady(sessionId);
    const entry = this.host.entries.get(sessionId);
    if (entry === undefined || (admission && this.host.exits.has(sessionId)))
      throw new SessionUnavailableError(sessionId);
    if (entry.session.executionOrigin === "exec" || entry.session.boundModel !== undefined)
      throw new ConfigError("固定执行模型不接受普通会话选模，未修改该执行或全局默认。");
    return entry;
  }
  #original(entry: SessionEntry): void {
    this.host.signal.throwIfAborted();
    if (this.host.entries.get(entry.session.id) !== entry)
      throw new SessionUnavailableError(entry.session.id);
  }
  #state(entry: SessionEntry): State {
    const known = this.#states.get(entry);
    if (known !== undefined) return known;
    const state: State = { selections: new Map() };
    const recovered = entry.modelSelection;
    for (const { request, terminal } of recovered?.requests.values() ?? []) {
      const record = terminal === "pending" ? request : terminal;
      const row = this.#selection(request);
      row.record = record;
      row.status = record.phase === "requested" ? "unconfirmed" : record.phase;
      state.selections.set(record.selectionId, row);
      if (row.status === "unconfirmed") state.pending = row;
      else row.confirm();
    }
    this.#states.set(entry, state);
    return state;
  }
  #publish(entry: SessionEntry, projection: Omit<RecoveredSessionModel, "requests">): void {
    const requests = new Map(
      [...this.#state(entry).selections].map(
        ([id, row]) =>
          [
            id,
            Object.freeze({
              request: row.request,
              terminal: row.record.phase === "requested" ? ("pending" as const) : row.record,
            }),
          ] as const,
      ),
    );
    entry.modelSelection = Object.freeze({ ...projection, requests });
  }
  #selection(request: RecordAt<"requested">): Selection {
    let confirm!: () => void;
    const confirmed = new Promise<void>((done) => {
      confirm = done;
    });
    return { request, record: request, status: "queued", confirmed, confirm };
  }
  query(sessionId: string, selectionId?: string): SessionModelSelectionView {
    const entry = this.#entry(sessionId),
      state = this.#state(entry);
    const selection = selectionId === undefined ? undefined : state.selections.get(selectionId);
    if (selectionId !== undefined && selection === undefined)
      throw new ConfigError("原模型选择ID未登记；未重新选择或发送任务。");
    return Object.freeze({
      sessionId,
      current: entry.modelSelection?.current ?? null,
      pending:
        state.pending === undefined
          ? null
          : Object.freeze({
              status:
                state.pending.status === "queued" ? ("queued" as const) : ("unconfirmed" as const),
              record: state.pending.request,
            }),
      failure: entry.modelSelection?.failure ?? null,
      ...(selection === undefined
        ? {}
        : { selection: Object.freeze({ status: selection.status, record: selection.record }) }),
    });
  }
  async target(sessionId: string, alias?: string): Promise<SessionModelTargetView> {
    const entry = this.#entry(sessionId);
    const current = entry.modelSelection?.current;
    let resolved = alias;
    let source: SessionModelTargetView["source"] = "configured";
    if (alias === undefined) {
      if (current?.choice.kind === "alias") {
        resolved = current.choice.alias;
        source = "session";
      } else {
        resolved = await resolveCasteAlias(entry.session.workspaceRoot, "worker");
        source = resolved === undefined ? "global" : "project";
      }
    }
    this.#original(entry);
    if (entry.modelSelection?.current !== current)
      throw new ConfigError("会话模型选择已变化，请刷新原会话。");
    const target = await this.host.modelClient.readTarget(resolved);
    this.#original(entry);
    if (entry.modelSelection?.current !== current)
      throw new ConfigError("会话模型选择已变化，请刷新原会话。");
    if (
      alias === undefined &&
      current?.choice.kind === "alias" &&
      target.fingerprint !== current.choice.sourceIdentity.fingerprint
    )
      throw new ModelTargetChangedError();
    return Object.freeze({ sessionId, target, source });
  }
  select(sessionId: string, input: SessionModelSelectionInput): SessionModelSelectionView {
    const entry = this.#entry(sessionId, true),
      state = this.#state(entry);
    const request = sessionModelRecordSchema.parse({
      role: "system",
      name: "codant_session_model",
      version: 1,
      sessionId,
      selectionId: input.selectionId,
      previousSelectionId: input.expectedCurrentId,
      choice: input.choice,
      phase: "requested",
      ts: Date.now(),
    });
    if (request.phase !== "requested") throw new ConfigError("模型选择请求无效");
    const known = state.selections.get(request.selectionId);
    if (known !== undefined) {
      if (
        known.request.previousSelectionId !== request.previousSelectionId ||
        JSON.stringify(known.request.choice) !== JSON.stringify(request.choice)
      )
        throw new ConfigError("同一模型选择ID内容不符；未覆盖原请求。");
      return this.query(sessionId, request.selectionId);
    }
    if (state.pending !== undefined || entry.modelSelection?.pending !== undefined)
      throw new ConfigError("原模型选择仍待确认；只接受查询同一选择ID。");
    if (request.previousSelectionId !== (entry.modelSelection?.current?.selectionId ?? null))
      throw new ConfigError("当前模型选择已变化；请刷新原会话后再选择。");
    if (state.selections.size >= 16384)
      throw new ConfigError("本会话模型选择记录已达16384项上限。");
    const row = this.#selection(request);
    state.selections.set(request.selectionId, row);
    state.pending = row;
    try {
      row.operation = this.host.admission.admit(
        sessionId,
        () => this.#apply(entry, state, row),
        {
          afterSettled: () => row.confirmed,
        },
        true,
      );
    } catch (cause) {
      row.cause = cause;
      this.#failed(entry, state, row, "cancelled");
      throw cause;
    }
    void row.operation.result.then(undefined, (cause: unknown) => {
      row.resultFailure = cause;
      row.cause ??= cause;
      if (row.status === "queued") this.#failed(entry, state, row, "cancelled");
      this.host.operations.notify(sessionId);
    });
    this.host.operations.notify(sessionId);
    return this.query(sessionId, request.selectionId);
  }
  async #validate(entry: SessionEntry, request: RecordAt<"requested">): Promise<void> {
    this.#original(entry);
    this.host.assertSettled(entry);
    const alias =
      request.choice.kind === "alias"
        ? request.choice.alias
        : await resolveCasteAlias(entry.session.workspaceRoot, "worker");
    this.#original(entry);
    const target = await this.host.modelClient.readTarget(alias);
    this.#original(entry);
    const expected = request.choice.kind === "alias" ? request.choice.sourceIdentity : target;
    if (target.fingerprint !== expected.fingerprint) throw new ModelTargetChangedError();
    const bound = await this.host.modelClient.bind(
      alias,
      undefined,
      { purpose: "conversation", sessionId: entry.session.id },
      undefined,
      expected,
    );
    this.#original(entry);
    const refused = await this.host.validate(entry, target, bound);
    this.#original(entry);
    if (refused !== undefined)
      throw new SessionModelSelectionError(
        refused,
        refused === "context"
          ? "目标模型不能完整容纳当前保留上下文或预算尚未确认；原模型保留，请先压缩或检查配置。"
          : "目标模型不具备当前保留附件所需能力；原模型及附件保留。",
      );
  }
  async #save(entry: SessionEntry, row: Selection, record: SessionModelRecord): Promise<void> {
    this.#original(entry);
    const writer = row.writer ?? entry.historyWriter;
    if (writer === undefined || writer !== entry.historyWriter)
      throw new ConfigError("原模型选择历史writer未确认，未替换保存来源。");
    row.writer = writer;
    row.saving = record;
    row.payload = encodeSessionModelRecord(record);
    this.#publish(entry, {
      ...entry.modelSelection,
      pending: Object.freeze({ status: "unconfirmed" as const, record: row.request }),
    });
    try {
      await writer.append(row.payload);
      this.#original(entry);
      if (entry.historyWriter !== writer) throw new ConfigError("原模型选择writer已变化");
    } catch (cause) {
      row.status = "unconfirmed";
      row.cause =
        row.cause === undefined || row.cause === cause
          ? cause
          : new AggregateError([row.cause, cause], "模型选择及原保存确认失败", {
              cause: row.cause,
            });
      throw row.cause;
    }
    delete row.payload;
    delete row.saving;
  }
  #failed(
    entry: SessionEntry,
    state: State,
    row: Selection,
    code: RecordAt<"failed">["failureCode"],
  ): void {
    this.#finishFailed(entry, state, row, {
      ...row.request,
      phase: "failed",
      failureCode: code,
      ts: Date.now(),
    });
  }
  #finishFailed(
    entry: SessionEntry,
    state: State,
    row: Selection,
    failed: RecordAt<"failed">,
  ): void {
    row.record = failed;
    row.status = "failed";
    this.#publish(entry, {
      ...(entry.modelSelection?.current === undefined
        ? {}
        : { current: entry.modelSelection.current }),
      failure: failed,
    });
    if (state.pending === row) delete state.pending;
    row.confirm();
  }
  async #apply(entry: SessionEntry, state: State, row: Selection): Promise<void> {
    let requested = false;
    try {
      await this.#validate(entry, row.request);
      await this.#save(entry, row, row.request);
      requested = true;
      await this.#validate(entry, row.request);
      const applied: RecordAt<"applied"> = { ...row.request, phase: "applied", ts: Date.now() };
      await this.#save(entry, row, applied);
      row.record = applied;
      row.status = "applied";
      this.#publish(entry, { current: applied });
      delete state.pending;
      row.confirm();
    } catch (cause) {
      row.cause ??= cause;
      if (row.status !== "unconfirmed") {
        const failureCode =
          cause instanceof SessionModelSelectionError
            ? cause.failureCode
            : cause instanceof ModelTargetChangedError
              ? "changed"
              : cause instanceof ModelFailure && cause.code === "AUTH"
                ? "auth"
                : "invalid";
        const failed: RecordAt<"failed"> = {
          ...row.request,
          phase: "failed",
          failureCode,
          ts: Date.now(),
        };
        if (!requested) await this.#save(entry, row, row.request);
        await this.#save(entry, row, failed);
        this.#finishFailed(entry, state, row, failed);
      }
      throw cause;
    } finally {
      this.host.operations.notify(entry.session.id);
    }
  }
  /** Only an explicit restore/exit/shutdown confirms this exact writer and original payload. */
  recover(entry: SessionEntry): Promise<void> {
    const state = this.#state(entry),
      row = state.pending;
    if (row === undefined) return Promise.resolve();
    if (row.recovery !== undefined) return row.recovery;
    const original = this.#recover(entry, state, row);
    row.recovery = original;
    const clear = (): void => {
      if (row.recovery === original) delete row.recovery;
    };
    void original.then(clear, clear);
    return original;
  }
  async #recover(entry: SessionEntry, state: State, row: Selection): Promise<void> {
    if (row.status === "queued") return;
    if (row.operation !== undefined) {
      const [outcome] = await Promise.allSettled([row.operation.result]);
      if (outcome?.status === "rejected" && outcome.reason !== row.resultFailure)
        throw outcome.reason;
    }
    if (row.status !== "unconfirmed") return;
    if (this.host.entries.get(entry.session.id) !== entry)
      throw new SessionUnavailableError(entry.session.id);
    const writer = row.writer ?? entry.historyWriter;
    if (writer === undefined || entry.historyWriter !== writer)
      throw new ConfigError("原模型选择writer已变化，未确认其它来源。");
    row.writer = writer;
    if (row.payload !== undefined) await writer.append(row.payload);
    if (this.host.entries.get(entry.session.id) !== entry || entry.historyWriter !== writer)
      throw new ConfigError("原模型选择保存归属已变化，未确认其它现场。");
    const applied = row.saving?.phase === "applied" ? row.saving : undefined;
    const failed = row.saving?.phase === "failed" ? row.saving : undefined;
    if (applied !== undefined) {
      row.record = applied;
      row.status = "applied";
      this.#publish(entry, { current: applied });
      delete state.pending;
      row.confirm();
    } else if (failed !== undefined) this.#finishFailed(entry, state, row, failed);
    else {
      const failed: RecordAt<"failed"> = {
        ...row.request,
        phase: "failed",
        failureCode: "interrupted",
        ts: Date.now(),
      };
      row.saving = failed;
      row.payload = encodeSessionModelRecord(failed);
      await writer.append(row.payload);
      if (this.host.entries.get(entry.session.id) !== entry || entry.historyWriter !== writer)
        throw new ConfigError("原模型选择保存归属已变化，未确认其它现场。");
      this.#finishFailed(entry, state, row, failed);
    }
    delete row.saving;
    delete row.payload;
    this.host.operations.notify(entry.session.id);
  }
}
