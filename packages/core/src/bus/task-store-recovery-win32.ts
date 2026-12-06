import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { copyFile, mkdir, open } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join, parse, toNamespacedPath } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { loadKoffi } from "../native-koffi.js";
import { assertWindowsRuntimePrivacy, localVolumeRoot } from "../runtime-privacy-win32.js";
import { isInvalidHandle, win32Ffi, Win32Error } from "../sandbox/win32-ffi.js";
import type { NativePtr } from "../sandbox/win32-ffi.js";
import { WindowsPrivateStoragePins } from "../sandbox/windows-private-storage.js";
import { SqliteRuntime, sqliteRuntimeVersionFailure } from "../sqlite-runtime.js";
import {
  inspectWindowsStartupDirectory,
  inspectWindowsTaskStorePath,
} from "./task-store-path-win32.js";
import { readEvents, readJournal, scanProjections } from "./task-store-read.js";
import { inspectTaskStore, readWatermarks } from "./task-store-schema.js";
import type { TaskStoreReadDb } from "./task-store-schema.js";
import { verifyTaskStore } from "./task-store-verify.js";
import {
  assertExistingRollbackTaskStore,
  isSqliteRollbackRequired,
  WindowsTaskStoreRecoveryRequired,
} from "./task-store.js";

const fileName = "task-state.sqlite";
const journal = "-journal";
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const fileIdentity = z.string().regex(/^\d+:-?\d+$/u);
const receiptSchema = z.strictObject({
  version: z.literal(1),
  attempt: z.uuid(),
  sourceIdentity: fileIdentity,
  journalIdentity: fileIdentity,
  candidateIdentity: fileIdentity,
  database: digest,
  journal: digest,
  result: digest,
});
type Receipt = z.infer<typeof receiptSchema>;

export class WindowsTaskStoreRecoveryCloseError extends Error {
  constructor(cause: unknown) {
    super("Task database recovery resource close is unconfirmed. Preserve the existing files.", {
      cause,
    });
  }
}

function originalFile(path: string) {
  const facts = inspectWindowsTaskStorePath(path);
  if (facts === undefined) throw new Error("The original task database recovery file is missing.");
  assertWindowsRuntimePrivacy(path, false);
  return facts;
}

function privateDirectory(path: string) {
  inspectWindowsStartupDirectory(path);
  const facts = lstatSync(path, { bigint: true });
  if (!facts.isDirectory() || realpathSync.native(path).toLowerCase() !== path.toLowerCase())
    throw new Error("The task recovery directory could not be verified.");
  assertWindowsRuntimePrivacy(path, true);
  return facts;
}

function identity(facts: { dev: bigint; ino: bigint }): string {
  return `${facts.dev}:${facts.ino}`;
}

function exists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function assertRollbackFormat(path: string): void {
  if (exists(path + "-wal") || exists(path + "-shm"))
    throw new Error("Unexpected SQLite coordination files. Keep the task database and its logs.");
}

async function hash(path: string): Promise<string> {
  const sha = createHash("sha256");
  const file = await open(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return sha.digest("hex");
      sha.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await closeFile(file);
  }
}

function closePins(pins: WindowsPrivateStoragePins): void {
  try {
    pins.close();
  } catch (cause) {
    throw new WindowsTaskStoreRecoveryCloseError(cause);
  }
}

async function flushAndClose(fd: Awaited<ReturnType<typeof open>>, write: () => Promise<void>) {
  try {
    await write();
    await fd.sync();
  } finally {
    await closeFile(fd);
  }
}

async function closeFile(fd: Awaited<ReturnType<typeof open>>): Promise<void> {
  try {
    await fd.close();
  } catch (cause) {
    throw new WindowsTaskStoreRecoveryCloseError(cause);
  }
}

async function archiveFile(source: string, target: string): Promise<string> {
  const expected = await hash(source);
  await copyFile(source, target, constants.COPYFILE_EXCL);
  originalFile(target);
  const fd = await open(target, "r+");
  await flushAndClose(fd, async () => {
    if ((await hash(target)) !== expected) throw new Error("Task archive digest does not match.");
  });
  return expected;
}

type ReadStatement = ReturnType<TaskStoreReadDb["prepare"]>;
interface BunRecoveryStatement {
  all: ReadStatement["all"];
  get(...args: Parameters<ReadStatement["get"]>): ReturnType<ReadStatement["get"]> | null;
  finalize(): void;
}

function withSqlite(path: string, readOnly: boolean, read: (db: TaskStoreReadDb) => void): void {
  const load = createRequire(import.meta.url);
  if (process.versions.bun !== undefined) {
    const { Database } = load("bun:sqlite") as {
      Database: new (
        file: string,
        flags: number,
      ) => {
        prepare(sql: string): BunRecoveryStatement;
        close(throwOnError: true): void;
      };
    };
    // Only the memory version probe uses CREATE. The write connection must open an existing copy.
    const db = new Database(path, path === ":memory:" ? 6 : readOnly ? 1 : 2);
    try {
      const run = <Result>(
        sql: string,
        inspect: (statement: BunRecoveryStatement) => Result,
      ): Result => {
        const statement = db.prepare(sql);
        try {
          return inspect(statement);
        } finally {
          statement.finalize();
        }
      };
      read({
        prepare: (sql) => ({
          all: (...args) => run(sql, (statement) => statement.all(...args)),
          get: (...args) => run(sql, (statement) => statement.get(...args) ?? undefined),
        }),
      });
    } finally {
      confirmSqliteClose(() => db.close(true));
    }
    return;
  }
  const { DatabaseSync } = load("node:sqlite") as {
    DatabaseSync: new (
      file: string,
      options: { readOnly: boolean; allowExtension: boolean },
    ) => DatabaseSync;
  };
  const db = new DatabaseSync(path, { readOnly, allowExtension: false });
  try {
    read(db);
  } finally {
    confirmSqliteClose(() => {
      db.close();
      if (db.isOpen !== false) throw new Error("SQLite close did not complete.");
    });
  }
}

function confirmSqliteClose(close: () => void): void {
  try {
    close();
  } catch (cause) {
    throw new WindowsTaskStoreRecoveryCloseError(cause);
  }
}

function assertRollbackDatabase(path: string): void {
  assertExistingRollbackTaskStore(path, (cause) => {
    throw new WindowsTaskStoreRecoveryCloseError(cause);
  });
}

function isHot(path: string): boolean {
  assertRollbackDatabase(path);
  try {
    withSqlite(path, true, (db) => inspectTaskStore(db));
  } catch (cause) {
    if (
      isSqliteRollbackRequired(cause) ||
      (process.versions.bun !== undefined &&
        cause instanceof Error &&
        "code" in cause &&
        cause.code === "SQLITE_READONLY_ROLLBACK" &&
        "errno" in cause &&
        cause.errno === 776)
    )
      return true;
    throw cause;
  }
  return false;
}

function rollback(path: string): void {
  assertRollbackDatabase(path);
  withSqlite(path, false, (db) => {
    // Reading the schema invokes SQLite's own exclusive hot-journal rollback.
    inspectTaskStore(db);
  });
  if (exists(path + journal)) throw new Error("SQLite did not retire the hot rollback journal.");
}

function verifyCandidate(path: string): void {
  assertRollbackDatabase(path);
  withSqlite(path, true, (db) => {
    inspectTaskStore(db);
    verifyTaskStore({
      get watermarks() {
        return readWatermarks(db);
      },
      readJournal: (from, limit) => readJournal(db, from, limit),
      readEvents: (from, limit) => readEvents(db, from, limit),
      scanProjections: (kind, from, limit) => scanProjections(db, kind, from, limit),
    });
  });
}

async function readReceipt(path: string): Promise<Receipt> {
  const facts = originalFile(path);
  if (facts.size < 1n || facts.size > 1024n)
    throw new Error("Invalid pending task recovery receipt.");
  const file = await open(path, "r");
  try {
    const bytes = Buffer.alloc(Number(facts.size) + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (
      bytesRead !== Number(facts.size) ||
      identity(await file.stat({ bigint: true })) !== identity(facts)
    )
      throw new Error("The pending task recovery receipt changed.");
    return receiptSchema.parse(JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")));
  } finally {
    await closeFile(file);
  }
}

class RecoveryFileMoves {
  readonly #handles: NativePtr[] = [];
  readonly #api = win32Ffi();
  readonly #move = loadKoffi()
    .load("kernel32.dll")
    .func("int __stdcall SetFileInformationByHandle(void *, int, void *, uint32)");

  guard(path: string): { handle: NativePtr; identity: string } {
    const expected = identity(originalFile(path));
    // FILE_READ_DATA | FILE_READ_ATTRIBUTES | DELETE. SQLite Windows connections
    // do not share DELETE. This also denies every other writer and name move.
    const handle = this.#api.createFileW(
      toNamespacedPath(path),
      0x10081,
      1,
      null,
      3,
      0x0020_0000,
      null,
    );
    if (isInvalidHandle(handle))
      throw new Win32Error(`Open task recovery file (${basename(path)})`, this.#api.getLastError());
    this.#handles.push(handle);
    const info = Buffer.alloc(52);
    if (this.#api.getFileInformationByHandle(handle, info) === 0)
      throw new Win32Error("GetFileInformationByHandle", this.#api.getLastError());
    const ino = BigInt.asIntN(
      64,
      (BigInt(info.readUInt32LE(44)) << 32n) | BigInt(info.readUInt32LE(48)),
    );
    const token = identity({ dev: BigInt(info.readUInt32LE(28)), ino });
    if (
      token !== expected ||
      identity(originalFile(path)) !== token ||
      (info.readUInt32LE(0) & 0x410) !== 0 ||
      info.readUInt32LE(40) !== 1
    )
      throw new Error("The guarded task recovery file changed.");
    return { handle, identity: token };
  }

  move(file: { handle: NativePtr; identity: string }, target: string): void {
    const name = Buffer.from(toNamespacedPath(target), "utf16le");
    // FILE_RENAME_INFO (64-bit), no replacement and no relative destination.
    const info = Buffer.alloc(24 + name.length);
    info.writeUInt32LE(name.length, 16);
    name.copy(info, 20);
    if (this.#move(file.handle, 3, info, info.length) === 0)
      throw new Win32Error("Move original task recovery file", this.#api.getLastError());
    if (identity(originalFile(target)) !== file.identity)
      throw new Error("The moved recovery file does not match the original handle.");
  }

  close(): void {
    const failures: unknown[] = [];
    for (const handle of this.#handles.splice(0).reverse()) {
      try {
        if (this.#api.closeHandle(handle) === 0)
          throw new Win32Error("CloseHandle", this.#api.getLastError());
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length) throw new WindowsTaskStoreRecoveryCloseError(new AggregateError(failures));
  }
}

function receiptPath(root: string): string {
  return join(root, "task-store-recovery-pending.json");
}

export function hasPendingWindowsTaskStoreRecovery(root: string): boolean {
  return exists(receiptPath(root));
}

/** Called only with the default daemon owner lock held, before any TaskStore opens. */
export async function prepareWindowsTaskStoreRecovery(
  root: string,
  explicit: boolean,
): Promise<boolean> {
  const pending = receiptPath(root);
  const pendingExists = exists(pending);
  if (!explicit && !pendingExists) return false;
  const path = join(root, fileName);
  if (!localVolumeRoot(parse(root).root, win32Ffi()))
    throw new Error("Task database recovery requires the original local Windows volume.");
  assertRollbackFormat(path);

  const stable = new WindowsPrivateStoragePins();
  try {
    stable.pin(root, privateDirectory(root), true, "existing");
    const runtime = new SqliteRuntime();
    try {
      runtime.assertAvailable();
    } finally {
      try {
        runtime.assertClosed();
      } catch (cause) {
        throw new WindowsTaskStoreRecoveryCloseError(cause);
      }
    }
    if (process.versions.bun !== undefined) {
      withSqlite(":memory:", false, (db) => {
        const version = db.prepare("SELECT sqlite_version() AS version").get()?.version;
        if (sqliteRuntimeVersionFailure(version) !== undefined)
          throw new Error(
            "The bundled SQLite does not meet the task database recovery version check.",
          );
      });
    }
    const saved = pendingExists ? await readReceipt(pending) : undefined;
    const attempt = saved?.attempt ?? randomUUID();
    const archive = join(root, `task-store-recovery-${attempt}`);
    let receipt: Receipt;
    if (saved) {
      stable.pin(archive, privateDirectory(archive), true, "existing");
      receipt = saved;
    } else {
      if (!exists(path + journal)) return true;
      const database = originalFile(path);
      const log = originalFile(path + journal);
      const frozen = new WindowsPrivateStoragePins();
      try {
        frozen.pin(path, database, false, "freeze");
        frozen.pin(path + journal, log, false, "freeze");
        assertRollbackFormat(path);
        if (!isHot(path)) return true;
        await mkdir(archive, { mode: 0o700 });
        stable.pin(archive, privateDirectory(archive), true, "existing");
        receipt = await prepareReceipt(path, archive, pending, {
          attempt,
          sourceIdentity: identity(database),
          journalIdentity: identity(log),
        });
      } finally {
        closePins(frozen);
      }
    }
    await installVerifiedCopy(path, archive, pending, receipt, explicit);
    return true;
  } finally {
    closePins(stable);
  }
}

async function prepareReceipt(
  original: string,
  archive: string,
  pending: string,
  source: Pick<Receipt, "attempt" | "sourceIdentity" | "journalIdentity">,
): Promise<Receipt> {
  const saved = join(archive, fileName);
  const database = await archiveFile(original, saved);
  const journalHash = await archiveFile(original + journal, saved + journal);

  const candidate = join(archive, "verified.sqlite");
  await archiveFile(saved, candidate);
  await archiveFile(saved + journal, candidate + journal);
  if (!isHot(candidate)) throw new Error("The archived database pair has no hot rollback journal.");
  rollback(candidate);
  verifyCandidate(candidate);
  const candidateFd = await open(candidate, "r+");
  await flushAndClose(candidateFd, async () => {});
  const receipt: Receipt = {
    version: 1,
    ...source,
    database,
    journal: journalHash,
    candidateIdentity: identity(originalFile(candidate)),
    result: await hash(candidate),
  };
  const staging = join(archive, "prepared.json");
  const fd = await open(staging, "wx", 0o600);
  await flushAndClose(fd, () => fd.writeFile(JSON.stringify(receipt), "utf8"));
  const moves = new RecoveryFileMoves();
  try {
    const marker = moves.guard(staging);
    if (!isDeepStrictEqual(await readReceipt(staging), receipt))
      throw new Error("The prepared task database recovery receipt did not match.");
    moves.move(marker, pending);
  } finally {
    moves.close();
  }
  return receipt;
}

async function installVerifiedCopy(
  path: string,
  archive: string,
  pending: string,
  receipt: Receipt,
  explicit: boolean,
): Promise<void> {
  const saved = join(archive, fileName);
  const retired = join(archive, "retired.sqlite");
  const candidate = join(archive, "verified.sqlite");
  const complete = join(archive, "completed.json");
  const oldMoved = exists(retired);
  const candidateMoved = !exists(candidate);
  const journalMoved = exists(retired + journal);
  if (
    exists(complete) ||
    (!oldMoved && candidateMoved) ||
    (journalMoved && !candidateMoved) ||
    (oldMoved && !candidateMoved && exists(path)) ||
    (journalMoved && exists(path + journal))
  )
    throw new Error(
      "Task database recovery files are in an unknown state. Keep the recovery archive.",
    );
  if (!explicit && !journalMoved)
    throw new WindowsTaskStoreRecoveryRequired(new Error("A prior task recovery is pending."));

  const moves = new RecoveryFileMoves();
  try {
    const marker = moves.guard(pending);
    const stored = await readReceipt(pending);
    if (!isDeepStrictEqual(stored, receipt))
      throw new Error("The pending task database recovery receipt changed.");
    moves.guard(saved);
    moves.guard(saved + journal);
    const source = moves.guard(oldMoved ? retired : path);
    const replacement = moves.guard(candidateMoved ? path : candidate);
    const log = moves.guard(journalMoved ? retired + journal : path + journal);
    assertRollbackFormat(path);
    if (
      source.identity !== receipt.sourceIdentity ||
      replacement.identity !== receipt.candidateIdentity ||
      log.identity !== receipt.journalIdentity ||
      new Set([source.identity, replacement.identity, log.identity]).size !== 3 ||
      (await hash(saved)) !== receipt.database ||
      (await hash(saved + journal)) !== receipt.journal ||
      (await hash(oldMoved ? retired : path)) !== receipt.database ||
      (await hash(candidateMoved ? path : candidate)) !== receipt.result ||
      (await hash(journalMoved ? retired + journal : path + journal)) !== receipt.journal
    )
      throw new Error(
        "Task database recovery files no longer match their saved identities and bytes.",
      );

    // Keep the original journal at the canonical name until there is a verified
    // main file. An older Codant refuses to initialize a missing main with a journal.
    if (!oldMoved) moves.move(source, retired);
    if (!candidateMoved) moves.move(replacement, path);
    if (!journalMoved) moves.move(log, retired + journal);
    assertRollbackFormat(path);
    if (exists(path + journal)) throw new Error("The original journal publication is unconfirmed.");
    moves.move(marker, complete);
  } finally {
    moves.close();
  }
}
