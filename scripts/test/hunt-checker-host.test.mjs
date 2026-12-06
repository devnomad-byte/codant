// Component ports only: original Host/Plan/Files/Execution registrar, no checker/native/model execution.
// Node/adapter/library fixture bytes are never executed; candidate, policy and Sandbox peers are substitutes.
// Node's default adapter lookup is VM-remapped to these inert physical files; this is not packaging proof.
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as io from "node:fs/promises";
import { createRequire } from "node:module";
import * as path from "node:path";
import test from "node:test";
import * as url from "node:url";
import { getSystemErrorMap } from "node:util";
import {
  corePorts,
  createSourceLoader,
  deny,
  sourceUrl,
} from "../../packages/api/test/fixtures/source-vm.mjs";

const adapters = [
  "hunt-check-bootstrap.js",
  "hunt-check-typescript.js",
  "hunt-check-eslint.js",
  "hunt-check-vitest.js",
  "hunt-check-artifact.js",
  "hunt-check-dependency-hook.js",
  "../platform.js",
  "hunt-check-vitest-setup.js",
  "hunt-check-adapter-files.js",
];
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const inside = (root, name) => {
  const rel = path.relative(root, name);
  return rel !== "" && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
};
const plain = (value) => JSON.parse(JSON.stringify(value));

async function fixture() {
  const parent = fs.realpathSync.native(
    path.resolve(url.fileURLToPath(new URL("../../", import.meta.url)), ".."),
  );
  const base = fs.realpathSync.native(
    await io.mkdtemp(path.join(parent, "codant-checker-component-")),
  );
  assert.equal(path.dirname(base), parent);
  assert.ok(path.basename(base).startsWith("codant-checker-component-"));
  const root = path.join(base, "checker-runtime"),
    files = new Map(),
    handles = [],
    owners = [];
  const checked = (name) => {
    assert.ok(inside(base, String(name)), `fixture boundary: ${String(name)}`);
    return name;
  };
  const put = async (name, bytes) => {
    const target = checked(path.join(base, name));
    await io.mkdir(path.dirname(target), { recursive: true });
    await io.writeFile(target, bytes, { flag: "wx" });
    if (inside(root, target))
      files.set(path.relative(root, target).split(path.sep).join("/"), Buffer.from(bytes));
    return target;
  };
  const json = (name, value) => put(name, JSON.stringify(value));
  const executable = await put("codant.exe", "fixture executable, never launched");
  const node = await put(
    `checker-runtime/runtime/${process.platform === "win32" ? "node.exe" : "node"}`,
    "fixture Node, never launched",
  );
  await io.chmod(node, 0o755);
  await json("checker-runtime/package.json", {
    name: "@codant/core",
    version: "0.0.1",
    type: "module",
  });
  for (const name of adapters)
    await put(path.join("checker-runtime/dist/ant", name), `// inert ${name}\n`);
  const npmFolder = "checker-runtime/runtime/node_modules/npm";
  await json(npmFolder + "/package.json", { name: "npm", version: "11.16.0" });
  const npm = await put(npmFolder + "/bin/npm-cli.js", "// inert npm\n");
  await put(npmFolder + "/lib/cli.js", "// inert npm implementation\n");
  for (const [name, version] of [
    ["typescript", "5.9.3"],
    ["eslint", "9.39.5"],
    ["vitest", "5.0.5"],
  ]) {
    // prettier-ignore
    await json(`checker-runtime/node_modules/${name}/package.json`, { name, version,
      exports: { ".": "./index.js", "./node": "./index.js", "./package.json": "./package.json" } });
    await put(`checker-runtime/node_modules/${name}/index.js`, `// inert ${name}\n`);
  }
  const semantic = path.join(base, "project"),
    baseline = path.join(base, "worker"),
    candidate = path.join(base, "candidate"),
    artifact = path.join(base, "artifact");
  for (const name of [semantic, baseline, candidate, path.join(artifact, "checks")])
    await io.mkdir(name, { recursive: true });
  for (const scene of ["project", "worker", "candidate"]) {
    await put(`${scene}/a.txt`, "original input\n");
    await json(`${scene}/package.json`, { scripts: { verify: "fixture command, never executed" } });
  }
  const program = await put("program", "fixture user command, never launched");
  const definitions = [
    { id: "artifact", checker: "artifact", conditions: [{ path: "a.txt" }] },
    { id: "types", checker: "typescript", tsconfigs: ["a.txt"] },
    { id: "eslint", checker: "eslint", files: ["a.txt"] },
    { id: "vitest", checker: "vitest", files: ["a.txt"] },
    { id: "argv", checker: "command", argv: [program, "original argument"], output_paths: [] },
    { id: "npm", checker: "command", script: "verify", output_paths: [] },
  ].map((value) => ({
    ...value,
    project_roots: [semantic],
    input_paths: ["a.txt"],
    timeout_ms: 1000,
  }));
  const configSource = await put("trusted.json", JSON.stringify(definitions));
  // prettier-ignore
  const identity = Object.freeze({ taskId: "component-task", rootTaskId: "component-task",
    agentId: "component-agent", generation: 1, semanticRoot: semantic });
  // prettier-ignore
  const manifest = {
    schemaVersion: 1, source: "codant-checker-runtime", packageVersion: "0.0.1",
    platform: process.platform, arch: process.arch, nodeVersion: "v24.18.0", npmVersion: "11.16.0",
    packageManager: "pnpm@10.34.5", lockfileSHA256: "a".repeat(64), links: [],
    libraries: Object.fromEntries(["typescript", "eslint", "vitest"].map((name) => [name,
      { entry: `node_modules/${name}/index.js`, package: `node_modules/${name}/package.json` }])),
    files: [...files].map(([name, bytes]) => ({ path: name, bytes: bytes.length,
      sha256: sha(bytes), mode: fs.lstatSync(path.join(root, name)).mode })),
  };
  const manifestPath = await put("checker-runtime/manifest.json", JSON.stringify(manifest));
  const rewriteManifest = async (value) => {
    state.manifest = value;
    const bytes = Buffer.from(JSON.stringify(value));
    await io.writeFile(manifestPath, bytes);
    return sha(bytes);
  };
  const realpath = async (name) => {
    const mapped = adapters.find(
      (adapter) =>
        url.fileURLToPath(new URL(adapter, sourceUrl("core/ant/hunt-check-plan"))) === name,
    );
    return io.realpath(checked(mapped === undefined ? name : path.join(root, "dist/ant", mapped)));
  };
  const open = async (name, flags) => {
    const original = await io.open(checked(name), flags);
    const held = { original, closeCalls: 0, firstClose: undefined };
    handles.push(held);
    return new Proxy(original, {
      get(target, key) {
        if (key === "close")
          return () => {
            held.closeCalls++;
            return (held.firstClose ??= original.close());
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  let observe;
  class Sandbox {
    constructor(options) {
      this.options = options;
      this.workspaceRoot = options.workspaceRoot;
    }
    async execute(command, options) {
      assert.equal(options.ownedProcess.snapshot.childRecorded, false);
      options.ownedProcess.notStarted(sentinel);
      assert.equal(options.ownedProcess.failure, sentinel);
      observe(this.options, command);
      throw sentinel;
    }
    dispose() {
      this.closed = true;
    }
    async drain() {
      assert.equal(this.closed, true);
    }
    assertSettled() {
      assert.equal(this.closed, true);
    }
  }
  const sentinel = new Error("component Sandbox refuses physical dispatch");
  const loader = createSourceLoader(),
    requireCalls = [],
    whichCalls = [];
  // prettier-ignore
  const vmProcess = { execPath: executable, version: "v24.18.0", platform: process.platform,
    arch: process.arch, versions: { node: "24.18.0", bun: "1.4.3" },
    env: { PATH: "fixture-path" }, cwd: () => base };
  const ports = corePorts({
    lstat: (name, options) => io.lstat(checked(name), options),
    open,
    realpath,
    mkdir: (name, options) => io.mkdir(checked(name), options),
    opendir: (name, options) => io.opendir(checked(name), options),
    readlink: (name) => io.readlink(checked(name)),
    symlink: deny,
  });
  // prettier-ignore
  ports.set("node:fs", {
    constants: fs.constants,
    lstatSync: (name, options) => fs.lstatSync(checked(name), options),
    realpathSync: Object.assign(deny, { native: (name) => fs.realpathSync.native(checked(name)) }),
    existsSync: deny, accessSync: deny, readFileSync: deny, fstatSync: deny, openSync: deny, readSync: deny,
  });
  ports.set("node:module", {
    createRequire: (anchor) => {
      requireCalls.push(anchor);
      return createRequire(anchor);
    },
  });
  ports.set("node:url", url);
  ports.set("node:util", { getSystemErrorMap });
  ports.set("node:crypto", crypto);
  const forbidden = ["spawn", "spawnSync", "exec", "execFile", "fork"];
  ports.set("node:child_process", Object.fromEntries(forbidden.map((key) => [key, deny])));
  ports.set("which", {
    default: async (selected) => {
      whichCalls.push(selected);
      return selected === "npm" ? npm : program;
    },
  });
  ports.set(sourceUrl("core/model/config"), {
    parseUserConfig: (bytes) => ({ hunt_checks: JSON.parse(bytes) }),
  });
  ports.set(sourceUrl("core/ant/write-domain"), { refreshWriteDomain: () => {} });
  ports.set(sourceUrl("core/ant/safe-command"), { isSafeCommand: deny });
  ports.set(sourceUrl("core/ant/hunt-check-report"), { readHuntCheckReport: deny });
  ports.set(sourceUrl("core/sandbox/manager"), { SandboxManager: Sandbox });
  ports.set(sourceUrl("core/sandbox/linux-network-artifact"), { OriginalNativeFd: deny });
  const modules = await loader.sourceGraph(
    [
      ["HuntCheckerHost", "core/ant/hunt-checker-host"],
      ["HuntCheckPlan", "core/ant/hunt-check-plan"],
      ["HuntCheckFiles", "core/ant/hunt-check-files"],
      ["HuntCheckExecution", "core/ant/hunt-check-execution"],
      ["SandboxMetadataLayout", "core/sandbox/metadata-layout"],
      ["buildBwrapArgs", "core/sandbox/linux-sandbox"],
    ],
    ports,
    { process: vmProcess, Error, AggregateError },
  );
  const makePlan = (ids, host) => {
    const filesOwner = new modules.HuntCheckFiles({
      signal: new AbortController().signal,
      assertCurrent() {},
      progress() {},
    });
    owners.push(filesOwner);
    // prettier-ignore
    const issuer = new modules.HuntCheckPlan({ files: filesOwner,
      config: { configSource, huntChecks: definitions }, checkIds: ids, identity,
      artifactId: "component-artifact", semanticRoot: semantic, baselineExecutionRoot: baseline,
      assertCurrent() {}, assertBaseline() {},
      ...(host === undefined ? {} : { checkerHost: host }),
    });
    return { filesOwner, issuer };
  };
  // prettier-ignore
  const state = { ...modules, base, root, node, npm, program, semantic, candidate, artifact, identity,
    manifest, expected: sha(Buffer.from(JSON.stringify(manifest))),
    definitions, rewriteManifest, handles, owners, loader, vmProcess, requireCalls, whichCalls,
    makePlan, sentinel, checked };
  return Object.assign(state, {
    observe: (fn) => {
      observe = fn;
    },
    async close() {
      const errors = [];
      for (const owner of owners)
        try {
          await owner.finish();
        } catch (error) {
          errors.push(error);
        }
      for (const held of handles)
        try {
          await (held.firstClose ??= held.original.close());
        } catch (error) {
          errors.push(error);
        }
      if (errors.length)
        throw new AggregateError(errors, "component original FD closure failed; keep fixture");
      assert.equal(fs.realpathSync.native(base), base);
      assert.equal(path.dirname(base), parent);
      assert.ok(path.basename(base).startsWith("codant-checker-component-"));
      await io.rm(base, { recursive: true });
    },
  });
}

test("DDD29 checker runtime component selection and refusal retain original IO", async (t) => {
  const f = await fixture();
  const isSentinel = (error) => error === f.sentinel;
  let failure;
  try {
    await t.test("host refuses invalid identity, metadata and layout", async () => {
      await assert.rejects(f.HuntCheckerHost.open("unknown"), /manifest身份/);
      await assert.rejects(f.HuntCheckerHost.open("0".repeat(64)), /不属于该构建/);
      const original = f.manifest;
      f.expected = await f.rewriteManifest({
        ...original,
        platform: process.platform === "win32" ? "linux" : "win32",
      });
      await assert.rejects(f.HuntCheckerHost.open(f.expected), /目标OS/);
      f.expected = await f.rewriteManifest({ ...original, nodeVersion: "v20.0.0" });
      await assert.rejects(f.HuntCheckerHost.open(f.expected));
      const libraries = structuredClone(original.libraries);
      libraries.typescript.entry = "../outside.js";
      f.expected = await f.rewriteManifest({ ...original, libraries });
      await assert.rejects(f.HuntCheckerHost.open(f.expected), /库入口不属于/);
      f.expected = await f.rewriteManifest(original);
      const source = f.checked(path.join(f.root, "dist/ant/hunt-check-artifact.js")),
        retired = f.checked(path.join(f.base, "retired-adapter"));
      await io.rename(source, retired);
      try {
        await assert.rejects(f.HuntCheckerHost.open(f.expected), { code: "ENOENT" });
      } finally {
        await io.rename(retired, source);
      }
    });
    const host = await f.HuntCheckerHost.open(f.expected);
    await t.test("host selects all five kinds and keeps explicit argv", async () => {
      assert.throws(() => f.HuntCheckerHost.assert({ ...host }), /原宿主发行对象/);
      assert.throws(() => f.makePlan(["artifact"]), /Bun宿主未装配/);
      const ids = f.definitions.map(({ id }) => id);
      const { issuer } = f.makePlan(ids, host);
      const plan = await issuer.freeze();
      const kinds = [...new Set(plan.checks.map((check) => check.definition.checker))];
      assert.equal(kinds.sort().join(","), "artifact,command,eslint,typescript,vitest");
      for (const check of plan.checks) {
        assert.equal(check.runtime.node.path, f.node);
        assert.equal(check.runtime.nodeVersion, "v24.18.0");
        assert.equal(check.runtime.adapter.length, 9);
      }
      assert.deepEqual(
        plain(plan.checks.find(({ definition }) => definition.id === "argv").command),
        [f.program, "original argument"],
      );
      const script = plan.checks.find(({ definition }) => definition.id === "npm");
      assert.deepEqual(plain(script.command), [f.node, f.npm, "run", "verify"]);
      assert.equal(script.script.npmCli.path, f.npm);
      assert.equal(
        script.script.npmPackage.path,
        path.join(f.root, "runtime/node_modules/npm/package.json"),
      );
      assert.deepEqual(f.whichCalls, [f.program]);
      await issuer.verify(plan);
    });
    await t.test("Node keeps its runtime and binds original npm", async () => {
      f.vmProcess.versions = { node: "24.18.0" };
      const { issuer } = f.makePlan(["artifact", "npm"]);
      const plan = await issuer.freeze();
      assert.equal(plan.checks[0].runtime.node.path, f.vmProcess.execPath);
      assert.equal(f.requireCalls.at(-1), sourceUrl("core/ant/hunt-check-plan"));
      assert.deepEqual(plain(plan.checks[1].command), [f.npm, "run", "verify"]);
      assert.equal(
        path.dirname(plan.checks[1].script.npmPackage.path),
        path.dirname(path.dirname(f.npm)),
      );
      await issuer.verify(plan);
      const saved = await io.readFile(f.npm);
      await io.appendFile(f.npm, "// changed after freeze\n");
      try {
        await assert.rejects(issuer.verify(plan), /原检查输入版本已变化/);
      } finally {
        await io.writeFile(f.npm, saved);
      }
    });
    // Reissue after the deliberate npm edit; original earlier host/Plan correctly remain invalid.
    const currentHost = await f.HuntCheckerHost.open(f.expected);
    await t.test("Execution registers current resources before refusal", async () => {
      const { issuer, filesOwner } = f.makePlan(["artifact", "npm", "argv"], currentHost),
        plan = await issuer.freeze();
      for (const check of plan.checks) {
        // These peer records do not claim a production candidate issuer or certificate.
        // prettier-ignore
        const candidate = { identity: f.identity, artifactId: "component-artifact",
            candidateRoot: f.candidate, sha256: "b".repeat(64), async check() {} };
        // prettier-ignore
        const root = {
            purpose: "check", candidate, identity: f.identity, artifactId: candidate.artifactId,
            executionRoot: f.candidate, semanticRoot: f.semantic, sha256: candidate.sha256,
            rootVersion: {}, necessaryReadRoots: [f.candidate],
            necessaryWriteRoots: [f.candidate], assertCurrent() {},
          };
        const assertCandidate = (value) => assert.equal(value, candidate),
          assertRoot = (value) => assert.equal(value, root);
        const settlements = [];
        // prettier-ignore
        const execution = new f.HuntCheckExecution({
              bus: { beginAction() {}, assertAction() {}, settleAction: (_id, receipt) => settlements.push(receipt) },
              artifact: { dir: f.artifact, identity: f.identity, artifactId: candidate.artifactId },
              execution: { signal: new AbortController().signal,
                recordApprovalDenied: deny, recordEffect() {}, recordEffectOutcome() {} },
              getMode: () => "full",
              policy: async () => ({ checkArgv: () => ({ decision: "allow" }), checkCommand: deny }),
              declaration: { kind: "workspace", root: f.semantic },
              writeScope: { acquireTargets: deny },
              files: filesOwner, plan: issuer,
              dependencies: { prepare: deny, assert: deny, verify: deny },
              checkerHost: currentHost,
              assertCurrent() {}, assertCandidate, assertCandidateCheck: assertRoot,
              appendEvidence() {}, progress() {},
            });
        let layout, scope;
        f.observe((options, command) => {
          scope = options.executionScope;
          assert.equal(scope.root, root);
          assert.equal(scope.checker, execution);
          layout = new f.SandboxMetadataLayout(f.candidate, scope);
          const roots = [...f.HuntCheckExecution.readRoots(execution, root)];
          assert.equal(roots.includes(f.base), false);
          assert.equal(roots.includes(f.semantic), false);
          assert.throws(() => f.HuntCheckExecution.readRoots({}, root), /原执行issuer/);
          assert.throws(
            () => f.HuntCheckExecution.readRoots(execution, { ...root }),
            /同原candidate/,
          );
          // prettier-ignore
          const environment = { NODE_OPTIONS: "--require untrusted", Node_Path: "untrusted",
              npm_config_node_options: "--import untrusted", LD_PRELOAD: "untrusted",
              DYLD_INSERT_LIBRARIES: "untrusted", PATH: "original-path", SAFE: "kept" };
          const actual = f.HuntCheckExecution.environment(execution, root, environment);
          assert.deepEqual(plain(command), plain(check.command));
          if (check.definition.id === "argv") {
            assert.equal(actual, environment);
            assert.deepEqual(roots, [f.program]);
          } else {
            assert.equal(layout.readOnlyRoots.includes(f.root), true);
            assert.equal(actual.SAFE, "kept");
            assert.equal(
              Object.keys(actual).some((name) =>
                /^(?:NODE_|npm_config_node_options|LD_|DYLD_)/iu.test(name),
              ),
              false,
            );
            if (check.script === null)
              assert.equal(
                roots.some((name) => name.endsWith(".invocation.json")),
                true,
              );
            else {
              assert.equal(roots.includes(path.dirname(check.script.npmPackage.path)), true);
              assert.equal(actual.PATH, path.dirname(f.node) + path.delimiter + "original-path");
            }
          }
        });
        await assert.rejects(
          execution.run(plan, check, candidate, root, path.join(f.artifact, "checks")),
          isSentinel,
        );
        assert.equal(settlements.length, 1);
        assert.equal(settlements[0].outcome, "notDispatched");
        assert.throws(() => scope.assert(), isSentinel);
        assert.throws(() => layout.assertCurrent(), isSentinel);
        assert.throws(() => f.HuntCheckExecution.readRoots(execution, root), /已撤销/);
        await execution.drain();
        execution.assertPhysicalSettled();
      }
    });
    await t.test("Linux restores declared tmp reads without dispatch", () => {
      const args = f.buildBwrapArgs({
        command: ["fixed-node", "fixed-bootstrap"],
        mode: "read-only",
        cwd: "/tmp/component/project",
        readOnlySubpaths: ["/tmp/component/call.json", "/tmp/component/runtime", "/opt/fixed"],
      });
      const binds = args.flatMap((value, at) =>
        value === "--ro-bind" ? [args.slice(at, at + 3)] : [],
      );
      assert.deepEqual(plain(binds), [
        ["--ro-bind", "/", "/"],
        ["--ro-bind", "/tmp/component/project", "/tmp/component/project"],
        ["--ro-bind", "/tmp/component/call.json", "/tmp/component/call.json"],
        ["--ro-bind", "/tmp/component/runtime", "/tmp/component/runtime"],
      ]);
      assert.ok(args.includes("--unshare-net"));
      assert.equal(args.includes("--bind"), false);
    });
    for (const owner of f.owners) await owner.finish();
    assert.ok(f.handles.length > 0);
    for (const held of f.handles) {
      assert.equal(held.closeCalls, 1);
      assert.ok(held.firstClose);
      await held.firstClose;
    }
    assert.ok(f.loader.inventory().sources.length < 16, "bounded component source graph");
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await f.close();
    } catch (close) {
      throw failure === undefined
        ? close
        : new AggregateError([failure, close], "component body and original closure failed", {
            cause: failure,
          });
    }
  }
});
