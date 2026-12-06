import test from "node:test";
import assert from "node:assert/strict";
import { withNurseRuntime } from "./fixtures/nurse-runtime-loader.mjs";

// Actual Nurse decisions; finite Queue/Registry/ModelProcessor/Store effects only.
test("DDD24 D: Nurse actual owners and confirmed work", { timeout: 12000 }, async (t) => {
  await withNurseRuntime(async (env) => {
    const { ports, files, scenario, load, plain } = env;
    const { MemoryScheduler } = await load(files.scheduler);
    const { MemoryCommitDeferredError } = await load(files.deferred);
    const { ScoutMemory } = await load(files.scout);
    const { DefaultSwarmOwner } = await load(files.owner);
    const sessions = "/nurse-fixture/sessions",
      root = "/nurse-project";
    async function waitFor(predicate) {
      for (let count = 0; count < 512 && !predicate(); count++) await Promise.resolve();
      assert.ok(predicate(), "original finite stage was not reached");
    }
    function contains(error, original) {
      const pending = [error],
        seen = new Set();
      for (let count = 0; pending.length && count < 32; count++) {
        const value = pending.shift();
        if (value === original) return true;
        if (!value || typeof value !== "object" || seen.has(value)) continue;
        seen.add(value);
        if (value.cause !== undefined) pending.push(value.cause);
        if (Array.isArray(value.errors)) pending.push(...Array.from(value.errors).slice(0, 16));
      }
      return false;
    }
    function schedulerFor(data, registry = data.registry) {
      const original = new MemoryScheduler({
        queue: data.queue,
        processor: data.processor,
        store: data.store,
        registry,
        onDegraded: data.onDegraded,
      });
      ports.own(
        original,
        () => undefined,
        () => original.drain(),
        () => {
          assert.equal(original.hasResources, false);
          assert.equal(data.live.size, 0);
        },
        "original Scheduler",
      );
      return original;
    }
    function scoutFor(data) {
      env.select(data);
      const diagnostic = new DefaultSwarmOwner();
      const unreviewed = new Proxy(
        {},
        { get: (_target, name) => ports.deny("unplanned model/Bus access " + String(name)) },
      );
      const original = new ScoutMemory({
        bus: unreviewed,
        modelClient: unreviewed,
        memory: data.store,
        registry: data.registry,
        jobQueue: data.queue,
        onDegraded: (notice) => {
          data.onDegraded(notice);
          diagnostic.handleMemoryDegraded(notice);
        },
      });
      return original;
    }
    function ownScout(original, data, expectedCause) {
      ports.own(
        original,
        () => original.stop(),
        async () => {
          try {
            await original.drain();
          } catch (error) {
            assert.ok(contains(error, expectedCause()));
            assert.equal(original.hasActiveWork, false);
          }
        },
        () => {
          assert.equal(original.hasActiveWork, false);
          assert.equal(data.live.size, 0);
        },
        "original ScoutMemory",
      );
    }

    // Three actual kinds: CAS-confirmed jobs, repeated failed attempts and one deferred generation.
    const counted = scenario(),
      originalFailure = new Error("ordinary model processor failure");
    counted.control.pendingNames = ["phase-done.jsonl"];
    for (const outcome of ["done", "failed", "deferred"]) {
      const effect =
        outcome === "done"
          ? "done"
          : outcome === "failed"
            ? originalFailure
            : new MemoryCommitDeferredError();
      counted.add("memory-phase1", "phase-" + outcome + ".jsonl", effect);
      counted.add(
        "memory-session-exit",
        JSON.stringify({
          version: 1,
          requestId: "exit-" + outcome,
          name: "exit-" + outcome + ".jsonl",
          workspaceRoot: root,
        }),
        effect,
      );
      counted.add(
        "memory-antibody",
        JSON.stringify({
          version: 1,
          taskId: "antibody-" + outcome,
          workspaceRoot: root,
          watermark: "sha256-v1:" + "a".repeat(64),
        }),
        effect,
      );
    }
    const archiveFailure = new Error("ordinary original archive failure");
    counted.control.archivePlan = [true, false, archiveFailure];
    const countedOwner = schedulerFor(counted),
      report = await ports.settle(countedOwner.tick(sessions));
    assert.deepEqual(plain(report.jobs), {
      phase1: { done: 1, failed: 3, deferred: 1 },
      sessionExit: { done: 1, failed: 3, deferred: 1 },
      antibody: { done: 1, failed: 3, deferred: 1 },
    });
    assert.deepEqual(
      [report.enqueued, report.done, report.failed, report.deferred, report.pruned],
      [1, 3, 9, 3, 1],
    );
    assert.equal(counted.control.processes, 15);
    assert.equal(counted.control.archiveCalls, 3);
    assert.equal(report.archive.state, "failed");
    assert.equal(report.archive.confirmed, 1);
    assert.equal(report.archive.failure, archiveFailure);
    assert.equal(counted.notices[0].reason, "archive_failed");
    assert.equal(counted.notices[0].cause, archiveFailure);
    assert.equal(countedOwner.lastReport, report);
    assert.ok(Object.isFrozen(report.jobs.phase1));
    assert.equal(counted.live.size, 0);
    assert.match(counted.details.at(-1)[1], /失败尝试 9/);
    assert.equal(counted.calls.filter((row) => row[0] === "complete").length, 3);
    assert.equal(counted.calls.filter((row) => row[0] === "defer").length, 3);
    assert.ok(counted.calls.filter((row) => row[0] === "fail").every((row) => row[4] === true));

    // Original heartbeat token remains live; a rejected completion CAS cannot earn a done count.
    const cas = scenario();
    cas.add("memory-phase1", "cas.jsonl");
    const processGate = ports.defer();
    cas.control.processGate = processGate;
    const casOwner = schedulerFor(cas),
      casPending = ports.ownPromise(casOwner.tick(sessions, false), "original CAS tick");
    await waitFor(() => cas.control.processes === 1);
    const casToken = cas.rows[0].ownership_token;
    ports.advance(300000);
    assert.equal(cas.rows[0].ownership_token, casToken);
    assert.equal(cas.rows[0].lease_until, ports.state.now + 600000);
    assert.equal(cas.calls.find((row) => row[0] === "heartbeat")[3], casToken);
    cas.control.completeFailure = true;
    processGate.resolve();
    await assert.rejects(ports.settle(casPending), /完成状态未确认/);
    assert.equal(casOwner.lastReport.done, 0);
    assert.equal(casOwner.lastReport.failed, 0);
    assert.equal(casOwner.lastReport.archive.state, "not_attempted");
    assert.equal(cas.control.archiveCalls, 0);
    assert.equal(cas.rows[0].status, "running");
    assert.equal(cas.rows[0].ownership_token, casToken);
    assert.equal(cas.control.processes, 1);
    assert.equal(ports.state.timers.size, 0);

    // No registry or rejected original registration: no discovery/model fallback and real capacity facts.
    const absent = scenario();
    absent.add("memory-phase1", "absent.jsonl");
    absent.registry = undefined;
    const absentOwner = schedulerFor(absent);
    await assert.rejects(ports.settle(absentOwner.tick(sessions)), /注册表不可用/);
    assert.equal(absent.control.processes, 0);
    assert.equal(absent.control.discovery, 0);
    assert.equal(absent.notices[0].reason, "registry_unavailable");
    const capacity = scenario(),
      capacityFailure = new Error("original Registry nurse slot unavailable");
    capacity.control.registryFailure = capacityFailure;
    capacity.control.capacity = { slotsFree: false, totalFree: true, depthOk: true };
    const capacityOwner = schedulerFor(capacity);
    await assert.rejects(
      ports.settle(capacityOwner.tick(sessions)),
      (error) => error === capacityFailure,
    );
    assert.equal(capacity.control.processes, 0);
    assert.equal(capacity.live.size, 0);
    assert.equal(capacity.notices[0].cause, capacityFailure);
    assert.deepEqual(plain(capacity.notices[0].capacity), {
      slotsFree: false,
      totalFree: true,
      depthOk: true,
    });

    // Pending/failing original Store drain retains the same Nurse; accepted queued tick dispatches nothing.
    const held = scenario();
    held.add("memory-phase1", "held.jsonl");
    const drainGate = ports.defer(),
      closeFailure = new Error("original Store drain unconfirmed");
    held.drainPlans.push(drainGate);
    const heldOwner = schedulerFor(held);
    const first = ports.ownPromise(heldOwner.tick(sessions, false), "held original Nurse tick");
    const queued = ports.ownPromise(
      heldOwner.tick(sessions, false),
      "original accepted queued tick",
    );
    await waitFor(() => held.control.drains === 1);
    const originalHandle = [...held.live.values()][0];
    assert.ok(originalHandle);
    assert.equal(heldOwner.hasResources, true);
    drainGate.reject(closeFailure);
    await assert.rejects(ports.settle(first), (error) => error === closeFailure);
    await assert.rejects(ports.settle(queued), (error) => error.cause === closeFailure);
    assert.equal(held.live.get(originalHandle.id), originalHandle);
    assert.equal(heldOwner.cleanupFailure, closeFailure);
    assert.equal(held.control.registrations, 1);
    assert.equal(held.control.processes, 1);
    assert.equal(held.control.discovery, 1);
    assert.equal(held.control.drains, 1);
    assert.equal(heldOwner.lastReport.archive.state, "not_attempted");
    await ports.settle(heldOwner.drain());
    assert.equal(held.control.drains, 2);
    assert.equal(held.live.size, 0);
    assert.equal(heldOwner.hasResources, false);
    await assert.rejects(
      ports.settle(heldOwner.tick(sessions, false)),
      (error) => error.cause === closeFailure,
    );
    assert.equal(held.control.processes, 1);

    // Unregister failure keeps the original handle and only that exact resource is retried.
    const unregister = scenario(),
      unregisterFailure = new Error("original unregister unconfirmed");
    unregister.add("memory-phase1", "unregister.jsonl");
    unregister.control.unregisterFailure = unregisterFailure;
    const unregisterOwner = schedulerFor(unregister);
    await assert.rejects(
      ports.settle(unregisterOwner.tick(sessions, false)),
      (error) => error === unregisterFailure,
    );
    const retainedHandle = [...unregister.live.values()][0];
    assert.ok(retainedHandle);
    assert.equal(unregisterOwner.cleanupFailure, unregisterFailure);
    assert.equal(unregisterOwner.hasResources, true);
    unregister.control.unregisterFailure = undefined;
    await ports.settle(unregisterOwner.drain());
    assert.equal(unregister.live.size, 0);
    assert.equal(unregister.control.registrations, 1);
    assert.equal(unregister.control.unregisters, 2);
    assert.equal(unregister.control.processes, 1);

    // Actual ScoutMemory cannot replace a missing queue with a direct model run.
    const missingQueue = scenario();
    missingQueue.queue = undefined;
    const missingScout = scoutFor(missingQueue);
    let queueFailure;
    ownScout(missingScout, missingQueue, () => queueFailure);
    await assert.rejects(
      ports.settle(missingScout.sweepMemories(sessions, false)),
      /持久整理队列不可用/,
    );
    queueFailure = missingQueue.notices[0].cause;
    assert.equal(missingQueue.notices[0].reason, "queue_unavailable");
    assert.equal(missingQueue.control.pipelines, 1);
    assert.equal(missingQueue.control.processes, 0);
    assert.equal(missingQueue.control.discovery, 0);
    const missingDrain = missingScout.drain();
    await assert.rejects(ports.settle(missingDrain), (error) => contains(error, queueFailure));
    const retriedMissingDrain = missingScout.drain();
    assert.notEqual(retriedMissingDrain, missingDrain);
    await assert.rejects(ports.settle(retriedMissingDrain), (error) =>
      contains(error, queueFailure),
    );
    assert.equal(missingQueue.control.drains, 2);
    assert.equal(missingScout.hasActiveWork, false);

    // Actual ScoutMemory retries its original scheduler resource but retains the original failure cause.
    const memory = scenario();
    memory.add("memory-phase1", "scout.jsonl");
    const memoryGate = ports.defer(),
      memoryFailure = new Error("same MemoryStore original close failure");
    memory.drainPlans.push(memoryGate);
    const memoryScout = scoutFor(memory);
    ownScout(memoryScout, memory, () => memoryFailure);
    const sweep = ports.ownPromise(
      memoryScout.sweepMemories(sessions, false),
      "original ScoutMemory sweep",
    );
    await waitFor(() => memory.control.drains === 1);
    const memoryHandle = [...memory.live.values()][0];
    assert.ok(memoryHandle);
    assert.equal(memoryScout.hasActiveWork, true);
    memoryGate.reject(memoryFailure);
    await assert.rejects(ports.settle(sweep), (error) => error === memoryFailure);
    assert.equal(memory.live.get(memoryHandle.id), memoryHandle);
    assert.equal(memoryScout.hasActiveWork, true);
    const failedDrain = memoryScout.drain();
    await assert.rejects(ports.settle(failedDrain), (error) => contains(error, memoryFailure));
    assert.equal(memory.live.size, 0);
    assert.equal(memoryScout.hasActiveWork, false);
    const resourceRetry = memoryScout.drain();
    assert.notEqual(resourceRetry, failedDrain);
    await assert.rejects(ports.settle(resourceRetry), (error) => contains(error, memoryFailure));
    assert.equal(memory.control.registrations, 1);
    assert.equal(memory.control.processes, 1);
    assert.equal(memory.control.discovery, 1);
    assert.equal(memory.control.drains, 3);
    assert.equal(memoryScout.lastReport.jobs.phase1.done, 1);

    // Actual default owner diagnostic consumes the original notice with bounded credential projection.
    const diagnosticOwner = new DefaultSwarmOwner(),
      credential = "nurse-original-secret";
    diagnosticOwner.handleMemoryDegraded({
      reason: "cleanup_unconfirmed",
      message: "Authorization: Bearer " + credential + "\n" + "ordinary ".repeat(200),
    });
    const actualDiagnostic = ports.state.diagnostics.at(-1);
    assert.ok(!actualDiagnostic.includes(credential));
    assert.ok(Buffer.byteLength(actualDiagnostic) <= 1200);
    assert.match(actualDiagnostic, /cleanup_unconfirmed/);
    assert.match(actualDiagnostic, /REDACTED_SECRET/);
    assert.equal(ports.state.loaded.size, 9);
    assert.equal(ports.state.timers.size, 0);
    t.diagnostic(
      JSON.stringify({
        jobs: plain(report.jobs),
        archive: { state: report.archive.state, confirmed: report.archive.confirmed },
        diagnostic: actualDiagnostic,
      }),
    );
  });
});
