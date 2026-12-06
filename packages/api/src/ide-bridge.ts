/** Authenticated IDE WebSockets relay to the existing daemon, with original-resource closure. */
import { IdeBridgeOwner } from "./ide-bridge-owner.js";

export interface IdeBridgeOptions {
  readonly port?: number;
  readonly dataDirectory?: string;
  readonly signal?: AbortSignal;
}

export type IdeBridgeCloseResult =
  | { readonly state: "closed"; readonly error?: Error }
  | {
      readonly state: "unknown";
      readonly error?: Error;
      readonly confirmClose: () => Promise<IdeBridgeCloseResult>;
    };

export interface IdeBridgeClosing {
  /** Notification of withdrawal of admission; it is not evidence of physical closure. */
  readonly closeRequested: Promise<void>;
  readonly closed: Promise<void>;
  close(): Promise<IdeBridgeCloseResult>;
}

export interface IdeBridge extends IdeBridgeClosing {
  readonly port: number;
  readonly instanceId: string;
  readonly discoveryPath: string;
}

export class IdeBridgeStartupError extends Error {
  constructor(
    readonly closing: IdeBridgeClosing,
    cause: unknown,
  ) {
    super("IDE bridge could not start; its original resources are being closed", { cause });
    this.name = "IdeBridgeStartupError";
  }
}

export async function startIdeBridge(options: IdeBridgeOptions = {}): Promise<IdeBridge> {
  if (
    options.port !== undefined &&
    (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65535)
  ) {
    throw new Error("IDE bridge port must be an integer from 1 to 65535");
  }
  const owner = new IdeBridgeOwner(options.dataDirectory);
  try {
    const endpoint = await owner.start(options.port ?? 0, options.signal);
    return {
      ...endpoint,
      closeRequested: owner.closeRequested,
      closed: owner.closed,
      close: () => owner.close(),
    };
  } catch (error) {
    owner.fail(error);
    throw new IdeBridgeStartupError(owner, error);
  }
}
