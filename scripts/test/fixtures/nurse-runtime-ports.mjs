// DDD24 D: finite external ports, never native business IO or a replacement Nurse algorithm.
import assert from "node:assert/strict";

export function createNursePorts() {
  const state = {
    now: 1000,
    closed: false,
    operations: 0,
    identities: 0,
    failures: [],
    pending: new Map(),
    gates: new Set(),
    timers: new Map(),
    owners: [],
    loaded: new Set(),
    diagnostics: [],
    intervals: 0,
    controllers: 0,
    signalCombinations: 0,
  };
  const recorded = new Set(),
    timerTokens = new WeakSet(),
    signalTokens = new WeakSet();
  function record(error) {
    if (error?.code !== "ERR_ASSERTION" && error?.name !== "AssertionError") return;
    if (recorded.has(error)) return;
    if (recorded.size < 128) {
      recorded.add(error);
      state.failures.push(error);
    } else if (state.failures.length === 128) state.failures.push(error);
  }
  function checked(operation) {
    return (...args) => {
      try {
        const value = operation(...args);
        return value && typeof value.then === "function"
          ? Promise.resolve(value).catch((error) => {
              record(error);
              throw error;
            })
          : value;
      } catch (error) {
        record(error);
        throw error;
      }
    };
  }
  const step = checked(() => {
    assert.equal(state.closed, false);
    assert.ok(++state.operations <= 8192, "finite Nurse port calls");
  });
  const deny = checked((name) => {
    assert.fail("unreviewed Nurse actuator/import: " + name);
  });
  const bounded = checked((value, maximum = 65536) => {
    assert.equal(typeof value, "string");
    assert.ok(Number.isInteger(maximum) && maximum >= 0 && maximum <= 1024 * 1024);
    assert.ok(Buffer.byteLength(value) <= maximum, "finite Nurse text bytes");
    return value;
  });
  const randomUUID = checked(() => {
    step();
    assert.ok(++state.identities <= 256);
    return "00000000-0000-4000-8000-" + state.identities.toString(16).padStart(12, "0");
  });
  const ownPromise = (promise, label) => {
    checked(() => {
      assert.ok(promise && typeof promise.then === "function");
      bounded(label, 128);
      if (!state.pending.has(promise)) {
        assert.ok(state.pending.size < 64);
        state.pending.set(promise, label);
        Promise.resolve(promise).then(
          () => state.pending.delete(promise),
          (error) => {
            record(error);
            state.pending.delete(promise);
          },
        );
      }
    })();
    return promise;
  };
  const defer = checked(() => {
    step();
    assert.ok(state.gates.size < 24);
    let resolve, reject;
    const gate = { settled: false };
    gate.promise = ownPromise(
      new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      }),
      "original gate",
    );
    gate.resolve = checked((value) => {
      step();
      assert.equal(gate.settled, false);
      gate.settled = true;
      resolve(value);
    });
    gate.reject = checked((error) => {
      step();
      assert.equal(gate.settled, false);
      gate.settled = true;
      reject(error);
    });
    state.gates.add(gate);
    return gate;
  });
  const interval = checked((callback, delay) => {
    step();
    assert.equal(typeof callback, "function");
    assert.equal(delay, 300000);
    assert.ok(state.timers.size < 32 && ++state.intervals <= 128);
    const token = { callback: checked(callback), delay, due: state.now + delay };
    token.unref = checked(() => {
      step();
      assert.ok(state.timers.has(token));
      return token;
    });
    timerTokens.add(token);
    state.timers.set(token, token);
    return token;
  });
  const clearInterval = checked((token) => {
    step();
    assert.ok(timerTokens.has(token), "only original virtual interval tokens");
    state.timers.delete(token);
  });
  const advance = checked((milliseconds) => {
    step();
    assert.ok(Number.isInteger(milliseconds) && milliseconds >= 0 && milliseconds <= 600000);
    const until = state.now + milliseconds;
    for (let count = 0; ; count++) {
      const next = [...state.timers.values()]
        .filter((row) => row.due <= until)
        .sort((a, b) => a.due - b.due)[0];
      if (next === undefined) break;
      assert.ok(count < 64);
      state.now = next.due;
      next.due += next.delay;
      const result = next.callback();
      if (result && typeof result.then === "function")
        ownPromise(result, "original interval callback");
    }
    state.now = until;
  });
  class FixtureDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [state.now]));
    }
    static now() {
      return state.now;
    }
  }
  class FiniteAbortController extends AbortController {
    constructor() {
      checked(() => {
        step();
        assert.ok(++state.controllers <= 128);
      })();
      super();
      signalTokens.add(this.signal);
    }
  }
  const finiteAbortSignal = new Proxy(
    Object.freeze({
      any: checked((signals) => {
        step();
        assert.ok(Array.isArray(signals) && signals.length > 0 && signals.length <= 2);
        assert.ok(++state.signalCombinations <= 128);
        for (const signal of signals)
          assert.ok(signalTokens.has(signal), "only original owned signals");
        const combined = AbortSignal.any(signals);
        signalTokens.add(combined);
        return combined;
      }),
    }),
    {
      get(target, name) {
        return Object.hasOwn(target, name) ? target[name] : deny("AbortSignal." + String(name));
      },
    },
  );
  const own = checked((owner, stop, drain, prove, label) => {
    step();
    bounded(label, 128);
    assert.ok(
      owner &&
        typeof owner === "object" &&
        typeof stop === "function" &&
        typeof drain === "function" &&
        typeof prove === "function",
    );
    assert.ok(state.owners.length < 24 && !state.owners.some((row) => row.owner === owner));
    state.owners.push({ owner, stop, drain, prove, label });
    return owner;
  });
  const settle = checked(async (promise, label = "original Nurse operation") => {
    ownPromise(promise, label);
    let outcome;
    Promise.resolve(promise).then(
      (value) => {
        outcome = { value };
      },
      (error) => {
        record(error);
        outcome = { error };
      },
    );
    for (let count = 0; count < 512 && outcome === undefined; count++) await Promise.resolve();
    assert.ok(outcome, "original operation did not settle: " + label);
    if (Object.hasOwn(outcome, "error")) throw outcome.error;
    return outcome.value;
  });
  const stderr = checked((text) => {
    step();
    bounded(text, 4096);
    assert.ok(state.diagnostics.length < 32);
    state.diagnostics.push(text);
    return true;
  });
  async function finish(primary) {
    const failures = primary === undefined ? [] : [primary];
    const attempt = async (operation) => {
      try {
        await operation();
      } catch (error) {
        record(error);
        failures.push(error);
      }
    };
    await attempt(() => {
      for (const gate of state.gates)
        if (!gate.settled) gate.reject(new Error("finite Nurse fixture closing"));
    });
    for (const row of state.owners) {
      await attempt(() => row.stop.call(row.owner));
      await attempt(() =>
        settle(Promise.resolve(row.drain.call(row.owner)), row.label + " original drain"),
      );
      await attempt(() => row.prove.call(row.owner));
    }
    await Promise.resolve();
    await attempt(() =>
      assert.equal(state.pending.size, 0, "original promises remain unconfirmed"),
    );
    await attempt(() => assert.equal(state.timers.size, 0, "original intervals remain held"));
    for (const error of state.failures) if (!failures.includes(error)) failures.push(error);
    state.closed = true;
    if (failures.length === 1) throw failures[0];
    if (failures.length)
      throw new AggregateError(failures, "Nurse primary and original-owner failures", {
        cause: failures[0],
      });
  }
  return {
    state,
    checked,
    step,
    deny,
    bounded,
    randomUUID,
    ownPromise,
    defer,
    interval,
    clearInterval,
    advance,
    Date: FixtureDate,
    AbortController: FiniteAbortController,
    AbortSignal: finiteAbortSignal,
    own,
    settle,
    stderr,
    finish,
  };
}

/** Queue/Registry/processor and Store effects are peripheral interfaces, not Nurse decisions. */
export function createNurseScenario(ports) {
  const { checked, step, bounded, randomUUID } = ports;
  const rows = [],
    live = new Map(),
    notices = [],
    details = [],
    calls = [],
    drainPlans = [];
  const control = {
    registryFailure: undefined,
    unregisterFailure: undefined,
    completeFailure: false,
    capacity: { slotsFree: true, totalFree: true, depthOk: true },
    pendingNames: [],
    outcomes: new Map(),
    archivePlan: [],
    writeEnabled: true,
    processGate: undefined,
    processes: 0,
    discovery: 0,
    drains: 0,
    archiveCalls: 0,
    registrations: 0,
    unregisters: 0,
    pipelines: 0,
  };
  const method = (operation) =>
    checked((...args) => {
      step();
      return operation(...args);
    });
  const keyOf = (kind, key) => kind + "\0" + key;
  const add = method((kind, key, outcome = "done") => {
    assert.ok(["memory-phase1", "memory-session-exit", "memory-antibody"].includes(kind));
    bounded(key, 4096);
    assert.ok(rows.length < 32);
    assert.ok(!rows.some((row) => row.kind === kind && row.job_key === key));
    const row = {
      kind,
      job_key: key,
      status: "pending",
      retry_remaining: 3,
      ownership_token: null,
      lease_until: null,
      updated_at: ports.state.now,
    };
    rows.push(row);
    control.outcomes.set(keyOf(kind, key), outcome);
    return row;
  });
  const current = (kind, key, token) =>
    rows.find(
      (row) =>
        row.kind === kind &&
        row.job_key === key &&
        row.status === "running" &&
        row.ownership_token === token &&
        row.lease_until > ports.state.now,
    );
  const release = (row, status) => {
    row.status = status;
    row.ownership_token = null;
    row.lease_until = null;
  };
  const queue = {
    enqueue: method((kind, key) => {
      bounded(key, 4096);
      if (!rows.some((row) => row.kind === kind && row.job_key === key)) add(kind, key);
    }),
    claim: method((kind, excluded = []) => {
      assert.ok(excluded.length <= 32);
      calls.push(["claim", kind]);
      assert.ok(calls.length <= 512);
      const row = rows.find(
        (candidate) =>
          candidate.kind === kind &&
          candidate.status === "pending" &&
          !excluded.includes(candidate.job_key),
      );
      if (!row) return null;
      row.status = "running";
      row.ownership_token = randomUUID();
      row.updated_at = ports.state.now;
      row.lease_until = ports.state.now + 600000;
      return { ...row };
    }),
    isCurrent: method((kind, key, token) => Boolean(current(kind, key, token))),
    heartbeat: method((kind, key, token) => {
      calls.push(["heartbeat", kind, key, token]);
      assert.ok(calls.length <= 512);
      const row = current(kind, key, token);
      if (!row) return false;
      row.updated_at = ports.state.now;
      row.lease_until = ports.state.now + 600000;
      return true;
    }),
    setWatermark: method((kind, key, watermark, token) => {
      bounded(watermark, 128);
      const row = current(kind, key, token);
      if (!row) return false;
      row.input_watermark = watermark;
      return true;
    }),
    complete: method((kind, key, token) => {
      calls.push(["complete", kind, key, token]);
      assert.ok(calls.length <= 512);
      const row = current(kind, key, token);
      if (!row || control.completeFailure) return false;
      release(row, "done");
      return true;
    }),
    fail: method((kind, key, token, retryable) => {
      assert.equal(typeof retryable, "boolean");
      calls.push(["fail", kind, key, token, retryable]);
      assert.ok(calls.length <= 512);
      const row = current(kind, key, token);
      if (!row) return false;
      const pending = retryable && row.retry_remaining > 1;
      row.retry_remaining = retryable ? Math.max(0, row.retry_remaining - 1) : 0;
      release(row, pending ? "pending" : "failed");
      return true;
    }),
    defer: method((kind, key, token) => {
      calls.push(["defer", kind, key, token]);
      assert.ok(calls.length <= 512);
      const row = current(kind, key, token);
      if (!row) return false;
      release(row, "pending");
      return true;
    }),
    antibodyWorkspace: method((taskId) => {
      bounded(taskId, 256);
      return "/nurse-project";
    }),
    listAntibodyTasks: method(() => []),
    rotateAntibodyTask: method(() => ports.deny("unplanned antibody discovery")),
  };
  const registry = {
    capacityOf: method((caste) => {
      assert.equal(caste, "nurse");
      return { ...control.capacity };
    }),
    register: method((caste) => {
      assert.equal(caste, "nurse");
      assert.ok(++control.registrations <= 16);
      if (control.registryFailure !== undefined) throw control.registryFailure;
      assert.equal(live.size, 0, "one original non-evictable Nurse");
      const handle = { id: "nurse-" + randomUUID() };
      live.set(handle.id, handle);
      return handle;
    }),
    setStatus: method((id, status) => {
      assert.ok(live.has(id));
      assert.equal(status, "running");
    }),
    setDetail: method((id, detail) => {
      assert.ok(live.has(id));
      bounded(detail, 4096);
      assert.ok(details.length < 32);
      details.push([id, detail]);
    }),
    unregister: method((id, reason) => {
      assert.ok(live.has(id), "only original registered handle");
      bounded(reason, 32);
      assert.ok(++control.unregisters <= 16);
      if (control.unregisterFailure !== undefined) throw control.unregisterFailure;
      live.delete(id);
    }),
  };
  const effect = checked(async (kind, key, job) => {
    step();
    assert.ok(++control.processes <= 64);
    assert.ok(job && typeof job.assertCurrent === "function");
    job.assertCurrent();
    if (control.processGate !== undefined) await control.processGate.promise;
    job.assertCurrent();
    const outcome = control.outcomes.get(keyOf(kind, key)) ?? "done";
    if (outcome !== "done") throw outcome;
    return 7; // Processor return count is deliberately distinct from confirmed job count.
  });
  const processor = {
    listPending: method(async (directory) => {
      assert.equal(directory, "/nurse-fixture/sessions");
      assert.ok(++control.discovery <= 32);
      assert.ok(control.pendingNames.length <= 16);
      return [...control.pendingNames];
    }),
    processOne: method((name, directory, owner, job) => {
      assert.equal(directory, "/nurse-fixture/sessions");
      assert.equal(owner, undefined);
      return effect("memory-phase1", name, job);
    }),
    runForSession: method((file, root, job) => {
      assert.equal(root, "/nurse-project");
      bounded(file, 256);
      const row = rows.find(
        (candidate) =>
          candidate.kind === "memory-session-exit" &&
          candidate.status === "running" &&
          file === "/nurse-fixture/sessions/" + JSON.parse(candidate.job_key).name,
      );
      assert.ok(row);
      return effect(row.kind, row.job_key, job);
    }),
    runAntibody: method((source, job) => {
      assert.equal(source.workspaceRoot, "/nurse-project");
      assert.equal(job.expectedWatermark, source.watermark);
      const row = rows.find(
        (candidate) =>
          candidate.kind === "memory-antibody" &&
          candidate.status === "running" &&
          JSON.parse(candidate.job_key).taskId === source.taskId,
      );
      assert.ok(row);
      return effect(row.kind, row.job_key, job).then(() => undefined);
    }),
  };
  const backend = {
    get writeEnabled() {
      step();
      return control.writeEnabled;
    },
    assertOpen: method(() => undefined),
    db: method(() => ({
      prepare: method((sql) => {
        assert.equal(
          sql,
          "SELECT id FROM cards WHERE manual = 0 AND usage_count = 0 AND last_used < ?",
        );
        return {
          all: method((cutoff) => {
            assert.ok(Number.isFinite(cutoff));
            assert.ok(control.archivePlan.length <= 8);
            return control.archivePlan.map((_value, index) => ({ id: "card-" + index }));
          }),
        };
      }),
    })),
    mutate: method((operation) => {
      assert.equal(typeof operation, "function");
      return operation();
    }),
    archiveWeak: method(async (id, cutoff, usage) => {
      assert.ok(Number.isFinite(cutoff));
      assert.equal(usage, true);
      assert.ok(++control.archiveCalls <= 16);
      assert.match(id, /^card-[0-7]$/);
      const outcome = control.archivePlan[Number(id.slice(5))];
      if (typeof outcome !== "boolean") throw outcome;
      return outcome;
    }),
    drain: method(() => {
      assert.ok(++control.drains <= 16);
      const plan = drainPlans.shift();
      if (plan?.promise !== undefined) return plan.promise;
      if (plan !== undefined) return Promise.reject(plan);
      return Promise.resolve();
    }),
  };
  let store;
  const attachStore = method((original) => {
    assert.equal(store, undefined);
    store = original;
    return store;
  });
  const pipeline = method((options) => {
    assert.equal(options.store, store);
    assert.ok(options.signal && typeof options.signal.throwIfAborted === "function");
    assert.ok(++control.pipelines <= 2);
    return {
      listPending: processor.listPending,
      processOne: processor.processOne,
      runForSession: processor.runForSession,
      runAntibody: method((taskId, root, failure, job) => {
        assert.equal(typeof failure, "function");
        return processor.runAntibody(
          { version: 1, taskId, workspaceRoot: root, watermark: job.expectedWatermark },
          job,
        );
      }),
    };
  });
  const onDegraded = method((notice) => {
    assert.ok(notices.length < 32);
    bounded(notice.message, 4096);
    notices.push(notice);
  });
  return {
    control,
    rows,
    live,
    notices,
    details,
    calls,
    drainPlans,
    queue,
    registry,
    processor,
    backend,
    attachStore,
    pipeline,
    onDegraded,
    add,
    get store() {
      return store;
    },
  };
}
