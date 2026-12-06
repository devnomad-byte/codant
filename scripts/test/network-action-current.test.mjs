// One NEW C2 collection. Real action source, finite original-owner IO boundaries.
import assert from "node:assert/strict";
import test from "node:test";
import { withNetworkActionSource } from "./fixtures/network-action-loader.mjs";

test("DDD27 S4 C actions retain original network identity across approval and final dispatch", async () => {
  await withNetworkActionSource(async ({ ports, load, raw }) => {
    const { NetworkAccess } = await load("packages/core/src/sandbox/network-access.ts");
    const { executeCommandActionResult } = await load("packages/core/src/ant/command-action.ts");
    const { executeHookAction } = await load("packages/core/src/ant/hook-action.ts");
    const { executeSkillImportAction } = await load("packages/core/src/ant/skill-import-action.ts");
    const { ToolReadOwner } = await load("packages/core/src/ant/tool-read.ts");
    const { runSkillGithubImporterEntry } = await load(
      "packages/core/src/skills/github-package.ts",
    );
    const approvals = [],
      begun = [],
      settled = [],
      dispatched = [],
      active = new Map(),
      grants = new Map();
    let approve,
      boundary,
      effects = 0;
    const makeNetwork = (mode = "full") =>
      ports.ownNetwork(new NetworkAccess({ mode }, "user_config", () => {}));
    const deps = (network) => {
      const fixture = {
        network,
        id: "finite-worker",
        workspaceRoot: ports.root,
        signal: undefined,
        proxyEnv: undefined,
        grants,
        approvalHandler: async (request) => {
          assert.ok(approvals.length < 12);
          approvals.push(request);
          approve?.();
          return "approved_for_session";
        },
        bashPolicy: async () => ({
          checkCommand: () => ({
            decision: "allow",
            reason: "Finite original policy",
            requiresApproval: false,
          }),
          checkArgv: () => ({
            decision: "allow",
            reason: "Finite original policy",
            requiresApproval: false,
          }),
        }),
        authority: {
          fence: () => undefined,
          declarationGate: () => undefined,
          scopeGate: () => undefined,
          async prepareScope(task, generation, locality) {
            assert.equal(task, "finite-task");
            assert.equal(generation, 7);
            assert.equal(locality, "global");
          },
          invalidateScope() {},
          beginToolActivity: () => 1,
          recordApprovalDenied: () => {},
          recordEffect(_task, _generation, _kind, actionId) {
            assert.ok(active.has(actionId));
            effects++;
            assert.ok(effects <= 8);
          },
          recordEffectOutcome(actionId, outcome) {
            assert.ok(active.has(actionId));
            assert.ok(["succeeded", "failed", "unknown"].includes(outcome));
          },
        },
        bus: {
          assertExecution(task, agent, generation) {
            assert.equal(task, "finite-task");
            assert.equal(agent, "finite-worker");
            assert.equal(generation, 7);
          },
          beginAction(task, identity, permit) {
            assert.equal(task, "finite-task");
            assert.equal(active.has(identity.actionId), false);
            active.set(identity.actionId, identity);
            begun.push({ identity, permit });
          },
          assertAction(task, identity) {
            assert.equal(task, "finite-task");
            assert.equal(active.get(identity.actionId)?.fingerprint, identity.fingerprint);
          },
          settleAction(task, identity) {
            assert.equal(task, "finite-task");
            assert.ok(active.delete(identity.actionId));
            settled.push(identity);
          },
        },
        sandbox: () => ({
          workspaceRoot: ports.root,
          async execute(command, options) {
            const importer =
              Array.isArray(command) &&
              command[0] === "/finite/node" &&
              command[1] === "--use-env-proxy" &&
              command.length === 3 &&
              command[2].endsWith("github-importer-entry.js");
            assert.ok(
              command === "git status" ||
                (Array.isArray(command) && JSON.stringify(command) === '["git","status"]') ||
                importer,
            );
            assert.strictEqual(options.network, network.binding);
            assert.equal(options.cwd, ports.root);
            assert.equal(typeof options.beforeSpawn, "function");
            boundary?.();
            options.beforeSpawn();
            dispatched.push({ command, options });
            return {
              outcome: importer ? "failed" : "succeeded",
              isError: importer,
              exitCode: importer ? 1 : 0,
              timedOut: false,
              denied: false,
              assemblyFailure: false,
              output: "Finite command receipt",
              stdout: "",
              stderr: "",
            };
          },
        }),
      };
      const execution = Object.freeze({
        assertFor(bus, task, agent, generation) {
          assert.equal(bus, fixture.bus);
          bus.assertExecution(task, agent, generation);
        },
      });
      return {
        ...fixture,
        getExecution: () => execution,
        getExecutionPermissionMode(candidate) {
          assert.equal(candidate, execution);
          return "confirm";
        },
      };
    };
    const first = makeNetwork(),
      second = makeNetwork();
    await Promise.all([first.ready, second.ready]);
    const firstResult = await executeCommandActionResult(
      deps(first),
      '{"command":"git status"}',
      "finite-task",
      7,
      "confirm",
    );
    const secondResult = await executeCommandActionResult(
      deps(second),
      '{"command":"git status"}',
      "finite-task",
      7,
      "confirm",
    );
    assert.equal(firstResult.isError, false);
    assert.equal(secondResult.isError, false);
    assert.equal(approvals.length, 2, "network full still uses original command approval");
    assert.equal(first.policyId, second.policyId);
    assert.notEqual(first.ownerId, second.ownerId);
    assert.notEqual(approvals[0].execution.fingerprint, approvals[1].execution.fingerprint);
    assert.equal(
      approvals[1].execution.grantId,
      undefined,
      "grant does not follow a replacement owner",
    );
    assert.strictEqual(dispatched[0].options.network, first.binding);
    assert.strictEqual(dispatched[1].options.network, second.binding);

    const revoked = makeNetwork();
    await revoked.ready;
    approve = () => revoked.close();
    await assert.rejects(
      executeCommandActionResult(
        deps(revoked),
        '{"command":"git status"}',
        "finite-task",
        7,
        "confirm",
      ),
      /已撤准入|已关闭/u,
    );
    assert.equal(begun.length, 2);
    assert.equal(dispatched.length, 2);
    approve = undefined;
    const finalOwner = makeNetwork();
    await finalOwner.ready;
    boundary = () => finalOwner.close();
    const rejected = await executeCommandActionResult(
      deps(finalOwner),
      '{"command":"git status"}',
      "finite-task",
      7,
      "confirm",
    );
    assert.equal(rejected.isError, true);
    assert.equal(settled.at(-1).outcome, "failed");
    assert.equal(dispatched.length, 2);
    boundary = undefined;

    const hook = await executeHookAction(
      deps(second),
      "finite-task",
      7,
      "confirm",
      { command: ["git", "status"] },
      { cwd: ports.root, session_id: "finite-session", hook_event_name: "PreToolUse" },
      { timeoutMs: 5000, signal: ports.signal() },
    );
    assert.equal(hook.outcome, "succeeded");
    assert.strictEqual(dispatched.at(-1).options.network, second.binding);
    assert.equal(approvals.at(-1).tool, "hook:PreToolUse");
    const source = { kind: "github", repo: "approved/fixture", ref: "main", path: "" };
    const context = {
      owner: new ToolReadOwner(),
      scope: Object.freeze({}),
      assertCurrent: () => {},
    };
    const adopt = () => ports.deny("unexpected importer material adoption");
    const importer = await executeSkillImportAction(
      deps(second),
      source,
      "finite-task",
      7,
      "confirm",
      context,
      adopt,
    );
    assert.equal(importer.isError, true);
    const importerInput = JSON.parse(dispatched.at(-1).options.hookInput.stdin);
    assert.equal(importerInput.network.mode, "full");
    assert.equal(importerInput.network.ownerId, second.ownerId);
    assert.equal(importerInput.network.policyId, second.policyId);
    assert.equal(approvals.at(-1).execution.fingerprint, begun.at(-1).identity.fingerprint);
    const off = makeNetwork("off");
    await off.ready;
    const priorDispatches = dispatched.length,
      priorApprovals = approvals.length;
    const refused = await executeSkillImportAction(
      deps(off),
      source,
      "finite-task",
      7,
      "confirm",
      context,
      adopt,
    );
    assert.equal(refused.isError, true);
    assert.equal(dispatched.length, priorDispatches);
    assert.equal(approvals.length, priorApprovals);

    const childEnv = { CODEANT_HOOK_EVENT: "skill-import", CODEANT_SESSION_ID: "finite-task" };
    ports.child(importerInput, { ...childEnv, no_proxy: "stale.example" }, "bun");
    await runSkillGithubImporterEntry();
    assert.match(ports.state.diagnostics.at(-1), /proxy-conflict/u);
    assert.equal(ports.state.transfers.length, 0);
    ports.child(importerInput, childEnv, "bun");
    await runSkillGithubImporterEntry();
    assert.equal(ports.state.transfers.length, 1);
    assert.equal(Object.hasOwn(ports.state.transfers[0].options, "proxy"), false);
    assert.match(ports.state.diagnostics.at(-1), /github-http/u);
    const legacy = Object.fromEntries(
      Object.entries(importerInput).filter(([name]) => name !== "network"),
    );
    ports.child(legacy, childEnv);
    await runSkillGithubImporterEntry();
    assert.match(ports.state.diagnostics.at(-1), /proxy-unavailable/u);
    assert.equal(ports.state.transfers.length, 1);

    assert.match(
      raw("packages/api/src/scout.ts"),
      /new SessionManager\(\{[\s\S]{0,1000}network: deps\.network/u,
    );
    assert.match(raw("packages/api/src/scout-worker.ts"), /network: config\.network/u);
    assert.match(raw("packages/core/src/ant/session-start.ts"), /network: this\.deps\.network/u);
    assert.match(raw("packages/core/src/ant/session.ts"), /new SessionStart\(deps,/u);
    assert.match(
      raw("packages/core/src/ant/session-headless.ts"),
      /this\.starter\.start\(canonical,/u,
    );
    assert.match(
      raw("packages/api/src/exec-runtime.ts"),
      /runtime\.sessions\.resumeHeadless[\s\S]{0,200}runtime\.sessions\.startHeadless/u,
    );
    assert.match(
      raw("packages/core/src/ant/worker.ts"),
      /new WorkerToolExecution\([\s\S]{0,2400}network: deps\.network/u,
    );
    assert.match(
      raw("packages/core/src/ant/worker-tool-execution.ts"),
      /executeCommandActionResult\([\s\S]{0,200}\.\.\.this\.deps/u,
    );
    assert.match(
      raw("packages/core/src/ant/worker-tool-execution.ts"),
      /executeWorkerHook\([\s\S]{0,120}\.\.\.this\.deps/u,
    );
    assert.match(
      raw("packages/core/src/ant/worker-hook-execution.ts"),
      /executeHookAction\(deps, taskId, generation, mode,/u,
    );
    assert.match(
      raw("packages/core/src/ant/skill-package-action.ts"),
      /executeSkillImportAction\(deps, source,/u,
    );
    assert.equal(active.size, 0);
    assert.equal(begun.length, settled.length);
    for (const network of ports.state.networks) await network.drain();
  });
});
