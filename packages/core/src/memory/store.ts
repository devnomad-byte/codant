import { HistorySource } from "../ant/history-source.js";
import { ModelViewFiles } from "../ant/model-view.js";
/**
 * 记忆存储（DDD12 §3.1）：知识本体=Markdown 文件（SSOT，可手编可重建），
 * SQLite 保存索引、作业、提交与用量事实；仅卡片检索索引可从 Markdown 重建。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { lstat, mkdir, open, readdir, rename, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import type { Stats } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { MemorySettings } from "./settings.js";
import { MemorySearchIndex } from "./search-index.js";
import { MemorySummaryReader } from "./summary.js";
import { AutomaticMemoryMutations } from "./automatic-mutations.js";
import { MemoryCommitCards } from "./commit-cards.js";
import { MemoryCommitJournal } from "./commit-journal.js";
import { MemoryCommitEngine } from "./commit-engine.js";
import { assertMemoryCommitScope, memoryCommitId } from "./commit-plan.js";
import type { MemoryCommitControl, MemoryCommitResult } from "./commit-engine.js";
import type { MemoryCommitPlan, MemoryCommitSource } from "./commit-plan.js";
import type { MemoryCommitMutation } from "./commit-planner.js";
import type { RollbackResult } from "./workspace.js";
import {
  archiveMemorySource,
  assertMemoryDirectories,
  assertNewMemoryFile,
  cardFromFile,
  readMemorySource,
  scanMemoryScope,
  serializeCard,
  topicSlug,
} from "./card-file.js";
import type { MemoryRow, MemorySource } from "./card-file.js";

// node:sqlite 仍标 experimental：模块加载即向 stderr 发警告，会污染 stdio 模式的
// ready 流（B08）——惰性加载，首个查询才 require。
let sqliteCtor: (new (path: string) => DatabaseSync) | undefined;

function loadSqlite(): new (path: string) => DatabaseSync {
  sqliteCtor ??= createRequire(import.meta.url)("node:sqlite").DatabaseSync as new (
    path: string,
  ) => DatabaseSync;
  return sqliteCtor;
}

import { effectiveStrength, ratchet as ratchetAction, retrievalScore } from "./scoring.js";
import { runMigrations } from "./jobs.js";
import { readMemoryCatalog } from "./catalog.js";
import { projectMemoryScopes } from "./project-scope.js";
import type { MemoryScopeObservation } from "./project-evidence.js";
import { queryMemoryUsage } from "./usage-query.js";
import type { MemoryUsageParams, MemoryUsageResponse } from "../context/memory-usage-schema.js";

export type MemoryType = "user" | "feedback" | "project" | "reference" | "skill" | "antibody";
export const MEMORY_TYPES: readonly MemoryType[] = [
  "user",
  "feedback",
  "project",
  "reference",
  "skill",
  "antibody",
];

export interface MemoryCard {
  readonly id: string;
  readonly scope: string; // "user" 或项目桶键 "<slug>-<hash8>"
  readonly topic: string; // 文件名 slug
  readonly type: MemoryType;
  readonly title: string;
  readonly importance: number; // 1-10
  readonly strength: number; // 1-10（初始；命中沉积记在 SQLite）
  readonly created: string; // ISO
  readonly modified: string;
  readonly originSession?: string;
  readonly manual: boolean;
  readonly content: string;
  /** DDD19 F 组：冲突状态（active 默认；merged/superseded 由 resolveConflict 置位）。 */
  readonly status?: "active" | "merged" | "superseded";
}

export interface MemoryHit {
  readonly card: MemoryCard;
  readonly score: number;
}

export interface MemoryCardInput {
  scope: string;
  type: MemoryType;
  title: string;
  content: string;
  importance?: number;
  originSession?: string;
  manual?: boolean;
}

export function memoryCardId(input: MemoryCardInput): string {
  return `mem-${hash8(`${input.scope}|${input.type}|${input.title}|${redactSecrets(input.content.trim())}`)}`;
}

function hash8(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

// The exact scope remains the original identity for sources lacking a shared proof.
export { exactProjectScope as projectScope } from "./project-scope.js";

/** 常见秘钥形态兜底脱敏（抽取 prompt 之外的第二道闸，DDD §4.1）。 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk|rk)-[A-Za-z0-9]{16,}/g, "[REDACTED_SECRET]")
    .replace(
      /\b(?:api[-_]?key|token|secret|password)\s*[:=]\s*\S+/gi,
      (m) => m.split(/[:=]/)[0] + "=[REDACTED_SECRET]",
    );
}

export class MemoryStore {
  readonly #historyFiles = new ModelViewFiles();
  readonly #root: string;
  readonly #dbPath: string;
  #dbInstance: DatabaseSync | undefined;
  #searchInstance: MemorySearchIndex | undefined;
  #closed = false;
  #openError: AggregateError | undefined;
  #pendingMutations = 0;
  readonly #cardWrites = new Set<{ file: FileHandle; close?: Promise<void> }>();
  readonly #settings: MemorySettings;
  readonly #summary: MemorySummaryReader;
  #mutationTail: Promise<void> = Promise.resolve();
  readonly #sources = new WeakMap<MemoryCard, MemorySource>();
  readonly #automaticMutations: AutomaticMemoryMutations;
  readonly #commitJournal: MemoryCommitJournal;
  readonly #commitCards: MemoryCommitCards;
  readonly #commitEngine: MemoryCommitEngine;

  constructor(dataDirectory?: string) {
    const base = resolve(dataDirectory ?? process.env.CODANT_DATA_DIR ?? `${homedir()}/.codant`);
    this.#root = join(base, "memory");
    this.#dbPath = join(base, "memory.db");
    this.#settings = new MemorySettings(this.#root);
    this.#commitJournal = new MemoryCommitJournal(this.#root, () => this.#db());
    this.#commitCards = new MemoryCommitCards(this.#commitJournal.files);
    this.#commitEngine = new MemoryCommitEngine(this.#commitJournal, this.#commitCards, {
      db: () => this.#db(),
      index: () => this.#searchIndex(),
      guard: (signal) => this.#writeGuard(signal),
      refreshIndex: (scope) => this.#refreshIndexFile(scope),
    });
    this.#automaticMutations = new AutomaticMemoryMutations({
      root: this.#root,
      journal: this.#commitJournal,
      engine: this.#commitEngine,
      sources: this.#sources,
      types: MEMORY_TYPES,
      cardId: memoryCardId,
      redact: redactSecrets,
      db: () => this.#db(),
      row: (id) => this.#row(id),
      card: (row) => this.#cardFromRow(row),
      guard: (signal) => this.#writeGuard(signal),
      scopeDir: (scope) => this.#scopeDir(scope),
      save: (input, signal) => this.#save(input, signal, true),
      index: () => this.#searchIndex(),
      refreshIndex: (scope) => this.#refreshIndexFile(scope),
    });
    this.#summary = new MemorySummaryReader(
      () => this.#db(),
      async (id) => {
        const row = this.#row(id);
        return row === undefined ? undefined : this.#cardFromRow(row);
      },
    );
  }

  get root(): string {
    return this.#root;
  }

  get writeEnabled(): boolean {
    return this.#settings.writeEnabled;
  }

  get readEnabled(): boolean {
    return this.#settings.readEnabled;
  }

  setEnabled(write?: boolean, read?: boolean): Promise<void> {
    this.#assertOpen();
    return this.#mutate(() => this.#settings.save(write, read));
  }

  /** D 组 D5：构造后恢复持久化开关（调用方在 daemon 启动时调一次）。 */
  restoreSettings(): void {
    this.#assertOpen();
    this.#settings.restore();
  }

  /** Legacy callers query any success; production supplies the actual source version. */
  hasProcessed(sessionFile: string, watermark?: string): boolean {
    return (
      this.#db()
        .prepare(
          watermark === undefined
            ? "SELECT 1 FROM processed WHERE session_file=?"
            : "SELECT 1 FROM processed WHERE session_file=? AND source_watermark=?",
        )
        .get(...(watermark === undefined ? [sessionFile] : [sessionFile, watermark])) !== undefined
    );
  }

  /** D 组 D1：登记已处理会话文件。 */
  markProcessed(sessionFile: string, watermark?: string): void {
    this.#db()
      .prepare(
        `INSERT INTO processed (session_file, processed_at, source_watermark) VALUES (?, ?, ?)
        ON CONFLICT(session_file) DO UPDATE SET processed_at=excluded.processed_at, source_watermark=excluded.source_watermark`,
      )
      .run(sessionFile, Date.now(), watermark ?? null);
  }

  /** D 组 D1：未处理会话文件（含 arc；mtime 静止 10 分钟以上）。 */
  listUnprocessed(sessionsDir: string, versioned = false): Promise<string[]> {
    return this.#mutate(() => this.#listUnprocessed(sessionsDir, versioned));
  }
  async #listUnprocessed(sessionsDir: string, versioned: boolean): Promise<string[]> {
    const names = await readdir(sessionsDir).catch(() => [] as string[]);
    const done = new Map(
      (
        this.#db().prepare("SELECT session_file, source_watermark FROM processed").all() as {
          session_file: string;
          source_watermark: string | null;
        }[]
      ).map((row) => [row.session_file, row.source_watermark]),
    );
    const result: string[] = [];
    const cutoff = Date.now() - 10 * 60_000;
    for (const name of names.filter((f) => f.endsWith(".jsonl"))) {
      const path = join(sessionsDir, name);
      let source: HistorySource;
      try {
        source = await HistorySource.open(path, this.#historyFiles);
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          ["ENOENT", "EACCES", "EPERM"].includes(String(error.code))
        )
          continue;
        throw error;
      }
      let watermark: string;
      try {
        const info = await source.stat({ bigint: true });
        if (Number(info.mtimeMs) >= cutoff) continue;
        watermark = `sha256-v1:${await source.hash()}`;
      } finally {
        await source.close();
      }
      if (done.get(name) !== watermark)
        result.push(versioned ? JSON.stringify({ version: 1, name, watermark }) : name);
    }
    return result;
  }

  #db(): DatabaseSync {
    this.#assertOpen();
    if (this.#openError !== undefined) throw this.#openError;
    this.#dbInstance ??= this.#open();
    return this.#dbInstance;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Memory store is closed");
  }

  #mutate<T>(operation: () => Promise<T>): Promise<T> {
    this.#pendingMutations += 1;
    const pending = this.#mutationTail
      .then(() => {
        this.#assertOpen();
        return operation();
      })
      .finally(() => {
        this.#pendingMutations -= 1;
      });
    this.#mutationTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  #open(): DatabaseSync {
    mkdirSyncSafe(join(this.#root, ".."));
    const db = new (loadSqlite())(this.#dbPath);
    try {
      db.exec("PRAGMA journal_mode=WAL");
      runMigrations(db);
      this.#searchInstance = new MemorySearchIndex(db);
      return db;
    } catch (error) {
      try {
        db.close();
      } catch (cleanup) {
        this.#dbInstance = db;
        this.#openError = new AggregateError(
          [error, cleanup],
          "Memory store initialization and cleanup failed",
          { cause: error },
        );
        throw this.#openError;
      }
      throw error;
    }
  }

  close(): void {
    if (this.#closed && this.#dbInstance === undefined) return;
    if (
      this.#pendingMutations !== 0 ||
      this.#cardWrites.size !== 0 ||
      this.#historyFiles.hasUnconfirmedClose ||
      this.#commitJournal.hasResources ||
      this.#commitCards.hasResources ||
      this.#commitEngine.hasResources
    )
      throw new Error("记忆已接受存储或自有资源尚未排空，请先等待原owner drain");
    this.#closed = true;
    const db = this.#dbInstance;
    if (db?.isOpen) db.close();
    this.#dbInstance = undefined;
    this.#searchInstance = undefined;
    this.#openError = undefined;
  }

  /** Wait behind the original FIFO and release only accepted storage bytes/resources. */
  drain(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    return this.#mutate(async () => {
      const cardFailures: unknown[] = [];
      for (const owner of this.#cardWrites) {
        try {
          owner.close ??= owner.file.close();
          await owner.close;
          this.#cardWrites.delete(owner);
        } catch (error) {
          cardFailures.push(error);
        }
      }
      if (cardFailures.length) throw new AggregateError(cardFailures, "记忆文件句柄关闭未确认");
      const historyFailures = await this.#historyFiles.drain();
      if (historyFailures.length)
        throw new AggregateError(historyFailures, "记忆历史来源关闭未确认");
      await this.#commitEngine.drain();
      await this.#commitCards.drain();
      await this.#commitJournal.drain();
    });
  }

  /** Production producers discover older accepted generations before any new model planning. */
  pendingAutomatic(
    source: MemoryCommitSource,
    alternateScope?: string,
    expectedVersion?: string,
  ): Promise<MemoryCommitPlan[]> {
    return this.#mutate(() => this.#commitJournal.pending(source, alternateScope, expectedVersion));
  }

  originalTaskPlan(source: MemoryCommitSource): Promise<MemoryCommitPlan | undefined> {
    return this.#mutate(() => this.#commitJournal.originalTaskPlan(source));
  }

  prepareAutomatic(
    source: MemoryCommitSource,
    mutations: readonly MemoryCommitMutation[],
    signal?: AbortSignal,
  ): Promise<MemoryCommitPlan> {
    return this.#mutate(async () => {
      this.#writeGuard(signal);
      memoryCommitId(source);
      for (const mutation of mutations) {
        const scope = mutation.kind === "ADD" ? mutation.input.scope : mutation.before.scope;
        if (scope !== source.scope) throw new Error("记忆计划目标越出当前来源作用域");
      }
      if (mutations.some((mutation) => mutation.kind === "ADD")) await this.#refresh(source.scope);
      return this.#automaticMutations.prepareCommit(source, mutations, signal);
    });
  }

  knownAutomatic(
    source: MemoryCommitSource,
    alternateScope?: string,
  ): Promise<MemoryCommitPlan | undefined> {
    return this.#mutate(async () => {
      const current = await this.#commitEngine.known(source);
      if (alternateScope === undefined || alternateScope === source.scope) return current;
      const alternate = await this.#commitEngine.known({ ...source, scope: alternateScope });
      if (current !== undefined && alternate !== undefined)
        throw new Error("同一来源内容已有两个范围的原计划，未重新规划");
      return current ?? alternate;
    });
  }

  commitAutomatic(
    plan: MemoryCommitPlan,
    control: MemoryCommitControl,
  ): Promise<MemoryCommitResult> {
    return this.#mutate(() => this.#commitEngine.commit(plan, control));
  }

  rollback(cardId: string): Promise<RollbackResult> {
    this.#assertOpen();
    return this.#mutate(() => this.#automaticMutations.rollback(cardId));
  }

  /** scope 目录路径。 */
  #scopeDir(scope: string): string {
    return scope === "user" ? join(this.#root, "user") : join(this.#root, "projects", scope);
  }

  /** Explicit saves retain existing knowledge and reuse an exact active match. */
  async save(input: MemoryCardInput): Promise<MemoryCard> {
    return this.#mutate(() => this.#save(input));
  }

  async #save(
    input: MemoryCardInput,
    signal?: AbortSignal,
    automatic = false,
  ): Promise<MemoryCard> {
    if (!this.writeEnabled)
      throw new Error("记忆写入已关闭，请检查 /memory write on 与 daemon 的 CODANT_MEMORY=off");
    const content = redactSecrets(input.content.trim());
    const now = new Date().toISOString();
    if (!input.title.trim() || /[\r\n\0]/u.test(input.title))
      throw new Error("记忆标题不能为空或包含换行、NUL；未创建文件");
    if (input.importance !== undefined && !Number.isFinite(input.importance))
      throw new Error("记忆重要度无效；未创建文件");
    const normalizedTitle = input.title.trim();
    let title = "";
    for (const point of normalizedTitle) {
      if (title.length + point.length > 80) break;
      title += point;
    }
    title = title.trimEnd();
    if (
      !title ||
      /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/u.test(title)
    )
      throw new Error("记忆标题无效；未创建文件");
    const importance = Math.max(1, Math.min(10, input.importance ?? 5));
    if (!automatic) {
      await this.#refresh(input.scope);
      const rows = this.#db()
        .prepare("SELECT * FROM cards WHERE scope = ? AND type = ? AND title = ?")
        .all(input.scope, input.type, title) as unknown as MemoryRow[];
      for (const row of rows) {
        if (row.status !== null && row.status !== "active") continue;
        const previous = await this.#cardFromRow(row);
        if (
          previous !== undefined &&
          previous.content === content &&
          previous.importance === importance &&
          (input.manual !== true || previous.manual)
        )
          return previous;
      }
    }
    // Automatic plans retain their historical content ID. New explicit cards use
    // a longer random identity so unrelated, as-yet-unindexed buckets are not
    // assigned the same short hash. Existing IDs and card files remain intact.
    let id = automatic ? memoryCardId(input) : `mem-${randomBytes(16).toString("hex")}`;
    if (!automatic) {
      for (let attempt = 0; this.#row(id) !== undefined; attempt++) {
        if (attempt >= 16) throw new Error("无法分配新的记忆ID，原卡均已保留");
        id = `mem-${randomBytes(16).toString("hex")}`;
      }
    }
    const card: MemoryCard = {
      id,
      scope: input.scope,
      topic: topicSlug(input.title),
      type: input.type,
      title,
      importance,
      strength: 3,
      created: now,
      modified: now,
      ...(input.originSession !== undefined ? { originSession: input.originSession } : {}),
      manual: input.manual === true,
      content,
    };
    const dir = join(this.#scopeDir(card.scope), "topics");
    const path = join(dir, `${card.topic}-${card.id.slice(4)}.md`);
    await assertNewMemoryFile(this.#root, this.#scopeDir(card.scope), path);
    this.#writeGuard(signal);
    await mkdir(dir, { recursive: true });
    await assertNewMemoryFile(this.#root, this.#scopeDir(card.scope), path);
    this.#writeGuard(signal);
    const bytes = Buffer.from(serializeCard(card), "utf8");
    try {
      const written = await this.#writeNewCard(path, bytes, signal);
      this.#writeGuard(signal);
      const source = await readMemorySource(this.#root, this.#scopeDir(card.scope), path);
      if (
        source.info.dev !== written.dev ||
        source.info.ino !== written.ino ||
        !source.raw.equals(bytes)
      )
        throw new Error("记忆文件身份或完整字节未确认");
      this.#searchIndex().index(card, path, Date.now(), true, true);
      await this.#refreshIndexFile(card.scope);
      this.#writeGuard(signal);
    } catch (cause) {
      throw new Error(`记忆保存结果未确认，请核对 ID ${id} 和文件 ${path}；未自动重试`, {
        cause,
      });
    }
    return card;
  }

  /** Incomplete files cannot match the Markdown frontmatter opener, even to old readers. */
  async #writeNewCard(path: string, bytes: Buffer, signal?: AbortSignal): Promise<Stats> {
    if (bytes.length === 0 || bytes[0] !== 0x2d) throw new Error("记忆文件缺少 frontmatter 起始符");
    const file = await open(path, "wx+", 0o600);
    const owner: { file: FileHandle; close?: Promise<void> } = { file };
    this.#cardWrites.add(owner);
    let failure: unknown;
    try {
      const writeAt = async (source: Buffer, position: number): Promise<void> => {
        let offset = 0;
        while (offset < source.length) {
          this.#writeGuard(signal);
          const { bytesWritten } = await file.write(
            source,
            offset,
            source.length - offset,
            position + offset,
          );
          if (bytesWritten <= 0) throw new Error("记忆文件写入没有前进");
          offset += bytesWritten;
        }
      };
      await writeAt(Buffer.from([0]), 0);
      await writeAt(bytes.subarray(1), 1);
      await file.sync();
      const inspect = async (expected: Buffer): Promise<Stats> => {
        const info = await file.stat();
        if (info.size !== expected.length) throw new Error("记忆文件长度未确认");
        const actual = Buffer.alloc(expected.length);
        let offset = 0;
        while (offset < actual.length) {
          const { bytesRead } = await file.read(actual, offset, actual.length - offset, offset);
          if (bytesRead <= 0) throw new Error("记忆文件校验读取未完成");
          offset += bytesRead;
        }
        if (!actual.equals(expected)) throw new Error("记忆文件原句柄字节未确认");
        return info;
      };
      const provisional = Buffer.from(bytes);
      provisional[0] = 0;
      await inspect(provisional);
      this.#writeGuard(signal);
      await writeAt(bytes.subarray(0, 1), 0);
      await file.sync();
      return await inspect(bytes);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        owner.close ??= file.close();
        await owner.close;
        this.#cardWrites.delete(owner);
      } catch (close) {
        throw failure === undefined
          ? close
          : new AggregateError([failure, close], "记忆文件写入和关闭均未确认", { cause: failure });
      }
    }
  }

  #writeGuard(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    this.#assertOpen();
    if (!this.writeEnabled) throw new Error("记忆写入已关闭，未确认成功");
  }

  async consolidationCards(scope: string): Promise<MemoryCard[]> {
    return this.#mutate(async () => {
      await this.#refresh(scope);
      const rows = this.#db()
        .prepare(
          "SELECT c.* FROM cards c JOIN cards_search f ON c.id = f.id WHERE c.scope = ? ORDER BY c.last_used DESC",
        )
        .all(scope) as unknown as MemoryRow[];
      const cards: MemoryCard[] = [];
      for (const row of rows) {
        const source = await readMemorySource(this.#root, this.#scopeDir(scope), row.path);
        const card = cardFromFile(row, source.raw.toString("utf8"), MEMORY_TYPES);
        this.#sources.set(card, source);
        cards.push(card);
      }
      return cards;
    });
  }

  async validateAutomatic(
    input: MemoryCard | MemoryCardInput,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.#mutate(async () => {
      if (!("id" in input)) {
        this.#writeGuard(signal);
        assertMemoryCommitScope(input.scope);
        await this.#refresh(input.scope);
      }
      await this.#automaticMutations.validateAutomatic(input, signal);
    });
  }

  async saveAutomatic(
    input: MemoryCardInput,
    signal?: AbortSignal,
  ): Promise<MemoryCard | undefined> {
    return this.#mutate(() => this.#automaticMutations.saveAutomatic(input, signal));
  }

  async update(
    before: MemoryCard,
    input: Pick<MemoryCardInput, "type" | "title" | "content" | "importance">,
    signal?: AbortSignal,
  ): Promise<MemoryCard> {
    return this.#mutate(() => this.#automaticMutations.update(before, input, signal));
  }

  #row(id: string): MemoryRow | undefined {
    return this.#db().prepare("SELECT * FROM cards WHERE id = ?").get(id) as MemoryRow | undefined;
  }

  async list(scope?: string, exactV2?: string): Promise<MemoryCard[]> {
    return this.#mutate(() => this.#list(scope, exactV2));
  }

  usage(params: MemoryUsageParams = {}): MemoryUsageResponse {
    return queryMemoryUsage(this.#db(), params);
  }

  /** Human catalogue: synchronize source knowledge once, then page metadata only. */
  async catalog(
    scope?: string,
    after = "",
    limit = 20,
    titleQuery?: string,
    exactV2?: string,
  ): Promise<Omit<MemoryCard, "content">[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 21)
      throw new Error("Invalid memory page size");
    return this.#mutate(async () => {
      await this.#refresh(scope);
      if (exactV2 !== undefined) await this.#refresh(exactV2);
      return readMemoryCatalog(this.#db(), scope, after, limit, titleQuery, exactV2);
    });
  }

  async #list(scope?: string, exactV2?: string): Promise<MemoryCard[]> {
    await this.#refresh(scope);
    if (exactV2 !== undefined) await this.#refresh(exactV2);
    const rows = (scope === undefined
      ? this.#db().prepare("SELECT * FROM cards ORDER BY last_used DESC").all()
      : this.#db()
          .prepare("SELECT * FROM cards WHERE scope IN (?, ?) ORDER BY last_used DESC")
          .all(scope, exactV2 ?? null)) as unknown as MemoryRow[];
    const cards: MemoryCard[] = [];
    for (const row of rows) {
      const card = await this.#cardFromRow(row);
      if (card !== undefined) cards.push(card);
    }
    return cards;
  }

  async #cardFromRow(row: MemoryRow): Promise<MemoryCard | undefined> {
    const source = await readMemorySource(this.#root, this.#scopeDir(row.scope), row.path).catch(
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      },
    );
    if (source === undefined) return undefined;
    const card = cardFromFile(row, source.raw.toString("utf8"), MEMORY_TYPES);
    this.#sources.set(card, source);
    return card;
  }

  #searchIndex(): MemorySearchIndex {
    this.#db();
    if (this.#searchInstance === undefined) throw new Error("Memory search index is unavailable");
    return this.#searchInstance;
  }

  async #prepareSearch(scope?: string): Promise<void> {
    await this.rebuildIfEmpty(scope);
  }

  /** 检索：按卡ID/精确scope匹配；命中即沉积（strength+1, last_used=now）。 */
  async search(query: string, scope?: string, limit = 5, type?: "antibody"): Promise<MemoryHit[]> {
    const trimmed = query.trim();
    if (trimmed.length === 0) return [];
    await this.#prepareSearch(scope);
    const rows = this.#searchIndex()
      .find(trimmed, scope, limit, type)
      .flatMap((id) => {
        const row = this.#row(id);
        return row === undefined ? [] : [row];
      });
    return this.#hits(rows, [...trimmed].length < 3 ? 0.3 : 1);
  }

  async #hits(rows: MemoryRow[], relevance: number): Promise<MemoryHit[]> {
    const hits: MemoryHit[] = [];
    const now = Date.now();
    for (const row of rows) {
      const card = await this.#cardFromRow(row);
      if (card === undefined) continue;
      hits.push({
        card,
        score: retrievalScore({
          lastUsedAt: row.last_used,
          importance: row.importance,
          relevance,
          now,
        }),
      });
      this.markUsed(row.id);
    }
    return hits;
  }

  /** 命中沉积（DDD14 H4 usage 驱动）——usage_count+1 + last_used=now + strength+1。 */
  markUsed(id: string): void {
    this.#db()
      .prepare(
        "UPDATE cards SET usage_count = usage_count + 1, strength = MIN(10, strength + 1), last_used = ? WHERE id = ?",
      )
      .run(Date.now(), id);
  }

  /** DDD14 H3：冲突消解——merge/supersede/synthesize 状态迁移（不物理删）。 */
  async resolveConflict(
    id: string,
    operation: "merge" | "supersede",
    replacedBy?: string,
  ): Promise<void> {
    const status = operation === "merge" ? "merged" : "superseded";
    this.#db()
      .prepare("UPDATE cards SET status = ?, replaced_by = ?, modified = ? WHERE id = ?")
      .run(status, replacedBy ?? null, new Date().toISOString(), id);
  }

  /** DDD14 H3：检索时默认过滤 merged（superseded 仍可见但排后）。 */
  async listActive(scope?: string): Promise<MemoryCard[]> {
    await this.#prepareSearch(scope);
    const rows = (scope === undefined
      ? this.#db()
          .prepare(
            "SELECT * FROM cards WHERE COALESCE(status, 'active') != 'merged' ORDER BY CASE COALESCE(status, 'active') WHEN 'active' THEN 0 ELSE 1 END, last_used DESC",
          )
          .all()
      : this.#db()
          .prepare(
            "SELECT * FROM cards WHERE scope = ? AND COALESCE(status, 'active') != 'merged' ORDER BY CASE COALESCE(status, 'active') WHEN 'active' THEN 0 ELSE 1 END, last_used DESC",
          )
          .all(scope)) as unknown as MemoryRow[];
    const cards: MemoryCard[] = [];
    for (const row of rows) {
      const card = await this.#cardFromRow(row);
      if (card !== undefined) cards.push(card);
    }
    return cards;
  }

  /** DDD14 usage巡查：未使用自动卡归档保原文，不以闲置授权删除。 */
  async pruneByUsage(maxIdleDays = 30, onConfirmed?: () => void): Promise<number> {
    this.#assertOpen();
    if (!this.writeEnabled) return 0;
    const cutoff = Date.now() - maxIdleDays * 86_400_000;
    const rows = this.#db()
      .prepare("SELECT id FROM cards WHERE manual = 0 AND usage_count = 0 AND last_used < ?")
      .all(cutoff) as { id: string }[];
    let archived = 0;
    for (const row of rows) {
      if (await this.#mutate(() => this.#archiveWeak(row.id, cutoff, true))) {
        archived += 1;
        onConfirmed?.();
      }
    }
    return archived;
  }

  async forget(id: string, before?: MemoryCard, signal?: AbortSignal): Promise<boolean> {
    return this.#mutate(() => this.#automaticMutations.forget(id, before, signal));
  }

  async show(id: string): Promise<MemoryCard | undefined> {
    return this.#mutate(async () => {
      await this.#refresh(this.#row(id)?.scope);
      const row = this.#row(id);
      return row === undefined ? undefined : this.#cardFromRow(row);
    });
  }

  /** 热注入直接投影当前活跃卡；旧生成摘要保持原文件、不再作为知识源。 */
  async summaryFor(
    workspaceRoot: string,
    observe?: MemoryScopeObservation,
  ): Promise<string | undefined> {
    if (!this.readEnabled) return undefined;
    const [scope, exactV2] = projectMemoryScopes(workspaceRoot);
    await this.#mutate(async () => {
      await this.#refresh("user");
      await this.#refresh(scope);
      if (exactV2 !== undefined) await this.#refresh(exactV2);
    });
    if (!this.readEnabled) return undefined;
    const summary = await this.#summary.read(scope, exactV2, observe);
    return this.readEnabled ? summary : undefined;
  }

  /** ratchet 巡查（巩固 job 调用）：返回处置并执行。 */
  async ratchet(now = Date.now()): Promise<{ archived: number; deleted: number }> {
    const rows = this.#db().prepare("SELECT * FROM cards").all() as unknown as MemoryRow[];
    let archived = 0;
    for (const row of rows) {
      if (this.#shouldArchive(row, now)) {
        if (await this.#mutate(() => this.#archiveWeak(row.id, now))) archived += 1;
      }
    }
    return { archived, deleted: 0 };
  }

  #shouldArchive(row: MemoryRow, now: number, usage = false): boolean {
    if (usage) return row.manual === 0 && row.usage_count === 0 && row.last_used < now;
    return (
      ratchetAction({
        effectiveStrength: effectiveStrength(row.strength, row.last_used, now),
        idleDays: (now - row.last_used) / 86_400_000,
        manual: row.manual === 1,
        consecutiveMisses: 0,
      }) === "archive"
    );
  }

  async #archiveWeak(id: string, now: number, usage = false): Promise<boolean> {
    if (usage && !this.writeEnabled) return false;
    const row = this.#row(id);
    if (row === undefined || !this.#shouldArchive(row, now, usage)) return false;
    const destination = await archiveMemorySource(
      this.#root,
      this.#scopeDir(row.scope),
      row,
      () => {
        const latest = this.#row(id);
        return (
          (!usage || this.writeEnabled) &&
          latest !== undefined &&
          latest.scope === row.scope &&
          latest.path === row.path &&
          this.#shouldArchive(latest, now, usage)
        );
      },
    );
    if (destination === undefined) return false;
    try {
      const db = this.#db();
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("DELETE FROM cards WHERE id = ?").run(row.id);
        this.#searchIndex().remove(row.id);
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch (cleanup) {
          throw new AggregateError([error, cleanup], "Memory archive index rollback failed", {
            cause: error,
          });
        }
        throw error;
      }
      await this.#refreshIndexFile(row.scope);
      return true;
    } catch (cause) {
      throw new Error(`Memory content preserved at ${destination}; archive finalization failed`, {
        cause,
      });
    }
  }

  /** Legacy entry point: refresh Markdown knowledge even when the index is warm. */
  async rebuildIfEmpty(scope?: string): Promise<void> {
    await this.#mutate(() => this.#refresh(scope));
  }

  async rebuild(): Promise<void> {
    await this.rebuildIfEmpty();
  }

  async #refresh(scope?: string): Promise<void> {
    const scopes = scope === undefined ? await this.#allScopes() : [scope];
    for (const target of scopes) {
      const rows = this.#db()
        .prepare("SELECT * FROM cards WHERE scope = ?")
        .all(target) as unknown as MemoryRow[];
      const pending = await scanMemoryScope(
        this.#root,
        this.#scopeDir(target),
        target,
        rows,
        MEMORY_TYPES,
      );
      this.#searchIndex().reconcile(target, pending);
    }
  }

  async #allScopes(): Promise<string[]> {
    const projects = await readdir(join(this.#root, "projects")).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
      throw error;
    });
    const known = this.#db().prepare("SELECT DISTINCT scope FROM cards").all() as {
      scope: string;
    }[];
    return [
      ...new Set([
        "user",
        ...projects.filter((name) => !name.startsWith(".")),
        ...known.map((row) => row.scope),
      ]),
    ];
  }

  /** 重写 scope 的 MEMORY.md 索引（每行一卡）。 */
  async #refreshIndexFile(scope: string): Promise<void> {
    const cards = await this.#list(scope);
    const lines = [`# MEMORY — ${scope}`, ""];
    for (const card of cards) {
      lines.push(`- [${card.type}] ${card.title} (${card.id})`);
    }
    if (lines.length > 202) lines.splice(202, lines.length - 202, "…（更多记忆见 topics/）");
    const dir = this.#scopeDir(scope);
    await assertMemoryDirectories(this.#root, dir);
    await mkdir(dir, { recursive: true });
    await assertMemoryDirectories(this.#root, dir);
    const target = join(dir, "MEMORY.md");
    const state = async () =>
      lstat(target).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
    const before = await state();
    if (before !== undefined && (!before.isFile() || before.isSymbolicLink()))
      throw new Error("记忆索引不是普通文件，未覆盖");
    const temporary = join(dir, `.MEMORY-${randomUUID()}.tmp`);
    await writeFile(temporary, `${lines.join("\n")}\n`, { encoding: "utf8", flag: "wx" });
    await assertMemoryDirectories(this.#root, dir);
    const current = await state();
    if (
      (before === undefined) !== (current === undefined) ||
      (before !== undefined &&
        current !== undefined &&
        (!current.isFile() ||
          current.isSymbolicLink() ||
          current.dev !== before.dev ||
          current.ino !== before.ino ||
          current.size !== before.size ||
          current.mtimeMs !== before.mtimeMs))
    )
      throw new Error(`记忆索引已变化，原文件保留；新索引暂存在 ${temporary}`);
    await rename(temporary, target);
  }
}

function mkdirSyncSafe(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}
