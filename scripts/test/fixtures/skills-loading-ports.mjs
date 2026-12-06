// S4 unrelated IO/action ports only. WorkerToolExecution and all Skills remain real.
import assert from "node:assert/strict";
import * as path from "node:path";
import { workspaceRoot, worktreeRoot } from "./skills-loading-fs.mjs";
export function installLoadingPorts({ state, deny, replace, RealmError }) {
  const core = (name, values) => replace("packages/core/src/" + name + ".ts", values);
  const roots = new Set([workspaceRoot, worktreeRoot]),
    no = () => deny("unselected actuator");
  class BusStorageError extends RealmError {
    constructor(cause) {
      super("fixture storage failure", { cause });
      this.cause = cause;
    }
  }
  class DelegateCancellationReceipt extends RealmError {}
  core("bus/command-draft", { BusStorageError });
  core("model/config", {
    async loadProjectConfig(file) {
      assert.ok([...roots].some((root) => file === path.join(root, "codant.toml")));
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
      await state.gitHook?.();
      return undefined;
    },
    gitContextLine: no,
  });
  core("ant/git-tools", { gitToolSpecs: () => [], executeGitTool: no });
  core("ant/delegate", {
    delegateToolSpecs: () => [],
    executeDelegateTool: no,
    DelegateCancellationReceipt,
  });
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
        description: "Existing readonly metadata; execution is DENY in this fixture.",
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
  for (const [name, exported] of [
    ["ant/file-action", "executeFileActionResult"],
    ["ant/command-action", "executeCommandActionResult"],
    ["ant/mcp-action", "executeMcpActionResult"],
    ["ant/hook-action", "executeHookAction"],
    ["search/kimi", "executeKimiWebSearch"],
  ])
    core(
      name,
      name === "ant/mcp-action" ? { [exported]: no, preflightMcpAction: no } : { [exported]: no },
    );
  core("search/kimi-input", { parseKimiSearchArgs: no, validateKimiSearchSettings: no });
  core("ant/exec-tools", { executeWebFetch: no, webFetchTarget: no });
  core("ant/patch-format", { parsePatch: no });
  const tasks = new Map();
  const task = (id, agentId, title = "请按照索引选择技能", generation = 1) => {
    assert.ok(tasks.size < 24 && !tasks.has(id));
    const cell = {
      task: { id, title, acceptance: "finite S4 skill proof", status: "running", rootTaskId: id },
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
      assert.match(note, /^skill:/);
      assert.ok(state.busCalls.length < 128);
      state.busCalls.push({ id, agentId, generation, note });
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
    assert.ok(state.requests.length < 64 && state.plans.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(request.messages)) < 256 * 1024);
    request.signal?.throwIfAborted();
    const plan = state.plans.shift();
    state.requests.push({ mode, request: JSON.parse(JSON.stringify(request)) });
    return typeof plan === "function" ? plan(request) : plan;
  };
  const result = (plan) => ({
    text: plan.text ?? "Fixed answer",
    toolCalls: plan.calls ?? [],
    finishReason: plan.calls?.length ? "tool_use" : "stop",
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
      return { mode: "none", reason: "S4 fixed no search" };
    },
    async readProjectDocConfig() {
      return {};
    },
  };
  const hooks = {
    entriesFor: () => [],
    snapshot: () => ({ unknown: 0 }),
    diagnose: no,
    enabled: true,
    async emit(name) {
      assert.ok(["turn_start", "turn_end"].includes(name));
      return [];
    },
    async preToolUse(payload, execute) {
      assert.equal(typeof execute, "function");
      assert.ok(state.hooks.length < 128);
      state.hooks.push({ phase: "pre", ...payload });
      await state.preHook?.(payload);
      return { blocked: false };
    },
    async postToolUse(payload, execute) {
      assert.equal(typeof execute, "function");
      state.hooks.push({ phase: "post", ...payload });
      return state.postHook?.(payload);
    },
  };
  const sink = {
    emit(value) {
      assert.ok(state.events.length < 2000);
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
    hooks,
    sink,
    memory,
    BusStorageError,
    release() {
      for (const key of ["gitHook", "summaryHook", "searchHook", "preHook", "postHook"])
        state[key] = undefined;
    },
  };
}
