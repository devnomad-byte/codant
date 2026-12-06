import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigError, ModelClient, loadAuthFile } from "../src/model/index.js";

const secret = "dummy-sensitive-auth-source";
const malformed = `[fixture]\napi_key = "${secret}" trailing\n`;
async function fixture(
  auth: string,
  noAuth = false,
): Promise<{ configFile: string; authFile: string }> {
  const root = await mkdtemp(join(tmpdir(), "codant-credential-state-"));
  const configFile = join(root, "config.toml");
  const authFile = join(root, "auth.toml");
  await writeFile(
    configFile,
    'default_model = "current"\n[providers.fixture]\ntype = "openai-chat-completions"\n' +
      'base_url = "http://127.0.0.1:11434/v1"\napi_key_env = "CODANT_CREDENTIAL_FIXTURE_KEY"\n' +
      (noAuth ? 'auth = "none"\n' : "") +
      '[models.current]\nprovider = "fixture"\nmodel = "current"\n',
  );
  await writeFile(authFile, auth, { mode: 0o600 });
  return { configFile, authFile };
}
afterEach(() => vi.unstubAllEnvs());

describe("model credential state and safe parsing", () => {
  it("lists no-auth models without parsing an unrelated malformed auth file", async () => {
    const client = new ModelClient(await fixture(malformed, true));
    expect(await client.list()).toMatchObject([{ credential: "none", envNames: [] }]);
  });

  it("preserves env precedence, auth-file and missing states and valid provider sections", async () => {
    vi.stubEnv("CODANT_CREDENTIAL_FIXTURE_KEY", "");
    const paths = await fixture('[fixture]\napi_key = "dummy-file-key"\n[other]\nkeyring = true\n');
    const client = new ModelClient(paths);
    expect(await loadAuthFile(paths.authFile)).toEqual({
      fixture: { api_key: "dummy-file-key" },
      other: { keyring: true },
    });
    expect(await client.list()).toMatchObject([{ credential: "auth-file" }]);
    vi.stubEnv("CODANT_CREDENTIAL_FIXTURE_KEY", "dummy-env-key");
    expect(await client.list()).toMatchObject([{ credential: "env" }]);
    expect((await client.bind()).apiKey).toBe("dummy-env-key");
    vi.stubEnv("CODANT_CREDENTIAL_FIXTURE_KEY", "");
    await writeFile(paths.authFile, "", { mode: 0o600 });
    expect(await client.list()).toMatchObject([{ credential: "missing" }]);
  });

  it.each(["load", "bind", "list"] as const)(
    "%s rejects malformed auth without retaining credential source",
    async (operation) => {
      vi.stubEnv("CODANT_CREDENTIAL_FIXTURE_KEY", "");
      const paths = await fixture(malformed);
      const client = new ModelClient(paths);
      const error: unknown = await (
        operation === "load" ? loadAuthFile(paths.authFile) : client[operation]()
      ).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(ConfigError);
      expect(String(error)).toContain("auth.toml");
      expect(String(error)).not.toContain(secret);
      expect((error as Error).stack).not.toContain(secret);
      expect((error as Error).cause).toBeUndefined();
    },
  );
});
