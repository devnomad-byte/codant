// DDD23 S3: bounded virtual Worker/transport/timer ports; no native actuator is reachable.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

export function createSchemaPorts() {
  const state = {
    denied: 0,
    closed: false,
    failures: [],
    observations: new Map(),
    workers: [],
    transports: [],
    owners: [],
    loaded: new Set(),
    vendors: new Set(),
    workerPlans: [],
    transportPlans: [],
  };
  const deny = (name) => {
    state.denied++;
    throw new Error("MCP S3 finite port denied: " + name);
  };
  let now = 1_000_000,
    nextTimer = 0,
    timerRuns = 0,
    operations = 0,
    messageBytes = 0;
  const timers = new Map(),
    gates = new Set(),
    signalOnly = new Set();
  const step = () => assert.ok(++operations <= 40_000, "Finite port operation limit");
  const recordAssertion = (error) => {
    if (error instanceof assert.AssertionError) state.failures.push(error);
    throw error;
  };
  const checked = (fn) =>
    function (...args) {
      try {
        step();
        const value = Reflect.apply(fn, this, args);
        if (value && typeof value.then === "function") {
          const record = { original: value, settled: false };
          assert.ok(state.observations.size < 40000);
          state.observations.set(value, record);
          record.observer = value.then(
            (result) => {
              record.settled = true;
              record.value = result;
            },
            (error) => {
              record.settled = true;
              record.error = error;
              if (error instanceof assert.AssertionError) state.failures.push(error);
            },
          );
        }
        return value;
      } catch (error) {
        return recordAssertion(error);
      }
    };
  function schedule(callback, milliseconds, ...args) {
    assert.equal(typeof callback, "function");
    assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 600_000);
    assert.ok(timers.size < 512 && ++nextTimer <= 8192);
    const token = {
      id: nextTimer,
      unref() {
        return this;
      },
      ref() {
        return this;
      },
    };
    timers.set(token, { at: now + milliseconds, callback: checked(callback), args });
    return token;
  }
  class ManualDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [now]));
    }
    static now() {
      return now;
    }
  }
  class ManualAbortSignal extends AbortSignal {
    static timeout(milliseconds) {
      const controller = new AbortController();
      const token = schedule(
        () => controller.abort(new DOMException("Timeout", "TimeoutError")),
        milliseconds,
      );
      signalOnly.add(token);
      return controller.signal;
    }
  }
  async function settle() {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  }
  async function advance(milliseconds) {
    assert.ok(Number.isFinite(milliseconds) && milliseconds >= 0 && milliseconds <= 600_000);
    const target = now + milliseconds;
    for (;;) {
      const next = [...timers]
        .filter(([, row]) => row.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      assert.ok(++timerRuns <= 8192);
      timers.delete(next[0]);
      now = next[1].at;
      next[1].callback(...next[1].args);
      await settle();
    }
    now = target;
    await settle();
  }
  function defer() {
    assert.ok(gates.size < 128);
    let yes, no;
    const promise = new Promise((resolve, reject) => {
      yes = resolve;
      no = reject;
    });
    promise.catch(() => {});
    const row = { promise, settled: false };
    gates.add(row);
    const finish = (fn, value) => {
      assert.ok(!row.settled);
      row.settled = true;
      gates.delete(row);
      fn(value);
    };
    return Object.assign(row, {
      resolve: checked((value) => finish(yes, value)),
      reject: checked((error) => finish(no, error)),
    });
  }
  function bounded(value, maximum = 4 * 1024 * 1024 + 4096) {
    const serialized = JSON.stringify(value);
    assert.equal(typeof serialized, "string");
    const bytes = Buffer.byteLength(serialized);
    messageBytes += bytes;
    assert.ok(bytes <= maximum && messageBytes <= 96 * 1024 * 1024);
    return JSON.parse(serialized);
  }
  class WorkerPort extends EventEmitter {
    constructor(url, options) {
      super();
      assert.ok(!state.closed && state.workers.length < 64);
      assert.ok(state.workerPlans.length, "Every virtual Worker has an explicit finite plan");
      assert.match(String(url), /\/packages\/core\/src\/mcp\/schema-worker\.js$/);
      assert.equal(options.eval, false);
      assert.deepEqual(Array.from(options.execArgv), []);
      assert.deepEqual(Object.keys(options.env), []);
      assert.deepEqual(
        { ...options.resourceLimits },
        { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      );
      assert.ok(Number.isSafeInteger(options.workerData.epoch));
      const plan = state.workerPlans.shift();
      if (plan.launchError) throw plan.launchError;
      let terminateYes, terminateNo;
      const terminated = new Promise((resolve, reject) => {
        terminateYes = resolve;
        terminateNo = reject;
      });
      terminated.catch(() => {});
      const row = {
        worker: this,
        epoch: options.workerData.epoch,
        sent: [],
        replies: [],
        terminateCalls: 0,
        exitConfirmed: false,
        terminateConfirmed: false,
        expectedUnconfirmed: false,
        ready: false,
        plan,
        terminated,
      };
      this.row = row;
      state.workers.push(row);
      row.message = checked((value) =>
        this.emit("message", state.mainClone(bounded(value, 5 * 1024 * 1024), 5 * 1024 * 1024)),
      );
      row.exit = checked((code = 0) => {
        assert.ok(!row.exitConfirmed);
        row.exitConfirmed = true;
        this.emit("exit", code);
      });
      row.confirmTermination = checked((code = 0) => {
        assert.ok(!row.terminateConfirmed);
        row.terminateConfirmed = true;
        terminateYes(code);
      });
      row.rejectTermination = checked((error) => {
        assert.ok(!row.terminateConfirmed);
        row.terminateConfirmed = true;
        terminateNo(error);
      });
      row.deliver = checked((index) => {
        const message = row.sent[index];
        assert.ok(row.ready && message && !message.delivered && !row.exitConfirmed);
        message.delivered = true;
        row.parent.emit("message", row.runtime.clone(message.value));
      });
      Promise.resolve()
        .then(async () => {
          assert.equal(typeof state.startWorker, "function");
          await state.startWorker(row);
          row.ready = true;
          if (!plan.holdJobs)
            for (let i = 0; i < row.sent.length; i++) if (!row.sent[i].delivered) row.deliver(i);
        })
        .catch((error) => {
          state.failures.push(error);
          this.emit("error", error);
        });
    }
    postMessage(value) {
      step();
      const row = this.row;
      assert.ok(!row.exitConfirmed && row.sent.length < 1024);
      if (row.plan.postError) throw row.plan.postError;
      row.sent.push({ value: bounded(value), delivered: false });
      if (row.ready && !row.plan.holdJobs) row.deliver(row.sent.length - 1);
    }
    terminate() {
      step();
      const row = this.row;
      assert.equal(++row.terminateCalls, 1);
      if (row.plan.terminateError) throw row.plan.terminateError;
      Promise.resolve()
        .then(() => {
          if (!row.plan.holdExit && !row.exitConfirmed) row.exit();
          if (!row.plan.holdTerminate && !row.terminateConfirmed) row.confirmTermination();
        })
        .catch((error) => state.failures.push(error));
      return row.terminated;
    }
  }
  function makeTransport(kind) {
    return class TransportPort {
      constructor(options) {
        assert.ok(!state.closed && state.transports.length < 64 && state.transportPlans.length);
        const plan = state.transportPlans.shift();
        assert.equal(plan.kind ?? kind, kind);
        assert.ok(Array.isArray(plan.steps) && plan.steps.length <= 256);
        if (kind === "http")
          assert.equal(new URL(options.url).origin, "https://mcp.example.invalid");
        else assert.equal(options.command, "/mcp-fixture/server");
        const row = {
          kind,
          options,
          plan,
          steps: [...plan.steps],
          sent: [],
          pending: new Set(),
          closeCalls: 0,
          drainCalls: 0,
          closed: false,
          expectedUnconfirmed: false,
        };
        this.kind = kind;
        this.row = row;
        this.diagnostics = "";
        this.headers = kind === "http" ? new state.HeaderClass(options) : undefined;
        row.receive = checked((message) => {
          assert.equal(typeof row.receiveCallback, "function");
          row.receiveCallback(bounded(message));
        });
        row.notify = checked(() =>
          row.receive({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }),
        );
        row.remoteClose = checked((cause) => {
          row.closed = true;
          row.closeCallback?.(cause);
        });
        state.transports.push(row);
      }
      onMessage(callback) {
        assert.equal(typeof callback, "function");
        this.row.receiveCallback = callback;
      }
      onClose(callback) {
        assert.equal(typeof callback, "function");
        this.row.closeCallback = callback;
      }
      configureProtocol(configuration) {
        this.row.configuration = bounded(configuration, 4096);
      }
      prepareCatalog(tools) {
        return this.headers
          ? this.headers.prepare(tools, this.row.configuration)
          : { tools, rejected: Object.freeze([]) };
      }
      checkToolCall(name, args) {
        if (this.row.configuration?.era === "modern" && this.headers)
          this.headers.check(name, args);
      }
      send(message, options = {}) {
        step();
        const row = this.row;
        assert.ok(!row.closed && row.sent.length < 512);
        options.signal?.throwIfAborted();
        options.beforeSend?.();
        const data = bounded(message),
          plan = row.steps.shift();
        assert.ok(plan, "Every virtual wire operation has an explicit plan");
        assert.equal(data.method, plan.method);
        row.sent.push(data);
        const actual = Promise.resolve().then(async () => {
          plan.onSend?.(row, data);
          if (plan.gate) await plan.gate.promise;
          if (plan.error) throw plan.error;
          if (data.id !== undefined && plan.result !== undefined)
            row.receive({ jsonrpc: "2.0", id: data.id, result: plan.result });
          if (data.id !== undefined && plan.rpcError !== undefined)
            row.receive({ jsonrpc: "2.0", id: data.id, error: plan.rpcError });
        });
        row.pending.add(actual);
        actual.then(
          () => row.pending.delete(actual),
          () => row.pending.delete(actual),
        );
        return actual;
      }
      async openNotificationStream() {
        const row = this.row;
        assert.ok(row.plan.notificationStream, "Explicit finite notification plan required");
        return row.plan.notificationStream;
      }
      close() {
        step();
        const row = this.row;
        assert.ok(++row.closeCalls <= 1);
        if (row.plan.closeError) throw row.plan.closeError;
        row.closed = true;
      }
      async drain() {
        step();
        const row = this.row;
        row.drainCalls++;
        await Promise.allSettled([...row.pending]);
        if (row.plan.closeGate) await row.plan.closeGate.promise;
        if (row.plan.drainError) throw row.plan.drainError;
      }
    };
  }
  schedule = checked(schedule);
  bounded = checked(bounded);
  for (const name of ["postMessage", "terminate"])
    WorkerPort.prototype[name] = checked(WorkerPort.prototype[name]);
  const finiteTransport = (kind) => {
    const type = makeTransport(kind);
    for (const name of [
      "onMessage",
      "onClose",
      "configureProtocol",
      "prepareCatalog",
      "checkToolCall",
      "send",
      "openNotificationStream",
      "close",
      "drain",
    ])
      type.prototype[name] = checked(type.prototype[name]);
    return new Proxy(type, {
      construct: checked((target, args) => Reflect.construct(target, args)),
    });
  };
  return {
    state,
    deny,
    guard: checked,
    schedule,
    settle,
    advance: checked(advance),
    defer: checked(defer),
    bounded,
    clearTimer: checked((token) => timers.delete(token)),
    Date: ManualDate,
    AbortSignal: ManualAbortSignal,
    Worker: new Proxy(WorkerPort, {
      construct: checked((target, args) => Reflect.construct(target, args)),
    }),
    HttpTransport: finiteTransport("http"),
    StdioTransport: finiteTransport("stdio"),
    now: () => now,
    planWorker(options = {}) {
      assert.ok(state.workerPlans.length < 64);
      state.workerPlans.push(options);
    },
    planTransport(plan) {
      assert.ok(state.transportPlans.length < 64);
      state.transportPlans.push(plan);
    },
    own(owner) {
      assert.ok(state.owners.length < 64);
      state.owners.push(owner);
      return owner;
    },
    expectUnconfirmed(row) {
      assert.ok(state.workers.includes(row) || state.transports.includes(row));
      row.expectedUnconfirmed = true;
    },
    failOutstandingGates() {
      const failures = [];
      for (const gate of [...gates]) {
        failures.push(new Error("Body left original virtual operation gated"));
        gate.reject(new Error("Fixture original virtual operation closing"));
      }
      return failures;
    },
    assertIdle() {
      assert.equal(gates.size, 0, "Body must settle its own original gates");
      assert.equal(state.failures.length, 0);
      assert.equal(state.denied, 0);
      assert.equal(state.workerPlans.length + state.transportPlans.length, 0);
      assert.ok(state.transports.every((row) => row.steps.length === 0 && row.pending.size === 0));
      assert.ok(
        [...timers.keys()].every((token) => signalOnly.has(token)),
        "Original work timer still pending",
      );
    },
    assertSettled() {
      assert.equal(state.denied, 0);
      assert.equal(state.workerPlans.length, 0);
      assert.equal(state.transportPlans.length, 0);
      assert.equal(gates.size, 0, "Body settles each finite gate explicitly");
      assert.ok([...timers.keys()].every((token) => signalOnly.has(token)));
      state.remainingSignalOnlyDeadlines = [...timers].map(([token, row]) => ({ token, row }));
      assert.ok(
        state.workers.every(
          (row) => (row.exitConfirmed && row.terminateConfirmed) || row.expectedUnconfirmed,
        ),
      );
      assert.ok(state.transports.every((row) => row.closed || row.expectedUnconfirmed));
      assert.ok(state.transports.every((row) => row.steps.length === 0 && row.pending.size === 0));
      assert.equal(
        state.failures.length,
        0,
        "Port assertions are never swallowed by product catches",
      );
    },
  };
}
