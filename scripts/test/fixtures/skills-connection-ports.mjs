// Finite transport and unrelated runtime boundaries. Real Connection/RPC/handshake stay loaded.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

export function installConnectionPorts({ deny, replace, ports, RealmError }) {
  const sockets = new Set(),
    clients = new Set(),
    queue = [];
  class BusError extends RealmError {}
  class BusStorageError extends RealmError {}
  class ConfigError extends RealmError {}
  class ModelFailure extends RealmError {}
  class TaskQueryError extends RealmError {}
  ports.set("@codant/core/bus", { BusError, BusStorageError });
  ports.set("@codant/core/model", {
    ConfigError,
    ModelFailure,
    runSmoke: () => deny("model smoke"),
  });
  ports.set("@codant/core/memory", {
    projectScope: () => "fixture-project",
    rollbackMemory: () => deny("memory rollback"),
  });
  replace("packages/api/src/task-query-source.ts", { TaskQueryError });
  replace("packages/api/src/session-events.ts", {
    DELTA_HIGH_WATER: 32768,
    toWireSessionEvent: () => deny("unrelated session event"),
  });
  replace("packages/api/src/bus-subscription-pump.ts", {
    BusSubscriptionPump: class {
      subscribed = false;
      subscribe() {
        this.subscribed = true;
        return 0;
      }
      dispose() {
        this.subscribed = false;
      }
    },
  });
  replace("packages/api/src/session-attach.ts", {
    SessionAttachment: class {
      dispose() {}
      attach() {
        return deny("session attachment");
      }
    },
  });
  for (const [file, names] of [
    ["connection-memory", ["memoryReader"]],
    ["connection-history", ["historyReader"]],
    ["connection-scheduler", ["schedulerReader"]],
    ["connection-session", ["sendLegacySession", "sendSessionSubmission"]],
  ]) {
    replace(
      `packages/cli/src/tui/${file}.ts`,
      Object.fromEntries(names.map((name) => [name, () => deny(`unrelated client ${name}`)])),
    );
  }
  class FiniteSocket extends EventEmitter {
    destroyed = false;
    writableEnded = false;
    writableLength = 0;
    writable = true;
    frames = [];
    writes = [];
    waiting = new Map();
    peer;
    backpressured = false;
    holdCallbacks = false;
    nextId = 0;
    closedCallbacks = [];
    constructor() {
      super();
      assert.ok(sockets.size < 32);
      sockets.add(this);
    }
    write(raw, callback) {
      assert.equal(this.destroyed, false);
      assert.equal(this.writableEnded, false);
      assert.equal(typeof raw, "string");
      assert.ok(Buffer.byteLength(raw) <= 64 * 1024);
      assert.ok(this.frames.length < 256);
      assert.ok(raw.endsWith("\n"));
      const frame = JSON.parse(raw);
      this.frames.push(frame);
      if (this.peer)
        queueMicrotask(() => {
          if (!this.peer.destroyed) this.peer.emit("data", Buffer.from(raw));
        });
      const waiter = this.waiting.get(frame.id);
      if (waiter) {
        this.waiting.delete(frame.id);
        waiter.resolve(frame);
      }
      if (this.holdCallbacks) this.writes.push(callback);
      else callback?.();
      return !this.backpressured;
    }
    flushWrites(error) {
      for (const callback of this.writes.splice(0)) callback?.(error);
    }
    request(method, params, id = `r${++this.nextId}`) {
      assert.ok(this.waiting.size < 16);
      assert.ok(!this.waiting.has(id));
      const result = new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      assert.ok(bytes.length <= 64 * 1024);
      this.emit("data", bytes);
      return result;
    }
    end() {
      this.writableEnded = true;
      this.destroy();
    }
    destroy(error) {
      if (this.destroyed) return;
      this.destroyed = true;
      this.writable = false;
      this.flushWrites(error ?? new RealmError("transport closed"));
      for (const waiter of this.waiting.values())
        waiter.reject(error ?? new RealmError("transport closed"));
      this.waiting.clear();
      this.emit("close");
      if (this.peer && !this.peer.destroyed) this.peer.destroy(error);
    }
    setNoDelay() {
      return this;
    }
  }
  ports.set("node:events", { EventEmitter });
  ports.set("node:net", {
    createConnection(endpoint) {
      assert.equal(endpoint, "fixture://skills");
      const socket = queue.shift();
      assert.ok(socket);
      queueMicrotask(() => {
        if (!socket.destroyed) socket.emit("connect");
      });
      return socket;
    },
  });
  const runtime = (provider) => {
    const calls = [],
      sessions = {
        async historyCatalog(input) {
          calls.push(["history", input]);
          return { data: [], rowCursors: [] };
        },
        openHistory: () => deny("history open"),
        readHistory: () => deny("history read"),
        closeHistory: () => deny("history close"),
        async resume(id, cwd) {
          calls.push(["resume", id, cwd]);
          return { id, history: [] };
        },
        async sendSubmission(id, text, options) {
          calls.push(["submission", id, text]);
          const receipt = {
            version: 1,
            status: "accepted",
            sessionId: id,
            submissionId: options.submissionId,
            taskId: "task",
            rootTaskId: "task",
            createdAt: 1,
          };
          options.onTaskAccepted(receipt);
          return { status: "completed", reply: "fixture reply", receipt };
        },
      };
    const owner = {
      sessions,
      listSkillsView: (root) => provider.listSkillsView(root),
      catalogSkills: (input) => provider.catalogSkills(input),
      setSkill: (input) => provider.setSkill(input),
      memory: {
        catalog: async () => {
          calls.push(["memory"]);
          return [];
        },
      },
    };
    const queries = {
      status(id) {
        calls.push(["query", id]);
        return { fixture: "query reached" };
      },
    };
    return { owner, calls, queries };
  };
  return {
    socket() {
      return new FiniteSocket();
    },
    runtime,
    prepareClient(server) {
      const client = new FiniteSocket();
      server.peer = client;
      client.peer = server;
      queue.push(client);
      return client;
    },
    trackClient(client) {
      clients.add(client);
    },
    close() {
      for (const client of clients) client.disconnect();
      for (const socket of sockets) socket.destroy();
      assert.equal(queue.length, 0);
      for (const socket of sockets) {
        assert.equal(socket.writes.length, 0);
        assert.equal(socket.waiting.size, 0);
      }
    },
  };
}
