import { DatabaseSync } from "node:sqlite";

import { captureWriteRoot } from "@codant/core/ant";
import { filesystemPathKey } from "@codant/core/platform";

import { SessionQueueFile } from "./session-queue-file.js";
import { queuedInputSnapshotSchema } from "./session-queue-protocol.js";
import type { QueuedInputSnapshot } from "./session-queue-protocol.js";
import { readSavedQueuePage } from "./session-queue-saved.js";
import { inspectQueueStore } from "./session-queue-store-schema.js";

type QueueHistoryEntry = Pick<
  QueuedInputSnapshot,
  | "sessionId"
  | "inputId"
  | "revision"
  | "delivery"
  | "taskOutcome"
  | "physicalState"
  | "adoption"
  | "preview"
>;

interface QueueHistoryPage {
  readonly entries: readonly QueueHistoryEntry[];
  readonly nextAfter?: number;
}

const readers = new Map<string, { readonly file: SessionQueueFile; database?: DatabaseSync }>();

/** Find explicitly attributable queue records without creating a Session or acquiring input control. */
export async function readOfflineQueueHistory(
  workspaceRoot: string,
  options: { readonly sessionId?: string; readonly after?: number } = {},
  dataDirectory?: string,
): Promise<QueueHistoryPage> {
  const after = options.after ?? 0;
  const sessionId =
    options.sessionId === undefined
      ? null
      : queuedInputSnapshotSchema.shape.sessionId.parse(options.sessionId);
  if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid saved queue cursor");
  const root = captureWriteRoot(workspaceRoot);
  if (root.entity === undefined)
    throw new Error("The real workspace identity could not be confirmed");

  const file = new SessionQueueFile(dataDirectory, "read-only");
  const pathKey = filesystemPathKey(file.path);
  if (readers.has(pathKey)) throw new Error("A saved queue reader still owns this database");
  const reader: { readonly file: SessionQueueFile; database?: DatabaseSync } = { file };
  readers.set(pathKey, reader);
  let failure: { readonly cause: unknown } | undefined;
  let openingDatabase = false;
  try {
    await file.open();
    const database = new DatabaseSync(file.path, {
      open: false,
      readOnly: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
    });
    reader.database = database;
    openingDatabase = true;
    database.open();
    openingDatabase = false;
    await file.verify();
    database.exec(
      "PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN",
    );
    if (!database.isTransaction) throw new Error("Saved queue snapshot was not opened");
    inspectQueueStore(database);
    const page = readSavedQueuePage(database, root, after, { sessionId });
    await file.verify();
    const checkedRoot = captureWriteRoot(root.path);
    if (
      checkedRoot.path !== root.path ||
      checkedRoot.physical !== root.physical ||
      checkedRoot.key !== root.key ||
      checkedRoot.entity !== root.entity
    )
      throw new Error("The original workspace changed during the saved queue read");
    database.exec("COMMIT");
    if (database.isTransaction) throw new Error("Saved queue snapshot did not close");
    const entries = page.entries.map(
      ({
        sessionId,
        inputId,
        revision,
        delivery,
        taskOutcome,
        physicalState,
        adoption,
        preview,
      }) => ({
        sessionId,
        inputId,
        revision,
        delivery,
        taskOutcome,
        physicalState,
        adoption,
        preview,
      }),
    );
    return { ...page, entries };
  } catch (cause) {
    failure = { cause };
    throw new Error(
      "The saved queue could not be read with its original workspace and storage identity.",
      { cause },
    );
  } finally {
    const database = reader.database;
    try {
      if (openingDatabase) throw new Error("Saved queue SQLite opening was not confirmed");
      if (database?.isOpen) database.close();
      if (database?.isOpen) throw new Error("Saved queue SQLite closure was not confirmed");
      delete reader.database;
      try {
        await file.close();
      } finally {
        if (file.physicallyClosed) readers.delete(pathKey);
      }
    } catch (cause) {
      if (cause !== failure?.cause || !file.physicallyClosed)
        throw new Error("The saved queue reader could not confirm its original resource closure.", {
          cause: failure === undefined ? cause : new AggregateError([failure.cause, cause]),
        });
    }
  }
}
