import assert from "node:assert/strict";

// Only the surrounding submission service and transport are finite ports.
// Upload ownership and both request handlers below are the original production objects.
export async function createImageSubmissionPeer(f, options = {}) {
  const { guard, ownPromise, ownOwner, deny, step } = f.ports;
  const { SessionInputTransferPool } = await f.load("packages/api/src/session-input-transfer.ts");
  const { SessionInputRequests } = await f.load("packages/api/src/session-input-rpc.ts");
  const { SessionSendRequests } = await f.load("packages/api/src/session-send-rpc.ts");
  const pool = new SessionInputTransferPool(),
    peers = [],
    calls = [],
    submissions = [],
    plans = [],
    jobs = new Set();
  let requestSequence = 0,
    frameBytes = 0;
  const planSubmission = guard((plan) => {
    assert.ok(plans.length < 16 && plan && typeof plan === "object");
    if (plan.gate) assert.ok(f.ports.state.gates.has(plan.gate));
    assert.ok(plan.result !== undefined || plan.error !== undefined);
    plans.push(plan);
  });
  const sessions = {
    sendSubmission(sessionId, text, submissionOptions) {
      const receiver = this;
      return guard(async () => {
        step("original submission handler entered surrounding service");
        assert.equal(receiver, sessions, "original handler preserves its service receiver");
        assert.ok(submissions.length < 16 && plans.length > 0);
        const plan = plans.shift();
        f.ports.bytes(text, 64 * 1024);
        assert.equal(typeof submissionOptions.onTaskAccepted, "function");
        const original = { sessionId, text, options: submissionOptions, completed: false };
        submissions.push(original);
        if (plan.receipt) submissionOptions.onTaskAccepted(f.clone(plan.receipt));
        if (plan.gate) await plan.gate.promise;
        if (plan.error) throw plan.error;
        original.completed = true;
        return f.clone(plan.result);
      })();
    },
    send: () => deny("uncorrelated legacy business submission"),
    cancelSubmission: () => deny("disconnect cannot cancel accepted business"),
    cancel: () => deny("native or business cancellation"),
  };
  const runtime = { sessions };
  const connect = guard((settings = {}) => {
    assert.ok(peers.length < 8);
    const ownerId = "image-peer-" + (peers.length + 1),
      pending = new Map(),
      listeners = new Set(),
      faults = [];
    const peer = {
      ownerId,
      current: true,
      disposed: false,
      observers: 0,
      failures: [],
      replies: [],
      calls: [],
    };
    peers.push(peer);
    const send = guard((message) => {
      step("finite original RPC delivery");
      f.ports.bytes(JSON.stringify(message), 64 * 1024);
      assert.ok(peer.replies.length < 2048);
      peer.replies.push(message);
      if (!peer.current) return false;
      if (message.method === "session/taskAccepted") {
        for (const listener of listeners) guard(listener)(message.params);
        return true;
      }
      const waiting = pending.get(message.id);
      assert.ok(waiting, "every original response matches a waiting finite RPC");
      pending.delete(message.id);
      if (message.error) {
        const error = f.error("ERPC", message.error.message);
        error.rpcCode = message.error.code;
        error.data = message.error.data;
        waiting.reject(error);
      } else waiting.resolve(message.result);
      return true;
    });
    const fail = guard((id, code, message) => {
      assert.ok(Number.isInteger(code));
      f.ports.bytes(message, 4096);
      return send({ jsonrpc: "2.0", id, error: { code, message } });
    });
    const run = guard((operation, onFailure) => {
      assert.ok(jobs.size < 128);
      const original = ownPromise(
        Promise.resolve().then(operation),
        "original session request operation",
      );
      const delivered = ownPromise(
        original.then(undefined, (error) => guard(onFailure)(error)),
        "original RPC failure delivery",
      );
      jobs.add(delivered);
      void delivered.then(
        () => jobs.delete(delivered),
        () => jobs.delete(delivered),
      );
    });
    const version = settings.version ?? options.version ?? "0.10";
    const submissionsHandler = new SessionSendRequests({
      runtime,
      protocolVersion: version,
      run,
      send,
      fail,
      failOperation: guard((id, error, data) => {
        peer.failures.push(error);
        return send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: "original finite service failed",
            ...(data === undefined ? {} : { data }),
          },
        });
      }),
    });
    const input = new SessionInputRequests({
      runtime: settings.runtimeMissing ? undefined : runtime,
      pool: settings.poolMissing ? undefined : pool,
      ownerId,
      protocolVersion: version,
      submissions: submissionsHandler,
      send,
      fail,
    });
    const close = guard(() => {
      if (peer.disposed) return;
      peer.disposed = true;
      peer.current = false;
      input.dispose();
      const error = f.error("ECLOSED", "same original transport closed");
      for (const waiting of pending.values()) waiting.reject(error);
      pending.clear();
    });
    Object.assign(peer, { close, pending, faults });
    const planFault = guard((method, fault) => {
      assert.ok(
        [
          "session/input/open",
          "session/input/append",
          "session/input/close",
          "session/send",
        ].includes(method),
      );
      assert.ok(faults.length < 16 && fault && typeof fault === "object");
      faults.push({ method, ...fault });
    });
    const call = guard((method, params, timeout) => {
      step("finite shared image-client RPC");
      assert.ok(peer.current);
      assert.ok(
        [
          "session/input/open",
          "session/input/append",
          "session/input/close",
          "session/send",
        ].includes(method),
      );
      assert.ok(timeout === undefined || timeout === 30_000 || timeout === 600_000);
      const frame =
        JSON.stringify({ jsonrpc: "2.0", id: "image-rpc-" + ++requestSequence, method, params }) +
        "\n";
      const bytes = f.ports.bytes(frame, 64 * 1024);
      assert.ok((frameBytes += bytes) <= 64 * 1024 * 1024 && calls.length < 2048);
      const id = "image-rpc-" + requestSequence,
        row = {
          id,
          ownerId,
          method,
          params: f.clone(params),
          timeout,
          frameBytes: bytes,
          dispatched: false,
        };
      calls.push(row);
      peer.calls.push(row);
      const faultIndex = faults.findIndex((fault) => fault.method === method),
        fault = faultIndex < 0 ? undefined : faults.splice(faultIndex, 1)[0];
      if (fault?.before) {
        assert.ok(fault.error);
        if (fault.zeroWrite) fault.error.zeroWrite = true;
        return ownPromise(Promise.reject(fault.error), "explicit original before-write failure");
      }
      let resolve, reject;
      const response = ownPromise(
        new Promise((yes, no) => {
          resolve = yes;
          reject = no;
        }),
        "original finite RPC response",
      );
      assert.ok(pending.size < 128);
      pending.set(id, { resolve, reject });
      row.dispatched = true;
      const handled =
        input.handle(id, method, row.params) || submissionsHandler.handle(id, method, row.params);
      assert.equal(handled, true, "only original upload/session routes are available");
      const delivered = response.then((result) => {
        if (fault?.error) throw fault.error;
        if (fault?.transform) return guard(fault.transform)(result);
        return fault?.replace === undefined ? result : f.clone(fault.replace);
      });
      return ownPromise(delivered, "original finite response consumer");
    });
    const observeAccepted = guard((listener) => {
      assert.equal(typeof listener, "function");
      assert.ok(listeners.size < 8);
      listeners.add(listener);
      peer.observers++;
      let removed = false;
      return guard(() => {
        assert.equal(removed, false);
        removed = true;
        assert.equal(listeners.delete(listener), true);
        peer.observers--;
      });
    });
    const connection = {
      call,
      observeAccepted,
      isCurrent: () => peer.current,
      supported: settings.supported ?? true,
      supportsImageInput: settings.supportsImageInput ?? version === "0.10",
      isNotSent: (error) => error?.zeroWrite === true,
    };
    const tui = {
      call,
      on: guard((event, listener) => {
        assert.equal(event, "taskAccepted");
        assert.equal(typeof listener, "function");
        assert.ok(listeners.size < 8 && !listeners.has(listener));
        listeners.add(listener);
        peer.observers++;
      }),
      off: guard((event, listener) => {
        assert.equal(event, "taskAccepted");
        assert.equal(listeners.delete(listener), true);
        peer.observers--;
      }),
    };
    return { peer, connection, tui, input, close, planFault, pending, faults };
  });
  ownOwner(
    pool,
    async () => {
      for (const peer of peers) peer.close();
      const settled = await Promise.allSettled([...jobs]);
      const failures = settled.flatMap((entry) =>
        entry.status === "rejected" ? [entry.reason] : [],
      );
      pool.close();
      if (failures.length)
        throw new AggregateError(failures, "original session request operations did not settle");
    },
    guard(() => {
      assert.equal(pool.retainedBytes, 0);
      assert.equal(jobs.size, 0);
      assert.equal(plans.length, 0);
      for (const peer of peers) {
        assert.equal(peer.observers, 0, "same client observer released");
        assert.equal(peer.pending.size, 0, "same transport RPC promises settled");
        assert.equal(peer.faults.length, 0, "planned finite RPC failures consumed");
      }
    }),
    "original SessionInputTransferPool and request jobs",
  );
  return { pool, runtime, sessions, peers, calls, submissions, jobs, connect, planSubmission };
}
