import { isAbsolute } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import { SqliteOutboxError } from "./sqlite-outbox-contract.js";
import type { SqliteOutboxCommand } from "./sqlite-outbox-contract.js";
import { SqliteOutboxStore } from "./sqlite-outbox-store.js";

if (
  parentPort === null ||
  typeof workerData !== "object" ||
  workerData === null ||
  typeof workerData.root !== "string" ||
  !isAbsolute(workerData.root)
)
  throw new Error("Invalid outbox worker identity");

const port = parentPort;
const store = new SqliteOutboxStore(workerData.root);
const kinds = new Set([
  "save",
  "attempt",
  "confirm",
  "confirm-exact",
  "not-sent",
  "discard-refused",
  "refuse",
  "refuse-exact",
  "list",
  "read",
  "close",
]);
let opening: Promise<void> | undefined;
let busy = false;

port.on("message", (raw: unknown) => {
  if (
    busy ||
    typeof raw !== "object" ||
    raw === null ||
    !("id" in raw) ||
    !Number.isSafeInteger(raw.id) ||
    !("command" in raw) ||
    typeof raw.command !== "object" ||
    raw.command === null ||
    !("kind" in raw.command) ||
    typeof raw.command.kind !== "string" ||
    !kinds.has(raw.command.kind)
  )
    throw new Error("Invalid outbox worker request");
  const { id } = raw;
  const command = raw.command as SqliteOutboxCommand;
  busy = true;
  void (async () => {
    try {
      if (command.kind === "close") {
        // The original connection stays owned even if opening failed.
        if (opening !== undefined) await opening.catch(() => undefined);
        store.close();
        port.postMessage({ id, ok: true });
        port.close();
        return;
      }
      opening ??= store.open();
      await opening;
      const value = await store.execute(command);
      port.postMessage({ id, ok: true, value });
    } catch (error) {
      const kind = error instanceof SqliteOutboxError ? error.kind : "invalid";
      // Do not send SQLite, path, schema or user-content details across the worker boundary.
      const message =
        error instanceof SqliteOutboxError
          ? error.message
          : "本地保稿操作或回执无法核验；原稿保留。";
      port.postMessage({ id, ok: false, kind, message });
    } finally {
      busy = false;
    }
  })();
});
