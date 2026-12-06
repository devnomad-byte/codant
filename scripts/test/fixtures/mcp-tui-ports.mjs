// DDD23 S6 NEW finite wire peer. No native socket/server, business files, process or model.
import nativeAssert from "node:assert/strict";
import { EventEmitter } from "node:events";

export function finiteMcpTuiPeer(
  protocol,
  { version = "0.8", sessionId = "fixture-session", attachStatus = "idle", checked, own } = {},
) {
  nativeAssert.equal(typeof checked, "function");
  nativeAssert.equal(typeof own, "function");
  const assert = Object.fromEntries(
    ["ok", "equal", "match", "deepEqual"].map((name) => [
      name,
      (...args) => checked(() => nativeAssert[name](...args)),
    ]),
  );
  const state = {
    requests: [],
    responses: [],
    held: new Map(),
    plans: new Map(),
    sockets: [],
    errors: [],
    closed: false,
    deliveries: [],
    callbacks: [],
    closes: [],
  };
  let sequence = 0,
    connects = 0,
    readHandler;
  const allowed = new Set([
    "daemon/initialize",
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
    "mcp/list",
    "mcp/show",
    "mcp/tools",
    "mcp/tool",
    "mcp/enable",
    "mcp/disable",
    "mcp/refresh",
    "mcp/reconnect",
    "mcp/reload",
  ]);
  const response = (socket, id, payload) => {
    const frame = JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n";
    assert.ok(Buffer.byteLength(frame) <= 65536);
    assert.ok(state.responses.length < 512);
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
    if (["mcp/list", "mcp/show", "mcp/tools", "mcp/tool"].includes(request.method)) {
      assert.equal(typeof readHandler, "function");
      return checked(() => readHandler(request));
    }
    switch (request.method) {
      case "daemon/initialize": {
        if (request.params.protocolVersion !== version)
          return { error: { code: -32001, message: "Unsupported protocol version" } };
        const capabilities =
          version === "0.8"
            ? protocol.MCP_CAPABILITIES
            : version === "0.7"
              ? protocol.SKILLS_CAPABILITIES
              : protocol.MEMORY_CAPABILITIES;
        return {
          result: {
            protocolVersion: version,
            serverVersion: "fixture",
            instanceId: "fixture-daemon",
            capabilities: [...capabilities],
          },
        };
      }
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
        throw new Error("Finite MCP peer requires an explicit plan: " + request.method);
    }
  };
  class Socket extends EventEmitter {
    destroyed = false;
    constructor() {
      super();
      const row = { socket: this, closed: false, errors: [] };
      const original = new Promise((resolve) =>
        this.once("close", () => {
          row.closed = true;
          resolve();
        }),
      );
      row.original = own(original, "socket first close", true);
      this.on("error", (cause) => {
        row.errors.push(cause);
        state.errors.push(cause);
      });
      state.closes.push(row);
    }
    write(frame, callback) {
      assert.ok(!state.closed && !this.destroyed && state.requests.length < 512);
      assert.equal(typeof frame, "string");
      assert.ok(frame.endsWith("\n") && Buffer.byteLength(frame) <= 65536);
      const request = JSON.parse(frame);
      assert.equal(request.jsonrpc, "2.0");
      assert.ok(allowed.has(request.method));
      assert.match(request.id, /^tui-[0-9]+$/);
      state.requests.push(request);
      const delivery = { socket: this, original: request, settled: false, rejected: false };
      state.deliveries.push(delivery);
      queueMicrotask(() => {
        try {
          if (this.destroyed) return;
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
          delivery.rejected = true;
          delivery.cause = error;
          state.errors.push(error);
          response(this, request.id, { error: { code: -32603, message: "Fixture peer failed" } });
        } finally {
          delivery.settled = true;
        }
      });
      const write = { socket: this, original: callback, calls: 0, settled: callback === undefined };
      state.callbacks.push(write);
      if (callback) {
        write.calls++;
        callback();
        write.settled = true;
      }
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
    reads(handler) {
      assert.equal(typeof handler, "function");
      readHandler = handler;
    },
    connect(endpoint) {
      assert.equal(endpoint, "finite-mcp-endpoint");
      assert.ok(!state.closed && connects++ < 6);
      const socket = new Socket();
      state.sockets.push(socket);
      const original = () => {
        if (!socket.destroyed) socket.emit("connect");
      };
      const row = { socket, original, settled: false, rejected: false };
      state.deliveries.push(row);
      queueMicrotask(() => {
        try {
          original();
        } catch (cause) {
          row.rejected = true;
          row.cause = cause;
          state.errors.push(cause);
          throw cause;
        } finally {
          row.settled = true;
        }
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
    assertIdle() {
      assert.equal(state.held.size, 0);
      assert.ok([...state.plans.values()].every((list) => list.length === 0));
      assert.ok(state.deliveries.every((row) => row.settled && !row.rejected));
      assert.ok(
        state.callbacks.every((row) => row.settled && row.calls === (row.original ? 1 : 0)),
      );
      assert.equal(state.errors.length, 0);
    },
    close(success) {
      assert.equal(success, true);
      this.assertIdle();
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
        throw new AggregateError(state.errors, "Finite MCP RPC observer failed");
    },
  };
}
