import { lstat, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BigIntStats } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { assertHistorySource } from "../ant/session-history-source.js";
import { filesystemPathKey } from "../platform.js";
import type { MemoryCard, MemoryCardInput, MemoryType } from "./store.js";
import type { MemorySearchIndex } from "./search-index.js";
import {
  assertAutomaticRow,
  assertMemoryDirectories,
  assertMemorySource,
  assertNewMemoryFile,
  cardFromFile,
  parseFrontmatter,
  readMemorySource,
  replaceMemoryCard,
  topicSlug,
} from "./card-file.js";
import { MEMORY_RAW_BYTES } from "./card-edit.js";
import type { MemoryRow, MemorySource } from "./card-file.js";
import { MemoryCommitPlanner } from "./commit-planner.js";
import type { MemoryCommitMutation } from "./commit-planner.js";
import { memoryCommitId } from "./commit-plan.js";
import type { MemoryCommitPlan, MemoryCommitSource } from "./commit-plan.js";
import type { MemoryCommitJournal } from "./commit-journal.js";
import type { MemoryCommitEngine } from "./commit-engine.js";
import { MemoryRollback } from "./rollback.js";
import type { RollbackResult } from "./workspace.js";

export interface AutomaticMemoryOwner {
  readonly root: string;
  readonly journal: MemoryCommitJournal;
  readonly engine: MemoryCommitEngine;
  readonly sources: WeakMap<MemoryCard, MemorySource>;
  readonly types: readonly MemoryType[];
  cardId(input: MemoryCardInput): string;
  redact(content: string): string;
  db(): DatabaseSync;
  row(id: string): MemoryRow | undefined;
  card(row: MemoryRow): Promise<MemoryCard | undefined>;
  guard(signal?: AbortSignal): void;
  scopeDir(scope: string): string;
  save(input: MemoryCardInput, signal?: AbortSignal): Promise<MemoryCard>;
  index(): MemorySearchIndex;
  refreshIndex(scope: string): Promise<void>;
}

/** Store-owned automatic mutations; the actual Store alone supplies their FIFO. */
export class AutomaticMemoryMutations {
  readonly #planner: MemoryCommitPlanner;
  readonly #rollback: MemoryRollback;
  constructor(private readonly owner: AutomaticMemoryOwner) {
    this.#planner = new MemoryCommitPlanner({
      ...owner,
      validate: (input, signal) => this.validateAutomatic(input, signal),
      selectAddition: (input, id, source, signal) =>
        this.#selectAddition(input, id, source, signal),
    });
    this.#rollback = new MemoryRollback({
      ...owner,
      validate: (input) => this.validateAutomatic(input),
    });
  }

  rollback(cardId: string): Promise<RollbackResult> {
    return this.#rollback.rollback(cardId);
  }

  prepareCommit(
    source: MemoryCommitSource,
    mutations: readonly MemoryCommitMutation[],
    signal?: AbortSignal,
  ): Promise<MemoryCommitPlan> {
    return this.#planner.prepare(source, mutations, signal);
  }
  async #automatic(
    before: MemoryCard,
    signal?: AbortSignal,
  ): Promise<{ row: MemoryRow; source: MemorySource }> {
    this.owner.guard(signal);
    const source = this.owner.sources.get(before);
    if (source === undefined || parseFrontmatter(source.raw.toString("utf8")).data.id !== before.id)
      throw new Error("自动记忆目标缺少本轮可信源快照");
    const initial = this.owner.row(before.id);
    assertAutomaticRow(initial, before);
    if (initial.path !== source.path) throw new Error("自动记忆源路径已变化");
    await assertMemorySource(this.owner.root, this.owner.scopeDir(before.scope), source);
    this.owner.guard(signal);
    const row = this.owner.row(before.id);
    assertAutomaticRow(row, before);
    if (row.path !== source.path) throw new Error("自动记忆源路径已变化");
    return { row, source };
  }

  async validateAutomatic(
    input: MemoryCard | MemoryCardInput,
    signal?: AbortSignal,
  ): Promise<void> {
    if ("id" in input) {
      await this.#automatic(input, signal);
      return;
    }
    await this.#residualAtPrimary(input, this.owner.cardId(input), signal);
  }

  /** A NUL/empty file may still be owned by a writer; it is never modified or called complete. */
  async #residualAtPrimary(
    input: MemoryCardInput,
    id: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    this.owner.guard(signal);
    const scopeDir = this.owner.scopeDir(input.scope);
    const path = join(scopeDir, "topics", `${topicSlug(input.title)}-${id.slice(4)}.md`);
    await assertMemoryDirectories(this.owner.root, scopeDir);
    let before: BigIntStats;
    try {
      before = await lstat(path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n)
      throw new Error("记忆残片不是单链接普通文件，原文件保留");
    const logical = relative(this.owner.root, path).split(sep).join("/");
    const result = await this.owner.journal.files.readSourcePrefix(logical, MEMORY_RAW_BYTES);
    if (result === undefined) throw new Error("记忆残片在核查期间消失，原计划未接受");
    try {
      this.owner.guard(signal);
      assertHistorySource(result.source, before);
      const after = await lstat(path, { bigint: true });
      assertHistorySource(after, before);
      if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1n)
        throw new Error("记忆残片身份已变化，原文件保留");
      if (result.bytes.length !== 0 && result.bytes[0] !== 0)
        throw new Error(`记忆新增路径已有文件，未覆盖原卡：${path}`);
      if (this.owner.row(id) !== undefined)
        throw new Error("记忆残片对应身份或路径已被索引，原文件保留");
      await this.#assertPathUnindexed(path, after, signal);
      const latest = await lstat(path, { bigint: true });
      assertHistorySource(latest, after);
      if (!latest.isFile() || latest.isSymbolicLink() || latest.nlink !== 1n)
        throw new Error("记忆残片身份已变化，原文件保留");
      return true;
    } finally {
      result.bytes.fill(0);
    }
  }

  /** A path spelling is not a file identity; unconfirmed indexed sources block fallback. */
  async #assertPathUnindexed(path: string, target: BigIntStats | undefined, signal?: AbortSignal) {
    const rows = this.owner.db().prepare("SELECT path FROM cards LIMIT 10001").all();
    if (rows.length > 10000) throw new Error("记忆索引过多，无法确认残片归属");
    const root = resolve(this.owner.root);
    const key = filesystemPathKey(resolve(path));
    const targetParent =
      target === undefined
        ? await this.owner.journal.files.directory(
            relative(root, dirname(path)).split(sep).join("/"),
          )
        : undefined;
    if (target === undefined && targetParent === undefined)
      throw new Error("记忆目标目录无法确认，原文件保留");
    const targetDirectory =
      targetParent === undefined ? undefined : await lstat(targetParent, { bigint: true });
    if (
      targetDirectory !== undefined &&
      (!targetDirectory.isDirectory() || targetDirectory.ino === 0n)
    )
      throw new Error("记忆目标目录身份无法确认，原文件保留");
    for (const row of rows) {
      this.owner.guard(signal);
      if (typeof row.path !== "string" || !isAbsolute(row.path))
        throw new Error("记忆索引路径无效，无法确认残片归属");
      const indexed = resolve(row.path);
      const part = relative(root, indexed);
      if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
        throw new Error("记忆索引路径越出原目录，无法确认残片归属");
      if (
        filesystemPathKey(indexed) === key ||
        (target === undefined &&
          filesystemPathKey(basename(indexed)) === filesystemPathKey(basename(path)))
      )
        throw new Error("记忆路径可能已被索引，原文件保留");
      const parent = relative(root, dirname(indexed)).split(sep).join("/");
      const directory = await this.owner.journal.files.directory(parent);
      if (directory === undefined) continue;
      const indexedDirectory = await lstat(directory, { bigint: true });
      if (!indexedDirectory.isDirectory() || indexedDirectory.ino === 0n)
        throw new Error("记忆索引目录身份无法确认，原文件保留");
      let facts: BigIntStats;
      try {
        facts = await lstat(join(directory, basename(indexed)), { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          if (
            targetDirectory !== undefined &&
            indexedDirectory.dev === targetDirectory.dev &&
            indexedDirectory.ino === targetDirectory.ino
          )
            throw new Error("记忆目标目录含缺失索引，无法排除路径别名，原文件保留");
          continue;
        }
        throw error;
      }
      if (!facts.isFile() || facts.isSymbolicLink() || facts.ino === 0n)
        throw new Error("记忆索引来源或文件身份无法确认，原文件保留");
      if (target !== undefined && facts.dev === target.dev && facts.ino === target.ino)
        throw new Error("记忆残片实体已被索引，原文件保留");
    }
  }

  async #selectAddition(
    input: MemoryCardInput,
    primaryId: string,
    source: MemoryCommitSource,
    signal?: AbortSignal,
  ): Promise<{ id: string; path: string }> {
    const scopeDir = this.owner.scopeDir(input.scope);
    let id = primaryId;
    if (await this.#residualAtPrimary(input, primaryId, signal)) {
      const identity = JSON.stringify([
        "codant-memory-residual-add-v1",
        memoryCommitId(source),
        input.scope,
        input.type,
        input.title,
        this.owner.redact(input.content.trim()),
      ]);
      id = `mem-${createHash("sha256").update(identity).digest("hex").slice(0, 32)}`;
      if (this.owner.row(id) !== undefined)
        throw new Error("记忆备用身份已有索引，原文件保留，未接受计划");
    }
    const path = join(scopeDir, "topics", `${topicSlug(input.title)}-${id.slice(4)}.md`);
    if (id !== primaryId) await this.#assertPathUnindexed(path, undefined, signal);
    await assertNewMemoryFile(this.owner.root, scopeDir, path);
    this.owner.guard(signal);
    return { id, path };
  }

  async saveAutomatic(
    input: MemoryCardInput,
    signal?: AbortSignal,
  ): Promise<MemoryCard | undefined> {
    this.owner.guard(signal);
    const id = this.owner.cardId(input);
    const rows = this.owner
      .db()
      .prepare("SELECT * FROM cards WHERE id = ? OR (scope = ? AND type = ? AND title = ?)")
      .all(id, input.scope, input.type, input.title) as unknown as MemoryRow[];
    for (const row of rows) {
      if (row.scope !== input.scope) continue;
      const source = await readMemorySource(
        this.owner.root,
        this.owner.scopeDir(input.scope),
        row.path,
      ).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (source === undefined) continue;
      const existing = cardFromFile(row, source.raw.toString("utf8"), this.owner.types);
      if (
        existing.manual &&
        (existing.status === undefined || existing.status === "active") &&
        existing.type === input.type &&
        existing.title === input.title &&
        existing.content === this.owner.redact(input.content.trim())
      )
        return undefined;
    }
    for (const row of rows) {
      const source = await readMemorySource(
        this.owner.root,
        this.owner.scopeDir(input.scope),
        row.path,
      );
      const before = cardFromFile(row, source.raw.toString("utf8"), this.owner.types);
      const same =
        before.scope === input.scope &&
        before.type === input.type &&
        before.title === input.title &&
        before.content === this.owner.redact(input.content.trim());
      if (row.id !== id && !same) continue;
      this.owner.sources.set(before, source);
      await this.#automatic(before, signal);
      if (!same) throw new Error("自动记忆新增ID与现存知识冲突，未覆盖原卡");
      return undefined;
    }
    return this.owner.save(input, signal);
  }

  async update(
    before: MemoryCard,
    input: Pick<MemoryCardInput, "type" | "title" | "content" | "importance">,
    signal?: AbortSignal,
  ): Promise<MemoryCard> {
    const { row, source } = await this.#automatic(before, signal);
    const card: MemoryCard = {
      ...before,
      type: input.type,
      title: input.title,
      importance: input.importance ?? before.importance,
      content: this.owner.redact(input.content.trim()),
      strength: row.strength,
      modified: new Date().toISOString(),
    };
    const index = this.owner.index();
    index.prepareUpdate();
    const guard = () => {
      this.owner.guard(signal);
      const current = this.owner.row(before.id);
      assertAutomaticRow(current, before);
      if (current.path !== source.path) throw new Error("自动记忆源路径已变化");
    };
    await replaceMemoryCard(
      this.owner.root,
      this.owner.scopeDir(before.scope),
      source,
      card,
      guard,
    );
    try {
      guard();
      index.update(card);
      await this.owner.refreshIndex(card.scope);
      this.owner.guard(signal);
      return card;
    } catch (cause) {
      throw new Error(`记忆正文已保留在 ${source.path}；更新收尾失败，未登记成功`, { cause });
    }
  }

  async forget(id: string, before?: MemoryCard, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const initial = this.owner.row(id);
    if (initial === undefined) return false;
    const row = { ...initial };
    if (
      row.id !== id ||
      !row.scope ||
      row.scope === "." ||
      row.scope === ".." ||
      /[\0\r\n/\\:]/u.test(row.scope)
    )
      throw new Error("记忆删除来源的ID或范围无效，保留原卡");
    const scope = resolve(this.owner.scopeDir(row.scope));
    const expected =
      row.scope === "user"
        ? resolve(this.owner.root, "user")
        : resolve(this.owner.root, "projects", row.scope);
    if (relative(expected, scope) !== "") throw new Error("记忆删除来源不属于当前记忆根，保留原卡");
    const path = resolve(row.path);
    if (relative(resolve(scope, "topics"), dirname(path)) !== "")
      throw new Error("记忆源不在当前项目topics内，未应用自动操作");
    let source: MemorySource;
    if (before !== undefined) {
      if (before.id !== id) throw new Error("自动记忆删除目标ID不一致");
      source = (await this.#automatic(before, signal)).source;
    } else {
      source = await readMemorySource(this.owner.root, scope, path);
    }
    cardFromFile(row, source.raw.toString("utf8"), this.owner.types);
    await assertMemorySource(this.owner.root, scope, { ...source, path });
    signal?.throwIfAborted();
    const current = this.owner.row(id);
    if (
      current === undefined ||
      current.id !== row.id ||
      current.scope !== row.scope ||
      current.path !== row.path ||
      current.modified !== row.modified
    )
      throw new Error("记忆删除来源索引已变化，保留原卡");
    if (before !== undefined) {
      this.owner.guard(signal);
      assertAutomaticRow(current, before);
    }
    await rm(path, { force: false });
    this.owner.db().prepare("DELETE FROM cards WHERE id = ?").run(id);
    this.owner.index().remove(id);
    await this.owner.refreshIndex(row.scope);
    return true;
  }
}
