import { resolve } from "node:path";
import { BUILTIN_PROVIDERS, codantHome } from "./config.js";
import { ConfigError } from "./types.js";

export function authFilePath(): string {
  return resolve(process.env.CODANT_AUTH_FILE ?? codantHome() + "/auth.toml");
}

const ENV_ALIASES: Readonly<Record<string, readonly string[]>> = {
  moonshot: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
};

export function credentialEnvNames(provider: string, apiKeyEnv?: string): readonly string[] {
  if (apiKeyEnv !== undefined) {
    if (apiKeyEnv.length > 256 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv))
      throw new ConfigError("provider 的 api_key_env 无效；请检查变量名");
    return Object.freeze([apiKeyEnv]);
  }
  const builtin = BUILTIN_PROVIDERS[provider]?.api_key_env;
  return Object.freeze([
    ...new Set([...(ENV_ALIASES[provider] ?? []), ...(builtin === undefined ? [] : [builtin])]),
  ]);
}

export function credentialEnvValue(names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}
