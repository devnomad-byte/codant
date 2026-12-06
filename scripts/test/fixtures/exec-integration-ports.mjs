// DDD24 NEW B/C3 ports; original API/Session/Worker owners are loaded separately.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createExecRuntimePorts } from "./exec-runtime-ports.mjs";

export function createExecIntegrationPorts() {
  const ports = createExecRuntimePorts();
  const { deny, state } = ports;
  const originalGuard = ports.guard;
  const recordFailure = (error) => {
    try {
      originalGuard(() => {
        throw error;
      })();
    } catch {
      /* The original persistent registry owns AssertionError. */
    }
  };
  const guard =
    (operation) =>
    (...args) => {
      const box = originalGuard(() => ({ value: operation(...args) }))();
      if (box.value && typeof box.value.then === "function")
        void Promise.resolve(box.value).then(undefined, recordFailure);
      return box.value;
    };
  const ownPromise = guard((promise, label) => {
    assert.ok(promise && typeof promise.then === "function");
    assert.ok(typeof label === "string" && label.length <= 128);
    if (!state.pending.has(promise)) {
      assert.ok(state.pending.size < 128);
      state.pending.set(promise, label);
      void Promise.resolve(promise).then(
        () => state.pending.delete(promise),
        (error) => {
          recordFailure(error);
          state.pending.delete(promise);
        },
      );
    }
    return promise;
  });
  const defer = guard(() => {
    assert.ok(state.gates.size < 32);
    let resolve, reject;
    const gate = { settled: false };
    gate.promise = ownPromise(
      new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      }),
      "integration gate",
    );
    gate.resolve = guard((value) => {
      assert.equal(gate.settled, false);
      gate.settled = true;
      resolve(value);
    });
    gate.reject = guard((error) => {
      assert.equal(gate.settled, false);
      gate.settled = true;
      reject(error);
    });
    state.gates.add(gate);
    return gate;
  });
  const schedule = guard((callback, delay = 0, ...args) => {
    assert.equal(typeof callback, "function");
    assert.ok(args.length <= 8);
    return ports.schedule(() => {
      const value = guard(callback)(...args);
      if (value && typeof value.then === "function")
        ownPromise(value, "original finite timer callback");
    }, delay);
  });
  const emitters = new Set();
  const signals = new Set();
  const controllers = new Set();
  const jobs = new Set();
  const owners = [];
  const observations = { events: 0, listeners: 0, models: [], dispatch: [], receipts: [] };
  const checked = guard;
  class FiniteEmitter extends EventEmitter {
    constructor() {
      super();
      guard(() => {
        assert.ok(emitters.size < 64);
        emitters.add(this);
      })();
    }
    on(name, listener) {
      return guard(() => {
        assert.ok(typeof name === "string" && name.length <= 64);
        assert.equal(typeof listener, "function");
        assert.ok(this.listenerCount(name) < 32);
        assert.ok(++observations.listeners <= 2048);
        return super.on(name, listener);
      })();
    }
    prependListener(name, listener) {
      return guard(() => {
        assert.ok(typeof name === "string" && name.length <= 64);
        assert.equal(typeof listener, "function");
        assert.ok(this.listenerCount(name) < 32);
        assert.ok(++observations.listeners <= 2048);
        return super.prependListener(name, listener);
      })();
    }
    emit(name, ...args) {
      return guard(() => {
        assert.ok(++observations.events <= 4096);
        assert.ok(args.length <= 8);
        return super.emit(name, ...args);
      })();
    }
  }
  const trackSignal = guard((signal) => {
    if (signals.has(signal)) return signal;
    assert.ok(signals.size < 256);
    const rows = [],
      add = signal.addEventListener.bind(signal),
      remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = guard((name, callback, options) => {
      assert.equal(name, "abort");
      assert.equal(typeof callback, "function");
      assert.ok(rows.length < 32);
      assert.ok(options === undefined || options.once === true || options.once === false);
      const row = { callback, wrapped: undefined };
      row.wrapped = guard((...args) => {
        if (options?.once === true) rows.splice(rows.indexOf(row), 1);
        return callback(...args);
      });
      rows.push(row);
      add(name, row.wrapped, options);
    });
    signal.removeEventListener = guard((name, callback) => {
      assert.equal(name, "abort");
      const index = rows.findIndex((row) => row.callback === callback);
      if (index >= 0) {
        remove(name, rows[index].wrapped);
        rows.splice(index, 1);
      }
    });
    signals.add(signal);
    return signal;
  });
  class FiniteAbortController {
    #original = new AbortController();
    constructor() {
      guard(() => {
        assert.ok(controllers.size < 128);
        controllers.add(this);
        trackSignal(this.signal);
      })();
    }
    get signal() {
      return this.#original.signal;
    }
    abort(reason) {
      return guard(() => this.#original.abort(reason))();
    }
  }
  const ownJob = guard((promise, label) => {
    assert.ok(jobs.size < 128);
    const capability = ownPromise(promise, label);
    jobs.add(capability);
    void capability.then(
      () => jobs.delete(capability),
      () => jobs.delete(capability),
    );
    return capability;
  });
  const observe = guard((kind, value) => {
    assert.ok(["models", "dispatch", "receipts"].includes(kind));
    assert.ok(observations[kind].length < 512);
    ports.bytes(JSON.stringify(value), 64 * 1024);
    observations[kind].push(value);
  });
  const abortSignal = Object.freeze({
    any: guard((values) => {
      assert.ok(Array.isArray(values) && values.length <= 16);
      for (const signal of values) assert.ok(signals.has(signal));
      return trackSignal(AbortSignal.any(values));
    }),
    abort: guard((reason) => trackSignal(AbortSignal.abort(reason))),
    timeout: () => deny("native AbortSignal.timeout"),
  });
  const wait = guard(async (promise, label = "original integration operation") => {
    const capability = ownJob(promise, label);
    let outcome;
    void capability.then(
      (value) => {
        outcome = { value };
      },
      (error) => {
        outcome = { error };
      },
    );
    for (let count = 0; count < 4096 && outcome === undefined; count++) await Promise.resolve();
    assert.ok(
      outcome !== undefined,
      "original operation did not settle within finite continuations: " + label,
    );
    if (Object.hasOwn(outcome, "error")) throw outcome.error;
    return outcome.value;
  });
  const ownOwner = guard((owner, close, drain, label, phase = "business") => {
    assert.ok(owner && typeof owner === "object");
    assert.equal(typeof close, "function");
    assert.equal(typeof drain, "function");
    assert.ok(typeof label === "string" && label.length <= 128);
    assert.ok(["business", "peripheral"].includes(phase));
    assert.ok(owners.length < 24 && !owners.some((row) => row.owner === owner));
    owners.push({ owner, close, drain, label, phase });
    return owner;
  });
  const finish = async (primary) => {
    const errors = primary === undefined ? [] : [primary];
    const attempt = async (operation) => {
      try {
        await operation();
      } catch (error) {
        errors.push(error);
      }
    };
    await attempt(() => {
      for (const gate of state.gates)
        if (!gate.settled) gate.reject(new Error("original integration gate closing"));
    });
    for (const row of [
      ...owners.filter((item) => item.phase === "business"),
      ...owners.filter((item) => item.phase === "peripheral"),
    ]) {
      await attempt(() =>
        wait(
          Promise.resolve().then(() => row.close.call(row.owner)),
          row.label + " close",
        ),
      );
      await attempt(() =>
        wait(
          Promise.resolve().then(() => row.drain.call(row.owner)),
          row.label + " drain",
        ),
      );
    }
    await attempt(async () => {
      for (let count = 0; count < 4096 && jobs.size > 0; count++) await Promise.resolve();
      assert.equal(jobs.size, 0);
    });
    const cause =
      errors.length === 0
        ? undefined
        : errors.length === 1
          ? errors[0]
          : new AggregateError(errors, "B/C3 primary and original resource failures", {
              cause: errors[0],
            });
    await ports.finish(cause);
  };
  const makeProcess = guard((args, streams, cwd) => {
    assert.ok(Array.isArray(args) && args.length <= 64);
    for (const argument of args) {
      assert.equal(typeof argument, "string");
      ports.bytes(argument, 1024 * 1024);
    }
    assert.equal(cwd, "/exec-integration/project");
    const events = new FiniteEmitter();
    let exitCode;
    return {
      env: Object.freeze({ CODANT_DATA_DIR: "/exec-integration/state" }),
      argv: ["node", "codant", ...args],
      platform: "linux",
      pid: 24,
      stdin: streams.stdin,
      stdout: streams.stdout,
      stderr: streams.stderr,
      cwd: () => cwd,
      get exitCode() {
        return exitCode;
      },
      set exitCode(value) {
        guard(() => {
          assert.ok(value === undefined || [0, 1, 130].includes(value));
          exitCode = value;
        })();
      },
      on: guard((...values) => {
        events.on(...values);
        return events;
      }),
      once: guard((...values) => {
        events.once(...values);
        return events;
      }),
      removeListener: guard((...values) => {
        events.removeListener(...values);
        return events;
      }),
      listenerCount: guard((...values) => events.listenerCount(...values)),
      signal: guard(() => events.emit("SIGINT")),
      exit: () => deny("native process.exit"),
      chdir: () => deny("process.chdir"),
      kill: () => deny("process.kill"),
      binding: () => deny("process.binding"),
    };
  });
  const assertPorts = guard(() => {
    assert.equal(jobs.size, 0, "original integration jobs remain pending");
    for (const controller of controllers) assert.ok(signals.has(controller.signal));
  });
  return {
    ...ports,
    guard,
    ownPromise,
    defer,
    schedule,
    checked,
    FiniteEmitter,
    AbortController: FiniteAbortController,
    AbortSignal: abortSignal,
    ownJob,
    ownOwner,
    wait,
    finish,
    observe,
    observations,
    makeProcess,
    assertPorts,
  };
}
