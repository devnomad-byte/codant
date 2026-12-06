import type { RefObject } from "react";
import type { SessionState, TuiDaemonClient } from "./connection.js";
import type {
  DaemonHook,
  PendingHistoryRequest,
  RenderedTurn,
  SubmissionFeedback,
  TuiDaemonEvent,
  WorkspaceBinding,
} from "./daemon-types.js";
import type { RecoveryState } from "./daemon-recovery.js";
import type { QueueOutbox } from "./queue-outbox.js";
import type { TuiQueueSubmissions } from "./queue-submissions.js";

export interface DaemonSenderState {
  durableInputs: TuiQueueSubmissions;
  hasVolatileInputs: () => boolean;
  closeInputs: () => Promise<void>;
  submit: DaemonHook["submit"];
  requestInFlightRef: RefObject<boolean>;
  resetSender: () => void;
  drainQueue: () => void;
  resumeQueue: () => void;
  hasHeld: (client: TuiDaemonClient, sessionId: string) => boolean;
  getQueueHold: (client: TuiDaemonClient, sessionId: string) => object | undefined;
  ensureQueueHold: (client: TuiDaemonClient, sessionId: string, reason: string) => object;
  releaseQueueHold: (client: TuiDaemonClient, sessionId: string, hold: object) => boolean;
  pauseQueue: (
    client: TuiDaemonClient,
    sessionId: string,
    reason: string | Omit<HeldQueue, "request">,
    request?: PendingHistoryRequest,
  ) => void;
  notifyHeld: (client: TuiDaemonClient, sessionId: string) => void;
}

export type SendInput = (
  text: string,
  images?: Parameters<DaemonHook["submit"]>[1],
  onAccepted?: () => void,
  intent?: "message" | "parallel",
  submissionId?: string,
  feedback?: (value: SubmissionFeedback) => void,
  files?: Parameters<DaemonHook["submit"]>[5],
  operation?: Parameters<DaemonHook["submit"]>[6],
) => Promise<void>;
export interface SenderOptions {
  readonly workspaceBindingRef?: RefObject<WorkspaceBinding | undefined>;
  readonly outbox?: QueueOutbox;
  permissionMode: string;
  clientRef: RefObject<TuiDaemonClient | undefined>;
  sessionIdRef: RefObject<string | undefined>;
  sessionChangeRef: RefObject<symbol | undefined>;
  recoveryRef: RefObject<RecoveryState | undefined>;
  busyRef: RefObject<boolean>;
  activeTurnRef: RefObject<string | undefined>;
  finishedTurnsRef: RefObject<Set<string>>;
  compactingRef: RefObject<boolean>;
  renderedTurnRef: RefObject<RenderedTurn | undefined>;
  onEventRef: RefObject<(event: TuiDaemonEvent) => void>;
  setBusy: (phase: string | undefined) => void;
  flushDelta: () => void;
  updateState: (partial: Partial<SessionState>) => void;
}
export interface QueuedInput {
  client: TuiDaemonClient;
  sessionId: string;
  text: string;
  images: Parameters<DaemonHook["submit"]>[1];
  files: Parameters<DaemonHook["submit"]>[5];
  operation: Parameters<DaemonHook["submit"]>[6];
  paused: boolean;
  intent: "message" | "parallel";
  submissionId: string | undefined;
  feedback?: (value: SubmissionFeedback) => void;
}
export interface HeldQueue {
  readonly reason: string;
  readonly asciiReason?: string;
  readonly daemonPending?: true;
  readonly request?: PendingHistoryRequest;
}

type LocalPacket = Pick<QueuedInput, "text" | "images" | "files" | "operation" | "intent">;
const packetBytes = (packet: LocalPacket): number =>
  Buffer.byteLength(
    JSON.stringify({
      text: packet.text,
      images: packet.images,
      files: packet.files,
      operation: packet.operation,
      intent: packet.intent,
    }),
    "utf8",
  );

/** Bounded original input owners survive lost callbacks; recovery never resends them. */
export class VolatileInputWarnings {
  readonly #owners = new Map<PendingHistoryRequest, { packet: LocalPacket; bytes: number }>();
  get hasPending(): boolean {
    return this.#owners.size > 0;
  }
  canRetain(queued: readonly LocalPacket[], packet: LocalPacket): boolean {
    return (
      this.#owners.size + queued.length < 32 &&
      [...this.#owners.values()].reduce((sum, owner) => sum + owner.bytes, 0) +
        queued.reduce((sum, item) => sum + packetBytes(item), 0) +
        packetBytes(packet) <=
        64 * 1024 * 1024
    );
  }
  hold(request: PendingHistoryRequest, packet: LocalPacket): () => void {
    if (!this.canRetain([], packet))
      throw new Error("本地待发及未确认原稿已达32条或64MiB，未发送，当前草稿保留。");
    this.#owners.set(request, { packet, bytes: packetBytes(packet) });
    return () => {
      this.#owners.delete(request);
    };
  }
  settle(request: PendingHistoryRequest): void {
    if (request.receipt !== undefined) this.#owners.delete(request);
  }
}
