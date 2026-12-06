// DDD21 S3a only: three NEW related consumers; root is the sole executor.
// Actual factory/Registry/Runtime/Worker/ModelClient.bind and history/read owners stay real.
// Provider replies, project documents, memory storage and all filesystem IO are finite substitutes.
// The original pure projectScope is projected, not the MemoryStore/DB lifecycle.
// Native commands, worktrees, hooks, MCP and web remain DENY; original using/finally is unchanged.
import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";

import {
  dir,
  outcome,
  plain,
  rawTaskRecords,
  receive,
  until,
  using,
  workspaceRoot,
} from "./default-task-executor.test.mjs";

const isolation = { roles: true, subtaskWorktreeDeclined: true };
const scoutModel = "actual-role-scout-model";
const reads = ["glob", "grep", "list_dir", "memory_read", "memory_search", "read_file"];
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));
const call = (name, args, id = name) => ({
  callId: "owned-role-" + id,
  name,
  arguments: JSON.stringify(args),
});
const scoutResult = (h, text, calls = [], extra = {}) => ({
  ...h.result(text, calls),
  model: scoutModel,
  ...extra,
});
const messages = (h, id) => rawTaskRecords(h, id).map((record) => record.message);

function scoutRequest(request, expectProjectDoc = true) {
  assert.deepEqual(plain((request.tools ?? []).map((tool) => tool.name).sort()), reads);
  assert.equal(request.nativeSearchContinuation, undefined);
  const system = request.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  assert.match(system, /侦察蚁（scout）/);
  assert.doesNotMatch(system, /所有操作已批准|workspace 内的文件修改已自动批准/);
  if (expectProjectDoc) assert.match(system, /Owned Map project document/);
}

async function factory(h) {
  const filename = path.join(dir, "config.toml");
  h.configFiles.set(
    filename,
    h.configFiles.get(filename) +
      `
[models.role-scout]
provider="fixture"
model="${scoutModel}"
[scheduler]
max_parallel_ants=3
threshold_persist=false
`,
  );
  h.configFiles.set(
    path.join(workspaceRoot, "codant.toml"),
    '[castes]\nworker="fixture"\nscout="role-scout"\n',
  );
  const value = await h.factory();
  assert.equal(value.swarm.modelClient, h.state.factoryModelClients[0]);
  assert.ok(h.state.actualRegistry);
  return { factory: value, runtime: value.swarm.scoutRuntime, bus: value.swarm.bus };
}

async function rootHunt(h, owned, title, plan) {
  h.state.modelPlans.push(plan);
  const card = owned.bus.submit({ title });
  owned.runtime.runHunt(card.id, workspaceRoot);
  const originalOwner = h.state.taskOwner?.capture(card.id);
  assert.ok(originalOwner);
  await until(() => originalOwner.identity !== undefined);
  return { id: card.id, owner: originalOwner };
}

async function closeFamily(h, owned, root, gates = []) {
  const originalOwners = h.state.taskOwner.taskIds.map((id) => h.state.taskOwner.capture(id));
  await h.own(owned.runtime.cancelHunt(root, "Normal-body original role fixture cancellation"));
  for (const gate of gates) gate.release();
  await Promise.all(originalOwners.map((owner) => owner.done));
  await h.own(owned.factory.close());
  assert.equal(owned.runtime.hasActiveWork(), false);
  assert.equal(h.state.taskOwner.taskIds.length, 0);
}

test("DDD21 S3a NEW A: actual factory roles bind their own aliases and complete useful local reads through both model entries", async () => {
  await using(async (h) => {
    const owned = await factory(h);
    h.project("a.txt", "needle: complete owned code content\n");
    owned.runtime.setPermissionMode("full");
    const parentHold = h.gate();
    h.state.modelPlans.push(async (request) => {
      assert.ok(request.tools.some((tool) => tool.name === "spawn_ant"));
      assert.ok(request.tools.some((tool) => tool.name === "write_file"));
      assert.match(
        request.messages.map((message) => String(message.content)).join("\n"),
        /所有操作已批准/,
      );
      await parentHold.wait;
      return h.result("Original worker parent response");
    });
    const socket = await h.connection(undefined, undefined, owned.factory.swarm);
    socket.request("role-parent", "task/submit", {
      title: "Owned actual worker parent",
      real: true,
      cwd: workspaceRoot,
    });
    const accepted = await receive(socket, "role-parent");
    assert.equal(accepted.error, undefined);
    const parentId = accepted.result.taskId;
    await until(
      () => h.state.modelCalls === 1 && h.state.taskOwner.capture(parentId)?.identity !== undefined,
    );
    const parent = h.state.taskOwner.capture(parentId);
    const workerDeps = h.state.runtimeDeps[0];
    assert.equal(workerDeps.caste, "worker");
    assert.ok(workerDeps.delegate);

    const replyHold = h.gate();
    const batch = [
      call("read_file", { path: "a.txt" }),
      call("glob", { pattern: "*.txt" }),
      call("grep", { pattern: "needle" }),
      call("list_dir", { path: "." }),
      call("memory_search", { query: "Owned role memory" }),
      call("memory_read", { title: "Owned role memory" }),
    ];
    h.state.modelPlans.push(
      async (request) => {
        scoutRequest(request);
        assert.match(
          request.messages.map((message) => String(message.content)).join("\n"),
          /Owned local memory summary/,
        );
        return scoutResult(h, "", batch);
      },
      async (request) => {
        scoutRequest(request);
        const results = request.messages.filter((message) => message.role === "tool");
        assert.deepEqual(plain(results.map((message) => message.name).sort()), reads);
        assert.match(
          results.find((message) => message.name === "read_file").content,
          /complete owned code content/,
        );
        assert.match(results.find((message) => message.name === "glob").content, /a\.txt/);
        assert.match(results.find((message) => message.name === "grep").content, /needle/);
        assert.match(results.find((message) => message.name === "list_dir").content, /a\.txt/);
        assert.match(
          results.find((message) => message.name === "memory_read").content,
          /Complete owned local memory content/,
        );
        assert.match(
          results.find((message) => message.name === "memory_search").content,
          /Owned role memory/,
        );
        await replyHold.wait;
        return scoutResult(h, "Owned scout completed all six local reads");
      },
    );
    const child = await owned.runtime.delegateBridge().spawnSubtask({
      task: "Owned actual scout reading child",
      caste: "scout",
      kind: "search",
      files: [],
      turns: 2,
      parentTaskId: parentId,
      parentSignal: parent.controller.signal,
      workspaceRoot,
    });
    assert.equal(child.decision, "dispatch");
    await until(() => h.state.modelCalls === 3);
    const childOwner = h.state.taskOwner.capture(child.taskId);
    const childDeps = h.state.runtimeDeps.find((deps) => deps.id === childOwner.antId);
    assert.equal(h.state.actualRegistry.get(childOwner.antId).caste, "scout");
    assert.equal(childDeps.caste, "scout");
    assert.equal(childDeps.delegate, undefined);
    assert.equal(childDeps.memoryWorkspaceRoot, workspaceRoot);
    assert.equal(childDeps.limits.maxTurns, 2);
    assert.equal(h.state.prepareCalls, 0, "The actual scout child must not request a worktree");
    assert.equal(
      h.state.roleGitCalls,
      1,
      "Only the original worker parent selected the isolated Git context producer",
    );
    replyHold.release();
    await childOwner.done;
    assert.ok(
      h.state.taskResults.some(
        (item) => item.taskId === child.taskId && item.result.kind === "answer",
      ),
    );
    assert.match(
      JSON.stringify(messages(h, child.taskId)),
      /Owned scout completed all six local reads/,
    );
    assert.equal(messages(h, child.taskId).filter((message) => message.role === "tool").length, 6);
    assert.notEqual(
      owned.bus.taskGet(child.taskId).task.status,
      "completed",
      "Model completion is not host acceptance",
    );

    const scoutRoot = await rootHunt(
      h,
      owned,
      "Owned explicit runHunt scout root",
      async (request) => {
        scoutRequest(request);
        return scoutResult(h, "Owned scout root response");
      },
    );
    await scoutRoot.owner.done;
    assert.equal(h.state.runtimeDeps.at(-1).caste, "scout");
    assert.equal(h.state.runtimeDeps.at(-1).delegate, undefined);
    assert.equal(h.state.roleGitCalls, 1);

    // The second real Worker model entry uses the same factory ModelClient, with its own original lease.
    // This is a direct core consumer, not a claim of a scout Session RPC that the product does not expose.
    const actor = h.worker({
      caste: "scout",
      modelClient: owned.factory.swarm.modelClient,
      memory: h.state.roleMemory,
      getMode: () => "auto",
    });
    h.state.streamPlans.push(
      {
        observe: (request) => scoutRequest(request, false),
        events: [
          { kind: "tool-call", call: call("read_file", { path: "a.txt" }, "message-read") },
          { kind: "usage", usage: { inputTokens: 20, outputTokens: 4 } },
          { kind: "finish", reason: "tool_use" },
        ],
      },
      {
        observe: (request) => scoutRequest(request, false),
        events: [
          { kind: "text-delta", text: "Owned scout message response" },
          { kind: "finish", reason: "stop" },
        ],
      },
    );
    const reply = await h.run(actor);
    assert.equal(reply.reply, "Owned scout message response");
    assert.match(JSON.stringify(h.state.messageHistories.at(-1)), /complete owned code content/);
    const bindings = h.state.roleBindings.filter((item) => item.requested === "role-scout");
    assert.equal(bindings.length, 3);
    assert.ok(
      bindings.every(
        (item) =>
          item.bound.alias === "role-scout" &&
          item.bound.model === scoutModel &&
          Object.isFrozen(item.bound),
      ),
    );
    assert.ok(
      h.state.roleBindings.some(
        (item) => item.requested === "fixture" && item.bound.model === "actual-fixture-model",
      ),
    );
    assert.ok(h.state.configReads.includes(path.join(workspaceRoot, "codant.toml")));
    assert.ok(
      h.state.roleMemoryCalls.some((item) => item.op === "search") &&
        h.state.roleMemoryCalls.some((item) => item.op === "list"),
    );
    assert.equal(h.state.modelCalls, 4);
    assert.equal(h.state.streamCalls, 2);
    await closeFamily(h, owned, parentId, [parentHold]);
  }, isolation);
});

test("DDD21 S3a NEW B: actual direct and hook guards deny bypasses, acquired native facts fail without continuation", async () => {
  await using(
    async (h) => {
      const owned = await factory(h);
      const actor = h.worker({ caste: "scout", modelClient: owned.factory.swarm.modelClient });
      const original = h.active(actor);
      const tools = h.toolsFor(actor, undefined, { caste: "scout" });
      const engine = h.hooks;
      const context = { ...original, mode: "full", sessionId: h.session.id, engine };
      const beforeHooks = [h.state.preTools, h.state.postTools];
      for (const name of [
        "write_file",
        "edit_file",
        "apply_patch",
        "bash",
        "mcp__owned",
        "web_fetch",
        "web_search",
        "spawn_ant",
        "wait_ants",
        "git_status",
        "update_plan",
        "unknown-owned",
      ]) {
        const direct = await tools.executeResult(
          name,
          "unparsed owned sentinel",
          original.taskId,
          original.generation,
          "full",
        );
        const hooked = await tools.executeWithHooksResult(name, "unparsed owned sentinel", context);
        for (const result of [direct, hooked]) {
          assert.equal(result.isError, true);
          assert.match(result.output, /侦察蚁.*未执行/);
        }
      }
      const poison = new Proxy(
        {},
        {
          get() {
            assert.fail("The scout hook guard must precede all hook argument inspection");
          },
        },
      );
      const hook = await tools.executeHook(
        poison,
        poison,
        original.taskId,
        original.generation,
        "full",
        poison,
      );
      assert.equal(hook.outcome, "failed");
      assert.match(hook.stderr, /禁止命令 hook/);
      assert.deepEqual([h.state.preTools, h.state.postTools], beforeHooks);
      assert.equal(h.state.cachePorts.length, 0);
      assert.equal(h.state.webDenied, 0);
      assert.throws(() => h.worker({ caste: "queen" }), /执行蚁种必须/);
      assert.throws(() => h.toolsFor(actor, undefined, { caste: "unknown-owned" }), /执行蚁种必须/);
      original.execution.close();
      h.state.leases.delete(original.execution);

      const client = owned.factory.swarm.modelClient,
        search = client.resolveWebSearch;
      client.resolveWebSearch = function (bound) {
        assert.notEqual(
          bound.alias,
          "role-scout",
          "Scout must not prepare a hosted or Kimi search plan",
        );
        return search.call(this, bound);
      };
      const native = {
        version: 1,
        wire: "anthropic-messages",
        replayable: true,
        stopReason: "pause_turn",
        source: {
          provider: "fixture",
          endpoint: "https://memory.invalid/v1/messages",
          model: scoutModel,
        },
        blocks: [{ type: "text", text: "Complete owned native block" }],
        tools: [{ type: "web_search_20250305", name: "web_search" }],
      };
      const hosted = {
        callId: "owned-search-call",
        wire: "openai-responses",
        status: "completed",
        action: { type: "search", query: "owned prohibited native query" },
        results: [],
      };
      for (const [title, extra] of [
        ["Owned invalid scout pause", { finishReason: "pause", nativeSearch: native }],
        ["Owned invalid scout search fact", { searchCalls: [hosted] }],
      ]) {
        const item = await rootHunt(h, owned, title, async (request) => {
          scoutRequest(request);
          return scoutResult(h, title, [], extra);
        });
        await item.owner.done;
        const raw = messages(h, item.id);
        const acquired = raw.find(
          (message) => message.role === "assistant" && message.content === title,
        );
        assert.ok(acquired);
        if (extra.nativeSearch) assert.deepEqual(plain(acquired.nativeSearch), native);
        if (extra.searchCalls) assert.deepEqual(plain(acquired.searchCalls), [hosted]);
        assert.ok(
          raw.some(
            (message) =>
              message.role === "system" && /不允许原生搜索.*未发送后续请求/.test(message.content),
          ),
        );
        assert.equal(owned.bus.taskGet(item.id).task.status, "failed");
      }
      const messageActor = h.worker({ caste: "scout", modelClient: client, getMode: () => "full" });
      h.state.streamPlans.push({
        observe: (request) => scoutRequest(request, false),
        events: [
          { kind: "text-delta", text: "Complete owned paused message" },
          { kind: "hosted-search-end", call: hosted },
          { kind: "native-search", payload: native },
          { kind: "finish", reason: "pause" },
        ],
      });
      await assert.rejects(h.run(messageActor), /侦察蚁不允许原生搜索或暂停续接/);
      const acquiredMessage = h.state.messageHistories
        .at(-1)
        .find((message) => message.role === "assistant");
      assert.deepEqual(plain(acquiredMessage.nativeSearch), native);
      assert.deepEqual(plain(acquiredMessage.searchCalls), [hosted]);
      assert.equal(h.state.modelCalls, 2);
      assert.equal(h.state.streamCalls, 1);
      assert.equal(h.state.modelPlans.length, 0);
      assert.equal(h.state.streamPlans.length, 0);
      assert.equal(h.state.cachePorts.length, 0);
      assert.equal(h.state.prepareCalls, 0);
      assert.equal(h.state.roleGitCalls, 0);
      assert.equal(h.state.webDenied, 0);
      await h.own(owned.factory.close());
      assert.equal(owned.runtime.hasActiveWork(), false);
    },
    { ...isolation, hooksEnabled: true },
  );
});

test("DDD21 S3a NEW C: actual scout cancellation retains the original unconfirmed read owner and performs no new model or read", async () => {
  await using(async (h) => {
    const owned = await factory(h);
    h.project("a.txt", "needle: original owned read\n");
    const readFailure = h.fault("project:a.txt", "read", {
      error: Object.assign(new Error("Owned scout original EIO"), { code: "EIO" }),
    });
    const closeFailure = h.fault("project:a.txt", "close", {
      error: new Error("Owned scout original close unconfirmed"),
    });
    const item = await rootHunt(h, owned, "Owned scout original read owner", async (request) => {
      scoutRequest(request);
      return scoutResult(h, "", [call("read_file", { path: "a.txt" }, "failed-read")]);
    });
    await item.owner.businessDone;
    const actor = h.state.runtimeWorkers.find((worker) => worker.id === item.owner.antId);
    assert.equal(h.state.actualRegistry.get(actor.id).caste, "scout");
    assert.equal(h.state.taskOwner.capture(item.id), item.owner);
    assert.equal(actor.readResources.hasActiveWork, true);
    assert.equal(h.state.handles.size, 1);
    assert.ok(
      contains(h.state.taskErrors.find((record) => record.taskId === item.id).error, readFailure),
    );
    assert.ok(
      contains(h.state.taskErrors.find((record) => record.taskId === item.id).error, closeFailure),
    );
    assert.equal(owned.runtime.hasActiveWork(), true);
    const modelCalls = h.state.modelCalls,
      readsBefore = h.state.projectReads;
    let physicalDone = false;
    item.owner.done.then(() => {
      physicalDone = true;
    });
    const cancellation = await h.own(
      owned.runtime.cancelHunt(item.id, "Normal-body original scout cancellation"),
    );
    assert.equal(cancellation.ok, true);
    assert.equal(h.state.taskOwner.capture(item.id), item.owner);
    assert.equal(physicalDone, false);
    const secondClose = h.fault("project:a.txt", "close", {
      error: new Error("Owned scout captured close still unconfirmed"),
    });
    const acceptedDrain = owned.runtime.drain();
    assert.equal(owned.runtime.drain(), acceptedDrain);
    const failedDrain = await outcome(h.own(acceptedDrain));
    assert.equal(failedDrain.ok, false);
    assert.ok(contains(failedDrain.error, readFailure));
    assert.ok(contains(failedDrain.error, closeFailure));
    assert.ok(contains(failedDrain.error, secondClose));
    assert.equal(h.state.taskOwner.capture(item.id), item.owner);
    assert.equal(h.state.actualRegistry.get(actor.id).id, item.owner.antId);
    assert.equal(physicalDone, false);
    assert.equal(h.state.modelCalls, modelCalls);
    assert.equal(h.state.projectReads, readsBefore);
    // Explicit normal-body observation invokes only the original captured FileHandle.close capability.
    await h.own(owned.runtime.drain());
    await item.owner.done;
    assert.equal(physicalDone, true);
    assert.equal(h.state.actualRegistry.get(actor.id), undefined);
    assert.equal(actor.readResources.hasActiveWork, false);
    assert.equal(h.state.handles.size, 0);
    assert.equal(h.state.modelCalls, 1);
    assert.equal(h.state.projectReads, readsBefore);
    assert.equal(h.state.prepareCalls, 0);
    assert.equal(h.state.roleGitCalls, 0);
    assert.equal(h.state.cachePorts.length, 0);
    assert.match(JSON.stringify(messages(h, item.id)), /Owned scout original EIO/);
    await h.own(owned.factory.close());
    assert.equal(owned.runtime.hasActiveWork(), false);
  }, isolation);
});
