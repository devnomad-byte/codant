// DDD24 NEW finite ports. Planned business errors remain separate from harness failures.
import assert from "node:assert/strict";

export function createExecRuntimePorts() {
  const state = {
    now: 1000,
    closed: false,
    operations: 0,
    timerJobs: 0,
    uuids: 0,
    unrefs: 0,
    failures: [],
    gates: new Set(),
    timers: new Map(),
    pending: new Map(),
    owners: [],
    loaded: new Set(),
    vendors: new Set(),
  };
  const recorded = new Set();
  function record(error) {
    if (!recorded.has(error)) {
      assert.ok(recorded.size < 128, "finite failure registry");
      recorded.add(error);
      state.failures.push(error);
    }
  }
  function harnessFailure(error) {
    if (error?.code === "ERR_ASSERTION" || error?.name === "AssertionError") record(error);
    return error;
  }
  function guard(operation) {
    return (...args) => {
      try {
        const value = operation(...args);
        return value && typeof value.then === "function"
          ? Promise.resolve(value).catch((error) => {
              throw harnessFailure(error);
            })
          : value;
      } catch (error) {
        throw harnessFailure(error);
      }
    };
  }
  const step = guard(() => {
    assert.equal(state.closed, false, "port called after final proof");
    assert.ok(++state.operations <= 8192, "finite port operations");
  });
  const randomUUID = guard(() => {
    step();
    assert.ok(++state.uuids <= 4096, "finite transfer identities");
    return "00000000-0000-4000-8000-" + state.uuids.toString(16).padStart(12, "0");
  });
  const deny = guard((name) => {
    assert.fail("unreviewed actuator/import: " + name);
  });
  const bytes = guard((value, maximum = 32 * 1024 * 1024) => {
    assert.ok(Number.isInteger(maximum) && maximum >= 0 && maximum <= 64 * 1024 * 1024);
    assert.ok(typeof value === "string" || ArrayBuffer.isView(value));
    const size = typeof value === "string" ? Buffer.byteLength(value) : value.byteLength;
    assert.ok(size <= maximum, "finite byte input");
    return size;
  });
  const ownPromise = guard((promise, label) => {
    assert.ok(promise && typeof promise.then === "function");
    assert.ok(typeof label === "string" && label.length <= 128);
    if (!state.pending.has(promise)) {
      assert.ok(state.pending.size < 128, "finite original promises");
      state.pending.set(promise, label);
      Promise.resolve(promise).then(
        () => state.pending.delete(promise),
        (error) => {
          harnessFailure(error);
          state.pending.delete(promise);
        },
      );
    }
    return promise;
  });
  const defer = guard(() => {
    step();
    assert.ok(state.gates.size < 32, "finite original gates");
    let resolve, reject;
    const gate = { settled: false };
    gate.promise = ownPromise(
      new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      }),
      "gate",
    );
    gate.resolve = guard((value) => {
      step();
      assert.equal(gate.settled, false);
      gate.settled = true;
      resolve(value);
    });
    gate.reject = guard((error) => {
      step();
      assert.equal(gate.settled, false);
      gate.settled = true;
      reject(error);
    });
    state.gates.add(gate);
    return gate;
  });
  const schedule = guard((callback, delay = 0, ...args) => {
    step();
    assert.equal(typeof callback, "function");
    assert.ok(Number.isFinite(delay) && delay >= 0 && delay <= 300000);
    assert.ok(state.timers.size < 64 && ++state.timerJobs <= 1024);
    assert.ok(args.length <= 8);
    const token = { due: state.now + delay, callback: guard(callback), args };
    token.unref = guard(() => {
      step();
      assert.ok(state.timers.has(token));
      assert.ok(++state.unrefs <= 1024);
      return token;
    });
    state.timers.set(token, token);
    return token;
  });
  const clearTimer = guard((token) => {
    step();
    state.timers.delete(token);
  });
  const advanceTime = guard((milliseconds) => {
    step();
    assert.ok(Number.isInteger(milliseconds) && milliseconds >= 0 && milliseconds <= 300000);
    const until = state.now + milliseconds;
    for (let count = 0; ; count++) {
      const next = [...state.timers.values()]
        .filter((row) => row.due <= until)
        .sort((a, b) => a.due - b.due)[0];
      if (!next) break;
      assert.ok(count < 512, "finite timer callbacks");
      state.now = next.due;
      state.timers.delete(next);
      const result = next.callback(...next.args);
      if (result && typeof result.then === "function")
        ownPromise(result, "original timer callback");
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
  const ownOwner = guard((owner, close, drain, label) => {
    step();
    assert.ok(owner && (typeof owner === "object" || typeof owner === "function"));
    assert.ok(typeof close === "function" && typeof drain === "function");
    assert.ok(typeof label === "string" && label.length <= 128);
    assert.ok(!state.owners.some((row) => row.owner === owner));
    assert.ok(state.owners.length < 16, "finite original owners");
    state.owners.push({ owner, close, drain, label });
    return owner;
  });
  async function settleOriginal(promise, label) {
    let outcome;
    ownPromise(promise, label);
    Promise.resolve(promise).then(
      (value) => {
        outcome = { value };
      },
      (error) => {
        harnessFailure(error);
        outcome = { error };
      },
    );
    for (let count = 0; count < 128 && !outcome; count++) {
      await Promise.resolve();
      if (!outcome && state.timers.size) {
        const due = Math.min(...[...state.timers.values()].map((row) => row.due));
        advanceTime(Math.max(0, due - state.now));
      }
    }
    assert.ok(outcome, "unconfirmed original promise retained: " + label);
    if (Object.hasOwn(outcome, "error")) throw outcome.error;
    return outcome.value;
  }
  const settle = guard(settleOriginal);
  async function finish(primary) {
    const errors = primary === undefined ? [] : [primary];
    const attempt = async (operation) => {
      try {
        await operation();
      } catch (error) {
        harnessFailure(error);
        errors.push(error);
      }
    };
    await attempt(() => {
      for (const gate of state.gates)
        if (!gate.settled) gate.reject(new Error("finite fixture closing"));
    });
    for (const row of state.owners) {
      await attempt(() => settle(Promise.resolve(row.close.call(row.owner)), row.label + " close"));
      await attempt(() => settle(Promise.resolve(row.drain.call(row.owner)), row.label + " drain"));
    }
    await Promise.resolve();
    await attempt(() => assert.equal(state.pending.size, 0, "original promises still unconfirmed"));
    await attempt(() => assert.equal(state.timers.size, 0, "original timers still held"));
    for (const error of state.failures) if (!errors.includes(error)) errors.push(error);
    state.closed = true;
    if (errors.length === 1) throw errors[0];
    if (errors.length)
      throw new AggregateError(errors, "DDD24 primary and original-owner failures", {
        cause: errors[0],
      });
  }
  return {
    state,
    guard,
    deny,
    bytes,
    defer,
    schedule,
    clearTimer,
    advanceTime,
    Date: FixtureDate,
    randomUUID,
    ownPromise,
    ownOwner,
    settle,
    finish,
  };
}
