// DDD21 S3b: three NEW actual consumers. ROOT alone executes after static review.
// Real factory/queue/Registry/Worker/authority/FileAction/edit-tools; provider and exact filesystem nodes are finite Maps.
// Native commands, Git, MCP, hooks, patch Move/Delete and network remain DENY. Original using/finally and caps are unchanged.
import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import {
  dir,
  outcome,
  plain,
  receive,
  until,
  using,
  workspaceRoot,
} from "./default-task-executor.test.mjs";

const isolation = { roles: true, writeDomains: true, subtaskWorktreeDeclined: true };
const call = (name, args) => ({
  callId: "owned-domain-" + name,
  name,
  arguments: JSON.stringify(args),
});
const input = (parent, title, files, caste = "worker") => ({
  task: title,
  caste,
  kind: caste === "scout" ? "search" : "code",
  files,
  turns: 2,
  parentTaskId: parent.id,
  parentSignal: parent.owner.controller.signal,
  workspaceRoot,
});
const scope = (h) => h.state.runtimeScope;
const heldIds = (h) =>
  plain(
    scope(h)
      .snapshot()
      .map((entry) => entry.taskId),
  );
const contains = (error, target) =>
  error === target ||
  (error?.cause !== undefined && contains(error.cause, target)) ||
  (Array.isArray(error?.errors) && error.errors.some((item) => contains(item, target)));

async function factory(h, cap = 3, prepare) {
  const config = path.join(dir, "config.toml");
  h.configFiles.set(
    config,
    h.configFiles.get(config) +
      `\n[scheduler]\nmax_parallel_ants=${cap}\nthreshold_persist=false\n`,
  );
  const value = await h.factory(prepare),
    units = await h.writeUnits(),
    queueUnit = await h.schedulerUnits();
  const observed = {};
  const reserve = queueUnit.ScoutSubtaskQueue.prototype.reserve;
  queueUnit.ScoutSubtaskQueue.prototype.reserve = function (...args) {
    observed.queue = this;
    return reserve.apply(this, args);
  };
  return {
    factory: value,
    bus: value.swarm.bus,
    runtime: value.swarm.scoutRuntime,
    units,
    observed,
  };
}

async function parent(h, owned, title, plan) {
  const hold = h.gate();
  if (plan === undefined)
    h.state.modelPlans.push(async () => {
      await hold.wait;
      return h.result("Owned original parent answer");
    });
  else h.state.modelPlans.unshift(plan);
  const socket = await h.connection(undefined, undefined, owned.factory.swarm);
  socket.request("domain-parent", "task/submit", { title, real: true, cwd: workspaceRoot });
  const response = await receive(socket, "domain-parent");
  assert.equal(response.error, undefined);
  const id = response.result.taskId;
  await until(
    () => h.state.taskOwner.capture(id)?.identity !== undefined && h.state.modelCalls === 1,
  );
  return { id, owner: h.state.taskOwner.capture(id), hold, socket };
}

function model(h, text, observe = () => {}) {
  const hold = h.gate();
  h.state.modelPlans.push(async (request) => {
    observe(request);
    await hold.wait;
    return h.result(text);
  });
  return hold;
}

async function child(h, owned, parent, title, files, caste = "worker") {
  const result = await owned.runtime
    .delegateBridge()
    .spawnSubtask(input(parent, title, files, caste));
  assert.ok(result.taskId);
  if (result.decision !== "dispatch") return result;
  await until(() => h.state.taskOwner.capture(result.taskId)?.identity !== undefined);
  return result;
}

function consumer(h, owned, id, overrides = {}) {
  const owner = h.state.taskOwner.capture(id),
    actor = h.state.runtimeWorkers.find((value) => value.id === owner.antId);
  const deps = h.state.runtimeDeps.find((value) => value.id === owner.antId);
  const authority = new owned.units.WorkerWriteAuthority(
    owned.bus,
    actor.id,
    owner.controller.signal,
    scope(h),
    deps.writeDomain === undefined
      ? undefined
      : { domain: deps.writeDomain, workspaceRoot: deps.workspaceRoot },
  );
  // This direct resource consumer uses the original factory owner/lease/domain; it is not a second runtime actor or approval bypass claim.
  const tools = h.toolsFor(actor, owner.controller.signal, {
    bus: owned.bus,
    caste: deps.caste,
    workspaceRoot: deps.workspaceRoot,
    authority,
    writeContext: {
      workspaceRoot: deps.workspaceRoot,
      backupDir: path.join(deps.workspaceRoot, ".codant-backup"),
      readFileState: actor.readFileState,
    },
    ...overrides,
  });
  return { owner, actor, deps, authority, tools, generation: owner.identity.generation };
}

function projection(request, expected) {
  const systems = request.messages
    .filter((message) => message.role === "system")
    .map((message) => String(message.content));
  const value = systems
    .map((text) => {
      try {
        return JSON.parse(text);
      } catch {
        return undefined;
      }
    })
    .find((value) => value?.source === "subtask-write-scope");
  assert.ok(value, "Required declaration survives actual request budget assembly");
  assert.equal(value.source, "subtask-write-scope");
  assert.equal(value.kind, expected.kind);
  assert.equal(value.original.taskId, expected.id);
  assert.equal(value.original.record, "subtask-write-declaration");
  assert.equal(value.opaqueAllowed, expected.kind === "workspace");
  assert.equal(value.totalTargets, expected.total);
  assert.equal(value.canonicalTargets.length + value.omittedTargets, value.totalTargets);
  assert.equal(value.truncated, value.omittedTargets > 0);
  assert.ok(JSON.stringify(value).length <= 4000);
  if (expected.truncated) assert.ok(value.omittedTargets > 0);
  return value;
}

async function closeFamily(h, owned, root, holds, expectedFailures = []) {
  const original = h.state.taskOwner.taskIds.map((id) => h.state.taskOwner.capture(id));
  await h.own(owned.runtime.cancelHunt(root, "Normal-body original write-domain cancellation"));
  holds.forEach((hold) => hold.release());
  await Promise.all(original.map((owner) => owner.done));
  const closed = await outcome(h.own(owned.factory.close()));
  if (expectedFailures.length === 0) assert.equal(closed.ok, true);
  else {
    assert.equal(closed.ok, false);
    expectedFailures.forEach((error) =>
      assert.ok(contains(closed.error, error), "Close preserves each original injected failure"),
    );
  }
  assert.equal(owned.runtime.hasActiveWork(), false);
  assert.equal(scope(h).snapshot().length, 0);
}

test("DDD21 S3b NEW A: actual accepted declarations allow parallel files, queue aliases, retain unknown-identity exclusion and project both model loops", async () => {
  await using(async (h) => {
    h.project("a.txt", "Owned original a\n");
    h.project("b.txt", "Owned original b\n");
    const aPath = path.join(workspaceRoot, "a.txt"),
      bPath = path.join(workspaceRoot, "b.txt");
    const alias = h.domainFS.define("alias.txt");
    h.state.files.set(alias, h.state.files.get(aPath));
    const names = [
      "a.txt",
      ...Array.from({ length: 18 }, (_, index) => `extra-${index}-${"x".repeat(200)}.txt`),
    ];
    names.slice(1).forEach((name) => h.domainFS.define(name));
    const owned = await factory(h),
      root = await parent(h, owned, "Owned domain parallel parent");
    // Original parent lease supplies a bounded scheduling observation; production thresholds and hard gates are unchanged.
    for (let observation = 0; observation < 3; observation++)
      owned.bus.deposit(
        root.id,
        root.owner.identity.agentId,
        root.owner.identity.generation,
        "trail",
        10,
        "Owned fixture scheduling stimulus",
      );
    const aHold = model(h, "Owned a answer", (request) => {
      const value = projection(request, {
        kind: "files",
        id: h.state.taskOwner.taskIds.find((id) => id !== root.id),
        total: names.length,
        truncated: true,
      });
      assert.ok(value.canonicalTargets.includes("a.txt"));
    });
    const a = await child(h, owned, root, "Owned declared a and bounded targets", names);
    await until(() => h.state.modelCalls === 2);
    const aConsumer = consumer(h, owned, a.taskId);
    const bHold = model(h, "Owned b answer");
    const b = await child(h, owned, root, "Owned independent b", ["b.txt"]);
    await until(() => h.state.modelCalls === 3);
    assert.ok(heldIds(h).includes(a.taskId) && heldIds(h).includes(b.taskId));
    assert.equal(scope(h).check(workspaceRoot, ["alias.txt"]).taskId, a.taskId);
    const queued = await child(h, owned, root, "Owned same inode alias", ["alias.txt"]);
    assert.equal(queued.decision, "queue");
    assert.equal(h.state.taskOwner.capture(queued.taskId), undefined);
    // Inspect the unknown writer while b is live, then confirm its original retirement before the scout phase.
    h.domainFS.nodes.get(bPath).unknown = true;
    const other = h.domainFS.root("owned-other");
    h.domainFS.define("other.txt", { root: other });
    assert.equal(scope(h).check(other, ["other.txt"]).source, "identity-unconfirmed");
    const bOwner = h.state.taskOwner.capture(b.taskId);
    bHold.release();
    await bOwner.done;
    const scoutHold = model(h, "Owned read-only scout answer", (request) => {
      assert.ok(
        request.tools.every(
          (tool) => !["write_file", "edit_file", "bash", "spawn_ant"].includes(tool.name),
        ),
      );
      projection(request, {
        kind: "read-only",
        id: h.state.taskOwner.taskIds.find((id) => ![root.id, a.taskId, b.taskId].includes(id)),
        total: 0,
      });
    });
    const scout = await child(h, owned, root, "Owned scout empty declaration", [], "scout");
    assert.equal(scout.decision, "dispatch", scout.reason);
    await until(() => h.state.modelCalls === 4);
    assert.equal(
      heldIds(h).includes(scout.taskId),
      false,
      "Scout empty hints create no writer reservation",
    );
    scoutHold.release();
    await h.state.taskOwner.capture(scout.taskId).done;
    const actor = h.worker({
      modelClient: owned.factory.swarm.modelClient,
      writeScope: scope(h),
      writeDomain: aConsumer.deps.writeDomain,
      getMode: () => "full",
    });
    h.state.streamPlans.push({
      observe: (request) => {
        const id = h.state.currentLease.taskId;
        projection(request, { kind: "files", id, total: names.length, truncated: true });
      },
      events: [
        { kind: "text-delta", text: "Owned declaration without Mailbox" },
        { kind: "finish", reason: "stop" },
      ],
    });
    assert.equal((await h.run(actor)).reply, "Owned declaration without Mailbox");
    assert.throws(() => scope(h).bindGeneration(a.taskId, aConsumer.generation + 1), /不能覆盖/);
    h.state.modelPlans.push(async () => h.result("Owned original queued alias response"));
    aHold.release();
    await until(() => h.state.modelCalls === 5);
    const aliasSchedule = Array.from(owned.bus.evidence(queued.taskId, undefined, 100).data)
      .flatMap((entry) => {
        const offset = entry.text.indexOf('{"version":1,"source":"subtask-schedule"');
        return offset < 0 ? [] : [JSON.parse(entry.text.slice(offset))];
      })
      .find((fact) => fact.decision === "dispatch");
    assert.ok(aliasSchedule);
    assert.equal(aliasSchedule.concentrations.trail, 30);
    assert.equal(aliasSchedule.waitIncrement, 0);
    assert.ok(aliasSchedule.rawStimulus >= 6.8);
    assert.ok(aliasSchedule.threshold >= 5.5 && aliasSchedule.threshold <= 6.1);
    assert.ok(
      aliasSchedule.stimulus >= aliasSchedule.threshold,
      "Original failure reinforcement still passes the actual scheduling gate",
    );
    assert.ok(
      h.state.taskResults.some((result) => result.taskId === queued.taskId) ||
        h.state.taskOwner.capture(queued.taskId),
    );
    assert.equal(owned.bus.taskGet(queued.taskId).task.id, queued.taskId);
    assert.equal(
      h.state.domainIO.some((event) => event.op === "rename"),
      false,
    );
    await closeFamily(h, owned, root.id, [root.hold]);
  }, isolation);
});

test("DDD21 S3b NEW B: actual child confirm approval writes its canonical worktree target; direct/hook guards reject undeclared and final symlink inputs", async () => {
  await using(
    async (h) => {
      h.project("a.txt", "Owned canonical baseline\n");
      h.project("b.txt", "Owned outside declaration\n");
      const mainA = path.join(workspaceRoot, "a.txt");
      h.domainFS.define("leaf.txt", { physical: mainA, source: mainA, link: true });
      const owned = await factory(h),
        ready = h.gate(),
        firstReply = h.gate(),
        versionHold = h.gate();
      let root,
        acceptedChild,
        capturedChild,
        childDone,
        renamed = false,
        heldVersion = false;
      h.state.modelPlans.push(
        async () => {
          await ready.wait;
          acceptedChild = await owned.runtime
            .delegateBridge()
            .spawnSubtask(input(root, "Owned actual canonical writer", ["leaf.txt"]));
          await root.hold.wait;
          return h.result("Owned original approval parent answer");
        },
        async (request) => {
          await firstReply.wait;
          projection(request, { kind: "files", id: capturedChild.taskId, total: 1 });
          return h.result("", [
            call("write_file", { path: "a.txt", content: "Owned approved canonical content\n" }),
          ]);
        },
        async () => h.result("Owned actual write completed"),
        async (request) => {
          assert.equal(request.tools.length, 0);
          assert.deepEqual(plain(request.messages.map((message) => message.role)), [
            "system",
            "user",
          ]);
          assert.equal(
            request.messages[1].content,
            "任务卡：\n标题：Owned actual canonical writer\n验收：完成子任务描述中的验收标准\n\n代码变更：\n--- a.txt ---\n- Owned canonical baseline\n+ Owned approved canonical content",
          );
          return h.result(JSON.stringify({ verdict: "pass", findings: [] }));
        },
      );
      // Parent helper accepts an already scheduled model plan without creating a substitute approval owner.
      root = await parent(
        h,
        owned,
        "Owned original initiating approval context",
        h.state.modelPlans.shift(),
      );
      ready.release();
      await until(() => acceptedChild !== undefined && h.state.modelCalls === 2);
      assert.equal(acceptedChild.decision, "dispatch");
      let descriptorLookups = 0;
      const descriptorOnlyMcp = {
        tools: () => [
          {
            name: "mcp__owned",
            description: "Finite guard descriptor; no connection",
            parameters: { type: "object", properties: {} },
          },
        ],
        resolveTool: () => {
          descriptorLookups++;
          return { server: "owned-map", rawTool: "observation", connectionId: "owned-unconnected" };
        },
        execute: () => assert.fail("MCP execution remains DENY"),
      };
      capturedChild = {
        ...consumer(h, owned, acceptedChild.taskId, { mcp: descriptorOnlyMcp }),
        taskId: acceptedChild.taskId,
      };
      childDone = capturedChild.owner.done;
      assert.equal(capturedChild.deps.getMode(), "confirm");
      const ioRoot = capturedChild.deps.workspaceRoot;
      assert.notEqual(ioRoot, workspaceRoot);
      const ioA = path.join(ioRoot, "a.txt");
      h.domainFS.define("leaf.txt", { root: ioRoot, physical: ioA, source: ioA, link: true });
      const oldAlias = h.domainFS.define("alias.txt");
      h.state.files.set(oldAlias, h.state.files.get(ioA));
      const before = {
        io: h.state.domainIO.length,
        hooks: [h.state.preTools, h.state.postTools],
        approvals: root.socket.frames.filter((frame) => frame.method === "approval/request").length,
      };
      const context = {
        taskId: capturedChild.taskId,
        generation: capturedChild.generation,
        mode: "full",
        sessionId: h.session.id,
        engine: h.hooks,
      };
      const invalid = [
        call("write_file", { path: "leaf.txt", content: "Owned rejected spelling" }),
        call("write_file", { path: "b.txt", content: "Owned rejected target" }),
        call("apply_patch", {
          patch:
            "*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n-Owned canonical baseline\n+Owned never applied\n*** End Patch",
        }),
        call("apply_patch", {
          patch:
            "*** Begin Patch\n*** Update File: b.txt\n*** Move to: a.txt\n@@\n-Owned outside declaration\n+Owned never applied\n*** End Patch",
        }),
        call("bash", { command: "owned-nonshell-sentinel" }),
        call("mcp__owned", {}),
      ];
      for (const item of invalid) {
        const direct = await capturedChild.tools.executeResult(
          item.name,
          item.arguments,
          context.taskId,
          context.generation,
          "full",
        );
        const hooked = await capturedChild.tools.executeWithHooksResult(
          item.name,
          item.arguments,
          context,
        );
        assert.equal(direct.isError, true);
        assert.equal(hooked.isError, true);
        if (item.name === "write_file") assert.match(direct.output, /文件声明拒绝/);
        if (["bash", "mcp__owned"].includes(item.name)) {
          assert.match(direct.output, /确切文件声明/);
          assert.match(hooked.output, /确切文件声明/);
        }
      }
      const poison = new Proxy(
        {},
        {
          get() {
            assert.fail("Exact-file hook declaration must precede payload/options inspection");
          },
        },
      );
      const hook = await capturedChild.tools.executeHook(
        { command: "owned-nonshell-sentinel" },
        poison,
        context.taskId,
        context.generation,
        "full",
        poison,
      );
      assert.equal(hook.outcome, "failed");
      assert.match(hook.stderr, /确切文件声明/);
      assert.equal(h.state.domainIO.length, before.io);
      assert.deepEqual([h.state.preTools, h.state.postTools], before.hooks);
      assert.equal(
        descriptorLookups,
        1,
        "Only withHooks preflight inspects its fixed descriptor; actual MCP action rejects before connection resolution",
      );
      assert.equal(
        root.socket.frames.filter((frame) => frame.method === "approval/request").length,
        before.approvals,
      );
      h.state.onIO = async (event) => {
        if (event.op === "rename" && event.target === ioA) renamed = true;
        if (renamed && !heldVersion && event.op === "stat" && event.name === ioA) {
          heldVersion = true;
          await versionHold.wait;
        }
      };
      firstReply.release();
      await until(() => root.socket.frames.some((frame) => frame.method === "approval/request"));
      const request = root.socket.frames.find(
        (frame) => frame.method === "approval/request",
      ).params;
      assert.equal(request.tool, "write_file");
      assert.equal(
        Object.hasOwn(request, "execution"),
        false,
        "Online approval notification has only its public fields",
      );
      const pending = owned.bus.executionSnapshot(capturedChild.taskId).execution.approval;
      assert.equal(pending.state, "pending");
      assert.equal(pending.approvalId, request.approvalId);
      assert.equal(pending.agentId, capturedChild.actor.id);
      assert.equal(pending.generation, capturedChild.generation);
      root.socket.request("approve-domain-write", "approval/respond", {
        approvalId: request.approvalId,
        decision: "approved",
      });
      assert.equal((await receive(root.socket, "approve-domain-write")).error, undefined);
      await until(() => heldVersion);
      assert.equal(
        h.state.files.get(ioA).bytes.toString("utf8"),
        "Owned approved canonical content\n",
      );
      assert.equal(
        scope(h).check(workspaceRoot, ["alias.txt"]).taskId,
        capturedChild.taskId,
        "Held old IO inode survives rename",
      );
      assert.equal(
        scope(h).check(ioRoot, ["a.txt"]).taskId,
        capturedChild.taskId,
        "Current post-rename IO inode remains exclusive",
      );
      assert.equal(
        owned.bus.executionSnapshot(capturedChild.taskId).execution.activeAction.agentId,
        capturedChild.actor.id,
      );
      versionHold.release();
      await childDone;
      assert.equal(h.state.domainIO.filter((event) => event.op === "rename").length, 1);
      assert.ok(
        h.state.domainIO.some(
          (event) =>
            event.op === "write" &&
            path.dirname(event.name) === path.join(ioRoot, ".codant-backup"),
        ),
      );
      assert.equal(h.state.domainIO.filter((event) => event.op === "review-backup-read").length, 1);
      assert.equal(
        h.state.modelCalls,
        4,
        "Original independent soldier consumes the complete stored-backup diff",
      );
      assert.ok(
        h.state.taskResults.some(
          (result) => result.taskId === capturedChild.taskId && result.result.kind === "answer",
        ),
      );
      assert.equal(h.state.mergeCalls, 0, "No host acceptance or native merge is fabricated");
      h.state.onIO = undefined;
      await closeFamily(h, owned, root.id, [root.hold]);
    },
    { ...isolation, writeWorktree: true, hooksEnabled: true },
  );
});

test("DDD21 S3b NEW C: original preparing ticket, queued child intent and unconfirmed read cancellation retain ownership until physical retirement", async () => {
  await using(async (h) => {
    h.project("a.txt", "Owned unconfirmed read\n");
    h.project("b.txt", "Owned queued intent\n");
    h.project("old.txt", "Owned parent baseline\n");
    let rootId,
      setupCalls = 0;
    const preparation = h.gate();
    const owned = await factory(h, 1, async (id, _root, current) => {
      if (rootId !== undefined && id !== rootId) {
        setupCalls++;
        if (setupCalls === 1) await preparation.wait;
      }
      return current();
    });
    const root = await parent(h, owned, "Owned preparing parent");
    rootId = root.id;
    h.state.modelPlans.push(async () => h.result("", [call("read_file", { path: "a.txt" })]));
    const a = await owned.runtime
      .delegateBridge()
      .spawnSubtask(input(root, "Owned preparing child", ["a.txt"]));
    assert.equal(a.decision, "dispatch");
    await until(() => setupCalls === 1);
    const original = h.state.taskOwner.capture(a.taskId);
    assert.ok(original);
    assert.equal(original.identity, undefined);
    const b = await child(h, owned, root, "Owned queued sibling intent", ["b.txt"]);
    assert.equal(b.decision, "queue");
    await owned.observed.queue.wake();
    await owned.observed.queue.wake();
    assert.equal(setupCalls, 1);
    assert.equal(h.state.modelCalls, 1);
    assert.deepEqual(heldIds(h), [a.taskId]);
    assert.throws(() => scope(h).bindGeneration(a.taskId, 0), /未确认/);
    const parentTools = consumer(h, owned, root.id);
    const blocked = await parentTools.tools.executeResult(
      "write_file",
      JSON.stringify({ path: "b.txt", content: "Owned blocked ancestor write" }),
      root.id,
      parentTools.generation,
      "full",
    );
    assert.equal(blocked.isError, true);
    assert.match(blocked.output, /已受理的必要子任务/);
    assert.equal(
      h.state.domainIO.some((event) => event.op === "write"),
      false,
    );
    await h.own(owned.runtime.cancelHunt(b.taskId, "Original queued intent cancellation"));
    await owned.observed.queue.drain();
    assert.equal(owned.observed.queue.has(b.taskId), false);
    assert.equal(
      parentTools.authority.scopeGate(
        root.id,
        parentTools.generation,
        workspaceRoot,
        ["b.txt"],
        false,
      ),
      undefined,
      "Confirmed queue retirement releases only its original intent",
    );
    const readError = h.fault("project:a.txt", "read", {
      error: Object.assign(new Error("Owned original domain read EIO"), { code: "EIO" }),
    });
    const closeError = h.fault("project:a.txt", "close", {
      error: new Error("Owned original domain close unconfirmed"),
    });
    preparation.release();
    await original.businessDone;
    const actor = h.state.runtimeWorkers.find((value) => value.id === original.antId);
    assert.ok(actor.readResources.hasActiveWork);
    assert.equal(h.state.taskOwner.capture(a.taskId), original);
    const failure = h.state.taskErrors.find((value) => value.taskId === a.taskId).error;
    assert.ok(contains(failure, readError));
    assert.ok(contains(failure, closeError));
    const modelCalls = h.state.modelCalls;
    await h.own(owned.runtime.cancelHunt(a.taskId, "Original unconfirmed read cancellation"));
    assert.equal(scope(h).check(workspaceRoot, ["a.txt"]).taskId, a.taskId);
    assert.equal(h.state.taskOwner.capture(a.taskId), original);
    // The running parent is deliberately still live. Confirm only the child's already captured physical close owner here.
    assert.deepEqual(plain(await h.own(actor.readResources.drain())), []);
    assert.deepEqual(plain(h.state.taskOwner.settleResources()), []);
    await original.done;
    assert.equal(actor.readResources.hasActiveWork, false);
    assert.equal(h.state.modelCalls, modelCalls);
    assert.equal(scope(h).check(workspaceRoot, ["a.txt"]), undefined);
    const parentWrite = await parentTools.tools.executeResult(
      "write_file",
      JSON.stringify({ path: "old.txt", content: "Owned parent safe content\n" }),
      root.id,
      parentTools.generation,
      "full",
    );
    assert.notEqual(parentWrite.isError, true);
    const before = plain(owned.bus.state().tasks.map((task) => task.id));
    const denied = await owned.runtime
      .delegateBridge()
      .spawnSubtask(input(root, "Owned self-wait prevention", ["old.txt"]));
    assert.equal(denied.decision, "reject");
    assert.equal(denied.taskId, undefined);
    assert.match(denied.reason, /当前父任务处理/);
    assert.deepEqual(plain(owned.bus.state().tasks.map((task) => task.id)), before);
    await closeFamily(h, owned, root.id, [root.hold], [readError, closeError]);
  }, isolation);
});
