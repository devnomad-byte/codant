import assert from "node:assert/strict";

export function createPatchPorts() {
  const state = {
    failures: [],
    pending: new Map(),
    gates: new Set(),
    timers: new Map(),
    owners: [],
    loaded: new Set(),
    operations: 0,
    now: 0,
    finished: false,
  };
  const remember = (error) => {
    if (error?.name !== "AssertionError") return;
    if (state.failures.length < 128) state.failures.push(error);
    else if (state.failures.length === 128)
      state.failures.push(new Error("fixture assertion overflow"));
  };
  const guard =
    (operation) =>
    (...args) => {
      let value;
      try {
        value = operation(...args);
      } catch (error) {
        remember(error);
        throw error;
      }
      if (value && typeof value.then === "function")
        void Promise.resolve(value).then(undefined, remember);
      return value;
    };
  const deny = guard((operation) => assert.fail("DENY " + operation));
  const step = guard((label) => {
    assert.ok(typeof label === "string" && label.length <= 160);
    assert.ok(++state.operations <= 8192, label);
  });
  const bytes = guard((value, maximum = 32 * 1024 * 1024) => {
    assert.ok(Number.isInteger(maximum) && maximum >= 0 && maximum <= 64 * 1024 * 1024);
    const length =
      typeof value === "string"
        ? Buffer.byteLength(value, "utf8")
        : ArrayBuffer.isView(value)
          ? value.byteLength
          : value instanceof ArrayBuffer
            ? value.byteLength
            : undefined;
    assert.ok(length !== undefined && length <= maximum);
    return length;
  });
  const ownPromise = guard((promise, label) => {
    assert.ok(promise && typeof promise.then === "function");
    assert.ok(typeof label === "string" && label.length <= 160);
    if (!state.pending.has(promise)) {
      assert.ok(state.pending.size < 128);
      state.pending.set(promise, label);
      void Promise.resolve(promise).then(
        () => {
          state.pending.delete(promise);
        },
        (error) => {
          remember(error);
          state.pending.delete(promise);
        },
      );
    }
    return promise;
  });
  const defer = guard(() => {
    assert.ok(state.gates.size < 32);
    let yes, no;
    const gate = { settled: false };
    gate.promise = ownPromise(
      new Promise((resolve, reject) => {
        yes = resolve;
        no = reject;
      }),
      "original gate",
    );
    gate.resolve = guard((value) => {
      assert.equal(gate.settled, false);
      gate.settled = true;
      yes(value);
    });
    gate.reject = guard((error) => {
      assert.equal(gate.settled, false);
      gate.settled = true;
      no(error);
    });
    state.gates.add(gate);
    return gate;
  });
  let timerId = 0,
    timerCalls = 0;
  const schedule = guard((callback, delay = 0, ...args) => {
    assert.equal(typeof callback, "function");
    assert.ok(Number.isFinite(delay) && delay >= 0 && delay <= 300_000);
    assert.ok(args.length <= 8 && state.timers.size < 128 && ++timerCalls <= 512);
    const timer = {
      id: ++timerId,
      at: state.now + delay,
      callback,
      args,
      unref: guard(() => {
        step("timer unref");
        return timer;
      }),
    };
    state.timers.set(timer, timer);
    return timer;
  });
  const clearTimer = guard((timer) => {
    assert.ok(timer === undefined || (timer && Number.isInteger(timer.id) && timer.id <= timerId));
    state.timers.delete(timer);
  });
  const advance = guard(async (milliseconds) => {
    assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 300_000);
    const end = state.now + milliseconds;
    let fired = 0;
    while (true) {
      const next = [...state.timers.values()]
        .filter((row) => row.at <= end)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      assert.ok(++fired <= 512);
      state.now = next.at;
      state.timers.delete(next);
      const value = guard(next.callback)(...next.args);
      if (value && typeof value.then === "function") ownPromise(value, "original timer callback");
      await Promise.resolve();
    }
    state.now = end;
    for (let index = 0; index < 16; index++) await Promise.resolve();
  });
  class FiniteDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [state.now]));
    }
    static now() {
      return state.now;
    }
  }
  const ownOwner = guard((owner, close, prove, label) => {
    assert.ok(owner && typeof close === "function" && typeof prove === "function");
    assert.ok(typeof label === "string" && label.length <= 160 && state.owners.length < 16);
    assert.ok(!state.owners.some((row) => row.owner === owner));
    state.owners.push({ owner, close, prove, label });
    return owner;
  });
  const finish = async (primary) => {
    const failures = primary === undefined ? [] : [primary];
    const collect = (error) => {
      failures.push(error ?? new Error("nullish cleanup failure", { cause: error }));
    };
    try {
      guard(() => {
        assert.equal(state.finished, false);
        state.finished = true;
      })();
      for (const gate of state.gates)
        if (!gate.settled)
          gate.reject(primary ?? new Error("fixture finally settled original gate"));
      for (let index = 0; index < 16; index++) await Promise.resolve();
    } catch (error) {
      collect(error);
    }
    for (const row of [...state.owners].reverse()) {
      try {
        await guard(() => row.close.call(row.owner))();
      } catch (error) {
        collect(error);
      }
      try {
        await guard(() => row.prove.call(row.owner))();
      } catch (error) {
        collect(error);
      }
    }
    try {
      for (let index = 0; index < 16; index++) await Promise.resolve();
      guard(() => {
        assert.equal(state.pending.size, 0, "original pending promises");
        assert.equal(state.timers.size, 0, "original timer handles");
      })();
    } catch (error) {
      collect(error);
    }
    failures.push(...state.failures.filter((error) => !failures.includes(error)));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "patch fixture failed with original causes");
  };
  return {
    state,
    guard,
    deny,
    step,
    bytes,
    ownPromise,
    defer,
    schedule,
    clearTimer,
    advance,
    Date: FiniteDate,
    ownOwner,
    finish,
  };
}
