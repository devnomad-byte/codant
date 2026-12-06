import type { DatabaseSync } from "node:sqlite";
import type { MemoryCard } from "./store.js";
import type { MemoryRow } from "./card-file.js";
import { readMemoryEditFields } from "./card-edit.js";
import { memorySnapshotBytes } from "./commit-plan.js";
import type { MemoryCommitOp, MemoryCommitSnapshot } from "./commit-plan.js";

/** Derived search cache. Card IDs, rather than titles, bind matches to knowledge. */
export class MemorySearchIndex {
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS cards_search USING fts5(id UNINDEXED, title, content, tokenize='trigram')",
    );
  }

  index(
    card: MemoryCard,
    path: string,
    lastUsed: number,
    ownTransaction = true,
    requireNew = false,
  ): void {
    const db = this.db;
    if (ownTransaction) db.prepare("BEGIN IMMEDIATE").run();
    try {
      if (!requireNew) db.prepare("DELETE FROM cards WHERE id = ?").run(card.id);
      db.prepare(
        `INSERT INTO cards (id, scope, topic, type, title, importance, strength, created, modified, origin_session, manual, path, last_used)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        card.id,
        card.scope,
        card.topic,
        card.type,
        card.title,
        card.importance,
        card.strength,
        card.created,
        card.modified,
        card.originSession ?? null,
        card.manual ? 1 : 0,
        path,
        lastUsed,
      );
      this.replace(card.id, card.title, card.content);
      if (ownTransaction) db.prepare("COMMIT").run();
    } catch (error) {
      if (ownTransaction) db.prepare("ROLLBACK").run();
      throw error;
    }
  }

  prepareUpdate(): void {
    this.db.prepare(
      "UPDATE cards SET type = ?, title = ?, importance = ?, modified = ? WHERE id = ?",
    );
    this.db.prepare("DELETE FROM cards_search WHERE id = ?");
    this.db.prepare("INSERT INTO cards_search (id, title, content) VALUES (?, ?, ?)");
  }

  /** The caller has confirmed file after-state; rows and FTS now commit together. */
  commit(op: MemoryCommitOp, path: string): void {
    const target = op.after ?? op.before;
    if (target === null) throw new Error("记忆提交缺少前态与后态");
    const row = target.row;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT * FROM cards WHERE id = ?").get(row.id) as
        MemoryRow | undefined;
      const owner = this.db.prepare("SELECT id FROM cards WHERE path = ?").get(path) as
        { id: string } | undefined;
      const matches = (snapshot: MemoryCommitSnapshot | null): boolean => {
        if (snapshot === null) return current === undefined;
        if (
          current === undefined ||
          current.path !== path ||
          current.manual !== 0 ||
          (current.status !== null && current.status !== "active") ||
          (current.status ?? "active") !== (snapshot.row.status ?? "active")
        )
          return false;
        return (
          [
            "id",
            "scope",
            "topic",
            "type",
            "title",
            "importance",
            "created",
            "modified",
            "origin_session",
            "manual",
            "replaced_by",
          ] as const
        ).every((key) => current[key] === snapshot.row[key]);
      };
      if (owner !== undefined && owner.id !== row.id)
        throw new Error("记忆原位置已被其它卡片占用，未覆盖索引");
      if (!matches(op.before) && !matches(op.after))
        throw new Error("记忆索引不是原计划before/after或已受保护，未覆盖");
      if (op.after === null) {
        this.db.prepare("DELETE FROM cards WHERE id = ?").run(row.id);
        this.remove(row.id);
      } else {
        const after = op.after.row;
        if (after.manual !== 0 || (after.status !== null && after.status !== "active"))
          throw new Error("自动记忆计划不能创建受保护后态");
        if (current === undefined) {
          if (op.before !== null) throw new Error("记忆更新原索引已缺失，未猜测重建");
          this.db
            .prepare(
              `INSERT INTO cards
            (id,scope,topic,type,title,importance,strength,created,modified,origin_session,
             manual,path,last_used,status,replaced_by,usage_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              after.id,
              after.scope,
              after.topic,
              after.type,
              after.title,
              after.importance,
              after.strength,
              after.created,
              after.modified,
              after.origin_session,
              after.manual,
              path,
              after.last_used,
              after.status ?? "active",
              after.replaced_by,
              after.usage_count,
            );
        } else if (op.kind === "UPDATE") {
          this.db
            .prepare("UPDATE cards SET type=?,title=?,importance=?,modified=? WHERE id=?")
            .run(after.type, after.title, after.importance, after.modified, after.id);
        }
        const content = readMemoryEditFields(memorySnapshotBytes(op.after)).fields.content;
        if (content === undefined) throw new Error("记忆提交缺少正文");
        this.replace(after.id, after.title, content);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Memory commit index rollback failed", {
          cause: error,
        });
      }
      throw error;
    }
  }

  update(card: MemoryCard): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare("UPDATE cards SET type = ?, title = ?, importance = ?, modified = ? WHERE id = ?")
        .run(card.type, card.title, card.importance, card.modified, card.id);
      if (Number(result.changes) !== 1) throw new Error("自动记忆更新目标已不存在");
      this.replace(card.id, card.title, card.content);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Memory update rollback failed", {
          cause: error,
        });
      }
      throw error;
    }
  }

  reconcile(
    scope: string,
    pending: readonly { card: MemoryCard; path: string; lastUsed: number }[],
  ): void {
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const ids = new Set<string>();
      for (const { card, path } of pending) {
        if (card.scope !== scope || ids.has(card.id)) throw new Error("记忆桶内存在重复或越界ID");
        ids.add(card.id);
        const current = db.prepare("SELECT * FROM cards WHERE id = ?").get(card.id) as
          MemoryRow | undefined;
        const owner = db.prepare("SELECT id FROM cards WHERE path = ?").get(path) as
          { id: string } | undefined;
        if (current !== undefined && current.scope !== scope)
          throw new Error("记忆ID已属于其他桶，未合并或移动原卡");
        if (owner !== undefined && owner.id !== card.id)
          throw new Error("记忆源ID已变化，请保留原ID");
      }
      for (const { card, path, lastUsed } of pending) {
        const current = db.prepare("SELECT id FROM cards WHERE id = ?").get(card.id);
        if (current === undefined) {
          this.index(card, path, lastUsed, false);
        } else {
          db.prepare(
            `UPDATE cards SET topic = ?, type = ?, title = ?, importance = ?, created = ?,
             modified = ?, origin_session = ?, manual = MAX(manual, ?), path = ? WHERE id = ?`,
          ).run(
            card.topic,
            card.type,
            card.title,
            card.importance,
            card.created,
            card.modified,
            card.originSession ?? null,
            card.manual ? 1 : 0,
            path,
            card.id,
          );
          this.replace(card.id, card.title, card.content);
        }
      }
      for (const row of db.prepare("SELECT id FROM cards WHERE scope = ?").all(scope) as {
        id: string;
      }[])
        if (!ids.has(row.id)) this.remove(row.id);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], "Memory index rollback failed", {
          cause: error,
        });
      }
      throw error;
    }
  }

  replace(id: string, title: string, content: string): void {
    this.remove(id);
    this.db
      .prepare("INSERT INTO cards_search (id, title, content) VALUES (?, ?, ?)")
      .run(id, title, content);
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM cards_search WHERE id = ?").run(id);
  }

  find(query: string, scope: string | undefined, limit: number, type?: "antibody"): string[] {
    const short = [...query].length < 3;
    const sql = short
      ? "SELECT c.id FROM cards c JOIN cards_search f ON c.id = f.id WHERE c.title LIKE ? ESCAPE '\\'"
      : "SELECT c.id FROM cards c JOIN cards_search f ON c.id = f.id WHERE cards_search MATCH ?";
    const filtered =
      sql +
      " AND COALESCE(c.status, 'active') != 'merged'" +
      (scope === undefined ? "" : " AND c.scope = ?") +
      (type === undefined ? "" : " AND c.type = ?");
    const ordered =
      filtered +
      (short ? " ORDER BY c.last_used DESC, c.id LIMIT ?" : " ORDER BY rank, c.id LIMIT ?");
    const literal = short
      ? `%${query.replace(/[\\%_]/g, "\\$&")}%`
      : `"${query.replaceAll('"', '""')}"`;
    const args: (string | number)[] = [literal];
    if (scope !== undefined) args.push(scope);
    if (type !== undefined) args.push(type);
    args.push(limit);
    const rows = this.db.prepare(ordered).all(...args) as { id: string }[];
    return rows.map((row) => row.id);
  }
}
