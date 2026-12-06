import nativeAssert from "node:assert/strict";
import { EventEmitter } from "node:events";

// Memory socket transport; the real upload pool and client still process their original bytes.
export function finiteImageTuiPeer(
  protocol,
  Pool,
  { version = "0.10", sessionId = "fixture-session", checked } = {},
) {
  const assert = Object.fromEntries(
    ["ok", "equal", "match", "deepEqual"].map((name) => [
      name,
      (...args) => checked(() => nativeAssert[name](...args)),
    ]),
  );
  assert.equal(typeof Pool, "function");
  const pool = new Pool();
  const state = {
    requests: [],
    fullInputs: [],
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
    "scheduler/status",
    "session/input/open",
    "session/input/append",
    "session/input/close",
  ]);
  const response = (socket, id, payload) =>
    checked(() => {
      const frame = JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n";
      assert.ok(Buffer.byteLength(frame) <= 65536 && state.responses.length < 512);
      state.responses.push({ id, ...payload });
      if (!socket.destroyed) socket.emit("data", Buffer.from(frame, "utf8"));
    });
  const notify = (method, params, socket = state.sockets.at(-1)) =>
    checked(() => {
      assert.ok(
        ["session/taskAccepted", "session/state", "approval/request", "session/event"].includes(
          method,
        ),
      );
      assert.ok(socket && !socket.destroyed);
      const frame = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
      assert.ok(Buffer.byteLength(frame) <= 65536);
      socket.emit("data", Buffer.from(frame, "utf8"));
    });
  const defaultReply = (request, socket) =>
    checked(() => {
      switch (request.method) {
        case "daemon/initialize": {
          if (request.params.protocolVersion !== version)
            return { error: { code: -32001, message: "Unsupported protocol version" } };
          const capabilities =
            version === "0.10"
              ? protocol.IMAGE_CAPABILITIES
              : version === "0.9"
                ? protocol.EXEC_CAPABILITIES
                : protocol.MCP_CAPABILITIES;
          return {
            result: {
              protocolVersion: version,
              serverVersion: "fixture",
              instanceId: "fixture-daemon",
              capabilities: Array.from(capabilities),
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
          return {
            result: { sessionId: request.params.sessionId ?? sessionId, restored: 0, preview: [] },
          };
        case "session/attach":
          return {
            result: { sessionId: request.params.sessionId, status: "idle", mode: "confirm" },
          };
        case "session/exit":
        case "mode/set":
        case "approval/respond":
          return { result: {} };
        case "session/interrupt":
          return { result: { interrupted: false, pendingCount: 0 } };
        case "session/input/open":
          return { result: pool.open(socket.owner, request.params) };
        case "session/input/append":
          return { result: pool.append(socket.owner, request.params) };
        case "session/input/close":
          return { result: pool.closeInput(socket.owner, request.params) };
        default:
          throw new Error("Finite image peer requires an explicit plan: " + request.method);
      }
    });
  class Socket extends EventEmitter {
    destroyed = false;
    constructor() {
      super();
      this.owner = "image-root-connection-" + connects;
    }
    write(frame, callback) {
      return checked(() => {
        assert.ok(!state.closed && !this.destroyed && state.requests.length < 512);
        assert.equal(typeof frame, "string");
        assert.ok(frame.endsWith("\n") && Buffer.byteLength(frame) <= 65536);
        const wire = JSON.parse(frame);
        assert.equal(wire.jsonrpc, "2.0");
        assert.ok(allowed.has(wire.method));
        assert.match(wire.id, /^tui-[0-9]+$/);
        state.requests.push(wire);
        queueMicrotask(() => {
          if (this.destroyed) return;
          try {
            checked(() => {
              let request = wire;
              if (wire.method === "session/send" && wire.params.transferId !== undefined) {
                const params = pool.take(this.owner, wire.params);
                assert.ok(
                  state.fullInputs.length < 16 &&
                    Buffer.byteLength(JSON.stringify(params)) <= 32 * 1024 * 1024,
                );
                state.fullInputs.push(params);
                request = { ...wire, params };
              }
              const plan = state.plans.get(request.method)?.shift();
              if (plan) {
                if (plan.check) checked(() => plan.check(request.params));
                plan.request = request;
                plan.socket = this;
                if (plan.hold) {
                  assert.ok(state.held.size < 24);
                  state.held.set(plan.token, plan);
                } else
                  response(
                    this,
                    request.id,
                    typeof plan.payload === "function"
                      ? checked(() => plan.payload(request))
                      : plan.payload,
                  );
              } else response(this, request.id, defaultReply(request, this));
            });
          } catch (error) {
            state.errors.push(error);
            response(this, wire.id, {
              error: { code: -32603, message: "Finite image RPC observer failed" },
            });
          }
        });
        callback?.();
        return true;
      });
    }
    destroy() {
      return checked(() => {
        if (!this.destroyed) {
          this.destroyed = true;
          pool.disconnect(this.owner);
          this.emit("close");
        }
        return this;
      });
    }
    end() {
      return this.destroy();
    }
    setNoDelay() {
      return this;
    }
  }
  const addPlan = (method, plan) =>
    checked(() => {
      assert.ok(allowed.has(method));
      assert.ok([...state.plans.values()].reduce((sum, list) => sum + list.length, 0) < 96);
      const list = state.plans.get(method) ?? [];
      list.push(plan);
      state.plans.set(method, list);
      return plan;
    });
  return {
    state,
    pool,
    notify,
    connect: (endpoint) =>
      checked(() => {
        assert.equal(endpoint, "finite-image-endpoint");
        assert.ok(!state.closed && connects++ < 6);
        const socket = new Socket();
        state.sockets.push(socket);
        queueMicrotask(() => {
          if (!socket.destroyed) socket.emit("connect");
        });
        return socket;
      }),
    reply: (method, result, check) => addPlan(method, { payload: { result }, check }),
    fail: (method, message, code = -32603, check) =>
      addPlan(method, { payload: { error: { code, message } }, check }),
    plan: (method, payload, check) => addPlan(method, { payload, check }),
    hold: (method, check) => addPlan(method, { hold: true, token: ++sequence, check }),
    release: (plan, payload) =>
      checked(() => {
        assert.ok(state.held.delete(plan.token));
        assert.ok(plan.request && plan.socket);
        response(plan.socket, plan.request.id, payload);
        return plan.request;
      }),
    receipt: (plan, extra = {}) =>
      checked(() => {
        assert.equal(plan.request?.method, "session/send");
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
      }),
    drop: () =>
      checked(() => {
        assert.ok(state.sockets.at(-1));
        state.sockets.at(-1).destroy();
      }),
    settleOutstanding: () =>
      checked(() => {
        for (const plan of [...state.held.values()]) {
          assert.ok(plan.request && plan.socket);
          state.held.delete(plan.token);
          response(plan.socket, plan.request.id, {
            error: { code: -32603, message: "Original finite request settled during finally" },
          });
        }
      }),
    close: (success) =>
      checked(() => {
        state.closed = true;
        for (const socket of state.sockets) socket.destroy();
        pool.close();
        if (success) {
          assert.equal(state.held.size, 0);
          assert.ok(
            [...state.plans.values()].every((list) => list.length === 0),
            "All original peer plans consumed",
          );
        }
        assert.equal(pool.retainedBytes, 0);
        if (state.errors.length)
          throw new AggregateError(state.errors, "Finite image RPC observer failed");
      }),
  };
}

// Only the original ClipboardImages fixed acquisition vectors reach these EventEmitter children.
export function finiteClipboardPort(checked) {
  const plans = [],
    children = [];
  const assert = Object.fromEntries(
    ["ok", "equal", "deepEqual", "match"].map((name) => [
      name,
      (...args) => checked(() => nativeAssert[name](...args)),
    ]),
  );
  const settle = (child, code = 0, signal = null) =>
    checked(() => {
      if (child.physicalClosed) return;
      child.physicalClosed = true;
      child.emit("close", code, signal);
    });
  const plan = (value) =>
    checked(() => {
      assert.ok(plans.length < 8);
      plans.push(value);
      return value;
    });
  const spawn = (command, args, options) =>
    checked(() => {
      assert.ok(children.length < 8 && plans.length > 0);
      const windowsProgram = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
      assert.deepEqual(options, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        ...(command === windowsProgram
          ? {
              cwd: "C:\\Windows",
              env: {
                SystemRoot: "C:\\Windows",
                WINDIR: "C:\\Windows",
                PATH: "C:\\Windows\\System32",
                PSModulePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
                ...(process.env.TEMP === undefined ? {} : { TEMP: process.env.TEMP }),
                ...(process.env.TMP === undefined ? {} : { TMP: process.env.TMP }),
              },
            }
          : {}),
      });
      if (command === windowsProgram) {
        assert.deepEqual(args.slice(0, 5), [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-STA",
          "-Command",
        ]);
        assert.equal(args.length, 6);
        assert.ok(args[5].length < 2000);
        assert.ok(
          args[5].includes("[System.Windows.Forms.Clipboard]::GetImage()") &&
            args[5].includes("5242880"),
        );
      } else if (command === "pngpaste") assert.deepEqual(args, ["-"]);
      else if (command === "wl-paste")
        assert.deepEqual(args, ["--no-newline", "--type", "image/png"]);
      else {
        assert.equal(command, "xclip");
        assert.deepEqual(args, ["-selection", "clipboard", "-target", "image/png", "-out"]);
      }
      const row = plans.shift(),
        child = Object.assign(new EventEmitter(), {
          pid: 7000 + children.length,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          physicalClosed: false,
          kills: 0,
        });
      children.push(child);
      row.child = child;
      child.kill = () =>
        checked(() => {
          assert.ok(++child.kills <= 1);
          queueMicrotask(() => settle(child, null, "SIGTERM"));
          return true;
        });
      const deliver = () =>
        checked(() => {
          if (child.physicalClosed) return;
          if (row.error) child.emit("error", row.error);
          else if (row.bytes) {
            assert.ok(Buffer.isBuffer(row.bytes) && row.bytes.length <= 5 * 1024 * 1024);
            const bytes =
              command === windowsProgram
                ? Buffer.from(row.bytes.toString("base64"), "ascii")
                : row.bytes;
            assert.ok(bytes.length <= 6990508);
            child.stdout.emit("data", bytes);
          }
          if (row.stderr) {
            assert.ok(Buffer.byteLength(row.stderr) <= 4096);
            child.stderr.emit("data", Buffer.from(row.stderr));
          }
          settle(child, row.code ?? 0);
        });
      row.deliver = deliver;
      if (!row.hold) queueMicrotask(deliver);
      return child;
    });
  return {
    plans,
    children,
    plan,
    spawn,
    release: (row) =>
      checked(() => {
        assert.equal(typeof row.deliver, "function");
        row.deliver();
      }),
    close: () =>
      checked(() => {
        for (const child of children) if (!child.physicalClosed) settle(child, null, "SIGTERM");
      }),
    prove: () =>
      checked(() => {
        assert.equal(plans.length, 0);
        assert.ok(children.every((child) => child.physicalClosed));
      }),
  };
}
