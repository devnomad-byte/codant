// DDD19 S5-1a NEW: pure plan/raw-field leaves, not durable journal/commit/undo integration.
// Author/root FULL same-SHA gates precede root-only FIRST. No runtime fixture writes or cleanup IO.
// Fixed readonly compiler + two pinned product sources + the reviewed 95-module pure Zod closure.
import { compilerEntry, fixtureDependencyRoot } from "./fixtures/workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compiler = compilerEntry;
assert.equal(
  hash(readFileSync(compiler)),
  "3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675",
);
const ts = createRequire(import.meta.url)(compiler);
assert.equal(ts.version, "5.9.3");
const root = new URL("../../", import.meta.url);
const productHashes = {
  "packages/core/src/memory/card-edit.ts":
    "80bfbddf483156a346ddad1a1f7184b4d248526c1cd37a80ef7bb351e0c48765",
  "packages/core/src/memory/commit-plan.ts":
    "2ad21e77587cd31bda8f191f5417a236682d360685c55649c68c6383fc80c1c7",
};
const code = new Map();
for (const [relative, expected] of Object.entries(productHashes)) {
  const identifier = new URL(relative, root).href;
  const raw = readFileSync(new URL(identifier), "utf8");
  assert.equal(hash(raw), expected, relative);
  const output = ts.transpileModule(raw, {
    fileName: relative,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.deepEqual(
    output.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error),
    [],
  );
  code.set(identifier, output.outputText);
}

const zodRoot = fixtureDependencyRoot("zod").href;
assert.equal(JSON.parse(readFileSync(new URL("package.json", zodRoot), "utf8")).version, "4.6.5");
const zodCode = new Map();
function readZod(identifier) {
  if (zodCode.has(identifier)) return;
  assert.ok(identifier.startsWith(zodRoot) && identifier.endsWith(".js") && zodCode.size < 128);
  const raw = readFileSync(new URL(identifier), "utf8");
  assert.ok(Buffer.byteLength(raw) < 512 * 1024);
  zodCode.set(identifier, raw);
  const imports = [
    ...raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm),
    ...raw.matchAll(/^\s*import\s*"([^"]+)"/gm),
  ];
  for (const match of imports) {
    assert.ok(match[1].startsWith("."));
    readZod(new URL(match[1], identifier).href);
  }
}
readZod(new URL("index.js", zodRoot).href);
assert.equal(zodCode.size, 95);
assert.equal(
  hash(
    [...zodCode]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([url, raw]) => url.slice(zodRoot.length) + "\0" + hash(raw) + "\n")
      .join(""),
  ),
  "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
);

function sealed(context, replacements, deny) {
  const modules = new Map();
  function module(identifier) {
    if (modules.has(identifier)) return modules.get(identifier);
    let value;
    if (replacements.has(identifier)) {
      const exports = replacements.get(identifier);
      value = new SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [name, item] of Object.entries(exports)) this.setExport(name, item);
        },
        { context, identifier },
      );
    } else {
      const source = code.get(identifier) ?? zodCode.get(identifier);
      if (source === undefined) return deny("unlisted source");
      value = new SourceTextModule(source, {
        context,
        identifier,
        importModuleDynamically: () => deny("dynamic import"),
      });
    }
    modules.set(identifier, value);
    return value;
  }
  const link = (specifier, parent) => {
    if (replacements.has(specifier)) return module(specifier);
    if (specifier === "zod" && code.has(parent.identifier))
      return module(new URL("index.js", zodRoot).href);
    if (specifier.startsWith(".")) {
      const url = new URL(specifier, parent.identifier).href;
      const candidates = parent.identifier.startsWith(zodRoot)
        ? [url]
        : [url.replace(/\.js$/, ".ts"), url.replace(/\.js$/, ".tsx")];
      for (const candidate of candidates)
        if (code.has(candidate) || zodCode.has(candidate) || replacements.has(candidate))
          return module(candidate);
    }
    return deny("unlisted import: " + specifier);
  };
  return { module, modules, link };
}

async function closed() {
  let outside = 0;
  const deny = (label) => {
    outside++;
    throw new Error("DENY outside pure closure: " + label);
  };
  const context = createContext(
    {
      Buffer: Object.freeze({
        from: Buffer.from.bind(Buffer),
        byteLength: Buffer.byteLength.bind(Buffer),
      }),
      URL,
      TextEncoder,
      TextDecoder,
      process: new Proxy(Object.create(null), { get: () => deny("process") }),
      fetch: () => deny("fetch"),
      setTimeout: () => deny("timer"),
      setInterval: () => deny("timer"),
      queueMicrotask: () => deny("microtask"),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const replacements = new Map([
    [
      "node:crypto",
      {
        createHash: (algorithm) => {
          assert.equal(algorithm, "sha256");
          return createHash(algorithm);
        },
      },
    ],
  ]);
  const loader = sealed(context, replacements, deny);
  try {
    const plan = loader.module(new URL("packages/core/src/memory/commit-plan.ts", root).href);
    await plan.link(loader.link);
    await plan.evaluate();
    const edit = loader.module(new URL("packages/core/src/memory/card-edit.ts", root).href);
    return {
      ...plan.namespace,
      ...edit.namespace,
      done() {
        assert.equal(outside, 0);
        loader.modules.clear();
      },
    };
  } catch (error) {
    loader.modules.clear();
    assert.equal(outside, 0);
    throw error;
  }
}

const MiB = 1024 * 1024;
const issuedAt = 1791072000000;
const modified = "2026-10-01T00:00:00.000Z";
const source = {
  kind: "session",
  scope: "project-one",
  key: "session-one.jsonl",
  version: "sha256-v1:" + hash("actual source generation one"),
};
function row(id = "memory-one", scope = source.scope) {
  return {
    id,
    scope,
    topic: "notes",
    type: "reference",
    title: "原题",
    importance: 5,
    strength: 6,
    created: "2026-09-01T00:00:00.000Z",
    modified,
    origin_session: "session-original",
    manual: 0,
    path: "/virtual/memory/" + logicalPath(id, scope),
    last_used: 17,
    status: "active",
    replaced_by: null,
    usage_count: 3,
  };
}
function logicalPath(id, scope = source.scope) {
  return (scope === "user" ? "user/topics/" : "projects/" + scope + "/topics/") + id + ".md";
}
function raw(id = "memory-one") {
  return Buffer.from(
    "---\nid: " +
      id +
      "\ntype: reference\ntitle: 原题\nimportance: 5\nmodified: " +
      modified +
      "\ncreated: 2026-09-01T00:00:00.000Z\nstrength: 6\nx-unknown: 保留\n---\n\n原正文🙂\n",
  );
}
function edits(overrides = {}) {
  return {
    type: "reference",
    title: "原题",
    importance: 5,
    modified,
    content: "原正文🙂",
    ...overrides,
  };
}
function fixedPlan(h, operations, origin = source) {
  const batchId = h.memoryCommitId(origin);
  const ops = operations.map(({ kind, before = null, after = null }, index) => {
    const opId = batchId + "/" + index;
    const fact = {
      version: 2,
      changeId: opId,
      ts: issuedAt,
      id: (after ?? before).row.id,
      scope: origin.scope,
      op: origin.kind === "rollback" ? "ROLLBACK" : kind,
    };
    if (origin.kind === "rollback") fact.targetChangeId = origin.key;
    for (const side of ["before", "after"]) {
      const snapshot = side === "before" ? before : after;
      if (snapshot !== null)
        fact[side + "_ref"] = {
          version: 1,
          batchId,
          opId,
          side,
          bytes: snapshot.bytes,
          sha256: snapshot.sha256,
        };
    }
    return {
      opId,
      kind,
      before,
      after,
      changedFields:
        kind === "UPDATE"
          ? [...h.changedMemoryFields(h.memorySnapshotBytes(before), h.memorySnapshotBytes(after))]
          : [],
      auditLine: JSON.stringify(fact) + "\n",
    };
  });
  const body = "# 固定报告\n来源：" + batchId + "\n完整差异元信息🙂\n";
  return {
    version: 1,
    source: { ...origin },
    batchId,
    issuedAt,
    ops,
    report:
      ops.length === 0 ? null : { name: "diff-v2-" + batchId + ".md", body, sha256: hash(body) },
  };
}
const copy = (value) => JSON.parse(JSON.stringify(value));
function rejectPlan(h, plan, change, message) {
  const candidate = copy(plan);
  change(candidate);
  assert.throws(() => h.decodeMemoryCommitPlan(JSON.stringify(candidate) + "\n"), message);
}

test("DDD19 S5-1a: full raw snapshots, canonical encoding and bounded plan validation", async () => {
  const h = await closed();
  try {
    let bytes = Buffer.from("\uFEFF" + raw().toString("utf8"));
    if (bytes.length % 3 === 0) bytes = Buffer.concat([bytes, Buffer.from("x")]);
    const original = Buffer.from(bytes),
      index = row();
    const snapshot = h.captureMemorySnapshot(bytes, index, logicalPath(index.id));
    assert.ok(h.memorySnapshotBytes(snapshot).equals(original));
    assert.deepEqual(copy(snapshot.row), index);
    assert.equal(snapshot.bytes, bytes.length);
    assert.equal(snapshot.base64, bytes.toString("base64"));
    assert.equal(snapshot.sha256, hash(bytes));
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.row));
    index.title = "caller later title";
    assert.equal(snapshot.row.title, "原题");
    assert.ok(bytes.equals(original));
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const position = snapshot.base64.length - (bytes.length % 3 === 1 ? 3 : 2);
    const noncanonical =
      snapshot.base64.slice(0, position) +
      alphabet[alphabet.indexOf(snapshot.base64[position]) | 1] +
      snapshot.base64.slice(position + 1);
    assert.ok(Buffer.from(noncanonical, "base64").equals(original));
    for (const invalid of [
      { ...snapshot, version: 2 },
      { ...snapshot, bytes: snapshot.bytes - 1 },
      { ...snapshot, sha256: "0".repeat(64) },
      { ...snapshot, base64: noncanonical },
      { ...snapshot, base64: snapshot.base64 + "\n" },
      { ...snapshot, row: { ...snapshot.row, id: "wrong-id" } },
      { ...snapshot, row: { ...snapshot.row, usage_count: -1 } },
      { ...snapshot, row: { ...snapshot.row, extraIndexField: "not known" } },
    ])
      assert.throws(() => h.memorySnapshotBytes(invalid));
    assert.throws(
      () => h.captureMemorySnapshot(Buffer.from([0xc3, 0x28]), row(), logicalPath("memory-one")),
      /UTF8/,
    );
    const empty = fixedPlan(h, []),
      payload = h.encodeMemoryCommitPlan(empty);
    assert.equal(h.decodeMemoryCommitPlan(payload).report, null);
    rejectPlan(h, empty, (value) => {
      value.version = 2;
    });
    assert.throws(() => h.decodeMemoryCommitPlan(payload.trimEnd()), /不完整/);
    assert.throws(() => h.decodeMemoryCommitPlan(payload + payload), /不完整/);
    assert.throws(() => h.decodeMemoryCommitPlan("x".repeat(64 * MiB) + "\n"), /64MiB/);
    const oversized = Buffer.alloc(16 * MiB + 1);
    assert.throws(
      () => h.captureMemorySnapshot(oversized, row(), logicalPath("memory-one")),
      /16MiB/,
    );
    assert.throws(() => h.readMemoryEditFields(oversized), /16MiB/);
    assert.equal(h.MEMORY_RAW_BYTES, 16 * MiB);
    // Exactly two valid 16MiB raw images, then one small image exceed the actual 32MiB aggregate.
    const large = Buffer.alloc(16 * MiB, 0x61);
    Buffer.from("---\nid: limit-one\n---\n").copy(large);
    const largeTwo = Buffer.from(large);
    Buffer.from("---\nid: limit-two\n---\n").copy(largeTwo);
    const a = h.captureMemorySnapshot(large, row("limit-one"), logicalPath("limit-one"));
    const b = h.captureMemorySnapshot(largeTwo, row("limit-two"), logicalPath("limit-two"));
    const small = h.captureMemorySnapshot(
      raw("limit-three"),
      row("limit-three"),
      logicalPath("limit-three"),
    );
    const tooMuch = fixedPlan(h, [
      { kind: "ADD", after: a },
      { kind: "ADD", after: b },
      { kind: "ADD", after: small },
    ]);
    const tooMuchPayload = JSON.stringify(tooMuch) + "\n";
    assert.ok(Buffer.byteLength(tooMuchPayload) < 64 * MiB);
    assert.throws(() => h.decodeMemoryCommitPlan(tooMuchPayload), /32MiB/);
    const one = fixedPlan(h, [{ kind: "ADD", after: small }]);
    rejectPlan(h, one, (value) => {
      value.ops = Array(65).fill(value.ops[0]);
    });
  } finally {
    h.done();
  }
});

test("DDD19 S5-1a: source, operation, fixed audit/report and UPDATE row ownership", async () => {
  const h = await closed();
  try {
    assert.equal(
      h.memoryCommitId(source),
      hash(JSON.stringify([source.kind, source.scope, source.key, source.version])),
    );
    assert.notEqual(
      h.memoryCommitId({ ...source, version: "sha256-v1:" + hash("next generation") }),
      h.memoryCommitId(source),
    );
    for (const invalid of [
      { ...source, scope: ".." },
      { ...source, key: "../source.jsonl" },
      { ...source, key: " source.jsonl" },
      { ...source, key: ".jsonl" },
      { ...source, version: "unknown-v2" },
      { ...source, kind: "unknown" },
    ])
      assert.throws(() => h.memoryCommitId(invalid));
    const beforeRaw = raw(),
      beforeRow = row();
    const afterRaw = h.patchMemoryCard(
      beforeRaw,
      edits({
        type: "procedure",
        title: "新题",
        importance: 9,
        modified: "2026-10-04T00:00:00.000Z",
        content: "新正文🙂",
      }),
    );
    const afterRow = {
      ...beforeRow,
      type: "procedure",
      title: "新题",
      importance: 9,
      modified: "2026-10-04T00:00:00.000Z",
    };
    const before = h.captureMemorySnapshot(beforeRaw, beforeRow, logicalPath(beforeRow.id));
    const after = h.captureMemorySnapshot(afterRaw, afterRow, logicalPath(afterRow.id));
    const added = h.captureMemorySnapshot(
      raw("added-card"),
      row("added-card"),
      logicalPath("added-card"),
    );
    const removed = h.captureMemorySnapshot(
      raw("deleted-card"),
      row("deleted-card"),
      logicalPath("deleted-card"),
    );
    const plan = fixedPlan(h, [
      { kind: "UPDATE", before, after },
      { kind: "ADD", after: added },
      { kind: "DELETE", before: removed },
    ]);
    const original = JSON.stringify(plan),
      payload = h.encodeMemoryCommitPlan(plan);
    const decoded = h.decodeMemoryCommitPlan(payload);
    assert.deepEqual(copy(decoded), copy(plan));
    assert.equal(JSON.stringify(plan), original);
    assert.equal(h.encodeMemoryCommitPlan(decoded), payload);
    assert.deepEqual(
      [...decoded.ops[0].changedFields],
      ["type", "title", "importance", "modified", "content"],
    );
    for (const key of Object.keys(beforeRow).filter(
      (key) => !["type", "title", "importance", "modified"].includes(key),
    ))
      assert.equal(decoded.ops[0].before.row[key], decoded.ops[0].after.row[key]);
    for (const value of [
      decoded,
      decoded.source,
      decoded.ops,
      decoded.ops[0],
      decoded.ops[0].changedFields,
      decoded.ops[0].before,
      decoded.ops[0].before.row,
      decoded.report,
    ])
      assert.ok(Object.isFrozen(value));
    plan.source.key = "later-source.jsonl";
    plan.report.body = "later proposed report";
    assert.equal(h.encodeMemoryCommitPlan(decoded), payload);
    assert.throws(() => {
      decoded.ops[0].after.row.title = "attempted mutation";
    }, TypeError);
    const valid = copy(decoded);
    rejectPlan(
      h,
      valid,
      (value) => {
        value.source.version = "sha256-v1:" + hash("unmatched");
      },
      /来源指纹/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        value.ops[0].opId += "-different";
      },
      /操作身份/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        value.ops[1].before = value.ops[1].after;
      },
      /before\/after/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        value.ops[1].after = value.ops[0].after;
      },
      /重复修改/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        value.ops[0].after.logicalPath = "projects/other/topics/memory-one.md";
      },
      /逻辑路径/,
    );
    for (const path of [
      "projects/project-one/topics/../memory-one.md",
      "projects/project-one/topics/sub/memory-one.md",
      "projects/project-one/topics/a\\b.md",
      "projects/project-one/topics/a:b.md",
    ])
      assert.throws(() => h.memorySnapshotBytes({ ...before, logicalPath: path }), /逻辑路径/);
    const user = h.captureMemorySnapshot(
      raw("user-card"),
      row("user-card", "user"),
      logicalPath("user-card", "user"),
    );
    assert.ok(h.memorySnapshotBytes(user).equals(raw("user-card")));
    for (const key of [
      "strength",
      "usage_count",
      "last_used",
      "manual",
      "created",
      "origin_session",
      "status",
      "replaced_by",
      "path",
      "topic",
    ])
      rejectPlan(
        h,
        valid,
        (value) => {
          value.ops[0].after.row[key] =
            typeof value.ops[0].after.row[key] === "number"
              ? key === "manual"
                ? 1
                : value.ops[0].after.row[key] + 1
              : "later unrelated value";
        },
        /无关原索引/,
      );
    const unchanged = fixedPlan(h, [{ kind: "UPDATE", before, after: before }]);
    rejectPlan(h, unchanged, (value) => {
      value.ops[0].after.row.title = "row-only change";
    });
    rejectPlan(h, valid, (value) => {
      value.ops[0].after.row.title = "not raw title";
    });
    const missingRaw = Buffer.from("---\nid: no-owned-fields\n---\n\n正文\n");
    const missingFields = h.captureMemorySnapshot(
      missingRaw,
      row("no-owned-fields"),
      logicalPath("no-owned-fields"),
    );
    const missingPlan = fixedPlan(h, [
      { kind: "UPDATE", before: missingFields, after: missingFields },
    ]);
    for (const field of ["type", "title", "importance", "modified"])
      rejectPlan(
        h,
        missingPlan,
        (value) => {
          value.ops[0].after.row[field] = field === "importance" ? 8 : "row-only change";
        },
        /索引字段变化/,
      );
    rejectPlan(
      h,
      valid,
      (value) => {
        value.ops[0].changedFields = ["content"];
      },
      /索引字段变化/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        value.ops[0].changedFields.reverse();
      },
      /变更字段/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        const fact = JSON.parse(value.ops[0].auditLine);
        fact.ts++;
        value.ops[0].auditLine = JSON.stringify(fact) + "\n";
      },
      /固定审计事实/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        const fact = JSON.parse(value.ops[0].auditLine);
        fact.after_ref.sha256 = "0".repeat(64);
        value.ops[0].auditLine = JSON.stringify(fact) + "\n";
      },
      /审计原像引用/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        const fact = JSON.parse(value.ops[0].auditLine);
        fact.padding = "x".repeat(256 * 1024);
        value.ops[0].auditLine = JSON.stringify(fact) + "\n";
      },
      /256KiB/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        value.report.name = "another-report.md";
      },
      /固定报告/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        value.report.body += "changed";
      },
      /固定报告/,
    );
    rejectPlan(
      h,
      valid,
      (value) => {
        value.report = null;
      },
      /固定报告/,
    );
    const rollback = fixedPlan(h, [{ kind: "UPDATE", before: after, after: before }], {
      kind: "rollback",
      scope: source.scope,
      key: valid.ops[0].opId,
      version: "rollback-generation-one",
    });
    assert.equal(
      JSON.parse(h.decodeMemoryCommitPlan(h.encodeMemoryCommitPlan(rollback)).ops[0].auditLine)
        .targetChangeId,
      valid.ops[0].opId,
    );
    rejectPlan(
      h,
      rollback,
      (value) => {
        const fact = JSON.parse(value.ops[0].auditLine);
        delete fact.targetChangeId;
        value.ops[0].auditLine = JSON.stringify(fact) + "\n";
      },
      /目标变更身份/,
    );
  } finally {
    h.done();
  }
});

test("DDD19 S5-1a: BOM, mixed newlines and unknown multiline metadata remain exact bytes", async () => {
  const h = await closed();
  try {
    const text =
      "\uFEFF---\r\nid: mixed-card\n# 原注释🙂\r\ntype:\treference\r\ntitle  :\t原题\nimportance: 05\r\nmodified: " +
      modified +
      "\nnotes: |\r\n  第一行\n  title: 这是未知多行的原文\r\n  第二行 # 未知多行\r\nflags:\n  keep: yes\r\n---\n\r\n原正文🙂\r\n\r\n";
    const before = Buffer.from(text),
      saved = Buffer.from(before);
    assert.ok(h.patchMemoryCard(before, edits()).equals(before));
    const titleOnly = h.patchMemoryCard(before, edits({ title: "新题" }));
    assert.ok(titleOnly.equals(Buffer.from(text.replace("title  :\t原题\n", "title  :\t新题\n"))));
    assert.deepEqual([...h.changedMemoryFields(before, titleOnly)], ["title"]);
    h.assertMemoryFieldEdit(before, titleOnly);
    const index = row("mixed-card");
    const snapshot = h.captureMemorySnapshot(before, index, logicalPath(index.id));
    assert.equal(snapshot.row.importance, 5);
    const noChange = fixedPlan(h, [{ kind: "UPDATE", before: snapshot, after: snapshot }]);
    assert.deepEqual(
      [...h.decodeMemoryCommitPlan(h.encodeMemoryCommitPlan(noChange)).ops[0].changedFields],
      [],
    );
    const bodyChange = h.patchMemoryCard(before, edits({ content: "正文更新🙂\n第二段" }));
    const expectedHeader = Buffer.from(text.slice(0, text.indexOf("---\n\r\n") + 4));
    assert.ok(bodyChange.subarray(0, expectedHeader.length).equals(expectedHeader));
    assert.equal(h.readMemoryEditFields(bodyChange).fields.content, "\r\n正文更新🙂\r\n第二段\r\n");
    assert.ok(bodyChange.toString("utf8").startsWith(text.slice(0, text.indexOf("---\n\r\n") + 4)));
    assert.ok(before.equals(saved));
    const missing = Buffer.from("---\nid: fields-added\nx-comment: preserved\n---\n\n正文\n");
    const inserted = h.patchMemoryCard(missing, edits({ content: "正文" }));
    assert.equal(
      inserted.toString("utf8"),
      "---\nid: fields-added\nx-comment: preserved\ntype: reference\ntitle: 原题\nimportance: 5\nmodified: " +
        modified +
        "\n---\n\n正文\n",
    );
    assert.ok(h.restoreMemoryCardFields(inserted, missing, inserted).equals(missing));
    const noClosingNewline = Buffer.from("---\nid: empty-body\n---");
    const filled = h.patchMemoryCard(noClosingNewline, edits({ content: "新的正文" }));
    assert.equal(h.readMemoryEditFields(filled).fields.content, "\n新的正文\n");
    assert.ok(h.restoreMemoryCardFields(filled, noClosingNewline, filled).equals(noClosingNewline));
  } finally {
    h.done();
  }
});

test("DDD19 S5-1a: restore only owned changes, retain later metadata and reject ambiguous fields", async () => {
  const h = await closed();
  try {
    const before = raw(),
      saved = Buffer.from(before);
    const after = h.patchMemoryCard(
      before,
      edits({ title: "新题", modified: "2026-10-04T00:00:00.000Z", content: "新正文🙂" }),
    );
    const savedAfter = Buffer.from(after);
    assert.deepEqual([...h.changedMemoryFields(before, after)], ["title", "modified", "content"]);
    assert.ok(h.restoreMemoryCardFields(after, before, after).equals(before));
    const later = Buffer.from(
      after
        .toString("utf8")
        .replace("strength: 6\n", "strength: 9\n")
        .replace("x-unknown: 保留\n", "x-unknown: 后来元信息\nusage_count: 11\n"),
    );
    const restored = h.restoreMemoryCardFields(later, before, after);
    assert.ok(
      restored.equals(
        Buffer.from(
          before
            .toString("utf8")
            .replace("strength: 6\n", "strength: 9\n")
            .replace("x-unknown: 保留\n", "x-unknown: 后来元信息\nusage_count: 11\n"),
        ),
      ),
    );
    for (const [needle, replacement] of [
      ["title: 新题", "title: 后来的题"],
      ["modified: 2026-10-04T00:00:00.000Z", "modified: 后来的时间"],
      ["新正文🙂", "后来的正文"],
    ]) {
      const changed = Buffer.from(after.toString("utf8").replace(needle, replacement));
      const unchanged = Buffer.from(changed);
      assert.throws(() => h.restoreMemoryCardFields(changed, before, after), /后续修改/);
      assert.ok(changed.equals(unchanged));
    }
    assert.throws(() => h.restoreMemoryCardFields(raw("wrong-id"), before, after), /稳定ID/);
    for (const text of [
      "---\nid: x\ntitle: first\ntitle: second\n---\n",
      "---\nid: x\nunknown:\n  title: nested\n---\n",
      "---\nid: x\ntitle: |\n  multiline\n---\n",
      "---\nid: x\ntitle: plain\n  continued scalar\n---\n",
      '---\nid: x\ntitle: "first\nsecond"\n---\n',
      "---\ntitle: missing id\n---\n",
      "---\nid: x\n",
      "id: x\n---\n",
    ])
      assert.throws(() => h.patchMemoryCard(Buffer.from(text), edits()));
    assert.throws(
      () => h.patchMemoryCard(before, edits({ title: "cannot\nbe scalar" })),
      /无效换行/,
    );
    assert.throws(
      () =>
        h.assertMemoryFieldEdit(
          before,
          Buffer.from(before.toString("utf8").replace("x-unknown: 保留", "x-unknown: changed")),
        ),
      /无关原文/,
    );
    assert.ok(before.equals(saved) && after.equals(savedAfter));
  } finally {
    h.done();
  }
});
