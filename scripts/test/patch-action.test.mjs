import assert from "node:assert/strict";
import test from "node:test";
import { withPatchActionRuntime } from "./fixtures/patch-action-loader.mjs";

const patch = (...lines) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const mutates = (row) =>
  ["writeFile", "FD writeFile", "mkdir", "rename", "link"].includes(row.method);
const hasCause = (error, expected, remaining = 16) =>
  remaining > 0 &&
  (error === expected ||
    hasCause(error?.cause, expected, remaining - 1) ||
    Array.from(error?.errors ?? []).some((cause) => hasCause(cause, expected, remaining - 1)));

test("DDD25 C: actual Worker dispatch, Bus approvals and audit retain original partial-close ownership", async (t) => {
  const blockedPatch = patch("*** Add File: forbidden.txt", "+never");
  const prepare = async (f) => {
    const { PheromoneBus } = await f.load("packages/core/src/bus/bus.ts");
    const { FakeClock } = await f.load("packages/core/src/bus/clock.ts");
    const { WorkerWriteAuthority } = await f.load(
      "packages/core/src/ant/worker-write-authority.ts",
    );
    const { WorkerToolExecution } = await f.load("packages/core/src/ant/worker-tool-execution.ts");
    const { ToolReadOwner, ToolReadFailure } = await f.load("packages/core/src/ant/tool-read.ts");
    const { runToolStep } = await f.load("packages/core/src/ant/tool-step.ts");
    const { recordOf } = await f.load("packages/core/src/ant/history-record.ts");
    const { readFileSnapshot } = await f.load("packages/core/src/ant/file-version.ts");
    const bus = new PheromoneBus(new FakeClock());
    const observed = new Map(),
      approvals = [],
      records = [],
      modelFrames = [];
    const readFileState = {
      getEntry: f.ports.guard((path) => observed.get(path)),
      record: f.ports.guard((path, mtimeMs, version) => {
        observed.set(path, { mtimeMs, version });
      }),
    };
    const observe = async (name) => {
      const path = f.files.key(name),
        snapshot = await readFileSnapshot(path, 8 * 1024 * 1024);
      observed.set(path, { mtimeMs: 0, version: snapshot.version });
    };
    let workerCount = 0,
      recordCount = 0;
    const worker = (options = {}) => {
      const id = "finite-worker-" + ++workerCount;
      bus.registerAgent({ id, caste: options.caste ?? "worker" });
      const task = bus.submit({ title: "ordinary patch ownership " + workerCount });
      const generation = bus.claim(task.id, id).generation;
      const owner = new ToolReadOwner();
      f.ports.ownOwner(
        owner,
        async () => {
          const failures = await owner.drain();
          if (failures.length) throw new AggregateError(failures, "original C reader drain");
        },
        () => assert.equal(owner.hasActiveWork, false),
        "original ToolReadOwner " + id,
      );
      const controller = new AbortController();
      const deps = {
        bus,
        id,
        workspaceRoot: f.files.root,
        readFileState,
        readResources: owner,
        readScope: undefined,
        authority: new WorkerWriteAuthority(bus, id, controller.signal, undefined),
        signal: controller.signal,
        caste: options.caste ?? "worker",
        sessionApproved: new Set(),
        memory: undefined,
        searchFetch: undefined,
        delegate: undefined,
        delegateTaskId: undefined,
        mcp: undefined,
        proxyEnv: undefined,
        bashPolicy: () => f.ports.deny("bash policy"),
        sandbox: () => f.ports.deny("sandbox"),
        writeContext: {
          workspaceRoot: f.files.root,
          readFileState,
          backupDir: f.files.root + "/backups",
          changed: new Map(),
        },
        approvalHandler: options.noHandler
          ? undefined
          : f.ports.guard(async (request) => {
              assert.equal(request.tool, "apply_patch");
              assert.equal(owner.hasActiveWork, false);
              assert.ok(approvals.length < 16);
              approvals.push(request);
              const execution = request.execution;
              const approval = {
                approvalId: request.approvalId,
                ownerId: "finite-approval-owner",
                actionId: execution.actionId,
                agentId: execution.agentId,
                generation: execution.generation,
                fingerprint: execution.fingerprint,
              };
              bus.requestApproval(execution.taskId, approval);
              if (options.approvalGate) {
                assert.ok(f.ports.state.gates.has(options.approvalGate));
                await options.approvalGate.promise;
              }
              const decision = options.decision ?? "approved";
              bus.decideApproval(execution.taskId, { ...approval, decision });
              return decision;
            }),
      };
      const tools = new WorkerToolExecution(deps);
      deps.readScope = tools;
      const execute = (text, mode = "confirm", capture) =>
        tools.executeWithHooksResult("apply_patch", JSON.stringify({ patch: text }), {
          taskId: task.id,
          generation,
          mode,
          sessionId: "finite-session",
          engine: { enabled: false },
          ...(capture === undefined ? {} : { taskCapture: capture }),
        });
      return { id, task, generation, owner, deps, tools, execute, controller };
    };
    const sink = (call, onCapture) => {
      let acquired,
        row,
        saved = false;
      const capture = {
        capture: f.ports.guard((result) => {
          if (acquired === undefined) {
            acquired = result;
            row = recordOf(
              { role: "tool", toolCallId: call.callId, name: call.name, content: result.output },
              "tool",
              { id: "finite-record-" + ++recordCount, createdAt: 1 },
            );
            if (onCapture) onCapture(result);
          } else
            assert.equal(result.output, acquired.output, "same acquired output was not replaced");
        }),
        captureHook: () => f.ports.deny("disabled hook capture"),
        persist: f.ports.guard(async () => {
          assert.ok(row);
          assert.ok(records.length < 32);
          if (!saved) {
            records.push(row);
            saved = true;
          }
        }),
      };
      return {
        capture,
        get acquired() {
          return acquired;
        },
        get row() {
          return row;
        },
      };
    };
    const emitter = {
      emit: f.ports.guard((event, payload) => {
        assert.equal(event, "tool/completed");
        f.ports.bytes(payload.result, 64 * 1024);
        assert.ok(modelFrames.length < 32);
        modelFrames.push(payload);
      }),
    };
    return {
      bus,
      worker,
      readFileState,
      observe,
      approvals,
      records,
      modelFrames,
      emitter,
      sink,
      runToolStep,
      ToolReadFailure,
    };
  };

  await withPatchActionRuntime(async (f) => {
    const { bus, worker, approvals, records, modelFrames, emitter, sink, runToolStep } =
      await prepare(f);
    const notReady = worker({ noHandler: true });
    const initialMutations = f.files.events.filter(mutates).length;
    assert.equal((await notReady.execute(blockedPatch)).isError, true);
    assert.equal((await notReady.execute(blockedPatch, "plan")).isError, true);
    const scout = worker({ caste: "scout" });
    assert.equal((await scout.execute(blockedPatch, "auto")).isError, true);
    assert.equal(f.files.events.filter(mutates).length, initialMutations);
    assert.equal(approvals.length, 0);

    const approved = worker(),
      successCall = { name: "apply_patch", arguments: "", callId: "approved-patch-call" };
    const adds = Array.from({ length: 12 }, (_, i) => [
      "*** Add File: receipt-" + i + "-" + "a".repeat(160) + ".txt",
      "+ordinary " + i,
    ]);
    const fullPatch = patch(...adds.flat()),
      fullSink = sink(successCall),
      history = [];
    await runToolStep(
      successCall,
      history,
      () => approved.execute(fullPatch, "confirm", fullSink.capture),
      () => bus.assertExecution(approved.task.id, approved.id, approved.generation),
      emitter,
      fullSink.capture,
    );
    assert.equal(fullSink.acquired.isError, false);
    assert.ok(fullSink.row.content.length > 8192);
    assert.equal(fullSink.row.content, fullSink.acquired.output);
    assert.match(fullSink.row.content, /"hunkIndex":11/);
    assert.equal(records.filter((row) => row.recordId === fullSink.row.recordId).length, 1);
    assert.ok(modelFrames.at(-1).result.length < fullSink.row.content.length);
    assert.match(modelFrames.at(-1).result, /中间已裁剪/);
    assert.equal(bus.executionControl(approved.task.id).receipt.outcome, "succeeded");
    assert.match(approvals[0].preview, /同一冻结计划/);
    assert.match(approvals[0].preview, /有序计划/);
    assert.match(approvals[0].preview, /targetWasMissing/);
    t.diagnostic("DDD25 patch approval render:\n" + approvals[0].preview);
    t.diagnostic("DDD25 patch model result render:\n" + modelFrames.at(-1).result);
  }).catch(diagnose);

  await withPatchActionRuntime(async (f) => {
    const {
      bus,
      worker,
      readFileState,
      observe,
      approvals,
      records,
      emitter,
      sink,
      runToolStep,
      ToolReadFailure,
    } = await prepare(f);
    f.files.seed("approval-stale.txt", "old\n");
    await observe("approval-stale.txt");
    const approvalGate = f.ports.defer(),
      stale = worker({ approvalGate });
    const approvalBefore = approvals.length,
      mutationBefore = f.files.events.filter(mutates).length;
    const waiting = f.ports.ownPromise(
      stale.execute(patch("*** Update File: approval-stale.txt", "@@", "-old", "+new")),
      "original held approval",
    );
    for (let turn = 0; turn < 128 && approvals.length === approvalBefore; turn++)
      await Promise.resolve();
    assert.equal(approvals.length, approvalBefore + 1);
    assert.equal(f.files.events.filter(mutates).length, mutationBefore);
    f.files.overwrite("approval-stale.txt", "external approved-baseline change\n");
    approvalGate.resolve();
    assert.equal((await waiting).isError, true);
    assert.equal(f.files.text("approval-stale.txt"), "external approved-baseline change\n");
    assert.equal(f.files.events.filter(mutates).length, mutationBefore);

    f.files.seed("planning-cancel.txt", "old\n");
    await observe("planning-cancel.txt");
    const cancelled = worker(),
      readGate = f.ports.defer(),
      cancelError = new Error("ordinary cancellation during plan");
    const cancelApprovals = approvals.length;
    f.files.plan({ method: "read", path: "planning-cancel.txt", gate: readGate });
    const planning = f.ports.ownPromise(
      cancelled.execute(patch("*** Update File: planning-cancel.txt", "@@", "-old", "+new")),
      "original held planner",
    );
    for (let turn = 0; turn < 128 && f.files.plans.some((row) => row.gate === readGate); turn++)
      await Promise.resolve();
    assert.equal(
      f.files.plans.some((row) => row.gate === readGate),
      false,
    );
    bus.requestCancel(cancelled.task.id, "ordinary cancellation");
    cancelled.controller.abort(cancelError);
    readGate.resolve();
    await assert.rejects(planning, (error) => error === cancelError);
    assert.equal(approvals.length, cancelApprovals);
    assert.equal(f.files.text("planning-cancel.txt"), "old\n");

    // A confirmed prefix and failed same-FD close survive a throwing result observer.
    f.files.seed("original-close.txt", "original\n");
    await observe("original-close.txt");
    const partial = worker(),
      closeError = new Error("ordinary original FD close failure");
    const observerError = new Error("ordinary acquired-result observer failure"),
      retryClose = new Error("ordinary same FD close retry failure");
    const originalRecord = readFileState.record;
    let armed = false;
    readFileState.record = f.ports.guard((path, mtimeMs, version) => {
      originalRecord(path, mtimeMs, version);
      if (!armed && path === f.files.key("retained-prefix.txt")) {
        armed = true;
        f.files.plan({ method: "close", path: "original-close.txt", error: closeError });
      }
    });
    const partialCall = { name: "apply_patch", arguments: "", callId: "partial-close-call" };
    const partialSink = sink(partialCall, () => {
      assert.equal(partial.owner.hasActiveWork, true);
      throw observerError;
    });
    let acquiredFailure;
    try {
      await runToolStep(
        partialCall,
        [],
        () =>
          partial.execute(
            patch(
              "*** Add File: retained-prefix.txt",
              "+retained",
              "*** Update File: original-close.txt",
              "@@",
              "-original",
              "+replacement",
            ),
            "auto",
            partialSink.capture,
          ),
        undefined,
        emitter,
        partialSink.capture,
      );
    } catch (error) {
      acquiredFailure = error;
    }
    readFileState.record = originalRecord;
    assert.ok(acquiredFailure instanceof ToolReadFailure);
    assert.ok(hasCause(acquiredFailure, closeError) && hasCause(acquiredFailure, observerError));
    assert.equal(partial.owner.hasActiveWork, true);
    assert.equal(partialSink.row.content, partialSink.acquired.output);
    assert.match(partialSink.row.content, /成果保留/);
    assert.match(partialSink.row.content, /"targetPublished":true/);
    assert.equal(records.filter((row) => row.recordId === partialSink.row.recordId).length, 1);
    assert.equal(f.files.text("retained-prefix.txt"), "retained\n");
    assert.equal(f.files.text("original-close.txt"), "original\n");
    assert.equal(bus.executionControl(partial.task.id).receipt.outcome, "failed");
    assert.match(bus.executionControl(partial.task.id).receipt.message, /Partial/);
    const fd = Array.from(f.files.handles).at(-1),
      handleCount = f.files.handles.size;
    assert.equal(fd.closed, false);
    const blockedBefore = f.files.events.filter(mutates).length,
      blockedApprovals = approvals.length;
    await assert.rejects(
      partial.execute(blockedPatch),
      (error) => error instanceof ToolReadFailure,
    );
    assert.equal(f.files.events.filter(mutates).length, blockedBefore);
    assert.equal(approvals.length, blockedApprovals);
    f.files.plan({ method: "close", path: "original-close.txt", error: retryClose });
    const stillOpen = await partial.owner.drain();
    assert.equal(stillOpen.length, 1);
    assert.ok(hasCause(stillOpen[0], closeError) && hasCause(stillOpen[0], retryClose));
    assert.equal(partial.owner.hasActiveWork, true);
    assert.equal(fd.closed, false);
    assert.equal((await partial.owner.drain()).length, 0);
    assert.equal(partial.owner.hasActiveWork, false);
    assert.equal(fd.closed, true);
    assert.equal(f.files.handles.size, handleCount, "original FD only, no replay or reopen");
    assert.equal(f.files.removalDispatch, 0);
  }).catch(diagnose);
  function diagnose(error) {
    const queue = [error],
      seen = new Set();
    for (let index = 0; index < queue.length && index < 16; index++) {
      const original = queue[index];
      if (seen.has(original)) continue;
      seen.add(original);
      const rendered = Buffer.from(original?.stack ?? String(original), "utf8")
        .subarray(0, 4093)
        .toString("utf8");
      t.diagnostic("DDD25 C original failure " + index + ":\n" + rendered);
      if (original?.cause !== undefined && queue.length < 16) queue.push(original.cause);
      if (Array.isArray(original?.errors)) {
        for (const child of original.errors.slice(0, 16)) if (queue.length < 16) queue.push(child);
      }
    }
    throw error;
  }
});
