import type {
  SessionCatalogResponse,
  SessionTaskAcceptedNotification,
  SessionSendV6Response,
  TaskGetResponse,
  sessionContextResponseSchema,
  sessionCompactResponseSchema,
  sessionStartResponseSchema,
  sessionResumeResponseSchema,
} from "@codant/api/protocol";
import type { SessionHistoryBrowseResponse } from "@codant/api/history-attachment-protocol";
import type { InputImage } from "@codant/api/image-input-protocol";
import type {
  QueuedInputSnapshot,
  QueuedInputBody,
  SavedQueueInput,
  sessionActivityResponseSchema,
  SessionQueueCommand,
  sessionQueueMutationResponseSchema,
} from "@codant/api/session-queue-protocol";
import type { SessionFileReference } from "@codant/api/daily-input-protocol";
import type { SqliteOutboxRecovery, SqliteOutboxSummary } from "@codant/api/sqlite-outbox";
import type { SessionFileSuggestionsResponse } from "@codant/api/file-suggestion-protocol";
import type { SessionPlanResponse } from "@codant/api/session-plan-protocol";
import type { SessionUsageResponse } from "@codant/api/session-usage-protocol";
import type { SessionWorkspaceDiffResponse } from "@codant/api/workspace-diff-protocol";
import type {
  WorkspaceDiffDecoder,
  WorkspaceDiffDecodedRecord,
} from "@codant/api/workspace-diff-decoder";

/** Host-local display ownership; never a daemon epoch, permission or task generation. */
export interface PanelOrigin {
  readonly viewId: string;
  readonly sceneRevision: number;
  readonly sessionId: string | null;
}
export type PanelMode = "plan" | "confirm" | "auto" | "full";
export type PanelTab = "chat" | "history" | "plan" | "context" | "usage" | "diff" | "swarm";
export type PanelFeature =
  | "send"
  | "inputQueue"
  | "images"
  | "files"
  | "init"
  | "history"
  | "sessionAttach"
  | "sessionResume"
  | "plan"
  | "context"
  | "compact"
  | "refresh"
  | "usage"
  | "diff"
  | "swarm"
  | "cancel";

/** Values are adopted only after the original API schema/client has accepted them. */
export interface PanelRead<T> {
  readonly phase: "idle" | "loading" | "available" | "retained" | "error" | "unsupported";
  readonly value: T | null;
  readonly error: string | null;
  readonly more: boolean;
}
export interface PanelMessage {
  readonly key: string;
  readonly role: "user" | "assistant" | "tool" | "system";
  readonly text: string;
  readonly at: number | null;
  readonly origin: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly seq: number;
    readonly instanceId?: string;
  } | null;
  readonly streaming: boolean;
  readonly input?: PanelInputIdentity;
}
export interface PanelInputIdentity {
  readonly instanceId: string;
  readonly sessionId: string;
  readonly submissionId?: string;
  readonly taskId?: string;
  readonly turnId?: string;
  readonly generation?: number;
  readonly recordId?: string;
  readonly imageCount?: number;
  readonly fileCount?: number;
  readonly state: "local" | "loading" | "ready" | "unavailable";
  readonly local?: boolean;
  readonly recovered?: boolean;
}
export interface PanelImage {
  readonly id: string;
  readonly label: string;
  readonly mime: InputImage["mime"];
  readonly preview: string | null;
}
export interface PanelDraft {
  readonly submissionId: string;
  readonly revision: number;
  readonly text: string;
  readonly images: readonly PanelImage[];
  readonly files: readonly SessionFileReference[];
  readonly error: string | null;
  /** Set by the extension host from a recovered input, never by a webview command. */
  readonly permissionCeiling?: PanelMode;
  /** Recovered references remain unconfirmed until selected from the current original session. */
  readonly unconfirmedFileIndexes?: readonly number[];
  readonly fileBinding?: {
    readonly sceneRevision: number;
    readonly generation: number;
    readonly sessionId: string;
  };
  readonly recoveredFrom?: { readonly operationId: string; readonly mayHaveRun: boolean };
  /** The original editor draft is locked until its local outbox save settles. */
  readonly saving?: boolean;
  readonly editing?: {
    readonly inputId: string;
    readonly revision: number;
    readonly queueVersion: number;
    readonly phase: "editing" | "saving" | "unknown" | "closing" | "close_unknown";
    readonly operationId: string | null;
  };
}
export interface PanelSubmission {
  readonly submissionId: string;
  readonly text: string;
  readonly phase:
    "queued" | "sending" | "pending" | "accepted" | "completed" | "not_sent" | "unknown";
  readonly receipt: SessionTaskAcceptedNotification | null;
  /** Original acquired send DTO is independent of unconfirmed cleanup. */
  readonly acquired?: SessionSendV6Response;
  /** Found by the original submissionId + sessionId task/inspect source; not a fabricated receipt. */
  readonly query?: {
    readonly sessionId: string;
    readonly submissionId: string;
    readonly taskId: string;
    readonly rootTaskId: string;
    readonly status: TaskGetResponse["task"]["status"];
    readonly throughSeq: number;
    readonly fingerprint: string;
  };
  readonly error: string | null;
}
export interface PanelQueuedSubmission {
  readonly inputId: string;
  readonly operationId: string;
  readonly submissionId: string;
  /** Private local data root bound to the original selected bridge, not a workspace grant. */
  readonly dataDirectory: string;
  readonly mode: SessionQueueCommand["mode"];
  readonly phase:
    "saving" | "upload_wait" | "sending" | "stored" | "not_sent" | "unknown" | "transferred";
  readonly text: string;
  readonly imageCount: number;
  readonly fileCount: number;
  readonly receipt: typeof sessionQueueMutationResponseSchema._output | null;
  readonly error: string | null;
}
/** Complete original preview. Missing execution identity is visibly unknown. */
export interface PanelApproval {
  readonly approvalId: string;
  readonly tool: string;
  readonly path: string;
  readonly preview: string;
  readonly identity: {
    readonly taskId: string;
    readonly actionId: string;
    readonly agentId: string;
    readonly generation: number;
  } | null;
  readonly phase: "pending" | "responding" | "unavailable";
  readonly error: string | null;
}
export interface PanelCatalog {
  readonly source: "sessions" | "archives";
  readonly entries: SessionCatalogResponse["data"];
  readonly previous: boolean;
}
export interface PanelHistory {
  readonly id: string;
  readonly source: "sessions" | "archives";
  readonly capturedAt: number;
  readonly fragments: SessionHistoryBrowseResponse["fragments"];
  readonly progress: SessionHistoryBrowseResponse["progress"];
  readonly done: boolean;
  readonly readerClosed: boolean;
  /** Saved metadata is distinct from current asset availability or model delivery. */
  readonly media: "pending" | "saved-fields" | "not-provided";
  readonly imagePreview?: {
    readonly readerId: number;
    readonly phase: "checking" | "available" | "unsupported" | "failed";
    readonly images: readonly PanelHistoryImagePosition[];
  };
}
export interface PanelHistoryImagePosition {
  readonly lineOffset: number;
  readonly partIndex: number;
}
export type PanelHistoryImageReply = PanelOrigin & {
  readonly version: 1;
  readonly kind: "history-image";
  readonly readerId: number;
  readonly requestId: string;
} & (
    | { readonly phase: "failed" }
    | {
        readonly phase: "available";
        readonly dataUrl: string;
        readonly mime: string;
        readonly bytes: number;
        readonly sha256: string;
      }
  );
type FoundPlan = Extract<SessionPlanResponse, { status: "found" }>;
export type PanelPlan =
  | Exclude<SessionPlanResponse, { status: "found" }>
  | (Omit<FoundPlan, "confirmed"> & {
      readonly confirmed?: Omit<NonNullable<FoundPlan["confirmed"]>, "nextCursor"> | undefined;
    });
export interface PanelContext {
  readonly measurement: typeof sessionContextResponseSchema._output | null;
  readonly compact: {
    readonly phase: "idle" | "running" | "completed" | "failed";
    readonly result: typeof sessionCompactResponseSchema._output | null;
    readonly error: string | null;
  };
}
export type PanelUsage =
  | Exclude<SessionUsageResponse, { status: "available" }>
  | Omit<Extract<SessionUsageResponse, { status: "available" }>, "nextCursor">;
type DiffPage = Extract<SessionWorkspaceDiffResponse, { kind: "page" }>;
export interface PanelDiff {
  readonly queryId: DiffPage["queryId"];
  readonly version: DiffPage["version"];
  readonly capturedAt: DiffPage["capturedAt"];
  readonly summary: DiffPage["summary"];
  readonly scope: NonNullable<WorkspaceDiffDecoder["scope"]> | null;
  readonly hints: NonNullable<WorkspaceDiffDecoder["conversionHints"]> | null;
  readonly records: readonly WorkspaceDiffDecodedRecord[];
  readonly finished: boolean;
}
export interface PanelAnt {
  readonly id: string;
  readonly caste: string;
  readonly status: string;
  readonly detail: string | null;
  readonly depth: number;
  readonly agentPath: string;
  readonly spawnedAt: number;
  readonly lastActiveAt: number;
}
/** Original swarm snapshot has no ant generation; matching task/get may provide a lease. */
export interface PanelSwarm {
  readonly seq: number;
  readonly ants: readonly PanelAnt[];
  readonly tasks: readonly {
    readonly id: string;
    readonly title: string;
    readonly status: TaskGetResponse["task"]["status"];
    readonly claimedBy: string | null;
    readonly lease: NonNullable<TaskGetResponse["lease"]> | null;
  }[];
  readonly pheromones: readonly {
    readonly taskId: string;
    readonly type: "alarm" | "intent" | "doubt" | "trail" | "success";
    readonly effective: number;
    readonly count: number;
  }[];
  readonly message: {
    readonly antId: string | null;
    readonly text: string;
    readonly phase: "idle" | "sending" | "accepted" | "failed" | "unknown";
    readonly error: string | null;
  };
}
export interface PanelSuggestions {
  readonly query: string;
  readonly draftRevision: number;
  readonly page: Omit<SessionFileSuggestionsResponse, "nextCursor">;
}
export interface PanelInputQueue {
  readonly items: readonly QueuedInputSnapshot[];
  readonly queueVersion: number;
  readonly activity: typeof sessionActivityResponseSchema._output | null;
  readonly controlled: boolean;
}
export interface PanelSavedQueue {
  readonly items: readonly Omit<SavedQueueInput, "contentSha256" | "contentBytes">[];
  readonly previous: boolean;
  readonly body?: {
    readonly inputId: string;
    readonly revision: number;
    readonly text: string;
    readonly images: number;
    readonly files: readonly string[];
  };
}
export type PanelQueueSelection = {
  readonly inputId: string;
  readonly revision: number;
  readonly queueVersion: number;
};
export type PanelQueueDelivery = Pick<
  Extract<SessionQueueCommand, { mode: "steer" | "interrupt-send" }>,
  "mode" | "target"
>;
export interface PanelQueueAction {
  readonly operationId: string;
  readonly inputId: string;
  readonly action: "pause" | "resume" | "requeue" | "withdraw" | "move";
  readonly phase: "sending" | "recorded" | "not_sent" | "unknown";
  readonly error: string | null;
}
/** One snapshot is the sole page input; cursors, native handles and credentials remain in host. */
export interface PanelSnapshot extends PanelOrigin {
  readonly version: 1;
  readonly kind: "snapshot";
  readonly historyOnly?: true;
  readonly connection: {
    readonly status: "disconnected" | "connecting" | "connected" | "reconnecting" | "blocked";
    readonly text: string;
    readonly error: string | null;
  };
  readonly workspace: { readonly label: string; readonly available: boolean };
  readonly session: {
    readonly busy: boolean;
    readonly phase: string | null;
    readonly mode: PanelMode | null;
  };
  /** Actual strict start/resume DTO; ready is original attach confirmation, never inferred from this value. */
  readonly sessionResult?: {
    readonly method: "session/start" | "session/resume";
    readonly result:
      typeof sessionStartResponseSchema._output | typeof sessionResumeResponseSchema._output;
    readonly ready: boolean;
    readonly attachable?: boolean;
    readonly currentSource?: boolean;
  };
  readonly features: readonly PanelFeature[];
  readonly draft: PanelDraft;
  readonly submissions: readonly PanelSubmission[];
  readonly queuedSubmissions: readonly PanelQueuedSubmission[];
  readonly messages: readonly PanelMessage[];
  readonly approvals: readonly PanelApproval[];
  readonly catalog: PanelRead<PanelCatalog>;
  readonly history: PanelRead<PanelHistory>;
  readonly plan: PanelRead<PanelPlan>;
  readonly context: PanelRead<PanelContext>;
  readonly usage: PanelRead<PanelUsage>;
  readonly diff: PanelRead<PanelDiff>;
  readonly swarm: PanelRead<PanelSwarm>;
  readonly suggestions: PanelRead<PanelSuggestions>;
  readonly inputQueue: PanelRead<PanelInputQueue>;
  readonly savedQueue?: PanelRead<PanelSavedQueue> | undefined;
  readonly queueDetail: PanelRead<{
    readonly input: QueuedInputSnapshot;
    readonly body: QueuedInputBody;
  }>;
  readonly queueActions: readonly PanelQueueAction[];
  readonly queueMove?: PanelQueueSelection | null;
  readonly localOriginals: PanelRead<readonly SqliteOutboxSummary[]>;
  readonly localOriginal: PanelRead<SqliteOutboxRecovery>;
  readonly localOriginalCopy: {
    readonly operationId: string;
    readonly submissionId: string;
    readonly revision: number;
    readonly requestId: string;
    readonly phase: "pending" | "completed" | "failed";
  } | null;
  /** In-memory host-owned drafts; never evidence of a persisted or still-live session. */
  readonly localDraftSessions?: readonly {
    readonly token: string;
    readonly sessionId: string;
    readonly workspace: string;
    readonly imageCount: number;
    readonly fileCount: number;
    readonly attachable: boolean;
    readonly editing: boolean;
    readonly copyable: boolean;
  }[];
  readonly localDraftPreview?: { readonly token: string; readonly draft: PanelDraft } | null;
  readonly notice: string | null;
}
export type ApprovalDecision = "approved" | "approved_for_session" | "denied" | "abort";
export type PanelActionCommand =
  | { readonly command: "localDraft.show" | "localDraft.attach"; readonly token: string }
  | {
      readonly command: "localDraft.copy";
      readonly token: string;
      readonly submissionId: string;
      readonly revision: number;
      readonly requestId: string;
    }
  | { readonly command: "localDraft.hide" }
  | { readonly command: "originals.list" | "originals.close" }
  | { readonly command: "originals.show" | "originals.check"; readonly operationId: string }
  | {
      readonly command: "originals.copy";
      readonly operationId: string;
      readonly submissionId: string;
      readonly revision: number;
      readonly requestId: string;
    }
  | {
      readonly command: "queue.compose";
      readonly inputId: string;
      readonly inputRevision: number;
      readonly queueVersion: number;
      readonly edit: boolean;
      readonly submissionId: string;
      readonly revision: number;
    }
  | {
      readonly command:
        | "queue.editSave"
        | "queue.editCancel"
        | "queue.editRefresh"
        | "queue.editStatus"
        | "queue.editRelease";
      readonly submissionId: string;
      readonly revision: number;
    }
  | ({
      readonly command: "draft.deliver";
      readonly submissionId: string;
      readonly revision: number;
    } & PanelQueueDelivery)
  | { readonly command: "queue.read" | "queue.more" | "queue.detailClose" | "queue.moveCancel" }
  | {
      readonly command:
        "queue.saved" | "queue.savedNext" | "queue.savedPrevious" | "queue.savedClose";
    }
  | { readonly command: "queue.savedBody"; readonly inputId: string; readonly revision: number }
  | ({
      readonly command: "queue.detail" | "queue.moveMark" | "queue.moveBefore";
    } & PanelQueueSelection)
  | ({
      readonly command: "queue.manage";
      readonly action: PanelQueueAction["action"];
      readonly beforeInputId: string | null;
    } & PanelQueueSelection)
  | { readonly command: "queue.status"; readonly operationId: string }
  | { readonly command: "bridge.select" | "bridge.connect" | "session.new" }
  | { readonly command: "session.attach"; readonly id: string }
  | { readonly command: "catalog.open"; readonly source: "sessions" | "archives" }
  | { readonly command: "catalog.more" | "catalog.previous" }
  | {
      readonly command: "session.resume" | "history.open";
      readonly id: string;
      readonly source: "sessions" | "archives";
    }
  | { readonly command: "history.more" | "history.close" | "plan.read" | "plan.more" }
  | ({
      readonly command: "history.image";
      readonly readerId: number;
      readonly requestId: string;
    } & PanelHistoryImagePosition)
  | {
      readonly command: "history.imageCancel";
      readonly readerId: number;
      readonly requestId: string;
    }
  | { readonly command: "context.read" | "context.compact" | "context.refresh" }
  | { readonly command: "usage.read" | "usage.more" | "diff.more" | "diff.refresh" | "diff.close" }
  | { readonly command: "diff.open"; readonly path: string | null }
  | { readonly command: "diff.openFile"; readonly record: number }
  | { readonly command: "mode.set"; readonly mode: PanelMode }
  | {
      readonly command: "approval.respond";
      readonly approvalId: string;
      readonly decision: ApprovalDecision;
    }
  | { readonly command: "swarm.read" }
  | { readonly command: "swarm.message"; readonly antId: string; readonly text: string }
  | {
      readonly command: "submission.status" | "submission.cancel" | "submission.copy";
      readonly submissionId: string;
    }
  | {
      readonly command: "draft.replace";
      readonly submissionId: string;
      readonly revision: number;
      readonly text: string;
    }
  | {
      readonly command: "draft.submit";
      readonly submissionId: string;
      readonly revision: number;
      readonly operation: "message" | "init";
    }
  | {
      readonly command: "image.choose" | "file.choose" | "file.more" | "file.dismiss";
      readonly submissionId: string;
      readonly revision: number;
    }
  | {
      readonly command: "image.paste";
      readonly submissionId: string;
      readonly revision: number;
      readonly image: InputImage;
    }
  | {
      readonly command: "image.remove";
      readonly submissionId: string;
      readonly revision: number;
      readonly imageId: string;
    }
  | {
      readonly command: "file.query";
      readonly submissionId: string;
      readonly revision: number;
      readonly query: string;
    }
  | {
      readonly command: "file.select";
      readonly submissionId: string;
      readonly revision: number;
      readonly path: string;
    }
  | {
      readonly command: "file.remove";
      readonly submissionId: string;
      readonly revision: number;
      readonly index: number;
    };
export type PanelCommand =
  | { readonly version: 1; readonly command: "ready" }
  | (PanelOrigin & { readonly version: 1 } & PanelActionCommand);
