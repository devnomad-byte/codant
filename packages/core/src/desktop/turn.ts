import type { DesktopAction } from "./action-schema.js";
import type { DesktopGrantStatus } from "./grant-schema.js";
import type { DesktopTurnSubject } from "./grant.js";
import type { DesktopToolReceipt } from "./tool-receipt.js";

/** Original accepted MAIN submission; no field is decoded from a tool/RPC argument. */
export type DesktopTurnContext = Omit<DesktopTurnSubject, "connection"> & {
  assertCurrent(): void;
};
export interface DesktopToolInvocation {
  readonly callId: string;
  readonly turnId: string;
}
/** Borrowed by Worker; the session's host retains the original grant and physical owner. */
export interface DesktopTurnTools {
  status(): DesktopGrantStatus;
  execute(
    action: DesktopAction,
    invocation: DesktopToolInvocation,
    signal?: AbortSignal,
  ): Promise<DesktopToolReceipt>;
  /** Ends this binding; a still-authorized idle session grant may survive for its next MAIN turn. */
  finish(): Promise<void>;
  stop(): void;
  drain(): Promise<void>;
  assertSettled(): void;
}
export type DesktopTurnFactory = (context: DesktopTurnContext) => DesktopTurnTools | undefined;
