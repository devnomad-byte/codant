import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync as SQLiteDatabase, SQLOutputValue } from "node:sqlite";
import { CommandRulePath } from "./command-rule-path.js";
import type { WindowsPrivateDirectory } from "./windows-private-directory.js";
export { commandRuleStartupFailureDepth } from "./command-rule-path.js";
import {
  commandRuleGrantSchema,
  commandRuleListParamsSchema,
  commandRuleOperationSchema,
  commandRuleRecordSchema,
  commandRuleRevocationSchema,
  commandRuleScopeSchema,
} from "./command-rule-schema.js";
import type {
  CommandRuleGrant,
  CommandRuleListParams,
  CommandRuleOperation,
  CommandRulePage,
  CommandRuleRecord,
  CommandRuleRevocation,
  CommandRuleScope,
} from "./command-rule-schema.js";
export {
  commandRuleScopeSchema,
  commandRuleSourceSchema,
  commandRuleGrantSchema,
  commandRuleRecordSchema,
  commandRuleRevocationSchema,
  commandRuleOperationSchema,
  commandRuleCursorSchema,
  commandRuleListParamsSchema,
  commandRulePageSchema,
} from "./command-rule-schema.js";
export type {
  CommandRuleScope,
  CommandRuleSource,
  CommandRuleGrant,
  CommandRuleRecord,
  CommandRuleRevocation,
  CommandRuleOperation,
  CommandRuleCursor,
  CommandRuleListParams,
  CommandRulePage,
  CommandRuleMatch,
} from "./command-rule-schema.js";

const table =
  "CREATE TABLE command_rule_events (revision INTEGER PRIMARY KEY CHECK(revision > 0), operationId TEXT NOT NULL UNIQUE, ruleId TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('grant','revoke')), scope TEXT, event TEXT NOT NULL) STRICT";
const index = "CREATE INDEX command_rule_identity ON command_rule_events(ruleId, revision)";
const applicationId = 1129469260;
type Row = Record<string, SQLOutputValue>;

export class CommandRuleStorageError extends Error {
  override readonly name = "CommandRuleStorageError";
  constructor(
    readonly owner: CommandRuleStore,
    cause: unknown,
  ) {
    super("Command rule storage is unavailable; retain the original owner", { cause });
  }
}
export class CommandRuleCursorError extends Error {
  override readonly name = "CommandRuleCursorError";
  constructor() {
    super("Command rules changed; restart listing from the first page");
  }
}

function decode(row: Row): CommandRuleOperation {
  if (typeof row.event !== "string") throw new Error("Invalid command rule event encoding");
  const value = commandRuleOperationSchema.parse(JSON.parse(row.event) as unknown);
  const grant = "scope" in value;
  if (
    row.revision !== value.revision ||
    row.ruleId !== value.ruleId ||
    row.operationId !== value.operationId ||
    row.kind !== (grant ? "grant" : "revoke") ||
    row.scope !== (grant ? JSON.stringify(value.scope) : null)
  )
    throw new Error("Command rule event and index disagree");
  return value;
}
function inspect(db: SQLiteDatabase): void {
  if (
    db.prepare("PRAGMA application_id").get()?.application_id !== applicationId ||
    db.prepare("PRAGMA user_version").get()?.user_version !== 1
  )
    throw new Error("Unsupported command rule database version");
  const schema = db.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all();
  if (
    schema.length !== 3 ||
    schema[0]?.sql !== table ||
    schema[1]?.sql !== index ||
    schema[2]?.name !== "sqlite_autoindex_command_rule_events_1" ||
    schema[2].sql !== null
  )
    throw new Error("Unsupported command rule database schema");
  let previous = 0;
  const grants = new Set<string>();
  for (const row of db.prepare("SELECT * FROM command_rule_events ORDER BY revision").iterate()) {
    const event = decode(row);
    if (event.revision !== previous + 1) throw new Error("Command rule revision gap");
    if ("scope" in event) {
      if (grants.has(event.ruleId)) throw new Error("Duplicate command rule identity");
      grants.add(event.ruleId);
    } else if (!grants.has(event.ruleId))
      throw new Error("Command rule revocation lacks its grant");
    previous = event.revision;
  }
}

/** One daemon owner; all mutation facts are appended inside original SQLite transactions. */
export class CommandRuleStore {
  readonly #path: CommandRulePath;
  #db: SQLiteDatabase | undefined;
  #failure: CommandRuleStorageError | undefined;
  static async open(
    path: string,
    retain: (owner: Pick<WindowsPrivateDirectory, "drain">) => void,
    assertCurrent: () => void,
  ): Promise<CommandRuleStore> {
    const prepared = await CommandRulePath.prepareWindows(path, retain, assertCurrent);
    assertCurrent();
    return new CommandRuleStore(path, prepared);
  }

  constructor(path: string, prepared?: CommandRulePath) {
    if (prepared !== undefined && prepared.path !== path)
      throw new Error("Command rule path does not match its original preparation");
    this.#path = prepared ?? new CommandRulePath(path);
    try {
      const existing = this.#path.prepare();
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
        DatabaseSync: typeof SQLiteDatabase;
      };
      if (existing) {
        this.#db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
        inspect(this.#db);
        this.#db.close();
        this.#db = undefined;
        this.#path.check();
      }
      this.#db = new DatabaseSync(path, { allowExtension: false });
      const db = this.#db;
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF");
      if (
        db.prepare("PRAGMA journal_mode").get()?.journal_mode !==
          (path === ":memory:" ? "memory" : "delete") ||
        db.prepare("PRAGMA synchronous").get()?.synchronous !== 2
      )
        throw new Error("Command rule durability was not established");
      this.#transaction(() => {
        if (!existing) {
          if (db.prepare("SELECT name FROM sqlite_schema").get())
            throw new Error("Command rule database is not empty");
          db.exec(
            `${table}; ${index}; PRAGMA application_id=${String(applicationId)}; PRAGMA user_version=1`,
          );
        }
        inspect(db);
      });
      this.#path.close();
    } catch (cause) {
      const failure = this.#failure ?? new CommandRuleStorageError(this, cause);
      this.#failure = failure;
      try {
        this.close();
      } catch {
        /* The error retains this exact close owner for retry. */
      }
      throw failure;
    }
  }
  #database(): SQLiteDatabase {
    if (this.#failure) throw this.#failure;
    if (!this.#db?.isOpen) throw new Error("Command rule store is closed");
    try {
      this.#path.check();
    } catch (cause) {
      throw this.#poison(cause);
    }
    return this.#db;
  }
  #poison(cause: unknown): CommandRuleStorageError {
    return (this.#failure ??= new CommandRuleStorageError(this, cause));
  }
  #transaction<T>(work: () => T, write = true): T {
    const db = this.#database();
    let commit = false;
    try {
      db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
      const result = work();
      commit = true;
      db.exec("COMMIT");
      if (db.isTransaction) throw new Error("Command rule commit was not confirmed");
      this.#path.check();
      return result;
    } catch (cause) {
      let rollbackFailed = false;
      try {
        if (db.isTransaction) db.exec("ROLLBACK");
        rollbackFailed = db.isTransaction;
      } catch {
        rollbackFailed = true;
      }
      if (commit || rollbackFailed) throw this.#poison(cause);
      throw cause;
    }
  }
  #revision(): number {
    const value = this.#database()
      .prepare("SELECT COALESCE(MAX(revision), 0) AS revision FROM command_rule_events")
      .get()?.revision;
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value >= Number.MAX_SAFE_INTEGER
    )
      throw this.#poison(new Error("Invalid command rule revision"));
    return value;
  }
  #read(row: Row | undefined): CommandRuleOperation | undefined {
    if (!row) return undefined;
    try {
      return decode(row);
    } catch (cause) {
      throw this.#poison(cause);
    }
  }
  assertScope(scope: CommandRuleScope): void {
    this.#database();
    this.#path.assertScope(commandRuleScopeSchema.parse(scope));
  }
  getOperation(operationId: string): CommandRuleOperation | undefined {
    commandRuleGrantSchema.shape.operationId.parse(operationId);
    return this.#read(
      this.#database()
        .prepare("SELECT * FROM command_rule_events WHERE operationId=?")
        .get(operationId),
    );
  }
  grant(input: CommandRuleGrant): CommandRuleRecord {
    const value = commandRuleGrantSchema.parse(input);
    this.assertScope(value.scope);
    return this.#transaction(() => {
      const prior = this.getOperation(value.operationId);
      if (prior) {
        if (
          !("scope" in prior) ||
          JSON.stringify(prior.scope) !== JSON.stringify(value.scope) ||
          JSON.stringify(prior.source) !== JSON.stringify(value.source)
        )
          throw new Error("Command rule operation identity conflicts");
        return prior;
      }
      const record = commandRuleRecordSchema.parse({
        version: 1,
        ruleId: randomUUID(),
        revision: this.#revision() + 1,
        operationId: value.operationId,
        createdAt: Math.floor(Date.now() / 1000),
        scope: value.scope,
        source: value.source,
      });
      this.#append(record);
      return record;
    });
  }
  #append(event: CommandRuleOperation): void {
    this.#database()
      .prepare(
        "INSERT INTO command_rule_events(revision, operationId, ruleId, kind, scope, event) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        event.revision,
        event.operationId,
        event.ruleId,
        "scope" in event ? "grant" : "revoke",
        "scope" in event ? JSON.stringify(event.scope) : null,
        JSON.stringify(event),
      );
  }
  find(scope: CommandRuleScope): CommandRuleRecord | undefined {
    const db = this.#database();
    const parsed = commandRuleScopeSchema.safeParse(scope);
    if (!parsed.success) return undefined;
    try {
      this.#path.assertScope(parsed.data);
    } catch {
      return undefined;
    }
    const event = this.#read(
      db
        .prepare(
          "SELECT * FROM command_rule_events AS g WHERE g.kind='grant' AND g.scope=? AND NOT EXISTS (SELECT 1 FROM command_rule_events AS r WHERE r.ruleId=g.ruleId AND r.kind='revoke') ORDER BY revision DESC LIMIT 1",
        )
        .get(JSON.stringify(parsed.data)),
    );
    return event && "scope" in event ? event : undefined;
  }
  assertActive(ruleId: string, revision: number, scope: CommandRuleScope): void {
    this.assertScope(scope);
    const event = this.#read(
      this.#database()
        .prepare("SELECT * FROM command_rule_events WHERE ruleId=? ORDER BY revision DESC LIMIT 1")
        .get(ruleId),
    );
    if (
      !event ||
      !("scope" in event) ||
      event.revision !== revision ||
      JSON.stringify(event.scope) !== JSON.stringify(commandRuleScopeSchema.parse(scope))
    )
      throw new Error("Command rule is revoked or does not match the original action");
  }
  revoke(ruleId: string, operationId: string): CommandRuleRevocation {
    commandRuleRevocationSchema.shape.ruleId.parse(ruleId);
    commandRuleRevocationSchema.shape.operationId.parse(operationId);
    return this.#transaction(() => {
      const prior = this.getOperation(operationId);
      if (prior) {
        if (!("kind" in prior) || prior.ruleId !== ruleId)
          throw new Error("Command rule operation identity conflicts");
        return prior;
      }
      if (
        !this.#database()
          .prepare("SELECT 1 FROM command_rule_events WHERE ruleId=? AND kind='grant'")
          .get(ruleId)
      )
        throw new Error("Command rule does not exist");
      const event = commandRuleRevocationSchema.parse({
        version: 1,
        kind: "revoke",
        ruleId,
        revision: this.#revision() + 1,
        operationId,
        createdAt: Math.floor(Date.now() / 1000),
      });
      this.#append(event);
      return event;
    });
  }
  list(params: CommandRuleListParams = {}): CommandRulePage {
    const { cursor, limit = 20 } = commandRuleListParamsSchema.parse(params);
    return this.#transaction(() => {
      const revision = this.#revision();
      if (cursor && (cursor.revision !== revision || cursor.after > revision))
        throw new CommandRuleCursorError();
      const rows = this.#database()
        .prepare(
          "SELECT * FROM command_rule_events AS g WHERE g.kind='grant' AND g.revision>? AND NOT EXISTS (SELECT 1 FROM command_rule_events AS r WHERE r.ruleId=g.ruleId AND r.kind='revoke') ORDER BY revision LIMIT ?",
        )
        .all(cursor?.after ?? 0, limit + 1);
      const more = rows.length > limit;
      const data = rows
        .slice(0, limit)
        .map((row) => commandRuleRecordSchema.parse(this.#read(row)));
      const last = data.at(-1);
      return {
        revision,
        data,
        nextCursor: more && last ? { revision, after: last.revision } : null,
      };
    }, false);
  }
  close(): void {
    const db = this.#db;
    try {
      if (db?.isTransaction) db.exec("ROLLBACK");
      if (db?.isTransaction) throw new Error("Command rule rollback is unconfirmed");
      if (db?.isOpen) db.close();
      if (db?.isOpen) throw new Error("Command rule close is unconfirmed");
      this.#db = undefined;
      this.#path.close();
    } catch (cause) {
      throw this.#poison(cause);
    }
  }
}
