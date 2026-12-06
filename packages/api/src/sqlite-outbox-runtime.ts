import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";

import { SqliteOutboxRuntimeError } from "./sqlite-outbox-contract.js";

/** Owns its one in-memory probe; no user path is opened during verification. */
export class SqliteOutboxRuntime {
  #probe: DatabaseSync | undefined;
  #failure: SqliteOutboxRuntimeError | undefined;
  #verified = false;

  assertAvailable(): void {
    if (this.#failure !== undefined) throw this.#failure;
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
      this.#failure = new SqliteOutboxRuntimeError("unverified", failure);
      throw this.#failure;
    }
    const match = typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)$/u.exec(version) : null;
    const parts = match?.slice(1).map(Number);
    if (parts === undefined || !parts.every((part) => Number.isSafeInteger(part))) {
      this.#failure = new SqliteOutboxRuntimeError("unverified");
      throw this.#failure;
    }
    const [major = 0, minor = 0, patch = 0] = parts;
    if (major < 3 || (major === 3 && (minor < 53 || (minor === 53 && patch < 4)))) {
      this.#failure = new SqliteOutboxRuntimeError("outdated");
      throw this.#failure;
    }
    this.#verified = true;
  }

  assertClosed(): void {
    if (this.#probe !== undefined) throw new SqliteOutboxRuntimeError("unverified", this.#failure);
  }
}
