// S3 NEW: unrelated actuators are DENY; real Worker/model loops and Skills are never replaced.
import assert from "node:assert/strict";
import * as path from "node:path";
import { workspaceRoot, worktreeRoot } from "./skills-runtime-fs.mjs";

export function installWorkerPorts({ state, deny, replace, RealmError }) {
  const core = (name, values) => replace(`packages/core/src/${name}.ts`, values);
  const roots = new Set([workspaceRoot, worktreeRoot]);
  const no = () => deny("unselected actuator");
  class BusStorageError extends RealmError {}
  class DelegateCancellationReceipt extends RealmError {}
  core("bus/command-draft", { BusStorageError });
  core("model/config", {
    async loadProjectConfig(file) {
      assert.ok([...roots].some((root) => file === path.join(root, "codant.toml")));
      state.configRoots.push(path.dirname(file));
      return { castes: { worker: "fixed", scout: "fixed" } };
    },
  });
  core("ant/context", {
    async discoverProjectDoc(root) {
      assert.ok(roots.has(root));
      return { content: "", files: [], truncated: false };
    },
  });
  core("ant/git-info", {
    async collectGitInfo(input) {
      const root = input.workspaceRoot;
      input.assertCurrent();
      input.signal?.throwIfAborted();
      assert.ok(roots.has(root));
      state.gitRoots.push(root);
      await state.gitHook?.(root);
      return undefined;
    },
    gitContextLine: no,
  });
  core("ant/git-tools", { gitToolSpecs: () => [] });
  core("ant/delegate", { delegateToolSpecs: () => [], DelegateCancellationReceipt });
  core("memory/store", {
    projectScope: (root) => {
      assert.ok(roots.has(root));
      return "fixture-project";
    },
  });
  core("ant/tools", {
    executeScoutTool: no,
    scoutToolSpecs: () => [
      {
        name: "read_file",
        description: "Finite fixture tool metadata",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ],
  });
  core("ant/worker-policy", { checkBashCommandPolicy: no, loadWorkerPolicyManager: no });
  core("sandbox/policy-manager", {
    ExecPolicyManager: function ExecPolicyManager() {
      no();
    },
  });
  core("sandbox/manager", {
    SandboxManager: function SandboxManager() {
      no();
    },
  });
  core("hooks", { hookEngine: no });
  core("ant/worker-tool-execution", {
    WorkerToolExecution: class {
      turnSearch;
      constructor(deps) {
        assert.ok(roots.has(deps.workspaceRoot));
        state.toolConstructions.push(deps);
      }
      writeDomainContext() {
        return undefined;
      }
      async executeWithHooksResult(name, args, options) {
        assert.equal(name, "read_file");
        assert.equal(args, '{"path":"fixture.txt"}');
        assert.ok(state.toolCalls.length < 8 && typeof options.taskId === "string");
        state.toolCalls.push({ name, args });
        await state.toolHook?.();
        return { output: "FIXED_READ_RESULT" }; // No file IO, mtime, write or authorization claim.
      }
      executeHook = no;
      beginMailboxTurn = no;
    },
  });
  const tasks = new Map();
  const task = (id, agentId, title = "$scope-proof", generation = 1) => {
    assert.ok(tasks.size < 16 && !tasks.has(id));
    const cell = {
      task: { id, title, acceptance: "finite skill request", status: "running", rootTaskId: id },
      lease: { agentId, generation },
      revoked: undefined,
    };
    tasks.set(id, cell);
    return cell;
  };
  const lookup = (id) => {
    assert.ok(tasks.has(id));
    return tasks.get(id);
  };
  const bus = {
    taskGet: lookup,
    delegationHistory: lookup,
    permissionCeilingForTask(id) {
      lookup(id);
      return undefined;
    },
    claim(id, agentId) {
      const cell = lookup(id);
      assert.equal(cell.lease.agentId, agentId);
      return cell.lease;
    },
    assertExecution(id, agentId, generation) {
      const cell = lookup(id);
      if (cell.revoked !== undefined) throw cell.revoked;
      assert.equal(cell.lease.agentId, agentId);
      assert.equal(cell.lease.generation, generation);
    },
    renew: no,
    deposit(id, agentId, generation, kind, amount, note) {
      this.assertExecution(id, agentId, generation);
      assert.equal(kind, "trail");
      assert.equal(amount, 1);
      assert.ok(note.startsWith("skill:"));
      assert.ok(state.busCalls.length < 32);
      state.busCalls.push({ id, agentId, generation, kind, amount, note });
    },
    executionSnapshot() {
      return { execution: undefined };
    },
  };
  const bound = Object.freeze({
    alias: "fixed",
    provider: "fixed",
    model: "fixed-model",
    contextWindow: 131072,
    maxOutputTokens: 256,
    wire: "openai-chat-completions",
  });
  const next = (request, mode) => {
    assert.ok(state.requests.length < 32 && state.plans.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(request.messages)) < 64 * 1024);
    request.signal?.throwIfAborted();
    const plan = state.plans.shift(),
      copy = JSON.parse(JSON.stringify(request));
    state.requests.push({ mode, request: copy });
    return plan;
  };
  const result = (plan) => ({
    text: plan.text ?? "Fixed answer",
    toolCalls: plan.tool
      ? [{ callId: "fixed-call", name: "read_file", arguments: '{"path":"fixture.txt"}' }]
      : [],
    finishReason: plan.tool ? "tool_use" : "stop",
    usage: { inputTokens: 100, outputTokens: 4 },
    model: bound.model,
  });
  const adapter = {
    async complete(received, request) {
      assert.equal(received, bound);
      const plan = next(request, "complete");
      await plan.afterRequest?.();
      request.signal?.throwIfAborted();
      return result(plan);
    },
    async *stream(received, request) {
      assert.equal(received, bound);
      const plan = next(request, "stream");
      await plan.afterRequest?.();
      request.signal?.throwIfAborted();
      const answer = result(plan);
      yield { kind: "text-delta", text: answer.text };
      for (const call of answer.toolCalls) yield { kind: "tool-call", call };
      yield { kind: "usage", usage: answer.usage };
      yield { kind: "finish", reason: answer.finishReason };
    },
  };
  const modelClient = {
    async bind(alias) {
      assert.equal(alias, "fixed");
      return bound;
    },
    adapterFor(value) {
      assert.equal(value, bound);
      return adapter;
    },
    async resolveWebSearch() {
      return { mode: "none", reason: "S3 no search" };
    },
    async readProjectDocConfig() {
      return {};
    },
  };
  const hooks = {
    entriesFor: () => [],
    snapshot: () => ({ unknown: 0 }),
    diagnose: no,
    async emit(name) {
      assert.ok(["turn_start", "turn_end"].includes(name));
      state.hooks.push(name);
      return [];
    },
  };
  const sink = {
    emit(value) {
      assert.ok(state.events.length < 1000);
      state.events.push(value);
    },
  };
  const memory = {
    readEnabled: true,
    async summaryFor(root) {
      assert.ok(roots.has(root));
      await state.summaryHook?.();
      return "";
    },
    async search(_query, scope) {
      assert.ok(["fixture-project", "user"].includes(scope));
      await state.searchHook?.();
      return [];
    },
  };
  return {
    task,
    tasks,
    bus,
    modelClient,
    memory,
    hooks,
    sink,
    release() {
      state.gitHook = undefined;
      state.summaryHook = undefined;
      state.searchHook = undefined;
      state.toolHook = undefined;
    },
  };
}
