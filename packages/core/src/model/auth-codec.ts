import { parse, stringify } from "smol-toml";
import { ConfigError } from "./types.js";
import { assertKeyringProvider, encodeKeyringSecret } from "./keyring-common.js";

export interface AuthSection {
  readonly api_key?: string;
  readonly keyring?: boolean;
}
export interface AuthFile {
  readonly [provider: string]: AuthSection | undefined;
}
export type AuthRecord = Record<string, unknown>;

function record(value: unknown): value is AuthRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function invalid(): ConfigError {
  return new ConfigError("auth.toml 凭证字段无效或有歧义；请检查 api_key 与 keyring 设置");
}

/** Unknown valid TOML data stays in the original record; only reserved credential fields are validated. */
export function credentialSection(raw: AuthRecord, provider: string): AuthSection | undefined {
  assertKeyringProvider(provider, "load");
  const value = Object.hasOwn(raw, provider) ? raw[provider] : undefined;
  if (!record(value)) return undefined;
  const apiKey = value.api_key;
  const keyring = value.keyring;
  if (apiKey !== undefined) {
    if (typeof apiKey !== "string" || apiKey.length === 0) throw invalid();
    try {
      encodeKeyringSecret(apiKey);
    } catch {
      throw invalid();
    }
  }
  if (keyring !== undefined && typeof keyring !== "boolean") throw invalid();
  if (apiKey !== undefined && keyring === true) throw invalid();
  return apiKey !== undefined
    ? { api_key: apiKey }
    : keyring === true
      ? { keyring: true }
      : undefined;
}

export function parseAuthRecord(bytes: Buffer): AuthRecord {
  let raw: unknown;
  try {
    raw = parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new ConfigError("auth.toml 语法或 UTF8 编码无效；请检查原文件");
  }
  if (!record(raw)) throw invalid();
  for (const [provider, value] of Object.entries(raw)) {
    if (record(value) && (Object.hasOwn(value, "api_key") || Object.hasOwn(value, "keyring")))
      credentialSection(raw, provider);
  }
  return raw;
}

export function projectAuthFile(raw: AuthRecord): AuthFile {
  const projected: Record<string, AuthSection> = Object.create(null) as Record<string, AuthSection>;
  for (const [provider, value] of Object.entries(raw)) {
    if (!record(value) || (!Object.hasOwn(value, "api_key") && !Object.hasOwn(value, "keyring")))
      continue;
    const section = credentialSection(raw, provider);
    if (section !== undefined) projected[provider] = section;
  }
  return projected;
}

export function mutateAuthRecord(
  raw: AuthRecord,
  provider: string,
  section: AuthSection | undefined,
): AuthRecord {
  assertKeyringProvider(provider, "save");
  const old = Object.hasOwn(raw, provider) ? raw[provider] : undefined;
  if (old !== undefined && !record(old)) throw invalid();
  const next: AuthRecord = { ...(old ?? {}) };
  delete next.api_key;
  delete next.keyring;
  if (section?.api_key !== undefined) next.api_key = section.api_key;
  if (section?.keyring === true) next.keyring = true;
  const output: AuthRecord = { ...raw };
  if (Object.keys(next).length === 0) Reflect.deleteProperty(output, provider);
  else
    Object.defineProperty(output, provider, {
      value: next,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  const selected = credentialSection(output, provider);
  const previous = credentialSection(raw, provider);
  if (
    previous !== undefined &&
    selected !== undefined &&
    previous.api_key === selected.api_key &&
    previous.keyring === selected.keyring
  )
    return raw;
  return output;
}

export function encodeAuthRecord(raw: AuthRecord): Buffer {
  try {
    const bytes = Buffer.from(stringify(raw), "utf8");
    if (bytes.byteLength > 1_048_576) throw invalid();
    parseAuthRecord(bytes);
    return bytes;
  } catch {
    throw new ConfigError("auth.toml 凭证更新无法编码；原文件未改写");
  }
}
