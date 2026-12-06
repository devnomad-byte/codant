// DDD22 S6 NEW finite wire peer. No native socket/server, business files, process or model.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

export function finiteSkillTuiPeer(
  protocol,
  { version = "0.7", sessionId = "fixture-session", attachStatus = "idle" } = {},
) {
  const state = {
    requests: [],
    responses: [],
    held: new Map(),
    plans: new Map(),
    sockets: [],
    errors: [],
    closed: false,
  };
  let sequence = 0,
    connects = 0;
  const allowed = new Set([
    "daemon/initialize",
    "approval/subscribe",
    "bus/subscribe",
    "model/list",
    "swarm/snapshot",
    "swarm/subscribe",
    "session/start",
    "session/resume",
    "session/attach",
    "session/exit",
    "session/send",
    "session/interrupt",
    "mode/set",
    "approval/respond",
    "skills/catalog",
    "skills/set",
  ]);
  const response = (socket, id, payload) => {
    const frame = JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n";
    assert.ok(Buffer.byteLength(frame) <= 65536);
    assert.ok(state.responses.length < 256);
    state.responses.push({ id, ...payload });
    if (!socket.destroyed) socket.emit("data", Buffer.from(frame, "utf8"));
  };
  const notify = (method, params, socket = state.sockets.at(-1)) => {
    assert.ok(
      ["session/taskAccepted", "session/state", "approval/request", "session/event"].includes(
        method,
      ),
    );
    assert.ok(socket && !socket.destroyed);
    const frame = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    assert.ok(Buffer.byteLength(frame) <= 65536);
    socket.emit("data", Buffer.from(frame, "utf8"));
  };
  const defaultReply = (request) => {
    switch (request.method) {
      case "daemon/initialize": {
        if (request.params.protocolVersion !== version)
          return { error: { code: -32001, message: "Unsupported protocol version" } };
        const capabilities =
          version === "0.7" ? protocol.SKILLS_CAPABILITIES : protocol.MEMORY_CAPABILITIES;
        return {
          result: {
            protocolVersion: version,
            serverVersion: "fixture",
            instanceId: "fixture-daemon",
            capabilities: [...capabilities],
          },
        };
      }
      case "approval/subscribe":
        assert.deepEqual(request.params, {});
        return { error: { code: -32601, message: "Method not found" } };
      case "bus/subscribe":
        return { result: { lastSeq: 0 } };
      case "model/list":
        return { result: { models: [{ alias: "finite-model", isDefault: true }] } };
      case "swarm/snapshot":
        return { result: { seq: 0, ants: [], tasks: [], pheromones: [] } };
      case "swarm/subscribe":
        return { result: { subscribed: true, fromSeq: request.params.fromSeq ?? 0, replay: [] } };
      case "session/start":
        return { result: { sessionId } };
      case "session/resume":
        return { result: { sessionId, restored: 0, preview: [] } };
      case "session/attach":
        return {
          result: { sessionId: request.params.sessionId, status: attachStatus, mode: "confirm" },
        };
      case "session/exit":
      case "mode/set":
      case "approval/respond":
        return { result: {} };
      case "session/interrupt":
        return { result: { interrupted: false, pendingCount: 0 } };
      default:
        throw new Error("Finite skill peer requires an explicit plan: " + request.method);
    }
  };
  class Socket extends EventEmitter {
    destroyed = false;
    write(frame, callback) {
      assert.ok(!state.closed && !this.destroyed && state.requests.length < 192);
      assert.equal(typeof frame, "string");
      assert.ok(frame.endsWith("\n") && Buffer.byteLength(frame) <= 65536);
      const request = JSON.parse(frame);
      assert.equal(request.jsonrpc, "2.0");
      assert.ok(allowed.has(request.method));
      assert.match(request.id, /^tui-[0-9]+$/);
      state.requests.push(request);
      queueMicrotask(() => {
        if (this.destroyed) return;
        try {
          const plans = state.plans.get(request.method),
            plan = plans?.shift();
          if (plan) {
            plan.check?.(request.params);
            plan.request = request;
            plan.socket = this;
            if (plan.hold) {
              assert.ok(state.held.size < 24);
              state.held.set(plan.token, plan);
            } else
              response(
                this,
                request.id,
                typeof plan.payload === "function" ? plan.payload(request) : plan.payload,
              );
          } else response(this, request.id, defaultReply(request));
        } catch (error) {
          state.errors.push(error);
          response(this, request.id, { error: { code: -32603, message: "Fixture peer failed" } });
        }
      });
      callback?.();
      return true;
    }
    destroy() {
      if (!this.destroyed) {
        this.destroyed = true;
        this.emit("close");
      }
      return this;
    }
    end() {
      return this.destroy();
    }
    setNoDelay() {
      return this;
    }
  }
  const addPlan = (method, plan) => {
    assert.ok(allowed.has(method));
    assert.ok([...state.plans.values()].reduce((n, list) => n + list.length, 0) < 96);
    const list = state.plans.get(method) ?? [];
    list.push(plan);
    state.plans.set(method, list);
    return plan;
  };
  return {
    state,
    notify,
    connect(endpoint) {
      assert.equal(endpoint, "finite-skill-endpoint");
      assert.ok(!state.closed && connects++ < 6);
      const socket = new Socket();
      state.sockets.push(socket);
      queueMicrotask(() => {
        if (!socket.destroyed) socket.emit("connect");
      });
      return socket;
    },
    reply(method, result, check) {
      addPlan(method, { payload: { result }, check });
    },
    fail(method, message, code = -32603, check) {
      addPlan(method, { payload: { error: { code, message } }, check });
    },
    plan(method, payload, check) {
      addPlan(method, { payload, check });
    },
    hold(method, check) {
      return addPlan(method, { hold: true, token: ++sequence, check });
    },
    release(plan, payload) {
      assert.ok(state.held.delete(plan.token));
      assert.ok(plan.request && plan.socket);
      response(plan.socket, plan.request.id, payload);
      return plan.request;
    },
    receipt(plan, extra = {}) {
      assert.ok(plan.request?.method === "session/send");
      return {
        version: 1,
        status: "accepted",
        sessionId: plan.request.params.sessionId,
        submissionId: plan.request.params.submissionId,
        taskId: "task-" + plan.token,
        rootTaskId: "task-" + plan.token,
        createdAt: 1000 + plan.token,
        ...extra,
      };
    },
    drop() {
      const socket = state.sockets.at(-1);
      assert.ok(socket);
      socket.destroy();
    },
    close(success) {
      state.closed = true;
      for (const socket of state.sockets) socket.destroy();
      if (success) {
        assert.equal(
          state.held.size,
          0,
          "Successful body must settle every finite accepted request",
        );
        assert.ok(
          [...state.plans.values()].every((list) => list.length === 0),
          "All explicit finite plans must be consumed",
        );
      }
      if (state.errors.length)
        throw new AggregateError(state.errors, "Finite skill RPC observer failed");
    },
  };
}
