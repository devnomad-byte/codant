import type { McpUserConfig } from "./user-config.js";
import { MCP_SECRET_KEY } from "./user-config.js";
import { createMcpProjection } from "./redaction.js";
import type { McpProjection } from "./redaction.js";

export interface McpCredentialSnapshot {
  readonly env: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly bearerToken?: string;
  readonly projection: McpProjection;
}
/** Management captures only existing values; missing references still fail actual startup. */
export function captureMcpInspectionProjection(
  config: McpUserConfig,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): McpProjection {
  const references = new Set([
    ...(config.env_vars ?? []),
    ...Object.values(config.env_http_headers ?? {}),
    ...(config.bearer_token_env_var === undefined ? [] : [config.bearer_token_env_var]),
  ]);
  return createMcpProjection(
    Object.entries(environment)
      .filter(
        ([name, value]) =>
          value !== undefined && (MCP_SECRET_KEY.test(name) || references.has(name)),
      )
      .map(([, value]) => value!),
  );
}
export function missingMcpCredentialReference(
  config: McpUserConfig,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const names = [
    ...(config.env_vars ?? []),
    ...Object.values(config.env_http_headers ?? {}),
    ...(config.bearer_token_env_var === undefined ? [] : [config.bearer_token_env_var]),
  ];
  return names.some((name) => !environment[name]?.trim());
}

/** Resolve once before construction; baseline keeps names and original nonsecret literals. */
export function createMcpCredentialSnapshot(
  config: McpUserConfig,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): McpCredentialSnapshot {
  const captured = { ...environment };
  if (missingMcpCredentialReference(config, captured))
    throw new Error("MCP credential environment reference is missing");
  const env: Record<string, string> = { ...config.env },
    headers: Record<string, string> = { ...config.http_headers };
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(captured))
    if (value && MCP_SECRET_KEY.test(key)) secrets.push(value);
  for (const name of config.env_vars ?? []) {
    const value = captured[name]!;
    if (value.includes("\0")) throw new Error("MCP environment reference contains NUL");
    env[name] = value;
    secrets.push(value);
  }
  for (const [name, reference] of Object.entries(config.env_http_headers ?? {})) {
    const value = captured[reference]!;
    if (/[^\x09\x20-\x7e]/.test(value) || Buffer.byteLength(value) > 16 * 1024)
      throw new Error("MCP header reference is invalid");
    headers[name] = value;
    secrets.push(value);
  }
  const bearerToken =
    config.bearer_token_env_var === undefined ? undefined : captured[config.bearer_token_env_var]!;
  if (bearerToken !== undefined) secrets.push(bearerToken);
  let envBytes = 0;
  for (const [key, value] of Object.entries(env))
    envBytes += Buffer.byteLength(key) + Buffer.byteLength(value) + 2;
  if (envBytes > 256 * 1024) throw new Error("MCP environment snapshot exceeds 256 KiB");
  return Object.freeze({
    env: Object.freeze(env),
    headers: Object.freeze(headers),
    ...(bearerToken === undefined ? {} : { bearerToken }),
    projection: createMcpProjection(secrets),
  });
}
