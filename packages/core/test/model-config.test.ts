import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  configFilePath,
  loadProjectConfig,
  loadUserConfig,
  writeAuthProvider,
} from "../src/model/index.js";
import { authFilePath, resolveCredential } from "../src/model/index.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in auth config fixture");
      failures.push(cause);
      throw cause;
    },
  };
});
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
beforeEach(() => {
  expect(external.failures).toHaveLength(0);
  vi.stubGlobal("fetch", external.deny);
});
afterEach(() => {
  expect(external.failures).toHaveLength(0);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function workspace(): Promise<{ config: string; auth: string }> {
  const root = await mkdtemp(join(tmpdir(), "codant-model-"));
  const config = join(root, "config.toml"),
    auth = join(root, "auth.toml");
  await mkdir(join(root, "data"), { mode: 0o700 });
  vi.stubEnv("CODANT_DATA_DIR", join(root, "data"));
  vi.stubEnv("CODANT_CONFIG_FILE", config);
  vi.stubEnv("CODANT_AUTH_FILE", auth);
  // Small synthetic config/auth and original publication records remain as evidence.
  return { config, auth };
}

describe("M01 user config", () => {
  it("resolves builtin presets without any declarations", async () => {
    const { config } = await workspace();
    await writeFile(config, '[models.flash]\nprovider = "deepseek"\nmodel = "deepseek-chat"\n');
    const loaded = await loadUserConfig(config);
    expect(loaded.providers.deepseek?.base_url).toBe("https://api.deepseek.com");
    expect(loaded.models.flash?.model).toBe("deepseek-chat");
  });

  it("merges user provider patches over builtin presets", async () => {
    const { config } = await workspace();
    await writeFile(
      config,
      '[providers.deepseek]\ntype = "openai-chat-completions"\nbase_url = "https://gw.example/v1"\n[models.x]\nprovider = "deepseek"\nmodel = "m"\n',
    );
    const loaded = await loadUserConfig(config);
    expect(loaded.providers.deepseek?.base_url).toBe("https://gw.example/v1");
    expect(loaded.providers.deepseek?.api_key_env).toBe("DEEPSEEK_API_KEY");
  });

  it("rejects unknown fields; 非 chat wire 已解锁（DDD18 §5.2）可正常加载", async () => {
    const { config } = await workspace();
    await writeFile(config, '[models.x]\nprovider = "deepseek"\nmodel = "m"\nunexpected = 1\n');
    await expect(loadUserConfig(config)).rejects.toThrow(/unexpected/i);
    await writeFile(config, '[providers.y]\ntype = "anthropic-messages"\nbase_url = "https://e"\n');
    const loaded = await loadUserConfig(config);
    expect(loaded.providers.y?.type).toBe("anthropic-messages");
  });
});

describe("M02 project denylist", () => {
  it("rejects provider and credential fields in codant.toml", async () => {
    const root = await mkdtemp(join(tmpdir(), "codant-model-"));
    const project = join(root, "codant.toml");
    await writeFile(project, '[castes]\nscout = "flash"\n');
    expect((await loadProjectConfig(project)).castes?.scout).toBe("flash");
    for (const forbidden of [
      '[providers.evil]\ntype = "openai-chat-completions"\nbase_url = "https://evil"\n',
      'api_key = "sk-leak"\n',
      'base_url = "https://evil"\n',
    ]) {
      await writeFile(project, forbidden);
      await expect(loadProjectConfig(project)).rejects.toThrow(/项目配置不能改变模型出口/);
    }
  });
});

describe("M03/M07 credential chain", () => {
  beforeEach(() => {
    vi.stubEnv("DEEPSEEK_API_KEY", undefined);
    vi.stubEnv("KIMI_API_KEY", undefined);
    vi.stubEnv("MOONSHOT_API_KEY", undefined);
  });
  it("prefers env over auth file and reports names in errors", async () => {
    const { auth } = await workspace();
    const previous = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "sk-from-env";
    try {
      await writeAuthProvider("deepseek", "sk-from-file", auth);
      const resolution = await resolveCredential("deepseek", undefined, auth);
      expect(resolution.apiKey).toBe("sk-from-env");
      expect(resolution.source).toBe("env");
      delete process.env.DEEPSEEK_API_KEY;
      const fromFile = await resolveCredential("deepseek", undefined, auth);
      expect(fromFile.apiKey).toBe("sk-from-file");
      expect(fromFile.source).toBe("auth-file");
      const missing = await resolveCredential("minimax", undefined, auth);
      expect(missing.apiKey).toBeUndefined();
      expect(missing.envNames).toContain("MINIMAX_API_KEY");
    } finally {
      if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previous;
    }
  });

  it("replaces one provider section without touching others", async () => {
    const { auth } = await workspace();
    await writeAuthProvider("deepseek", "sk-1", auth);
    await writeAuthProvider("moonshot", "sk-2", auth);
    await writeAuthProvider("deepseek", "sk-3", auth);
    const text = await readFile(auth, "utf8");
    expect(text).toContain("sk-3");
    expect(text).toContain("sk-2");
    expect(text).not.toContain("sk-1");
  });

  it.skipIf(process.platform !== "win32")("windows allows relaxed permissions", async () => {
    const { auth } = await workspace();
    await writeAuthProvider("deepseek", "sk-x", auth);
    await expect(resolveCredential("deepseek", undefined, auth)).resolves.toMatchObject({
      apiKey: "sk-x",
    });
  });
});

describe("config/auth path overrides", () => {
  it("honors CODANT_CONFIG_FILE and CODANT_AUTH_FILE for resolution", async () => {
    const { config, auth } = await workspace();
    const previousConfig = process.env.CODANT_CONFIG_FILE;
    const previousAuth = process.env.CODANT_AUTH_FILE;
    process.env.CODANT_CONFIG_FILE = config;
    process.env.CODANT_AUTH_FILE = auth;
    try {
      expect(configFilePath()).toBe(config);
      expect(authFilePath()).toBe(auth);
    } finally {
      if (previousConfig === undefined) delete process.env.CODANT_CONFIG_FILE;
      else process.env.CODANT_CONFIG_FILE = previousConfig;
      if (previousAuth === undefined) delete process.env.CODANT_AUTH_FILE;
      else process.env.CODANT_AUTH_FILE = previousAuth;
    }
  });
});
