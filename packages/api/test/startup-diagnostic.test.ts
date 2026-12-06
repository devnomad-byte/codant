import type * as Net from "node:net";
import { dirname, join, parse } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  ConfigError,
  McpConfigDiagnosticError,
  UserConfigParseError,
  UserConfigReadError,
} from "@codant/core/model";
import {
  STARTUP_CHANNEL_ENV,
  STARTUP_FRAME_LIMIT,
  classifyStartupError,
  decodeStartupDiagnostic,
  describeStartupDiagnostic,
  encodeStartupDiagnostic,
} from "../src/startup-diagnostic.js";
import type { StartupDiagnostic } from "../src/startup-diagnostic.js";

const external = vi.hoisted(() => ({
  failures: [] as Error[],
  deny(): never {
    const error = new Error("Unexpected external IO in startup diagnostic fixture");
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

beforeEach(() => {
  expect(external.failures).toEqual([]);
  vi.stubGlobal("fetch", external.deny);
});
afterEach(() => {
  expect(external.failures).toEqual([]);
  vi.unstubAllGlobals();
});

it("仅分类直接且受控的配置错误，不读取或输出原异常", () => {
  const secret = "private-path-server-value";
  const mcp = new McpConfigDiagnosticError(
    secret,
    "MCP command and URL must be mutually exclusive",
  );
  const cases: Array<[unknown, StartupDiagnostic]> = [
    [mcp, { version: 1, kind: "mcp_config", hintKey: mcp.hintKey }],
    [new UserConfigReadError(secret), { version: 1, kind: "user_config_read" }],
    [new UserConfigParseError(secret), { version: 1, kind: "user_config_invalid" }],
  ];
  expect(STARTUP_CHANNEL_ENV).toBe("CODANT_INTERNAL_STARTUP_CHANNEL_V1");
  for (const [error, expected] of cases) {
    const diagnostic = classifyStartupError(error);
    expect(diagnostic).toEqual(expected);
    if (diagnostic === undefined) throw new Error("Expected controlled diagnostic");
    const bytes = encodeStartupDiagnostic(diagnostic);
    expect(bytes.byteLength).toBeLessThanOrEqual(STARTUP_FRAME_LIMIT);
    expect(new TextDecoder().decode(bytes).endsWith("\n")).toBe(true);
    expect(new TextDecoder().decode(bytes)).not.toContain(secret);
    expect(describeStartupDiagnostic(diagnostic)).not.toContain(secret);
    expect(decodeStartupDiagnostic(bytes)).toEqual(expected);
  }
  expect(classifyStartupError(new ConfigError(secret))).toBeUndefined();
  expect(classifyStartupError(new Error(secret, { cause: mcp }))).toBeUndefined();
  expect(classifyStartupError(new AggregateError([mcp], secret))).toBeUndefined();
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  expect(classifyStartupError(proxy)).toBeUndefined();
});

it("拒绝不规范、重复字段、多帧、越界和无效 UTF-8", () => {
  const encoder = new TextEncoder();
  const canonical = '{"version":1,"kind":"user_config_read"}\n';
  const invalid = [
    '{"kind":"user_config_read","version":1}\n',
    '{"version":1,"kind":"user_config_read","kind":"user_config_read"}\n',
    '{"version":1,"kind":"user_config_read","extra":"secret"}\n',
    '{"version":1,"kind":"mcp_config","hintKey":"toString"}\n',
    canonical.trimEnd(),
    ` ${canonical}`,
    `${canonical}\n`,
    `${canonical}${canonical}`,
    `\ufeff${canonical}`,
  ];
  for (const frame of invalid)
    expect(decodeStartupDiagnostic(encoder.encode(frame))).toBeUndefined();
  expect(decodeStartupDiagnostic(new Uint8Array([0xc3, 0x28]))).toBeUndefined();
  expect(decodeStartupDiagnostic(new Uint8Array(STARTUP_FRAME_LIMIT + 1))).toBeUndefined();
  expect(() =>
    encodeStartupDiagnostic({ version: 1, kind: "mcp_config", hintKey: "toString" } as never),
  ).toThrow("Invalid startup diagnostic");
});

it("仅读取一次配置键，变化的 getter 不能把非白名单内容写入帧", () => {
  let calls = 0;
  const changing = {
    version: 1,
    kind: "mcp_config",
    get hintKey() {
      calls++;
      return calls === 1 ? "MCP command and URL must be mutually exclusive" : "private-value";
    },
  };
  const frame = encodeStartupDiagnostic(changing as StartupDiagnostic);
  expect(calls).toBe(1);
  expect(new TextDecoder().decode(frame)).not.toContain("private-value");
  expect(decodeStartupDiagnostic(frame)).toEqual({
    version: 1,
    kind: "mcp_config",
    hintKey: "MCP command and URL must be mutually exclusive",
  });
});

it("还原原数据根的受检祖先，但不把目录写进诊断帧", () => {
  const root = join(parse(process.cwd()).root, "fixture", "data");
  const locations = [join(root, "permissions"), root, dirname(root), dirname(dirname(root))];
  for (const [depth, expected] of locations.entries()) {
    const diagnostic = { version: 1, kind: "command_rule_ancestor", depth } as const;
    const frame = encodeStartupDiagnostic(diagnostic);
    expect(decodeStartupDiagnostic(frame)).toEqual(diagnostic);
    expect(new TextDecoder().decode(frame)).not.toContain("fixture");
    expect(describeStartupDiagnostic(diagnostic, root)).toContain(expected);
    expect(describeStartupDiagnostic(diagnostic)).not.toContain(expected);
  }
  expect(
    describeStartupDiagnostic({ version: 1, kind: "command_rule_ancestor", depth: 4 }, root),
  ).toContain("codant serve");
  for (const depth of [-1, 1.5, 129, Number.NaN])
    expect(() =>
      encodeStartupDiagnostic({ version: 1, kind: "command_rule_ancestor", depth }),
    ).toThrow();
});

it("运行目录失败只传固定类型，并安全展示原数据根", () => {
  const root = join(parse(process.cwd()).root, "fixture\u001b\u202e", "data");
  const diagnostic = { version: 1, kind: "runtime_directory" } as const;
  const frame = encodeStartupDiagnostic(diagnostic);
  expect(decodeStartupDiagnostic(frame)).toEqual(diagnostic);
  expect(new TextDecoder().decode(frame)).not.toContain("fixture");
  const notice = describeStartupDiagnostic(diagnostic, root);
  expect(notice).toContain("保留已有数据");
  expect(notice).toContain("JSON 转义");
  expect(notice).not.toContain("\u001b");
  expect(notice).not.toContain("\u202e");
  const generic = describeStartupDiagnostic(diagnostic, "relative");
  expect(generic).not.toContain("relative");
  expect(generic).toContain("codant serve");
});

it("对不可安全显示的目录转义，超长时不展示可误复制的截断路径", () => {
  const root = join(parse(process.cwd()).root, "fixture\u001b\u202e", "data");
  const notice = describeStartupDiagnostic(
    { version: 1, kind: "command_rule_ancestor", depth: 1 },
    root,
  );
  expect(notice).not.toMatch(/[\u001b\u202e]/u);
  const encoded = notice.split("JSON 转义 ")[1]?.split("；请检查")[0];
  expect(encoded).toBeDefined();
  expect(JSON.parse(encoded ?? "null")).toBe(root);
  const longRoot = join(parse(process.cwd()).root, "x".repeat(2100));
  const longNotice = describeStartupDiagnostic(
    { version: 1, kind: "command_rule_ancestor", depth: 1 },
    longRoot,
  );
  expect(longNotice).toContain("codant serve");
  expect(longNotice).not.toContain("x".repeat(200));
});

it("projects startup diagnostics to ASCII with reversible bounded paths", () => {
  const root = join(parse(process.cwd()).root, "测试 😀\u001b\u202e", "data");
  const runtime = { version: 1, kind: "runtime_directory" } as const;
  const notice = describeStartupDiagnostic(runtime, root, true);
  expect(notice).toMatch(/^[\x20-\x7e]+$/u);
  expect(JSON.parse(notice.split("JSON-escaped ")[1] ?? "null")).toBe(root);

  const ruleNotice = describeStartupDiagnostic(
    { version: 1, kind: "command_rule_ancestor", depth: 1 },
    root,
    true,
  );
  expect(JSON.parse((ruleNotice.split("JSON-escaped ")[1] ?? "").split(" Check")[0])).toBe(root);
  const longRoot = join(parse(process.cwd()).root, "测".repeat(400));
  expect(describeStartupDiagnostic(runtime, longRoot, true)).toContain("codant serve");
  expect(describeStartupDiagnostic(runtime, longRoot, true)).not.toContain("\\u6d4b");

  const hintKey = "MCP command and URL must be mutually exclusive";
  expect(
    describeStartupDiagnostic({ version: 1, kind: "mcp_config", hintKey }, root, true),
  ).toContain(hintKey);
});
