import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";

export function sqliteRuntimeVersionFailure(
  version: unknown,
): "outdated" | "unverified" | undefined {
  const match = typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)$/u.exec(version) : null;
  const parts = match?.slice(1).map(Number);
  if (parts === undefined || !parts.every((part) => Number.isSafeInteger(part)))
    return "unverified";
  const [major = 0, minor = 0, patch = 0] = parts;
  if (major < 3 || (major === 3 && (minor < 53 || (minor === 53 && patch < 4)))) return "outdated";
  return undefined;
}

/** A failed probe retains its original owner; it is never silently retried. */
export class SqliteRuntimeError extends Error {
  constructor(
    readonly reason: "outdated" | "unverified",
    readonly owner: SqliteRuntime,
    cause?: unknown,
  ) {
    super(
      reason === "outdated"
        ? "本地 SQLite 版本过旧，需要 3.53.4 或更新。请升级 Node.js 至 22.23.4+ 或 24.20.0+，或更新 Codant 安装包后重启。"
        : "本地 SQLite 安全检查未确认，未打开任务库；请更新 Codant 安装包或 Node.js 后重启。",
      cause === undefined ? undefined : { cause },
    );
    this.name = "SqliteRuntimeError";
  }
}

/** Checks the actual embedded SQLite using only an owned in-memory connection. */
export class SqliteRuntime {
  #probe: DatabaseSync | undefined;
  #failure: SqliteRuntimeError | undefined;
  #verified = false;
  #stopped = false;

  assertAvailable(): void {
    if (this.#failure !== undefined) throw this.#failure;
    if (this.#stopped) throw new SqliteRuntimeError("unverified", this);
    if (this.#verified) return;
    let version: unknown;
    let failure: unknown;
    let failed = false;
    try {
      const Database = createRequire(import.meta.url)("node:sqlite")
        .DatabaseSync as typeof DatabaseSync;
      this.#probe = new Database(":memory:", { open: false, allowExtension: false });
      this.#probe.open();
      version = this.#probe.prepare("SELECT sqlite_version() AS version").get()?.version;
    } catch (error) {
      failed = true;
      failure = error;
    }
    if (this.#probe !== undefined) {
      try {
        this.#probe.close();
        if (this.#probe.isOpen !== false) throw new Error("SQLite probe close not confirmed");
        this.#probe = undefined;
      } catch (error) {
        failed = true;
        failure = error;
      }
    }
    if (failed) {
      this.#failure = new SqliteRuntimeError("unverified", this, failure);
      throw this.#failure;
    }
    const versionFailure = sqliteRuntimeVersionFailure(version);
    if (versionFailure !== undefined) {
      this.#failure = new SqliteRuntimeError(versionFailure, this);
      throw this.#failure;
    }
    this.#verified = true;
  }

  assertClosed(): void {
    if (this.#probe !== undefined) throw new SqliteRuntimeError("unverified", this, this.#failure);
  }

  /** End admission and report the original probe without attempting a second close. */
  stop(): void {
    this.#stopped = true;
    this.assertClosed();
  }
}
