export type KeyringOperation = "save" | "load" | "delete";
export type KeyringFailureState =
  "unavailable" | "locked" | "denied" | "invalid" | "unknown" | "busy";

const MESSAGES: Readonly<Record<KeyringFailureState, string>> = {
  unavailable: "系统凭证后端不可用；原凭证未自动转换存储方式。",
  locked: "系统凭证库已锁定；请显式解锁后重新操作。",
  denied: "系统凭证操作被拒绝；原引用未自动移除。",
  invalid: "系统凭证数据或请求无效；未猜测损坏内容。",
  unknown: "系统凭证操作结果尚未确认；不要自动重放。",
  busy: "该凭证仍有未收束操作；等待原操作结束。",
};

/** Safe public state deliberately never carries a native/child error or secret. */
export class KeyringOperationError extends Error {
  constructor(
    readonly state: KeyringFailureState,
    readonly operation: KeyringOperation,
  ) {
    super(MESSAGES[state]);
    this.name = "KeyringOperationError";
  }
}

export const MAX_KEYRING_SECRET_BYTES = 16 * 1024;
export const MAX_KEYRING_PROVIDER_BYTES = 512;

export function assertKeyringProvider(provider: string, operation: KeyringOperation): void {
  if (
    typeof provider !== "string" ||
    provider.length === 0 ||
    provider.includes("\0") ||
    Buffer.byteLength(provider, "utf8") > MAX_KEYRING_PROVIDER_BYTES ||
    Buffer.from(provider, "utf8").toString("utf8") !== provider
  )
    throw new KeyringOperationError("invalid", operation);
}

export function encodeKeyringSecret(secret: string): string {
  if (
    typeof secret !== "string" ||
    secret.length === 0 ||
    Buffer.byteLength(secret, "utf8") > MAX_KEYRING_SECRET_BYTES ||
    Buffer.from(secret, "utf8").toString("utf8") !== secret
  )
    throw new KeyringOperationError("invalid", "save");
  return Buffer.from(secret, "utf8").toString("base64");
}

/** Existing Codant entries contain canonical Base64 UTF8, not encrypted transport. */
export function decodeKeyringSecret(encoded: string, operation: KeyringOperation = "load"): string {
  if (
    typeof encoded !== "string" ||
    encoded.length === 0 ||
    encoded.length > Math.ceil(MAX_KEYRING_SECRET_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)
  )
    throw new KeyringOperationError("invalid", operation);
  const bytes = Buffer.from(encoded, "base64");
  if (
    bytes.length === 0 ||
    bytes.length > MAX_KEYRING_SECRET_BYTES ||
    bytes.toString("base64") !== encoded
  )
    throw new KeyringOperationError("invalid", operation);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new KeyringOperationError("invalid", operation);
  }
}
