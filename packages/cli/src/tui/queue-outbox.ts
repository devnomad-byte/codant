import { createHash } from "node:crypto";
import { checkOutboxOriginal as checkOriginal } from "@codant/api/sqlite-outbox";
import type {
  SqliteOutbox,
  SqliteOutboxDraft,
  SqliteOutboxRecovery,
} from "@codant/api/sqlite-outbox";
import type { TuiDaemonClient } from "./connection.js";
import type { QueueDraftSummary } from "./queue-submissions.js";
import type { InputQueueObserver } from "./input-queue-observer.js";
import type { Composer } from "./composer.js";
import type { ImageDraft } from "./image-draft.js";
import type { WorkspaceIdentity } from "./queue-original-files.js";

export interface QueueOutbox extends Pick<
  SqliteOutbox,
  "list" | "read" | "confirm" | "confirmExact" | "discardRefused" | "close"
> {
  create: (envelope: Parameters<SqliteOutbox["create"]>[0]) => Pick<
    SqliteOutboxDraft,
    "ready" | "attempted" | "confirmed" | "notSent" | "refused"
  > & {
    refusedExact?(error: unknown, fingerprint: string): Promise<void>;
  };
}

export interface QueueRebindPreview {
  readonly operationId: string;
  readonly fingerprint: string;
  readonly root: string;
  readonly targets: readonly (string | null)[];
  readonly repairIdentity?: WorkspaceIdentity;
  readonly observer: InputQueueObserver;
  readonly pair: InputQueueObserver["pair"];
  readonly sessionId: string;
  readonly instanceId: string | undefined;
  readonly composer: Composer;
  readonly images: ImageDraft["images"];
  readonly imageGeneration: number;
}

/** Copy never takes ownership of a live sender or of its unfinished local writes. */
export function copyOwnerBusy(owner: QueueDraftSummary | undefined): boolean {
  return (
    owner !== undefined &&
    (!owner.localSaved ||
      owner.locallyUnsent === true ||
      owner.pendingUploadClose === true ||
      owner.refusalWriteUnconfirmed === true ||
      ["saving", "saved", "sending", "accepted"].includes(owner.phase))
  );
}

/** Include complete images without allocating a second serialized copy of the body. */
export function savedFingerprint(saved: SqliteOutboxRecovery): string {
  const { images, ...body } = saved.envelope.body;
  const hash = createHash("sha256");
  hash.update(JSON.stringify({ ...saved, envelope: { ...saved.envelope, body } }));
  for (const image of images ?? []) {
    hash.update(
      JSON.stringify({ mime: image.mime, detail: image.detail, length: image.dataB64.length }),
    );
    hash.update(image.dataB64);
  }
  return hash.digest("hex");
}

/** A new daemon instance grants no authority; only a current read and the exact attempted body do. */
export async function checkOutboxOriginal(
  outbox: QueueOutbox,
  client: TuiDaemonClient,
  sessionId: string,
  operationId: string,
  current: () => boolean,
  beforeConfirm?: () => void,
  expectedFingerprint?: string,
) {
  const pair = client.inputQueue;
  if (!current() || !pair?.client.supported) throw new Error("原队列现场尚未就绪，保稿未改变。");
  return checkOriginal(
    outbox,
    pair.client,
    sessionId,
    operationId,
    () => current() && client.inputQueue === pair,
    {
      ...(beforeConfirm === undefined ? {} : { beforeConfirm }),
      ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
    },
  );
}
