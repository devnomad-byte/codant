import { mkdtemp, writeFile } from "node:fs/promises";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  ConfigError,
  loadUserConfig,
  McpConfigDiagnosticError,
  parseUserConfig,
  UserConfigParseError,
  UserConfigReadError,
} from "../src/model/index.js";

const external = vi.hoisted(() => ({
  failures: [] as Error[],
  deny(): never {
    const error = new Error("Unexpected external IO in user config startup fixture");
    external.failures.push(error);
    throw error;
  },
}));
vi.mock("node:child_process", () => ({
  spawn: external.deny,
  spawnSync: external.deny,
  exec: external.deny,
  execSync: external.deny,
  execFile: external.deny,
  execFileSync: external.deny,
  fork: external.deny,
}));
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof Net>()),
  createConnection: external.deny,
  connect: external.deny,
  createServer: external.deny,
}));

let root = "";
beforeEach(async () => {
  expect(external.failures).toEqual([]);
  root = await mkdtemp(join(tmpdir(), "codant-user-config-startup-"));
  vi.stubGlobal("fetch", external.deny);
});
afterEach(() => {
  expect(external.failures).toEqual([]);
  vi.unstubAllGlobals();
});

function parseFailure(text: string, path: string): ConfigError {
  try {
    parseUserConfig(text, path);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("Expected invalid user configuration");
}

it("区分真实文件读取与解析失败，保留原 ConfigError 消息和 MCP 子类", async () => {
  // Reading a directory as a file fails on the supported Windows, macOS and Linux hosts.
  const read: unknown = await loadUserConfig(root).catch((error: unknown) => error);
  expect(read).toBeInstanceOf(UserConfigReadError);
  expect(read).toBeInstanceOf(ConfigError);
  if (!(read instanceof UserConfigReadError)) throw read;
  expect(read.message).toBe(`无法读取用户配置 ${root}；请检查文件权限和路径`);

  const malformedPath = join(root, "malformed.toml");
  const malformedText = "unfinished = [private-config-value";
  await writeFile(malformedPath, malformedText, { flag: "wx" });
  const original = parseFailure(malformedText, malformedPath);
  const parsed: unknown = await loadUserConfig(malformedPath).catch((error: unknown) => error);
  expect(parsed).toBeInstanceOf(UserConfigParseError);
  expect(parsed).toBeInstanceOf(ConfigError);
  if (!(parsed instanceof UserConfigParseError)) throw parsed;
  expect(parsed.message).toBe(original.message);
  expect(parsed.message).not.toContain("private-config-value");

  const mcpPath = join(root, "mcp.toml");
  const mcpText = '[mcp_servers.example]\ncommand = "x"\nurl = "https://example.test"\n';
  await writeFile(mcpPath, mcpText, { flag: "wx" });
  const originalMcp = parseFailure(mcpText, mcpPath);
  const mcp: unknown = await loadUserConfig(mcpPath).catch((error: unknown) => error);
  expect(mcp).toBeInstanceOf(McpConfigDiagnosticError);
  if (!(mcp instanceof McpConfigDiagnosticError)) throw mcp;
  expect(mcp.message).toBe(originalMcp.message);
  expect(mcp.hintKey).toBe("MCP command and URL must be mutually exclusive");
  expect((await loadUserConfig(join(root, "missing.toml"))).models).toEqual({});
});
