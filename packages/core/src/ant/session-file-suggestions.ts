import { randomUUID } from "node:crypto";
import type { BigIntStats, Dir } from "node:fs";
import { lstat, opendir, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import { ConfigError } from "../model/types.js";
import { filesystemPathKey } from "../platform.js";
import {
  FILE_SUGGESTION_ENTRIES,
  FILE_SUGGESTION_PAGE_BYTES,
  FILE_SUGGESTION_PAGE_ITEMS,
  FILE_SUGGESTION_PATH_BYTES,
  FILE_SUGGESTION_QUERIES,
  FILE_SUGGESTION_SCAN_MS,
  fileSuggestionItemSchema,
  fileSuggestionPageSchema,
  fileSuggestionParamsSchema,
} from "../context/file-suggestion-schema.js";
import type {
  FileSuggestionItem,
  FileSuggestionPage,
  FileSuggestionParams,
  FileSuggestionReason,
} from "../context/file-suggestion-schema.js";
import { contains } from "./read-boundary.js";
import type { ToolReadOwner } from "./tool-read.js";
import type { SessionOperations } from "./session-operations.js";
import { originalDirectoryNameBytes } from "./directory-name-bytes.js";

const nameDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const EXCLUDED = Object.freeze([
  "node_modules",
  ".git",
  ".codant-backup",
  "dist",
  "build",
  "out",
  ".cache",
  "coverage",
  ".next",
  ".turbo",
  "target",
  "__pycache__",
  ".venv",
]);
function excludedName(name: string): boolean {
  return EXCLUDED.some((excluded) => filesystemPathKey(excluded) === filesystemPathKey(name));
}

/** Host-issued original Session/connection context; neither root nor owner comes from RPC params. */
export interface SessionFileSuggestionSource {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly scope: object;
  readonly owner: object;
  readonly signal: AbortSignal;
  readonly excludedRoots: readonly string[];
  assertCurrent(): void;
}

interface Directory {
  readonly handle: Dir;
  readonly path: string;
  readonly relative: string;
  readonly info: BigIntStats;
}
interface Query {
  readonly id: string;
  readonly source: SessionFileSuggestionSource;
  readonly query: string;
  readonly revision: number;
  readonly frontier: string[];
  readonly reasons: Set<FileSuggestionReason>;
  readonly abort: () => void;
  root?: string;
  rootInfo?: BigIntStats;
  directory?: Directory | undefined;
  item?: FileSuggestionItem | undefined;
  cursor?: string | undefined;
  pending?: Promise<FileSuggestionPage> | undefined;
  finished: boolean;
  retirement?: Promise<void> | undefined;
  closed: boolean;
  unconfirmedClose: boolean;
  initialized: boolean;
  entries: number;
  bytes: number;
  milliseconds: number;
  started: number;
}
class ScanBudgetReached extends Error {}

/** Original Dir handles and cumulative frontiers remain owned across pages and cancellation. */
export class SessionFileSuggestions {
  readonly #queries = new Map<string, Query>();
  readonly #cursors = new Map<string, Query>();
  readonly #stopFailures: unknown[] = [];

  constructor(
    private readonly operations: SessionOperations,
    private readonly reads: ToolReadOwner,
    private readonly signal: AbortSignal,
  ) {}

  get hasActiveWork(): boolean {
    return [...this.#queries.values()].some(
      (state) =>
        state.directory !== undefined || state.pending !== undefined || state.unconfirmedClose,
    );
  }

  query(
    source: SessionFileSuggestionSource,
    raw: FileSuggestionParams,
  ): Promise<FileSuggestionPage> {
    return this.operations.own(async () => {
      this.signal.throwIfAborted();
      source.signal.throwIfAborted();
      source.assertCurrent();
      fileSuggestionPageSchema.unwrap().shape.sessionId.parse(source.sessionId);
      this.reads.assertSettled(source.scope);
      const params = fileSuggestionParamsSchema.parse(raw);
      const query = sep === "\\" ? params.query.replaceAll("\\", "/") : params.query;
      if (isAbsolute(query) || query.split("/").some((part) => part === ".."))
        throw new ConfigError("文件建议路径须在当前会话工作区内，请使用相对路径。");
      let state: Query | undefined;
      if (params.cursor !== undefined) {
        state = this.#cursors.get(params.cursor);
        if (
          state === undefined ||
          state.closed ||
          state.finished ||
          state.source.owner !== source.owner ||
          state.source.scope !== source.scope ||
          state.source.sessionId !== source.sessionId ||
          state.source.workspaceRoot !== source.workspaceRoot ||
          state.query !== query ||
          state.revision !== params.revision
        )
          throw new ConfigError("文件建议游标不属于当前会话、查询或版本，请重新缩小路径。");
        if (state.pending !== undefined)
          throw new ConfigError("原文件建议页仍在读取，请等待其回执。");
        this.#cursors.delete(params.cursor);
        state.cursor = undefined;
      } else {
        for (const current of this.#queries.values()) {
          if (
            current.source.owner !== source.owner ||
            current.source.sessionId !== source.sessionId
          )
            continue;
          if (current.query === query && current.revision === params.revision)
            throw new ConfigError("同一文件建议查询须沿原游标继续，不能重置扫描预算。");
          await this.#retire(current);
        }
        if (this.#queries.size >= FILE_SUGGESTION_QUERIES)
          throw new ConfigError("已有16个文件建议查询或未确认关闭，请先关闭旧查询。");
        const id = randomUUID();
        const abort = (): void => {
          const current = this.#queries.get(id);
          if (current !== undefined)
            void this.#retire(current).catch((error: unknown) => this.#stopFailures.push(error));
        };
        state = {
          id,
          source,
          query,
          revision: params.revision,
          frontier: [],
          reasons: new Set(),
          abort,
          closed: false,
          finished: false,
          unconfirmedClose: false,
          initialized: false,
          entries: 0,
          bytes: 0,
          milliseconds: 0,
          started: 0,
        };
        this.#queries.set(id, state);
        source.signal.addEventListener("abort", abort, { once: true });
        try {
          this.#current(state);
        } catch (error) {
          this.#remove(state);
          throw error;
        }
      }
      const owned = state;
      const pending = this.#page(owned);
      owned.pending = pending;
      const clear = (): void => {
        if (owned.pending === pending) owned.pending = undefined;
      };
      void pending.then(clear, clear);
      return pending;
    });
  }

  #current(state: Query): void {
    this.signal.throwIfAborted();
    state.source.signal.throwIfAborted();
    state.source.assertCurrent();
    this.reads.assertSettled(state.source.scope);
    if (state.closed) throw new ConfigError("原文件建议查询已关闭。");
  }

  #budget(state: Query): void {
    this.#current(state);
    if (state.milliseconds + performance.now() - state.started >= FILE_SUGGESTION_SCAN_MS) {
      state.reasons.add("time_budget");
      throw new ScanBudgetReached();
    }
  }

  async #io<T>(state: Query, operation: () => Promise<T>): Promise<T> {
    this.#budget(state);
    const value = await operation();
    this.#budget(state);
    return value;
  }

  #reserve(state: Query, bytes: number): void {
    this.#budget(state);
    if (state.entries >= FILE_SUGGESTION_ENTRIES) {
      state.reasons.add("entry_budget");
      throw new ScanBudgetReached();
    }
    if (state.bytes + bytes > FILE_SUGGESTION_PATH_BYTES) {
      state.reasons.add("path_budget");
      throw new ScanBudgetReached();
    }
    state.entries += 1;
    state.bytes += bytes;
  }

  async #root(state: Query): Promise<void> {
    const root = await this.#io(state, () => realpath(state.source.workspaceRoot));
    const info = await this.#io(state, () => stat(root, { bigint: true }));
    if (!info.isDirectory()) throw new ConfigError("原会话根不再是目录。");
    if (
      state.root !== undefined &&
      (state.root !== root || state.rootInfo?.dev !== info.dev || state.rootInfo.ino !== info.ino)
    )
      throw new ConfigError("原会话根实体已变化，请重新建立现场。");
    state.root = root;
    state.rootInfo = info;
  }

  async #initialize(state: Query): Promise<void> {
    await this.#root(state);
    let prefix = "";
    for (const part of state.query.split("/").slice(0, -1)) {
      if (part === "" || part === ".") continue;
      const next = prefix === "" ? part : prefix + "/" + part;
      this.#reserve(state, Buffer.byteLength(next));
      if (excludedName(part)) {
        state.reasons.add("excluded_prefix");
        state.initialized = true;
        return;
      }
      try {
        const path = resolve(state.root ?? "", next);
        if (!contains(state.root ?? "", path, true))
          throw new ConfigError("文件建议目录前缀越过原根。");
        if (
          state.source.excludedRoots.some((excluded) => contains(resolve(excluded), path, true))
        ) {
          state.reasons.add("excluded_prefix");
          state.initialized = true;
          return;
        }
        const canonical = await this.#io(state, () => realpath(path));
        if (
          !contains(state.root ?? "", canonical, true) ||
          filesystemPathKey(canonical) !== filesystemPathKey(path)
        )
          break;
        const info = await this.#io(state, () => lstat(path, { bigint: true }));
        if (!info.isDirectory() || info.isSymbolicLink()) break;
        prefix = next;
      } catch (error) {
        if (error instanceof ScanBudgetReached) throw error;
        this.#current(state);
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
          state.reasons.add("read_failed");
        break;
      }
    }
    state.frontier.push(prefix);
    state.initialized = true;
  }

  async #open(state: Query): Promise<boolean> {
    const relative = state.frontier.shift();
    if (relative === undefined) return false;
    const root = state.root;
    if (root === undefined) throw new ConfigError("文件建议缺少原根。");
    const path = resolve(root, relative);
    try {
      await this.#root(state);
      if (
        !contains(root, path, true) ||
        state.source.excludedRoots.some((excluded) => contains(resolve(excluded), path, true))
      )
        return true;
      const canonical = await this.#io(state, () => realpath(path));
      if (
        filesystemPathKey(canonical) !== filesystemPathKey(path) ||
        !contains(root, canonical, true)
      )
        throw new ConfigError("原建议目录来源已变化。");
      const info = await this.#io(state, () => lstat(path, { bigint: true }));
      if (!info.isDirectory() || info.isSymbolicLink()) return true;
      await this.#io(state, async () => {
        // Node22/24 runtime supports raw buffer names; installed OpenDirOptions omits this literal.
        const handle = await opendir(path, {
          encoding: "buffer" as BufferEncoding,
          bufferSize: 1,
          recursive: false,
        });
        state.directory = { handle, path, relative, info };
      });
      await this.#directoryCurrent(state);
    } catch (error) {
      if (state.directory !== undefined) throw error;
      if (error instanceof ScanBudgetReached) throw error;
      this.#current(state);
      state.reasons.add("read_failed");
      this.#reserve(state, Buffer.byteLength(relative));
    }
    return true;
  }

  async #directoryCurrent(state: Query): Promise<void> {
    const directory = state.directory;
    if (directory === undefined) return;
    await this.#root(state);
    const info = await this.#io(state, () => lstat(directory.path, { bigint: true }));
    const canonical = await this.#io(state, () => realpath(directory.path));
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      filesystemPathKey(canonical) !== filesystemPathKey(directory.path) ||
      info.dev !== directory.info.dev ||
      info.ino !== directory.info.ino
    )
      throw new ConfigError("原建议目录实体已变化，本页未交付。");
  }

  async #close(state: Query, failure?: unknown): Promise<void> {
    const directory = state.directory;
    if (directory === undefined) return;
    if (state.unconfirmedClose) this.reads.assertSettled(state.source.scope);
    try {
      await directory.handle.close();
      if (state.directory === directory) state.directory = undefined;
    } catch (close) {
      state.closed = true;
      state.unconfirmedClose = true;
      const cause =
        failure === undefined
          ? close
          : new AggregateError([failure, close], "文件建议读取及原Dir关闭均未确认", {
              cause: failure,
            });
      this.reads.capture(state.source.scope, {
        cause,
        confirmClose: async () => {
          await directory.handle.close();
          if (state.directory === directory) state.directory = undefined;
          state.unconfirmedClose = false;
          state.finished = true;
        },
      });
    }
  }

  #remove(state: Query): void {
    if (state.cursor !== undefined) this.#cursors.delete(state.cursor);
    state.source.signal.removeEventListener("abort", state.abort);
    if (this.#queries.get(state.id) === state) this.#queries.delete(state.id);
  }

  #retire(state: Query): Promise<void> {
    if (state.retirement !== undefined) return state.retirement;
    state.closed = true;
    const pending = Promise.resolve().then(async () => {
      if (state.pending !== undefined) await state.pending.catch(() => undefined);
      await this.#close(state);
      this.#remove(state);
    });
    state.retirement = pending;
    void pending.then(undefined, () => {
      if (state.retirement === pending) state.retirement = undefined;
    });
    return pending;
  }

  #matches(path: string, query: string): boolean {
    const lower = path.toLowerCase(),
      q = query.toLowerCase();
    if (lower.includes(q)) return true;
    const parts = lower.split("/"),
      wanted = q.split("/");
    return (
      wanted.length <= parts.length &&
      wanted.every((part, index) => parts[index]?.startsWith(part) === true)
    );
  }

  async #next(state: Query): Promise<FileSuggestionItem | undefined> {
    for (;;) {
      this.#budget(state);
      if (state.directory === undefined) {
        if (!(await this.#open(state))) return undefined;
        if (state.directory === undefined) continue;
      }
      const directory = state.directory;
      await this.#directoryCurrent(state);
      // Reserve one entry/path before IO. Rejected/unknown reads retain the reservation.
      this.#reserve(state, 4096);
      const entry = await this.#io(state, () => directory.handle.read());
      await this.#directoryCurrent(state);
      if (entry === null) {
        state.bytes -= 4096;
        await this.#close(state);
        continue;
      }
      let name: string;
      try {
        const bytes = originalDirectoryNameBytes(entry);
        if (bytes === undefined || bytes.length > 4096)
          throw new Error("原名字节未取得或超路径预算");
        name = nameDecoder.decode(bytes);
        if (!Buffer.from(name, "utf8").equals(bytes)) throw new Error("原名字节不能无损表示");
      } catch {
        state.reasons.add("path_unrepresentable");
        continue;
      }
      const path = directory.relative === "" ? name : directory.relative + "/" + name;
      let entity: Pick<BigIntStats, "isFile" | "isDirectory" | "isSymbolicLink"> = entry;
      if (Buffer.isBuffer(entry) || entry instanceof Uint8Array) {
        if (
          !fileSuggestionItemSchema.unwrap().shape.path.safeParse(path).success ||
          name.includes("/") ||
          (sep === "\\" && name.includes("\\"))
        ) {
          state.reasons.add("path_unrepresentable");
          continue;
        }
        const absolute = resolve(state.root ?? "", path);
        if (!contains(state.root ?? "", absolute, true))
          throw new ConfigError("文件建议目录项越过原根。");
        if (
          filesystemPathKey(name) === filesystemPathKey(".git") ||
          state.source.excludedRoots.some((excluded) => contains(resolve(excluded), absolute, true))
        ) {
          state.bytes -= 4096 - Buffer.byteLength(path);
          continue;
        }
        entity = await this.#io(state, () => lstat(absolute, { bigint: true }));
        await this.#directoryCurrent(state);
      }
      const parsed = fileSuggestionItemSchema.safeParse({
        path,
        kind: entity.isSymbolicLink() ? "symlink" : entity.isDirectory() ? "directory" : "file",
      });
      if (
        !parsed.success ||
        (!entity.isFile() && !entity.isDirectory() && !entity.isSymbolicLink()) ||
        name.includes("/") ||
        (sep === "\\" && name.includes("\\"))
      ) {
        state.reasons.add("path_unrepresentable");
        continue;
      }
      state.bytes -= 4096 - Buffer.byteLength(path);
      if (
        filesystemPathKey(name) === filesystemPathKey(".git") ||
        (entity.isDirectory() && excludedName(name)) ||
        state.source.excludedRoots.some((excluded) =>
          contains(resolve(excluded), resolve(state.root ?? "", path), true),
        )
      )
        continue;
      if (entity.isDirectory() && !entity.isSymbolicLink()) state.frontier.push(path);
      if (this.#matches(path, state.query)) return parsed.data;
    }
  }

  #response(
    state: Query,
    items: readonly FileSuggestionItem[],
    continued: boolean,
  ): FileSuggestionPage {
    return fileSuggestionPageSchema.parse({
      sessionId: state.source.sessionId,
      queryId: state.id,
      revision: state.revision,
      items,
      ...(continued ? { nextCursor: state.cursor } : {}),
      complete: !continued && state.reasons.size === 0,
      reasons: [...state.reasons],
      visitedEntries: state.entries,
      accountedPathBytes: state.bytes,
      scanMilliseconds: state.milliseconds,
      excludedDirectoryNames: EXCLUDED,
      excludesHostDataRoots: true,
    });
  }

  async #page(state: Query): Promise<FileSuggestionPage> {
    state.started = performance.now();
    const items: FileSuggestionItem[] = [];
    let terminal = false,
      failure: unknown;
    try {
      if (!state.initialized) await this.#initialize(state);
      else await this.#root(state);
      state.cursor = randomUUID();
      while (items.length < FILE_SUGGESTION_PAGE_ITEMS) {
        const item = state.item ?? (await this.#next(state));
        state.item = undefined;
        if (item === undefined) {
          terminal = true;
          break;
        }
        const candidate = [...items, item];
        const bytes = Buffer.byteLength(JSON.stringify(this.#response(state, candidate, true)));
        if (bytes + 512 > FILE_SUGGESTION_PAGE_BYTES) {
          if (items.length === 0) {
            state.reasons.add("item_page_budget");
            continue;
          }
          state.item = item;
          break;
        }
        items.push(item);
      }
      await this.#root(state);
    } catch (error) {
      if (error instanceof ScanBudgetReached) terminal = true;
      else {
        failure = error;
        state.closed = true;
        throw error;
      }
    } finally {
      if (state.milliseconds + performance.now() - state.started >= FILE_SUGGESTION_SCAN_MS) {
        state.reasons.add("time_budget");
        terminal = true;
      }
      if (terminal || state.closed) {
        state.finished = true;
        await this.#close(state, failure);
      }
      state.milliseconds += performance.now() - state.started;
      if (state.milliseconds >= FILE_SUGGESTION_SCAN_MS) state.reasons.add("time_budget");
    }
    this.#current(state);
    if (!terminal && state.cursor !== undefined) this.#cursors.set(state.cursor, state);
    return this.#response(state, items, !terminal);
  }

  async releaseSession(sessionId: string, owner?: object): Promise<void> {
    for (const state of [...this.#queries.values()])
      if (
        state.source.sessionId === sessionId &&
        (owner === undefined || state.source.owner === owner)
      )
        await this.#retire(state);
  }

  async drain(): Promise<unknown[]> {
    const failures = this.#stopFailures.splice(0);
    for (const state of [...this.#queries.values()]) {
      try {
        await this.#retire(state);
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }
}
