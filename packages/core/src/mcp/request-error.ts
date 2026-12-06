/** Typed wire evidence; failed and unknown remain the original action contract. */
export interface McpRequestEvidence {
  readonly requestId?: number;
  readonly rpcCode?: number;
  readonly rpcData?: unknown;
  readonly rpcError?: Readonly<Record<string, unknown>>;
  readonly httpStatus?: number;
  readonly timedOut?: boolean;
  readonly rawResult?: Readonly<Record<string, unknown>>;
}
export class McpRequestError extends Error implements McpRequestEvidence {
  readonly requestId?: number;
  readonly rpcCode?: number;
  readonly rpcData?: unknown;
  readonly rpcError?: Readonly<Record<string, unknown>>;
  readonly httpStatus?: number;
  readonly timedOut?: boolean;
  readonly rawResult?: Readonly<Record<string, unknown>>;
  constructor(
    message: string,
    readonly outcome: "failed" | "unknown",
    cause?: unknown,
    evidence: McpRequestEvidence = {},
  ) {
    super(message, { cause });
    this.name = "McpRequestError";
    if (evidence.requestId !== undefined) this.requestId = evidence.requestId;
    if (evidence.rpcCode !== undefined) this.rpcCode = evidence.rpcCode;
    if (evidence.rpcError !== undefined) this.rpcError = evidence.rpcError;
    if (Object.hasOwn(evidence, "rpcData")) this.rpcData = evidence.rpcData;
    if (evidence.httpStatus !== undefined) this.httpStatus = evidence.httpStatus;
    if (evidence.timedOut !== undefined) this.timedOut = evidence.timedOut;
    if (evidence.rawResult !== undefined) this.rawResult = evidence.rawResult;
  }
}
/** Only a transport's actual HTTP response can supply fallback status evidence. */
export class McpHttpResponseError extends Error {
  constructor(
    readonly status: number,
    readonly rpcCode?: number,
    readonly rpcData?: unknown,
  ) {
    super("MCP HTTP response " + status);
    this.name = "McpHttpResponseError";
  }
}
