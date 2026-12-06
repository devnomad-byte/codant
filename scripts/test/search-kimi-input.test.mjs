// DDD18 S3a NEW: real config/plan/input and pinned pure Zod/TOML in a closed VM.
// Run only after author/root final same-SHA review, with --experimental-vm-modules.
// No test writes, external config, auth, fetch, tools, subprocess, or cleanup scripts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { BlockList, isIP } from "node:net";
import { posix, win32 } from "node:path";
import test from "node:test";
import { domainToASCII, pathToFileURL } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const core = new URL("../../packages/core/src/", import.meta.url);
const require = createRequire(new URL("../package.json", core));
const ts = require("typescript");
assert.equal(ts.version, "5.9.3");
const zodRoot = new URL(
  "./",
  pathToFileURL(require.resolve("zod/package.json")),
).href;
// smol-toml exports its dist entry, but does not export its package manifest.
const tomlRoot = new URL("../", pathToFileURL(require.resolve("smol-toml")))
  .href;
const packageVersion = (root) =>
  JSON.parse(readFileSync(new URL("package.json", root), "utf8")).version;
assert.equal(packageVersion(zodRoot), "4.6.5");
assert.equal(packageVersion(tomlRoot), "1.8.0");
const declared = JSON.parse(
  readFileSync(new URL("../package.json", core), "utf8"),
).dependencies;
assert.equal(declared.zod, "4.6.5");
assert.equal(declared["smol-toml"], "1.8.0");

const sources = new Map();
for (const name of [
  "model/config",
  "model/capacity-config",
  "model/types",
  "model/token-budget",
  "model/budget-projection",
  "model/budget-usage",
  "model/budget-facts",
  "model/model-endpoint",
  "mcp/user-config",
  "mcp/protocol",
  "mcp/http-headers",
  "mcp/request-error",
  "model/hunt-check-config",
  "sandbox/network-policy",
  "sandbox/git-metadata-policy",
  "context/project-doc-config",
  "search/plan",
  "search/kimi-input",
]) {
  const url = new URL(`${name}.ts`, core);
  const result = ts.transpileModule(readFileSync(url, "utf8"), {
    fileName: url.pathname,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
  });
  assert.equal(
    result.diagnostics?.filter(
      (item) => item.category === ts.DiagnosticCategory.Error,
    ).length ?? 0,
    0,
  );
  sources.set(url.href, result.outputText);
}

async function closedModules() {
  const state = { outsideCalls: 0 };
  const outside = () => {
    state.outsideCalls++;
    throw new Error("Outside the S3a pure-data fixture");
  };
  const processFacade = Object.freeze({
    platform: "linux",
    get env() {
      return outside();
    },
  });
  const context = createContext(
    {
      URL,
      Buffer: Object.freeze({
        byteLength: (value, encoding) => Buffer.byteLength(value, encoding),
      }),
      process: processFacade,
      fetch: outside,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  const deniedImports = {
    "node:os": { homedir: outside },
    "node:fs/promises": { readFile: outside },
    "node:path": {
      resolve: posix.resolve,
      isAbsolute: posix.isAbsolute,
      parse: posix.parse,
      join: posix.join,
      sep: posix.sep,
      win32,
    },
    "node:crypto": { createHash, randomUUID: outside },
    "node:net": { BlockList, isIP },
    "node:url": { domainToASCII },
    // This parser does not construct GitMetadataPolicy or exercise host path authority.
    [new URL("platform.ts", core).href]: { filesystemPathKey: outside },
  };
  for (const [identifier, exports] of Object.entries(deniedImports)) {
    modules.set(
      identifier,
      new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, value] of Object.entries(exports))
            this.setExport(name, value);
        },
        { context, identifier },
      ),
    );
  }
  function getModule(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    let code = sources.get(identifier);
    if (code === undefined) {
      assert.ok(
        (identifier.startsWith(zodRoot) || identifier.startsWith(tomlRoot)) &&
          identifier.endsWith(".js"),
        `Unlisted S3a source: ${identifier}`,
      );
      code = readFileSync(new URL(identifier), "utf8");
    }
    const module = new SourceTextModule(code, {
      context,
      identifier,
      importModuleDynamically: outside,
    });
    modules.set(identifier, module);
    return module;
  }
  function link(specifier, referencing) {
    const parent = referencing.identifier;
    if (sources.has(parent)) {
      if (Object.hasOwn(deniedImports, specifier))
        return modules.get(specifier);
      if (specifier === "zod")
        return getModule(new URL("index.js", zodRoot).href);
      if (specifier === "smol-toml")
        return getModule(new URL("dist/index.js", tomlRoot).href);
      if (specifier.startsWith(".")) {
        const identifier = new URL(specifier, parent).href.replace(
          /\.js$/,
          ".ts",
        );
        if (sources.has(identifier) || modules.has(identifier))
          return getModule(identifier);
      }
    } else if (parent.startsWith(zodRoot) || parent.startsWith(tomlRoot)) {
      const root = parent.startsWith(zodRoot) ? zodRoot : tomlRoot;
      if (specifier.startsWith(".")) {
        const identifier = new URL(specifier, parent).href;
        if (identifier.startsWith(root) && identifier.endsWith(".js"))
          return getModule(identifier);
      }
    }
    return outside(); // No fs/network/auth/native/command/MCP fallback or dynamic imports.
  }
  const config = getModule(new URL("model/config.ts", core).href);
  await config.link(link);
  await config.evaluate({ timeout: 1000 });
  const plan = getModule(new URL("search/plan.ts", core).href);
  await plan.link(link);
  await plan.evaluate({ timeout: 1000 });
  return {
    state,
    config: config.namespace,
    plan: plan.namespace,
    input: modules.get(new URL("search/kimi-input.ts", core).href).namespace,
    types: modules.get(new URL("model/types.ts", core).href).namespace,
    z: modules.get(new URL("index.js", zodRoot).href).namespace.z,
  };
}

const plain = (value) => JSON.parse(JSON.stringify(value)); // Cross-realm data comparison only.
const kimi = {
  wire: "openai-chat-completions",
  provider: "fixture",
  baseUrl: "https://api.moonshot.ai/v1",
};
const searchConfig = (h, patch = {}) =>
  h.config.webSearchTableSchema.parse({ enabled: true, ...patch });
const invalid = (h, error) =>
  error instanceof h.types.ModelFailure && error.code === "INVALID" && error.message.length > 0;
const parsedError = (h, args, fallback = 7) => {
  const result = h.input.parseKimiSearchArgs(args, fallback);
  assert.equal(typeof result.error, "string");
  assert.ok(result.error.length > 0);
  assert.equal(Object.hasOwn(result, "query"), false);
  return result.error;
};

test("S3a: real TOML/config preserves old defaults and exposes strict new JSON schema", async () => {
  const h = await closedModules();
  assert.deepEqual(plain(h.config.parseUserConfig("", "memory.toml")), {});
  const old = h.config.parseUserConfig("[web_search]\n", "memory.toml").web_search;
  assert.deepEqual(plain(old), plain(h.plan.DEFAULT_WEB_SEARCH));
  assert.equal(old.enabled, false);
  assert.equal(old.include_content, false);
  assert.equal(Object.hasOwn(old, "time_window"), false);
  const basic = h.config.parseUserConfig(
    '[web_search]\nenabled=true\nengine="basic"\ninclude_content=true\n',
    "memory.toml",
  );
  assert.equal(basic.web_search.include_content, true);
  for (const raw of [
    { include_content: "true" },
    { include_content: null },
    { time_window: null },
    { time_window: [] },
    { time_window: { start: "2024", unknown: "x" } },
    { unknown: true },
  ]) {
    assert.equal(h.config.webSearchTableSchema.safeParse(raw).success, false);
  }
  assert.throws(
    () => h.config.parseUserConfig('[web_search]\ninclude_content="true"\n', "memory.toml"),
    (error) => error instanceof h.types.ConfigError,
  );
  const schema = h.z.toJSONSchema(h.config.webSearchTableSchema, { io: "input" });
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.include_content.type, "boolean");
  assert.equal(schema.properties.include_content.default, false);
  assert.equal(schema.properties.time_window.type, "object");
  assert.equal(schema.properties.time_window.additionalProperties, false);
  for (const name of ["start", "end"]) {
    assert.equal(schema.properties.time_window.properties[name].type, "string");
    assert.ok(schema.properties.time_window.properties[name].pattern);
    assert.equal(schema.properties.time_window.required?.includes(name) ?? false, false);
  }
  assert.equal(h.state.outsideCalls, 0);
});

test("S3a: actual date schema accepts precision/single bounds and rejects false calendars/order", async () => {
  const h = await closedModules();
  const accepted = [
    {},
    { start: "2024" },
    { end: "2024-02" },
    { start: "0001", end: "9999-12-31" },
    { start: "2000-02-29" },
    { end: "2400-02-29" },
    { start: "2024-02-29", end: "2025" },
    { start: "2024", end: "2024-01-01" },
    { start: "2024-02", end: "2024-02-01" },
    { start: "2024-02-01", end: "2024-02" },
  ];
  for (const value of accepted) {
    const parsed = h.input.kimiTimeWindowSchema.safeParse(value);
    assert.equal(parsed.success, true, JSON.stringify(value));
    assert.deepEqual(plain(parsed.data), value); // Original precision is not expanded or truncated.
    assert.equal(h.input.validateKimiSearchSettings("pro", { timeWindow: value }), undefined);
    assert.equal(h.config.webSearchTableSchema.safeParse({ time_window: value }).success, true);
  }
  const rejected = [
    null,
    [],
    "2024",
    { start: 2024 },
    { end: null },
    { from: "2024" },
    ...[
      "",
      "0000",
      "24",
      "10000",
      "2024-2",
      "2024-00",
      "2024-13",
      "2024-02-00",
      "2024-04-31",
      "2023-02-29",
      "1900-02-29",
      "2100-02-29",
      "2024-01-01T00:00:00Z",
      " 2024",
      "2024 ",
    ].map((start) => ({ start })),
    { start: "2025", end: "2024-12-31" },
    { start: "2024-02", end: "2024" },
    { start: "2024-02-02", end: "2024-02" },
  ];
  for (const value of rejected) {
    assert.equal(
      h.input.kimiTimeWindowSchema.safeParse(value).success,
      false,
      JSON.stringify(value),
    );
    assert.equal(h.config.webSearchTableSchema.safeParse({ time_window: value }).success, false);
    assert.equal(typeof h.input.validateKimiSearchSettings("pro", { timeWindow: value }), "string");
  }
  assert.equal(
    h.input
      .validateKimiSearchSettings("pro", { timeWindow: { start: "PRIVATE-DATE" } })
      .includes("PRIVATE-DATE"),
    false,
  );
  assert.equal(h.state.outsideCalls, 0);
});

test("S3a: actual argument parser respects shape, effective count, and UTF8/raw JSON budgets", async () => {
  const h = await closedModules();
  assert.deepEqual(plain(h.input.parseKimiSearchArgs({ query: "  最新文档  " }, 17)), {
    query: "最新文档",
    limit: 17,
  });
  for (const count of [1, 20]) {
    assert.deepEqual(plain(h.input.parseKimiSearchArgs(JSON.stringify({ query: "q", count }), 7)), {
      query: "q",
      limit: count,
    });
  }
  for (const query of ["a".repeat(4096), "汉".repeat(1365) + "a", "🐜".repeat(1024)]) {
    assert.equal(Buffer.byteLength(query), 4096);
    assert.equal(h.input.parseKimiSearchArgs({ query }, 7).query, query);
  }
  for (const query of ["a".repeat(4097), "汉".repeat(1365) + "ab", "🐜".repeat(1025)])
    parsedError(h, { query });
  const short = JSON.stringify({ query: "q" });
  const atRawLimit = short + " ".repeat(8192 - short.length);
  assert.equal(h.input.parseKimiSearchArgs(atRawLimit, 7).limit, 7);
  assert.match(parsedError(h, atRawLimit + " "), /8KiB/);
  const multibyte = JSON.stringify({ query: "汉".repeat(1365) });
  const overRawBytes = multibyte + " ".repeat(8192 - multibyte.length);
  assert.equal(overRawBytes.length, 8192);
  assert.ok(Buffer.byteLength(overRawBytes) > 8192);
  assert.match(parsedError(h, overRawBytes), /8KiB/);
  for (const args of [
    undefined,
    null,
    [],
    42,
    true,
    "",
    "{",
    "null",
    "[]",
    "false",
    "{}",
    { query: "" },
    { query: " \n\t" },
    { query: 7 },
    { query: null },
    { query: [] },
    ...[0, -1, 21, 50, 1.5, NaN, Infinity, "5", null, true].map((count) => ({ query: "q", count })),
    { query: "q", sites: ["docs.example"] },
    { query: "q", time_window: {} },
    { query: "q", extra: "PRIVATE-ARG" },
  ]) {
    assert.equal(parsedError(h, args).includes("PRIVATE-ARG"), false);
  }
  for (const fallback of [undefined, null, 0, 21, 50, 1.5, NaN, Infinity, "7"]) {
    const result = h.input.parseKimiSearchArgs({ query: "q", count: 1 }, fallback);
    assert.equal(typeof result.error, "string"); // A bad plan is not repaired by a model's count.
  }
  assert.equal(h.state.outsideCalls, 0);
});

test("S3a: real shared settings validator enforces tier, sites count and byte boundaries", async () => {
  const h = await closedModules();
  for (const settings of [{}, { includeContent: false }, { includeContent: true }, { sites: [] }]) {
    assert.equal(h.input.validateKimiSearchSettings("basic", settings), undefined);
  }
  for (const settings of [
    {},
    { sites: [] },
    { timeWindow: {} },
    { includeContent: false },
    {
      sites: ["a.example", "b.example", "c.example", "d.example", "e.example"],
      timeWindow: { end: "2024" },
    },
    { sites: ["a".repeat(256), "汉".repeat(85) + "a"] },
  ]) {
    assert.equal(h.input.validateKimiSearchSettings("pro", settings), undefined);
  }
  for (const sites of [
    null,
    "a.example",
    Array(6).fill("a.example"),
    [""],
    [null],
    [1],
    ["a b"],
    ["a\tb"],
    ["a\u00a0b"],
    ["(a.example)"],
    ["a".repeat(257)],
    ["汉".repeat(86)],
  ]) {
    assert.equal(typeof h.input.validateKimiSearchSettings("pro", { sites }), "string");
  }
  for (const includeContent of ["true", null, 1]) {
    assert.equal(typeof h.input.validateKimiSearchSettings("basic", { includeContent }), "string");
  }
  assert.equal(
    typeof h.input.validateKimiSearchSettings("basic", { sites: ["a.example"] }),
    "string",
  );
  assert.equal(typeof h.input.validateKimiSearchSettings("basic", { timeWindow: {} }), "string");
  assert.equal(
    typeof h.input.validateKimiSearchSettings("pro", { includeContent: true }),
    "string",
  );
  assert.equal(h.state.outsideCalls, 0);
});

test("S3a: actual plan carries complete TOML settings by value and announces effective count schema", async () => {
  const h = await closedModules();
  const user = h.config.parseUserConfig(
    '[web_search]\nenabled=true\nengine="pro"\ncount=17\nallowed_domains=["a.example", "b.example"]\ntime_window={start="2024-02", end="2025"}\n',
    "memory.toml",
  );
  const cfg = user.web_search;
  const plan = h.plan.resolveSearchPlan({ ...kimi, webSearch: cfg });
  assert.equal(plan.mode, "client-kimi");
  assert.equal(plan.tier, "pro");
  assert.equal(plan.limit, 17);
  assert.equal(plan.includeContent, false);
  assert.deepEqual(plain(plan.sites), ["a.example", "b.example"]);
  assert.deepEqual(plain(plan.timeWindow), { start: "2024-02", end: "2025" });
  cfg.allowed_domains.push("late.example");
  cfg.time_window.start = "2030";
  assert.deepEqual(plain(plan.sites), ["a.example", "b.example"]);
  assert.equal(plan.timeWindow.start, "2024-02");
  plan.sites[0] = "plan.example";
  plan.timeWindow.end = "2026";
  assert.equal(cfg.allowed_domains[0], "a.example");
  assert.equal(cfg.time_window.end, "2025");
  for (const include_content of [false, true]) {
    const basic = h.plan.resolveSearchPlan({
      ...kimi,
      webSearch: searchConfig(h, { engine: "basic", include_content }),
    });
    assert.equal(basic.includeContent, include_content);
    assert.equal(basic.tier, "basic");
  }
  const { include_content: _newField, ...legacy } = searchConfig(h, { engine: "basic" });
  assert.equal(h.plan.resolveSearchPlan({ ...kimi, webSearch: legacy }).includeContent, false);
  for (const time_window of [{}, { start: "2024" }, { end: "2024-02" }]) {
    assert.deepEqual(
      plain(
        h.plan.resolveSearchPlan({
          ...kimi,
          webSearch: searchConfig(h, { engine: "pro", time_window }),
        }).timeWindow,
      ),
      time_window,
    );
  }
  const parameters = plan.tool.parameters;
  assert.equal(parameters.properties.count.type, "integer");
  assert.equal(parameters.properties.count.minimum, 1);
  assert.equal(parameters.properties.count.maximum, 20);
  assert.match(parameters.properties.count.description, /当前配置/);
  assert.deepEqual(plain(parameters.required), ["query"]);
  assert.equal(parameters.additionalProperties, false);
  assert.deepEqual(plain(h.input.parseKimiSearchArgs({ query: "q" }, plan.limit)), {
    query: "q",
    limit: 17,
  });
  assert.equal(h.state.outsideCalls, 0);
});

test("S3a: actual plans reject unsupported new conditions instead of dropping or clamping them", async () => {
  const h = await closedModules();
  for (const patch of [
    { count: 0 },
    { count: 21 },
    { count: 50 },
    { count: 1.5 },
    { count: NaN },
    { allowed_domains: ["a.example"] },
    { time_window: {} },
    { blocked_domains: ["blocked.example"] },
    { user_location: { city: "Shanghai" } },
    ...["oneDay", "oneWeek", "oneMonth", "threeMonths", "oneYear"].map((recency) => ({ recency })),
  ]) {
    assert.throws(
      () => h.plan.resolveSearchPlan({ ...kimi, webSearch: { ...searchConfig(h), ...patch } }),
      (error) => invalid(h, error),
    );
  }
  for (const patch of [
    { include_content: true },
    { allowed_domains: Array(6).fill("a.example") },
    { allowed_domains: ["a b"] },
    { allowed_domains: ["汉".repeat(86)] },
    { time_window: { start: "2024-02-30" } },
    { time_window: { start: "2025", end: "2024" } },
    { recency: "oneMonth", time_window: { start: "2024" } },
  ]) {
    assert.throws(
      () =>
        h.plan.resolveSearchPlan({
          ...kimi,
          webSearch: { ...searchConfig(h, { engine: "pro" }), ...patch },
        }),
      (error) => invalid(h, error),
    );
  }
  for (const vendor of [
    { wire: "openai-responses", baseUrl: "https://api.openai.com/v1" },
    { wire: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
    { wire: "openai-chat-completions", baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
    { wire: "openai-chat-completions", baseUrl: "https://api.z.ai/api/paas/v4" },
  ]) {
    for (const patch of [
      { include_content: true },
      { time_window: {} },
      { time_window: { start: "2024" } },
    ]) {
      assert.throws(
        () =>
          h.plan.resolveSearchPlan({
            provider: "fixture",
            ...vendor,
            webSearch: searchConfig(h, patch),
          }),
        (error) => invalid(h, error),
      );
    }
    assert.equal(
      h.plan.resolveSearchPlan({
        provider: "fixture",
        ...vendor,
        webSearch: searchConfig(h, { include_content: false }),
      }).mode,
      "hosted",
    );
  }
  const disabled = searchConfig(h, {
    enabled: false,
    include_content: true,
    time_window: { start: "2024" },
  });
  assert.equal(h.plan.resolveSearchPlan({ ...kimi, webSearch: disabled }).mode, "none");
  assert.equal(h.state.outsideCalls, 0);
});

test("S3a follow-up: time_window config errors explain calendar and ordering without input echo", async () => {
  const h = await closedModules();
  for (const window of [
    '{start="2023-02-29"}',
    '{start="2025", end="2024"}',
    '{start="2024-2"}',
    '{start="PRIVATE-DATE"}',
    '{start="2024", unexpected="PRIVATE-VALUE"}',
  ]) {
    assert.throws(
      () => h.config.parseUserConfig(`[web_search]\ntime_window=${window}\n`, "memory.toml"),
      (error) => {
        assert.ok(error instanceof h.types.ConfigError);
        assert.match(error.message, /time_window/);
        assert.match(error.message, /start.*end/);
        assert.match(error.message, /YYYY.*YYYY-MM.*YYYY-MM-DD/);
        assert.match(error.message, /真实日历/);
        assert.match(error.message, /周期.*(?:首日|第一天)/);
        assert.match(error.message, /start\s*(?:≤|<=|不能晚于)\s*end/);
        assert.equal(error.message.includes("PRIVATE"), false);
        assert.equal(error.message.includes(window), false);
        return true;
      },
    );
  }
  assert.equal(h.state.outsideCalls, 0);
});

test("S3a follow-up: sparse sites and copied plan domains fail closed", async () => {
  const h = await closedModules();
  const middleHole = Array(3);
  middleHole[0] = "a.example";
  middleHole[2] = "b.example";
  for (const sites of [Array(1), middleHole]) {
    const error = h.input.validateKimiSearchSettings("pro", { sites });
    assert.equal(typeof error, "string");
    assert.match(error, /sites/);
    assert.throws(
      () =>
        h.plan.resolveSearchPlan({
          ...kimi,
          webSearch: { ...searchConfig(h, { engine: "pro" }), allowed_domains: sites },
        }),
      (failure) => invalid(h, failure),
    );
  }
  assert.equal(h.state.outsideCalls, 0);
});
