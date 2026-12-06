// DDD34 S2a: actual config parse/load, fixed production source closure and RAM readFile.
// No credential, daemon, tool, network, product disk write/delete, runner cleanup or real timer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { BlockList, isIP } from "node:net";
import { posix, win32 } from "node:path";
import test from "node:test";
import { domainToASCII } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript"),
  { z } = require("zod"),
  toml = require("smol-toml");
assert.equal(ts.version, "5.9.3");
const sourceNames = [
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
  "search/kimi-input",
  "sandbox/network-policy",
  "context/project-doc-config",
  "sandbox/git-metadata-policy",
  "platform",
];
const sourceUrl = (name) => new URL(`../src/${name}.ts`, import.meta.url).href;
const allowed = new Set(sourceNames.map(sourceUrl));
const userPath = "/RAM/capacity/user.toml",
  projectPath = "/RAM/capacity/codant.toml";
const privateMarker = "PRIVATE-CAPACITY-DO-NOT-ECHO";
const plain = (value) => JSON.parse(JSON.stringify(value));

async function fixture() {
  const deny = () => assert.fail("S2a attempted unapproved external IO or lifecycle work");
  const files = new Map([
    [userPath, ""],
    [projectPath, ""],
  ]);
  const reads = [];
  const context = createContext(
    {
      Error,
      TypeError,
      RangeError,
      SyntaxError,
      URL,
      Buffer,
      process: Object.freeze({
        platform: "linux",
        env: Object.freeze({ CODANT_CONFIG_FILE: userPath }),
      }),
      fetch: deny,
      setTimeout: deny,
      setInterval: deny,
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const cache = new Map();
  const boundaries = [
    ["zod", { z }],
    ["smol-toml", { parse: toml.parse }],
    ["node:os", { homedir: () => "/RAM/home" }],
    [
      "node:path",
      {
        resolve: posix.resolve,
        isAbsolute: posix.isAbsolute,
        parse: posix.parse,
        join: posix.join,
        sep: posix.sep,
        win32,
      },
    ],
    ["node:crypto", { randomUUID: deny, createHash: deny }],
    ["node:net", { BlockList, isIP }],
    ["node:url", { domainToASCII }],
    [
      "node:fs/promises",
      {
        readFile: async (path, encoding) => {
          assert.ok([userPath, projectPath].includes(path), "fixed RAM paths only");
          assert.equal(encoding, "utf8");
          assert.ok(reads.length < 12, "finite read budget");
          reads.push(path);
          const value = files.get(path);
          if (value === undefined)
            throw Object.assign(new Error("RAM missing"), { code: "ENOENT" });
          if (value instanceof Error) throw value;
          assert.ok(Buffer.byteLength(value) <= 96 * 1024, "finite TOML fixture");
          return value;
        },
      },
    ],
  ];
  for (const [name, values] of boundaries)
    cache.set(
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    );
  const load = (url) => {
    if (cache.has(url)) return cache.get(url);
    assert.ok(allowed.has(url), `Unreviewed S2a import: ${url}`);
    const source = readFileSync(new URL(url), "utf8");
    assert.ok(source.length < 64 * 1024, "finite production source");
    const module = new SourceTextModule(
      ts.transpileModule(source, {
        fileName: url,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
      }).outputText,
      { context, identifier: url, importModuleDynamically: deny },
    );
    cache.set(url, module);
    return module;
  };
  const entry = new SourceTextModule(
    [
      `export { parseUserConfig, loadUserConfig, loadProjectConfig } from "${sourceUrl("model/config")}";`,
      `export { ConfigError } from "${sourceUrl("model/types")}";`,
    ].join("\n"),
    { context, importModuleDynamically: deny },
  );
  await entry.link((specifier, parent) =>
    load(
      specifier.startsWith(".")
        ? new URL(specifier.replace(/\.js$/, ".ts"), parent.identifier).href
        : specifier,
    ),
  );
  await entry.evaluate({ timeout: 1_000 });
  assert.equal(cache.size, sourceNames.length + boundaries.length, "actual fixed source closure");
  assert.equal(context.process.env.CODANT_CONFIG_FILE, userPath);
  const api = entry.namespace;
  return {
    ...api,
    files,
    reads,
    parse: (value) =>
      api.parseUserConfig(typeof value === "string" ? value : toml.stringify(value), userPath),
    load: async (value) => {
      files.set(userPath, typeof value === "string" ? value : toml.stringify(value));
      return api.loadUserConfig();
    },
    rejects(value, label) {
      assert.throws(
        () =>
          api.parseUserConfig(typeof value === "string" ? value : toml.stringify(value), userPath),
        (error) => error instanceof api.ConfigError && !error.message.includes(privateMarker),
        label,
      );
    },
  };
}

const group = (patch = {}) => ({
  scope: "account",
  max_concurrency: 4,
  source_kind: "user",
  source: "Declared account limit",
  observed_at: "2024-02-29",
  ...patch,
});
const provider = (patch = {}) => ({
  type: "openai-chat-completions",
  base_url: "https://capacity.example/v1",
  ...patch,
});
const groups = (count) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`g${i}`, group()]));

test("S2a config load connects legacy defaults, origin sharing and explicit additive groups", async () => {
  const f = await fixture();
  const legacy = await f.load('[models.main]\nprovider = "deepseek"\nmodel = "deepseek-chat"\n');
  const defaults = legacy.modelCapacity;
  assert.equal(defaults.maxWaitMs, 120_000);
  assert.equal(defaults.maxPending, 128);
  assert.equal(defaults.maxPendingPerPrincipal, 16);
  assert.equal(Object.keys(defaults.groups).length, 9);
  assert.deepEqual(plain(defaults.modelGroups.main), ["origin:https://api.deepseek.com"]);
  for (const value of Object.values(defaults.groups)) {
    assert.equal(value.scope, "endpoint", "a default origin does not assert a cloud account");
    assert.equal(value.maxConcurrency, 4);
    assert.equal(value.sourceKind, "local-policy");
    for (const key of ["rpm", "tpm", "inputTpm", "outputTpm", "observedAt"])
      assert.equal(Object.hasOwn(value, key), false, `${key} remains unknown`);
  }
  const sameOrigin = await f.load({
    providers: {
      first: provider({ base_url: "https://CAPACITY.example:443/one", api_key_env: "FIRST_KEY" }),
      second: provider({ base_url: "https://capacity.example./two", api_key_env: "SECOND_KEY" }),
    },
    models: { a: { provider: "first", model: "A" }, b: { provider: "second", model: "B" } },
  });
  assert.deepEqual(plain(sameOrigin.modelCapacity.providerGroups.first), [
    "origin:https://capacity.example",
  ]);
  assert.deepEqual(
    plain(sameOrigin.modelCapacity.modelGroups.a),
    plain(sameOrigin.modelCapacity.modelGroups.b),
  );
  assert.equal(Object.keys(sameOrigin.modelCapacity.groups).length, 10);
  assert.doesNotMatch(JSON.stringify(sameOrigin.modelCapacity), /FIRST_KEY|SECOND_KEY|\/one|\/two/);
  const configured = await f.load({
    model_capacity: {
      max_wait_ms: 2_000,
      max_pending: 5,
      max_pending_per_principal: 2,
      groups: {
        account: group({
          max_concurrency: 7,
          rpm: 60,
          tpm: 8_000,
          input_tpm: 6_000,
          output_tpm: 2_000,
        }),
        product: group({
          scope: "product",
          source_kind: "provider-doc",
          source: "https://limits.example/product",
        }),
        model: group({
          scope: "model",
          source_kind: "provider-console",
          source: "Account settings, observed by the user",
        }),
      },
    },
    providers: { explicit: provider({ capacity_groups: ["account", "product"] }) },
    models: { active: { provider: "explicit", model: "M", capacity_groups: ["product", "model"] } },
  });
  const capacity = configured.modelCapacity;
  assert.equal(capacity.maxWaitMs, 2_000);
  assert.equal(capacity.maxPending, 5);
  assert.equal(capacity.maxPendingPerPrincipal, 2);
  assert.deepEqual(plain(capacity.modelGroups.active).sort(), [
    "user:account",
    "user:model",
    "user:product",
  ]);
  assert.equal(Object.hasOwn(capacity.groups, "origin:https://capacity.example"), false);
  assert.deepEqual(plain(capacity.groups["user:account"]), {
    id: "user:account",
    scope: "account",
    maxConcurrency: 7,
    rpm: 60,
    tpm: 8_000,
    inputTpm: 6_000,
    outputTpm: 2_000,
    sourceKind: "user",
    source: "Declared account limit",
    observedAt: "2024-02-29",
  });
  f.files.set(userPath, undefined);
  assert.equal((await f.loadUserConfig()).modelCapacity.maxPending, 128);
  assert.equal(f.reads.length, 4);
});

test("S2a parse enforces strict finite capacity bounds and safe dated provenance", async () => {
  const f = await fixture();
  for (const [key, accepted, rejected] of [
    ["max_wait_ms", [1_000, 3_600_000], [999, 3_600_001, 1.5]],
    ["max_pending", [16, 1_024], [0, 1_025, 16.5]],
    ["max_pending_per_principal", [1, 128], [0, 129, 1.5]],
  ]) {
    for (const value of accepted) f.parse({ model_capacity: { [key]: value } });
    for (const value of rejected)
      f.rejects({ model_capacity: { [key]: value } }, `${key}=${value}`);
  }
  f.parse({ model_capacity: { max_pending: 1, max_pending_per_principal: 1 } });
  f.rejects(
    { model_capacity: { max_pending: 2, max_pending_per_principal: 3 } },
    "principal count above owner",
  );
  for (const key of ["max_concurrency", "rpm", "tpm", "input_tpm", "output_tpm"]) {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      f.rejects(
        { model_capacity: { groups: { account: group({ [key]: value }) } } },
        `${key}=${value}`,
      );
    f.parse({
      model_capacity: {
        groups: {
          account: group({ [key]: key === "max_concurrency" ? 64 : Number.MAX_SAFE_INTEGER }),
        },
      },
    });
  }
  f.rejects(
    { model_capacity: { groups: { account: group({ max_concurrency: 65 }) } } },
    "concurrency above owner maximum",
  );
  for (const literal of ["inf", "nan"])
    f.rejects(
      toml
        .stringify({ model_capacity: { groups: { account: group({ rpm: 1 }) } } })
        .replace("rpm = 1", `rpm = ${literal}`),
      literal,
    );
  for (const patch of [
    { unexpected: true },
    { scope: "alias" },
    { source_kind: "local-policy" },
    { source: "" },
    { source: "   " },
    { source: "x".repeat(513) },
    { source: "note\nline" },
    { observed_at: "2025-02-29" },
    { observed_at: "1900-02-29" },
    { observed_at: "2026-04-31" },
    { observed_at: "0000-01-01" },
    { observed_at: "2026-1-01" },
    { observed_at: "2026-10" },
    { source_kind: "provider-console", source: "file:///private" },
    { source: `https://name:${privateMarker}@limits.example` },
    { source: `https://limits.example?key=${privateMarker}` },
    { source: `https://limits.example#${privateMarker}` },
  ])
    f.rejects({ model_capacity: { groups: { account: group(patch) } } }, JSON.stringify(patch));
  for (const key of ["source", "source_kind", "observed_at", "scope", "max_concurrency"])
    f.rejects(
      {
        model_capacity: {
          groups: {
            account: Object.fromEntries(Object.entries(group()).filter(([name]) => name !== key)),
          },
        },
      },
      `missing ${key}`,
    );
  f.parse({
    model_capacity: {
      groups: { account: group({ source: "x".repeat(512), observed_at: "2000-02-29" }) },
    },
  });
  f.parse({
    model_capacity: {
      groups: {
        account: group({ source_kind: "provider-doc", source: "Published provider rate table" }),
      },
    },
  });
  f.rejects({ model_capacity: { unknown: true } }, "strict owner config");
  assert.equal(f.reads.length, 0, "parse never reads a configuration or credential file");
});

test("S2a parse/load reject invalid references and enforce resolved group budgets", async () => {
  const f = await fixture();
  const mapping = (providerRefs, modelRefs, count = 17) => ({
    model_capacity: { groups: groups(count) },
    providers: {
      mapped: provider(providerRefs === undefined ? {} : { capacity_groups: providerRefs }),
    },
    models: {
      active: {
        provider: "mapped",
        model: "M",
        ...(modelRefs === undefined ? {} : { capacity_groups: modelRefs }),
      },
    },
  });
  for (const refs of [
    [],
    ["missing"],
    ["g0", "g0"],
    ["constructor"],
    ["prototype"],
    ["__proto__"],
    Array.from({ length: 17 }, (_, i) => `g${i}`),
  ]) {
    f.rejects(mapping(refs), `invalid provider references ${JSON.stringify(refs)}`);
    f.rejects(mapping(["g0"], refs), `invalid model references ${JSON.stringify(refs)}`);
  }
  const firstEight = Array.from({ length: 8 }, (_, i) => `g${i}`);
  const lastEight = Array.from({ length: 8 }, (_, i) => `g${i + 8}`);
  const sixteen = await f.load(mapping(firstEight, lastEight));
  assert.equal(sixteen.modelCapacity.modelGroups.active.length, 16);
  f.rejects(mapping(firstEight, [...lastEight, "g16"]), "combined provider+model 17");
  f.rejects(
    mapping(
      undefined,
      Array.from({ length: 16 }, (_, i) => `g${i}`),
    ),
    "default origin also counts toward model groups",
  );
  f.parse(mapping(firstEight, [...firstEight, ...lastEight]));
  const full = await f.load({ model_capacity: { groups: groups(119) } });
  assert.equal(
    Object.keys(full.modelCapacity.groups).length,
    128,
    "explicit plus builtin default origin groups",
  );
  f.rejects({ model_capacity: { groups: groups(120) } }, "resolved total exceeds 128");
  f.rejects({ model_capacity: { groups: groups(129) } }, "explicit groups exceeds 128");
  for (const id of ["constructor", "prototype", "__proto__", "a".repeat(65), "with space"])
    f.rejects(
      { model_capacity: { groups: Object.fromEntries([[id, group()]]) } },
      `invalid group identity ${id}`,
    );
  f.files.set(projectPath, toml.stringify({ model_capacity: { max_pending: 32 } }));
  await assert.rejects(f.loadProjectConfig(projectPath), f.ConfigError);
  assert.deepEqual(f.reads, [userPath, userPath, projectPath]);
});
