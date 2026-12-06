// DDD30 parser-only NEW regression. ROOT must audit this complete closure before first run.
// Default reads actual production plan.ts; overrides only select same-SHA test source/compiler.
// No Worker, history, model, IPC, filesystem tool, child process or cleanup is available to product code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import test from "node:test";
import { TextEncoder, TextDecoder } from "node:util";
import { fileURLToPath } from "node:url";
import { createContext, SourceTextModule } from "node:vm";

const sourcePin = "ee6863820dbcdf6aafcc26f6d18a7ad892622b2c32b96d3705a966799b29b244";
const compilerPin = "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675";
const sha = (value) => createHash("sha256").update(value).digest("hex");
const deny = (label) => {
  throw new Error("DENY: " + label);
};
const projectRequire = createRequire(import.meta.url);
const sourceOverride = process.env.CODANT_PLAN_PARSER_SOURCE;
const compilerOverride = process.env.CODANT_PLAN_PARSER_TYPESCRIPT;
if (sourceOverride !== undefined)
  assert.ok(isAbsolute(sourceOverride), "Test source override must be absolute");
if (compilerOverride !== undefined)
  assert.ok(isAbsolute(compilerOverride), "Compiler override must be absolute");
const sourcePath = sourceOverride ?? fileURLToPath(new URL("../src/ant/plan.ts", import.meta.url));
const compilerPath = compilerOverride ?? projectRequire.resolve("typescript");
// The only host filesystem reads are these two exact source/dependency metadata files.
const sourceBytes = readFileSync(sourcePath);
assert.ok(sourceBytes.length > 0 && sourceBytes.length <= 16 * 1024);
assert.equal(
  sha(sourceBytes),
  sourcePin,
  "Production plan source changed; review the new source before running",
);
const compilerBytes = readFileSync(compilerPath);
assert.ok(compilerBytes.length > 0 && compilerBytes.length <= 10 * 1024 * 1024);
assert.equal(sha(compilerBytes), compilerPin, "Installed locked compiler changed");
const ts = projectRequire(compilerPath);
assert.equal(ts.version, "5.9.3");
const originalCompiler = new Map();
let sourceCode;
try {
  for (const name of [
    "writeFile",
    "deleteFile",
    "createDirectory",
    "setModifiedTime",
    "watchFile",
    "watchDirectory",
    "exit",
    "readFile",
    "readDirectory",
    "getDirectories",
    "fileExists",
    "directoryExists",
    "realpath",
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(ts.sys, name);
    if (!descriptor) continue;
    originalCompiler.set(name, descriptor);
    Object.defineProperty(ts.sys, name, {
      configurable: true,
      writable: true,
      value: () => deny("compiler sys." + name),
    });
  }
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(sourceBytes);
  const output = ts.transpileModule(raw, {
    fileName: sourcePath,
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  assert.equal(
    output.diagnostics?.filter((d) => d.category === ts.DiagnosticCategory.Error).length ?? 0,
    0,
    "Source transcription failed; no product evaluation",
  );
  sourceCode = output.outputText;
} finally {
  // Restore only JS property descriptors; this never deletes or cleans a filesystem entity.
  for (const [name, descriptor] of originalCompiler)
    Object.defineProperty(ts.sys, name, descriptor);
}
assert.equal(
  typeof SourceTextModule,
  "function",
  "Use Node --experimental-vm-modules; do not fall back to native product import",
);
const context = createContext({ TextEncoder }, { codeGeneration: { strings: false, wasm: false } });
const moduleOptions = {
  context,
  importModuleDynamically: async (specifier) => deny("dynamic product import " + specifier),
};
const production = new SourceTextModule(sourceCode, {
  ...moduleOptions,
  identifier: "plan:production",
});
await production.link(async (specifier) => deny("unexpected production import " + specifier));
await production.evaluate({ timeout: 1000 });
const suiteSource = String.raw`import { parsePlanArgs, renderPlan, UPDATE_PLAN_SPEC } from "plan:production";
const results = [];
const bytes = (s) => new TextEncoder().encode(s).byteLength;
const check = (yes, detail) => { if (!yes) throw new Error(detail); };
const good = (raw) => {
  const r = parsePlanArgs(raw);
  check(r.ok === true && r.state !== undefined, "Expected successful replacement state");
  return r.state;
};
const reject = (raw) => {
  const r = parsePlanArgs(raw);
  check(r.ok === false && r.state === undefined && typeof r.error === "string" && r.error.length > 0,
    "Rejected input must retain reason and omit every replacement state");
};
const input = (plan, explanation) => JSON.stringify({ plan, ...(explanation === undefined ? {} : { explanation }) });
const item = (step = "a", status = "pending") => ({ step, status });
const group = (name, fn) => {
  try { fn(); results.push({ name, passed: true }); }
  catch (error) { results.push({ name, passed: false, error: String(error?.message ?? error) }); }
};
group("JSON null, types and strict whole-input rejection", () => {
  const keep = good(input([item("anchor")]));
  const preserved = JSON.stringify(keep);
  for (const raw of ["{", "null", "[]", "true", "42", '"x"', '{}',
    JSON.stringify({ plan: [] }), JSON.stringify({ plan: "wrong" }),
    JSON.stringify({ plan: [item()], extra: 1 }), JSON.stringify({ plan: [item()], explanation: null }),
    JSON.stringify({ plan: [item()], explanation: 1 }), JSON.stringify({ plan: [null] }),
    JSON.stringify({ plan: [1] }), JSON.stringify({ plan: [[]] }),
    JSON.stringify({ plan: [{ step: "a" }] }), JSON.stringify({ plan: [{ status: "pending" }] }),
    input([item(" ")]), input([item("a", "unknown")]),
    JSON.stringify({ plan: [{ ...item(), extra: 1 }] }),
    input([item("valid"), item("bad", "unknown")])]) reject(raw);
  check(JSON.stringify(keep) === preserved, "A rejected parse changed a previously acquired state");
});
group("Multiple in-progress actually normalizes only subsequent steps", () => {
  const s = good(input([item(" first ", "in_progress"), item("second", "in_progress"), item("third", "in_progress"), item("done", "completed")]));
  check(s.items.map((x) => x.status).join(",") === "in_progress,pending,pending,completed", "Status normalization was only a notice");
  check(s.items[0].step === "first", "Existing trim behavior changed");
  check(s.explanation === "多个进行中已收敛为第一个", "No-source normalization notice differs");
});
group("Step UTF8 exact boundary and multibyte over-limit", () => {
  good(input([item("a".repeat(512))])); reject(input([item("a".repeat(513))]));
  good(input([item("🙂".repeat(128))])); reject(input([item("🙂".repeat(129))]));
  good(input([item("中".repeat(170) + "aa")])); reject(input([item("中".repeat(171))]));
});
group("64 item success and 65 item whole rejection", () => {
  const s = good(input(Array.from({ length: 64 }, (_, n) => item(String(n)))));
  check(s.items.length === 64, "Lost a legal step");
  reject(input(Array.from({ length: 65 }, (_, n) => item(String(n)))));
});
group("20KiB raw JSON before parse including whitespace and escaping", () => {
  const raw = input([item()]);
  const atLimit = raw + " ".repeat(20 * 1024 - bytes(raw));
  check(bytes(atLimit) === 20 * 1024, "Fixture raw JSON boundary is wrong");
  good(atLimit); reject(atLimit + " ");
  const escaped = input(Array.from({ length: 32 }, () => item("\u0001".repeat(128))));
  check(bytes(escaped) > 20 * 1024, "Fixture escaped JSON did not exceed wire bytes");
  reject(escaped);
});
group("Explanation UTF8 and normalized 4KiB boundary", () => {
  good(input([item()], "e".repeat(4096))); reject(input([item()], "e".repeat(4097)));
  good(input([item()], "🙂".repeat(1024))); reject(input([item()], "🙂".repeat(1025)));
  const notice = "（注：多个进行中已收敛为第一个）";
  const two = [item("one", "in_progress"), item("two", "in_progress")];
  const base = "e".repeat(4096 - bytes(notice));
  const atLimit = good(input(two, base));
  check(bytes(atLimit.explanation) === 4096 && atLimit.explanation === base + notice, "Wrong normalization explanation boundary");
  reject(input(two, base + "e"));
});
group("Acquired state, items and each item are actually frozen", () => {
  const s = good(input([item("one", "in_progress")]));
  check(Object.isFrozen(s) && Object.isFrozen(s.items) && Object.isFrozen(s.items[0]), "Readonly type substituted for runtime freeze");
  let attempts = 0;
  try { s.items.push(item("new")); } catch (error) { check(error instanceof TypeError, "Unexpected array mutation error"); attempts++; }
  try { s.items[0].status = "completed"; } catch (error) { check(error instanceof TypeError, "Unexpected item mutation error"); attempts++; }
  try { s.explanation = "changed"; } catch (error) { check(error instanceof TypeError, "Unexpected state mutation error"); attempts++; }
  check(attempts === 3 && s.items.length === 1 && s.items[0].status === "in_progress" && s.explanation === undefined,
    "A frozen state accepted a later mutation");
});
group("Production rendering and real tool descriptor agree with host contract", () => {
  const s = good(input([item("first", "in_progress"), item("second"), item("third", "completed")], "status"));
  check(renderPlan(s) === "status\n◐ first\n☐ second\n☑ third", "Wrong actual render output");
  const p = UPDATE_PLAN_SPEC.parameters;
  check(UPDATE_PLAN_SPEC.name === "update_plan" && p.type === "object" && p.additionalProperties === false, "Wrong strict real tool descriptor");
  check(p.required.includes("plan") && p.properties.plan.minItems === 1 && p.properties.plan.maxItems === 64,
    "Tool descriptor lost item bounds");
  check(p.properties.plan.items.additionalProperties === false && p.properties.plan.items.required.join(",") === "step,status",
    "Tool item fields are not strict");
  check(p.properties.plan.items.properties.step.minLength === 1 && p.properties.plan.items.properties.step.maxLength === 512 &&
    p.properties.explanation.maxLength === 4096, "Tool hints lost text bounds");
});
export const checksJSON = JSON.stringify(results);
`;
const suite = new SourceTextModule(suiteSource, {
  ...moduleOptions,
  identifier: "plan:new-regression",
});
await suite.link(async (specifier) => {
  if (specifier === "plan:production") return production;
  return deny("unexpected fixture import " + specifier);
});
await suite.evaluate({ timeout: 1000 });
assert.equal(typeof suite.namespace.checksJSON, "string");
const checks = JSON.parse(suite.namespace.checksJSON);
assert.equal(checks.length, 8);
// JSON is the observation boundary, avoiding host/VM prototype comparisons.
for (const result of checks)
  test(result.name, () => assert.equal(result.passed, true, result.error));
// No afterEach/finally filesystem cleanup, listener installation, handle replacement or async retry.
