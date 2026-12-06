/** Host execution identity, distinct from an emitter's presentation-only turnId. */
export interface SessionActivityIdentity {
  readonly sessionId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly generation: number;
}

export interface SessionActivity {
  readonly sessionId: string;
  readonly kind: "message" | "compact" | "mailbox";
  readonly origin: "session" | "exec";
  readonly phase: "preparing" | "running" | "stopping" | "settling" | "unavailable";
  readonly identity?: SessionActivityIdentity;
}

/** Cancellation acceptance carries the original physical completion, never a replacement turn. */
export interface SessionActivityInterruption {
  readonly identity: SessionActivityIdentity;
  readonly done: Promise<{ agentId: string; generation?: number }>;
}
