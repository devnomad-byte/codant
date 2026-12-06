// Actual controls, approval ALS and pure schemas; session/transport state is explicitly RAM-only.
// Read the fixed source/compiler closure only. No IPC, model, filesystem writes or cleanup.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const require = createRequire(import.meta.url),
  ts = require("typescript"),
  zod = require("zod");
assert.equal(ts.version, "5.9.3");
const sourceFiles = new Map([
  ...[
    "session-input-control",
    "scout-approvals",
    "approval-notice-protocol",
    "daily-protocol",
    "session-queue-facts",
    "session-queue-protocol",
    "daily-input-protocol",
    "permission-ceiling-protocol",
    "submission-protocol",
    "image-input-protocol",
    "command-rule-protocol",
  ].map((name) => [`./${name}.js`, new URL(`../src/${name}.ts`, import.meta.url)]),
  [
    "./file-attachment-schema.js",
    new URL("../../core/src/context/file-attachment-schema.ts", import.meta.url),
  ],
  ["./session-submission.js", new URL("../../core/src/bus/session-submission.ts", import.meta.url)],
  ["./permission.js", new URL("../../core/src/ant/permission.ts", import.meta.url)],
  ["./safe-command.js", new URL("../../core/src/ant/safe-command.ts", import.meta.url)],
  [
    "./session-guidance-schema.js",
    new URL("../../core/src/context/session-guidance-schema.ts", import.meta.url),
  ],
  [
    "./command-rule-schema.js",
    new URL("../../core/src/sandbox/command-rule-schema.ts", import.meta.url),
  ],
]);

async function fixture() {
  const context = createContext(
    { Error, TextEncoder, Buffer },
    { codeGeneration: { strings: false, wasm: false } },
  );
  const modules = new Map();
  // The bus fault type is a RAM stand-in; no task storage or approval requests are exercised.
  class BusStorageError extends Error {}
  for (const [name, values] of [
    ["zod", zod],
    ["node:async_hooks", { AsyncLocalStorage }],
    ["fixture:bus-failure", { BusStorageError }],
  ]) {
    modules.set(
      name,
      new SyntheticModule(
        Object.keys(values),
        function () {
          for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        },
        { context, identifier: name },
      ),
    );
  }
  for (const [name, file] of sourceFiles) {
    const source = ts.transpileModule(readFileSync(file, "utf8"), {
      fileName: file.pathname,
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
    }).outputText;
    modules.set(
      name,
      new SourceTextModule(source, {
        context,
        identifier: name,
        importModuleDynamically() {
          assert.fail("Dynamic import forbidden");
        },
      }),
    );
  }
  modules.set(
    "@codant/core/bus",
    new SourceTextModule(
      'export { sessionSubmissionSchema } from "./session-submission.js"; export { BusStorageError } from "fixture:bus-failure";',
      { context, identifier: "fixture:bus" },
    ),
  );
  modules.set("@codant/core/ant", modules.get("./permission.js"));
  modules.set("@codant/core/permission-mode", modules.get("./permission.js"));
  modules.set("@codant/core/file-attachment", modules.get("./file-attachment-schema.js"));
  modules.set("@codant/core/session-guidance", modules.get("./session-guidance-schema.js"));
  modules.set("@codant/core/command-rules/schema", modules.get("./command-rule-schema.js"));
  for (const entry of [
    "./session-input-control.js",
    "./scout-approvals.js",
    "./session-queue-facts.js",
  ]) {
    const module = modules.get(entry);
    if (module.status === "unlinked")
      await module.link((name) => {
        assert.ok(modules.has(name), `Unreviewed import: ${name}`);
        return modules.get(name);
      });
    if (module.status !== "evaluated") await module.evaluate({ timeout: 1000 });
  }
  assert.equal(context.process, undefined);
  assert.equal(context.setTimeout, undefined);
  const approvals = new (modules.get("./scout-approvals.js").namespace.ScoutApprovals)();
  for (const id of ["A", "B"])
    approvals.connect(id, () => assert.fail("No approval request expected"));
  const state = {
    eligible: true,
    mode: "auto",
    root: {
      path: "/ram/project",
      physical: "/ram/project",
      key: "/ram/project",
      entity: "inode:1:2",
    },
  };
  const sessions = {
    status(sessionId) {
      if (!["S", "T"].includes(sessionId)) throw new Error("Missing original session");
      return { sessionId, busy: false, permissionMode: state.mode };
    },
    inputSource(sessionId) {
      this.status(sessionId);
      return Object.freeze({ ...state.root, sessionId });
    },
  };
  const Controls = modules.get("./session-input-control.js").namespace.SessionInputControls;
  const make = (ownerId = "A", instanceId = "daemon-one") =>
    new Controls({
      sessions,
      approvals,
      ownerId,
      instanceId,
      eligible: () => state.eligible,
    });
  return {
    state,
    approvals,
    make,
    controls: make(),
    run: (fn) => approvals.run("A", fn),
    assertSameOrigin: modules.get("./session-queue-facts.js").namespace.assertSameQueueOrigin,
  };
}

test("S3c control requires its exact approval owner and cannot be copied across connections or sessions", async () => {
  const f = await fixture();
  const request = { sessionId: "S", permissionCeiling: "full" };
  assert.throws(() => f.controls.claim(request));
  assert.throws(() => f.run(() => f.controls.get("S")));
  assert.throws(() => f.approvals.run("B", () => f.controls.claim(request)));
  const grant = f.run(() => f.controls.claim(request));
  assert.equal(grant.permissionCeiling, "auto");
  assert.equal(Object.isFrozen(grant), true);
  assert.equal(Object.isFrozen(grant.origin.source), true);
  assert.strictEqual(
    f.run(() => f.controls.get("S")),
    grant,
  );
  assert.equal(
    f.run(() => f.controls.assert(grant)),
    "auto",
  );
  assert.throws(() => f.run(() => f.controls.assert({ ...grant })));
  assert.throws(() => f.run(() => f.controls.get("T")));
  for (const another of [f.make(), f.make("B"), f.make("A", "daemon-two")])
    assert.throws(() => f.run(() => another.assert(grant)));
  f.state.eligible = false;
  assert.throws(() => f.run(() => f.controls.claim(request)));
  assert.throws(() => f.run(() => f.controls.assert(grant)));
  f.state.eligible = true;
  assert.throws(() => f.approvals.runNonInteractive("A", () => f.controls.claim(request)));
  assert.throws(() =>
    f.approvals.runNonInteractive("A", () => f.approvals.run("A", () => f.controls.assert(grant))),
  );
});

test("S3c reclaims only narrow control, source identity stays bound and missing entity never proves dispatch", async () => {
  const f = await fixture();
  const request = { sessionId: "S", permissionCeiling: "full" };
  const first = f.run(() => f.controls.claim(request));
  assert.strictEqual(
    f.run(() => f.controls.claim(request)),
    first,
  );
  f.state.mode = "confirm";
  assert.equal(
    f.run(() => f.controls.assert(first)),
    "confirm",
  );
  assert.equal(
    f.run(() => f.controls.assert(first, "plan")),
    "plan",
  );
  const narrowed = f.run(() => f.controls.claim(request));
  assert.notStrictEqual(narrowed, first);
  assert.equal(narrowed.permissionCeiling, "confirm");
  assert.throws(() => f.run(() => f.controls.assert(first)));
  f.state.mode = "full";
  assert.strictEqual(
    f.run(() => f.controls.claim(request)),
    narrowed,
  );
  assert.equal(
    f.run(() => f.controls.assert(narrowed)),
    "confirm",
  );
  f.state.root.entity = "inode:1:3";
  assert.throws(() => f.run(() => f.controls.assert(narrowed)));
  assert.equal(narrowed.origin.source.entity, "inode:1:2");
  delete f.state.root.entity;
  const another = f.make();
  const unconfirmed = f.run(() => another.claim({ sessionId: "T", permissionCeiling: "confirm" }));
  assert.equal(
    f.run(() => another.assert(unconfirmed)),
    "confirm",
  );
  assert.throws(() => f.assertSameOrigin(unconfirmed.origin, unconfirmed.origin));
  // This is a capability/source check only: actual management, dispatch and Task remain S3 host work.
});

test("S3c captured async authority becomes invalid on disconnect or close without cancelling another owner", async () => {
  const f = await fixture();
  const request = { sessionId: "S", permissionCeiling: "confirm" };
  const grant = f.run(() => f.controls.claim(request));
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const original = f.run(async () => {
    await pending;
    return f.controls.assert(grant);
  });
  const rejected = assert.rejects(original);
  const other = f.make("B");
  const otherGrant = f.approvals.run("B", () => other.claim(request));
  f.approvals.disconnect("A");
  release();
  await rejected;
  assert.equal(
    f.approvals.run("B", () => other.assert(otherGrant)),
    "confirm",
  );
  other.close();
  other.close();
  assert.throws(() => f.approvals.run("B", () => other.assert(otherGrant)));
  assert.throws(() => f.approvals.run("B", () => other.claim(request)));
  const live = f.make("B");
  const liveGrant = f.approvals.run("B", () => live.claim(request));
  f.approvals.stop();
  assert.throws(() => f.approvals.run("B", () => live.assert(liveGrant)));
});
