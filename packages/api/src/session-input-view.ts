import { createHash, randomUUID } from "node:crypto";

/** A started user turn, captured from its original Session and Worker, not a draft. */
export interface StartedSessionInput {
  /** Only used to derive a weakly keyed owner token; never retained in a view. */
  readonly sessionOwner: object;
  readonly sessionId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly generation: number;
  readonly submissionId?: string;
  readonly imageCount: number;
  readonly fileCount: number;
  readonly text: string;
}

export interface SessionInputView {
  readonly recordId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly generation: number;
  readonly submissionId?: string;
  readonly imageCount: number;
  readonly fileCount: number;
  readonly version: number;
  readonly units: number;
  readonly available: boolean;
  /** SHA-256 over the original UTF-16LE code units, without a BOM. */
  readonly sha256?: string;
}

export interface SessionInputViewChange {
  readonly sessionId: string;
  readonly epoch: string;
  readonly version: number;
  readonly reason: "started" | "evicted";
  readonly input?: SessionInputView;
}

interface Entry {
  readonly owner: symbol;
  readonly sessionId: string;
  readonly view: SessionInputView;
  /** Only this string is retained: never the request, attachments, or a source closure. */
  readonly text?: string;
}

interface ViewObserver {
  readonly changed: (change: SessionInputViewChange) => void;
  readonly failed: () => void;
}

interface SessionViews {
  readonly sessionId: string;
  readonly epoch: string;
  version: number;
  droppedThrough: number;
  readonly entries: Map<string, Entry>;
  readonly observers: Set<ViewObserver>;
}

const DEFAULT_LIMITS = Object.freeze({ entries: 64, units: 32 * 1024 * 1024 });
export const SESSION_INPUT_VIEW_PAGE_UNITS = 4096;

function identifier(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/[\0\r\n]/u.test(value);
}

function textDigest(text: string): string {
  const hash = createHash("sha256");
  // UTF-16LE preserves individual code units even when a page splits a surrogate pair.
  for (let offset = 0; offset < text.length; offset += 8192)
    hash.update(text.slice(offset, offset + 8192), "utf16le");
  return hash.digest("hex");
}

/**
 * Bounded, volatile projections of actual started inputs. This owner never stores an
 * attachment, performs IO, changes a task, or interprets an observer as authority.
 */
export class SessionInputViews {
  readonly #owners = new WeakMap<object, symbol>();
  readonly #sessions = new Map<symbol, SessionViews>();
  readonly #entries = new Map<string, Entry>();
  readonly #limits: { readonly entries: number; readonly units: number };
  #units = 0;

  constructor(limits: { readonly entries: number; readonly units: number } = DEFAULT_LIMITS) {
    if (
      !Number.isSafeInteger(limits.entries) ||
      limits.entries < 1 ||
      !Number.isSafeInteger(limits.units) ||
      limits.units < 0
    )
      throw new Error("Invalid input view bounds");
    this.#limits = Object.freeze({ ...limits });
  }

  #token(owner: object): symbol {
    let token = this.#owners.get(owner);
    if (token === undefined) {
      token = Symbol("original-session-input-owner");
      this.#owners.set(owner, token);
    }
    return token;
  }

  #session(
    sessionId: string,
    owner: object,
  ): { readonly token: symbol; readonly state: SessionViews } {
    if (!identifier(sessionId)) throw new Error("Invalid input view session");
    const token = this.#token(owner);
    let state = this.#sessions.get(token);
    if (state === undefined) {
      state = {
        sessionId,
        epoch: randomUUID(),
        version: 0,
        droppedThrough: 0,
        entries: new Map(),
        observers: new Set(),
      };
      this.#sessions.set(token, state);
    }
    if (state.sessionId !== sessionId) throw new Error("Original session input owner changed");
    return { token, state };
  }

  #existing(sessionId: string, owner: object): SessionViews | undefined {
    const token = this.#owners.get(owner);
    const state = token === undefined ? undefined : this.#sessions.get(token);
    return state?.sessionId === sessionId ? state : undefined;
  }

  #notify(state: SessionViews, change: SessionInputViewChange): void {
    for (const observer of [...state.observers]) {
      try {
        observer.changed(change);
      } catch {
        // A broken display must never change the accepted task.
        state.observers.delete(observer);
        try {
          observer.failed();
        } catch {
          // The connection still owns its own failure and closure.
        }
      }
    }
  }

  #forgetEmpty(token: symbol, state: SessionViews): void {
    if (
      state.entries.size === 0 &&
      state.observers.size === 0 &&
      this.#sessions.get(token) === state
    )
      this.#sessions.delete(token);
  }

  #evict(entry: Entry): void {
    const state = this.#sessions.get(entry.owner);
    if (state === undefined || state.entries.get(entry.view.recordId) !== entry)
      throw new Error("Original input view owner changed");
    this.#entries.delete(entry.view.recordId);
    state.entries.delete(entry.view.recordId);
    this.#units -= entry.text?.length ?? 0;
    state.droppedThrough = Math.max(state.droppedThrough, entry.view.version);
    state.version += 1;
    this.#notify(state, {
      sessionId: entry.sessionId,
      epoch: state.epoch,
      version: state.version,
      reason: "evicted",
    });
    this.#forgetEmpty(entry.owner, state);
  }

  publish(input: StartedSessionInput): void {
    const {
      sessionOwner,
      sessionId,
      taskId,
      turnId,
      generation,
      submissionId,
      imageCount,
      fileCount,
      text,
    } = input;
    if (
      typeof sessionOwner !== "object" ||
      sessionOwner === null ||
      !identifier(sessionId) ||
      !identifier(taskId) ||
      !identifier(turnId) ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      (submissionId !== undefined && !identifier(submissionId)) ||
      !Number.isSafeInteger(imageCount) ||
      imageCount < 0 ||
      imageCount > 1000 ||
      !Number.isSafeInteger(fileCount) ||
      fileCount < 0 ||
      fileCount > 1000 ||
      typeof text !== "string"
    )
      throw new Error("Invalid original started input");

    // Oversized text is reported unavailable rather than rejecting or copying the task input.
    let available = text.length <= this.#limits.units;
    let sha256: string | undefined;
    if (available) {
      try {
        sha256 = textDigest(text);
      } catch {
        available = false;
      }
    }
    // All fallible metadata preparation precedes any version or retention change.
    const recordId = randomUUID();
    const needed = available ? text.length : 0;
    while (
      this.#entries.size >= this.#limits.entries ||
      this.#units + needed > this.#limits.units
    ) {
      const oldest = this.#entries.values().next().value as Entry | undefined;
      if (oldest === undefined) break;
      this.#evict(oldest);
    }
    const { token, state } = this.#session(sessionId, sessionOwner);
    const view: SessionInputView = Object.freeze({
      recordId,
      taskId,
      turnId,
      generation,
      ...(submissionId === undefined ? {} : { submissionId }),
      imageCount,
      fileCount,
      version: ++state.version,
      units: text.length,
      available,
      ...(sha256 === undefined ? {} : { sha256 }),
    });
    const entry: Entry = Object.freeze({
      owner: token,
      sessionId,
      view,
      ...(available ? { text } : {}),
    });
    state.entries.set(view.recordId, entry);
    this.#entries.set(view.recordId, entry);
    this.#units += needed;
    this.#notify(state, {
      sessionId,
      epoch: state.epoch,
      version: state.version,
      reason: "started",
      input: view,
    });
  }

  /** Register synchronously before obtaining a snapshot; the transport owns its write barrier. */
  observe(
    sessionId: string,
    owner: object,
    changed: (change: SessionInputViewChange) => void,
    failed: () => void,
  ): () => void {
    const { token, state } = this.#session(sessionId, owner);
    const observer = Object.freeze({ changed, failed });
    state.observers.add(observer);
    return this.#disposer(token, state, observer);
  }

  #disposer(token: symbol, state: SessionViews, observer: ViewObserver): () => void {
    return () => {
      state.observers.delete(observer);
      this.#forgetEmpty(token, state);
    };
  }

  snapshot(
    sessionId: string,
    owner: object,
    original?: { readonly epoch: string; readonly version: number },
    after = 0,
  ) {
    const state = this.#existing(sessionId, owner);
    if (state === undefined) throw new Error("Original input observation is unavailable");
    if (
      original !== undefined &&
      (original.epoch !== state.epoch || original.version !== state.version)
    )
      throw new Error("Original input view changed; request a new snapshot");
    if (!Number.isSafeInteger(after) || after < 0 || after > state.version)
      throw new Error("Invalid input view cursor");
    if (after > 0 && original === undefined)
      throw new Error("Input view cursor lacks its original epoch");
    const all = [...state.entries.values()].map(({ view }) => view);
    const remaining = all.filter((view) => view.version > after);
    const inputs = remaining.slice(0, 4);
    return Object.freeze({
      sessionId,
      epoch: state.epoch,
      version: state.version,
      oldestRetainedVersion: all[0]?.version ?? state.version + 1,
      droppedThrough: state.droppedThrough,
      gap: after < state.droppedThrough,
      // Even a new epoch cannot prove that earlier inputs did not exist.
      historyUnknown: true as const,
      volatile: true as const,
      inputs,
      ...(remaining.length > inputs.length ? { nextVersion: inputs.at(-1)?.version } : {}),
    });
  }

  read(
    sessionId: string,
    owner: object,
    original: {
      readonly epoch: string;
      readonly recordId: string;
      readonly version: number;
      readonly taskId: string;
      readonly turnId: string;
      readonly generation: number;
      readonly submissionId?: string;
    },
    offset: number,
    limit: number,
  ) {
    const state = this.#existing(sessionId, owner);
    const entry = state?.entries.get(original.recordId);
    if (
      state === undefined ||
      state.epoch !== original.epoch ||
      entry === undefined ||
      entry.view.version !== original.version ||
      entry.view.taskId !== original.taskId ||
      entry.view.turnId !== original.turnId ||
      entry.view.generation !== original.generation ||
      entry.view.submissionId !== original.submissionId ||
      entry.text === undefined
    )
      throw new Error("Original input text is unavailable; consult its history");
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > entry.text.length ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > SESSION_INPUT_VIEW_PAGE_UNITS
    )
      throw new Error("Invalid input text page");
    const end = Math.min(offset + limit, entry.text.length);
    return Object.freeze({
      sessionId,
      epoch: state.epoch,
      input: entry.view,
      offset,
      text: entry.text.slice(offset, end),
      ...(end < entry.text.length ? { nextOffset: end } : {}),
    });
  }
}
