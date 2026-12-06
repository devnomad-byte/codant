/** DDD23 D：[mcp_servers] 配置解析 + mcp/status 契约（api 侧）（纯文件/纯函数）。 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

import {
  ConfigError,
  loadUserConfig,
  parseUserConfig,
  userConfigSchema,
} from "../src/model/index.js";

const external = vi.hoisted(() => {
  const failures: Error[] = [];
  return {
    failures,
    deny: (): never => {
      const cause = new Error("Unexpected external IO in MCP config fixture");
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
let root = "";

beforeEach(async () => {
  expect(external.failures).toEqual([]);
  root = await mkdtemp(join(tmpdir(), "codant-mcpcfg-"));
  vi.stubEnv("CODANT_DATA_DIR", join(root, "data"));
  vi.stubEnv("CODANT_CONFIG", join(root, "config.toml"));
  vi.stubEnv("CODANT_AUTH_FILE", join(root, "auth.toml"));
  vi.stubEnv("SENTRY_TOKEN", undefined);
  vi.stubGlobal("fetch", external.deny);
});

afterEach(() => {
  expect(external.failures).toEqual([]);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function configWith(body: string): Promise<string> {
  const directory = await mkdtemp(join(root, "config-"));
  const path = join(directory, "config.toml");
  await writeFile(path, body, { flag: "wx" });
  return path;
}

function configFailure(body: string): ConfigError {
  try {
    parseUserConfig(body, "fixture.toml");
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("Expected invalid configuration");
}

describe("W-M8 [mcp_servers] 解析", () => {
  it("stdio 形状（command/args/env/超时）", async () => {
    const loaded = await loadUserConfig(
      await configWith(
        '[mcp_servers.fs]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]\nenv = { X = "1" }\nstartup_timeout_sec = 15\ntool_timeout_sec = 120\n',
      ),
    );
    expect(loaded.mcpServers?.fs).toMatchObject({
      command: "npx",
      startup_timeout_sec: 15,
      tool_timeout_sec: 120,
    });
    expect(loaded.mcpServers?.fs?.args).toHaveLength(3);
  });

  it("HTTP 形状（url/bearer 名/headers）；command 与 url 同给=拒绝；都没有=拒绝", async () => {
    const loaded = await loadUserConfig(
      await configWith(
        '[mcp_servers.sentry]\nurl = "https://mcp.sentry.dev/mcp"\nbearer_token_env_var = "SENTRY_TOKEN"\nhttp_headers = { X-Org = "org" }\n',
      ),
    );
    expect(loaded.mcpServers?.sentry).toMatchObject({
      url: "https://mcp.sentry.dev/mcp",
      bearer_token_env_var: "SENTRY_TOKEN",
    });
    for (const body of [
      '[mcp_servers.bad]\ncommand = "x"\nurl = "https://y"\n',
      "[mcp_servers.bad]\nargs = []\n",
    ]) {
      const path = await configWith(body);
      const cause: unknown = await loadUserConfig(path).catch((error: unknown) => error);
      expect(cause).toBeInstanceOf(ConfigError);
      if (!(cause instanceof ConfigError)) throw cause;
      expect(cause.message).toBe(
        `config.toml 校验失败（${path}）: mcp_servers.bad（custom）；command 和 url 必须二选一；stdio 使用 command，HTTP 使用 url`,
      );
      expect(cause.cause).toBeUndefined();
      expect(cause.message).not.toContain("https://y");
      expect(cause.message).not.toContain("mutually exclusive");
    }
  });

  it("HTTP 与 stdio 字段不混用，并提供各自的修复提示", () => {
    const http = configFailure(
      '[mcp_servers.bad]\nurl = "https://example.test/mcp"\nargs = ["private-argument"]\n',
    );
    expect(http.message).toContain("HTTP 配置不能包含 args、env、env_vars 或 cwd");
    expect(http.message).not.toContain("https://example.test/mcp");
    expect(http.message).not.toContain("private-argument");

    const stdio = configFailure(
      '[mcp_servers.bad]\ncommand = "node"\nhttp_headers = { X-Trace = "private-header" }\n',
    );
    expect(stdio.message).toContain("stdio 配置不能包含 http_headers、env_http_headers");
    expect(stdio.message).not.toContain("private-header");
  });

  it("危险 URL 与凭据值不会出现在诊断中", () => {
    const cases = [
      {
        body: '[mcp_servers.bad]\nurl = "https://user-secret:password-secret@example.test/mcp?api_key=url-secret"\n',
        hint: "请使用有效的 HTTP 或 HTTPS 地址",
        secrets: ["user-secret", "password-secret", "url-secret", "example.test"],
      },
      {
        body: '[mcp_servers.bad]\ncommand = "node"\nenv = { SECRET_TOKEN = "env-secret" }\n',
        hint: "敏感环境变量请通过 env_vars 引用",
        secrets: ["env-secret"],
      },
      {
        body: '[mcp_servers.bad]\nurl = "https://example.test/mcp"\nhttp_headers = { X-Api-Key = "header-secret" }\n',
        hint: "敏感请求头请通过 env_http_headers 引用环境变量",
        secrets: ["header-secret", "example.test"],
      },
      {
        body: '[mcp_servers.bad]\ncommand = "node"\nargs = ["--api-key=argument-secret"]\n',
        hint: "请移除命令参数中的凭据标志",
        secrets: ["argument-secret", "--api-key"],
      },
    ];
    for (const { body, hint, secrets } of cases) {
      const cause = configFailure(body);
      expect(cause.message).toContain(hint);
      for (const secret of secrets) expect(cause.message).not.toContain(secret);
      expect(cause.cause).toBeUndefined();
    }
  });

  it("仅已知顶层 MCP custom 原因匹配提示，其他错误保持原样", () => {
    const known = "MCP command and URL must be mutually exclusive";
    const parsed = userConfigSchema.safeParse({ mcp_servers: { bad: {} } });
    if (parsed.success) throw new Error("Expected schema failure for the synthetic issue fixture");
    const cases: Array<{ issue: z.core.$ZodIssue; field: string }> = [
      {
        issue: { code: "custom", path: ["mcp_servers", "bad"], message: "unknown-secret-value" },
        field: "mcp_servers.bad（custom）",
      },
      {
        issue: { code: "custom", path: ["mcp_servers", "bad", "args"], message: known },
        field: "mcp_servers.bad.args（custom）",
      },
      {
        issue: { code: "custom", path: ["other", "bad"], message: known },
        field: "other.bad（custom）",
      },
      {
        issue: {
          code: "invalid_type",
          path: ["mcp_servers", "bad"],
          message: known,
          expected: "string",
        },
        field: "mcp_servers.bad（invalid_type）",
      },
    ];
    const spy = vi.spyOn(userConfigSchema, "safeParse");
    try {
      for (const { issue, field } of cases) {
        parsed.error.issues.splice(0, parsed.error.issues.length, issue);
        spy.mockReturnValueOnce(parsed);
        expect(configFailure("").message).toBe(`config.toml 校验失败（fixture.toml）: ${field}`);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("无表=undefined（零连接零注入）", async () => {
    const loaded = await loadUserConfig(
      await configWith('[models.g]\nprovider = "deepseek"\nmodel = "m"\n'),
    );
    expect(loaded.mcpServers).toBeUndefined();
  });
});
