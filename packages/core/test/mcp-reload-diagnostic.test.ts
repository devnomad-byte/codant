import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import type * as FilePromises from "node:fs/promises";
import type * as Net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as WorkerThreads from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { McpManager } from "../src/mcp/manager.js";
import { McpManagementError } from "../src/mcp/manager-management.js";
import { MCP_CONFIG_HINTS, MCP_RELOAD_CONFIG_NOTICE } from "../src/mcp/config-diagnostic.js";
import type * as ManagerState from "../src/mcp/manager-state.js";

const fixture = vi.hoisted(() => ({
  path: "",
  mode: "real" as "real" | "close_failure",
  normalizeFails: false,
  opened: [] as { closed: boolean; closes: number }[],
  unexpected: [] as Error[],
  deny(): never {
    const error = new Error("Unexpected external IO in MCP reload fixture");
    fixture.unexpected.push(error);
    throw error;
  },
}));

vi.mock("node:child_process", () => ({
  spawn: fixture.deny,
  spawnSync: fixture.deny,
  exec: fixture.deny,
  execSync: fixture.deny,
  execFile: fixture.deny,
  execFileSync: fixture.deny,
  fork: fixture.deny,
}));
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof Net>()),
  createConnection: fixture.deny,
  connect: fixture.deny,
  createServer: fixture.deny,
}));
vi.mock("node:worker_threads", async (importOriginal) => ({
  ...(await importOriginal<typeof WorkerThreads>()),
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- Guard against starting a Worker.
  Worker: class {
    constructor() {
      fixture.deny();
    }
  },
}));
vi.mock("../src/mcp/manager-state.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ManagerState>();
  return {
    ...actual,
    normalizeMcpConfig(value: unknown) {
      if (fixture.normalizeFails) throw new Error("untrusted normalize failure");
      return actual.normalizeMcpConfig(value);
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FilePromises>();
  return {
    ...actual,
    async open(path: string, flags: string) {
      if (path !== fixture.path || flags !== "r") return fixture.deny();
      const owner = { closed: false, closes: 0 };
      fixture.opened.push(owner);
      if (fixture.mode === "close_failure") {
        let done = false;
        return {
          async read(buffer: Buffer) {
            if (done) return { bytesRead: 0, buffer };
            done = true;
            const bytes = Buffer.from('[mcp_servers.bad]\ncommand = "x"\nurl = "https://x"\n');
            bytes.copy(buffer);
            return { bytesRead: bytes.length, buffer };
          },
          async close() {
            owner.closes++;
            if (owner.closes === 1) throw new Error("untrusted close failure");
            owner.closed = true;
          },
        };
      }
      const file = await actual.open(path, flags);
      const close = file.close.bind(file);
      file.close = async () => {
        owner.closes++;
        await close();
        owner.closed = true;
      };
      return file;
    },
  };
});

let manager: McpManager;
let baseline: ReturnType<McpManager["listManagementServers"]>;

beforeEach(async () => {
  fixture.mode = "real";
  fixture.normalizeFails = false;
  fixture.opened.length = 0;
  fixture.unexpected.length = 0;
  vi.stubGlobal("fetch", fixture.deny);
  const directory = await mkdtemp(join(tmpdir(), "codant-mcp-reload-"));
  fixture.path = join(directory, "config.toml");
  manager = new McpManager(fixture.deny, fixture.path);
  await manager.connect({ original: { command: "fixture-disabled", enabled: false } });
  baseline = manager.listManagementServers();
  expect(baseline).toHaveLength(1);
  expect(baseline[0]?.status).toBe("disabled");
});

afterEach(async () => {
  manager.close();
  await manager.drain();
  expect(fixture.opened.every((owner) => owner.closed)).toBe(true);
  expect(fixture.unexpected).toEqual([]);
  vi.unstubAllGlobals();
});

it("真实文件读取和关闭后，受控解析失败保留 disabled 基线且不回显配置值", async () => {
  const text =
    '[mcp_servers.bad]\ncommand = "private-command"\nurl = "https://user:secret@example.test"\n';
  await writeFile(fixture.path, text, { flag: "wx" });
  const error: unknown = await manager.reloadConfiguration().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(McpManagementError);
  if (!(error instanceof McpManagementError)) throw error;
  expect(error.kind).toBe("reload_unconfirmed");
  expect(error.message).toBe(
    `${MCP_RELOAD_CONFIG_NOTICE}；${MCP_CONFIG_HINTS["MCP command and URL must be mutually exclusive"]}`,
  );
  expect(error.message).not.toContain("private-command");
  expect(error.message).not.toContain("secret");
  expect(error.message).not.toContain(fixture.path);
  expect(manager.listManagementServers()).toEqual(baseline);
  expect(manager.managementState.reload).toBe("idle");
  expect(fixture.opened).toEqual([{ closed: true, closes: 1 }]);
  expect(await readFile(fixture.path, "utf8")).toBe(text);
});

it("普通 ConfigError 只给固定通用提示；normalize 异常仍为未确认", async () => {
  await writeFile(fixture.path, "[invalid", { flag: "wx" });
  const invalid: unknown = await manager.reloadConfiguration().catch((cause: unknown) => cause);
  expect(invalid).toBeInstanceOf(McpManagementError);
  if (!(invalid instanceof McpManagementError)) throw invalid;
  expect(invalid.kind).toBe("reload_unconfirmed");
  expect(invalid.message).toBe(MCP_RELOAD_CONFIG_NOTICE);
  expect(manager.listManagementServers()).toEqual(baseline);

  // The second input remains in this new fixture and is never executed as a server.
  const second = join(await mkdtemp(join(tmpdir(), "codant-mcp-reload-normalize-")), "config.toml");
  await writeFile(second, '[mcp_servers.original]\ncommand = "fixture"\nenabled = false\n', {
    flag: "wx",
  });
  const next = new McpManager(fixture.deny, second);
  await next.connect({ original: { command: "fixture-disabled", enabled: false } });
  const nextBaseline = next.listManagementServers();
  fixture.path = second;
  fixture.normalizeFails = true;
  try {
    const failure: unknown = await next.reloadConfiguration().catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(McpManagementError);
    if (!(failure instanceof McpManagementError)) throw failure;
    expect(failure.kind).toBe("reload_unconfirmed");
    expect(failure.message).not.toContain("untrusted normalize failure");
    expect(next.listManagementServers()).toEqual(nextBaseline);
  } finally {
    next.close();
    await next.drain();
  }
});

it("原读取关闭失败时不冒充已确认的配置诊断", async () => {
  fixture.mode = "close_failure";
  const error: unknown = await manager.reloadConfiguration().catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(McpManagementError);
  if (!(error instanceof McpManagementError)) throw error;
  expect(error.kind).toBe("reload_unconfirmed");
  expect(error.message).not.toContain(MCP_RELOAD_CONFIG_NOTICE);
  expect(manager.managementState.reload).toBe("close_failed");
  expect(manager.listManagementServers()).toEqual(baseline);
  expect(fixture.opened).toEqual([{ closed: false, closes: 1 }]);
});
