// Only unrelated business owners are finite substitutes; Manager/RPC/client/CLI remain actual.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
export function createMcpManagementHost(ports) {
  const checked = ports.guard;
  const calls = [],
    output = [],
    diagnostics = [];
  let outputBytes = 0,
    diagnosticBytes = 0;
  const writes = [];
  class TerminalPort extends EventEmitter {
    isTTY = false;
    destroyed = false;
    constructor(kind) {
      super();
      this.kind = kind;
    }
    write(value, encodingOrCallback, callback) {
      return checked(() => {
        assert.equal(typeof value, "string");
        assert.ok(
          encodingOrCallback === undefined ||
            encodingOrCallback === "utf8" ||
            typeof encodingOrCallback === "function",
        );
        const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        assert.ok(done === undefined || typeof done === "function");
        assert.ok(writes.length < 128 && !this.destroyed);
        const row = { stream: this, value, callback: done, callbackCalls: 0 };
        writes.push(row);
        if (this.kind === "stdout") {
          outputBytes += Buffer.byteLength(value);
          assert.ok(output.length < 64 && outputBytes <= 4 * 1024 * 1024);
          output.push(value);
        } else {
          diagnosticBytes += Buffer.byteLength(value);
          assert.ok(diagnostics.length < 64 && diagnosticBytes <= 64 * 1024);
          diagnostics.push(value);
        }
        if (done) {
          row.callbackCalls++;
          done();
        }
        return true;
      })();
    }
  }
  const stdout = new TerminalPort("stdout"),
    stderr = new TerminalPort("stderr");
  class BusError extends Error {}
  class BusStorageError extends Error {}
  class TaskQueryError extends Error {}
  const remember = checked((method, value) => {
    assert.ok(calls.length < 256);
    calls.push({ method, value });
  });
  const core = {
    ant: {
      ExecArtifactSelectionError: function () {
        ports.deny("unrelated exec artifact selection");
      },
    },
    bus: { BusError, BusStorageError },
    model: { runSmoke: () => ports.deny("model smoke") },
    memory: {
      projectScope: () => "fixture-project",
      rollbackMemory: () => ports.deny("memory rollback"),
    },
  };
  const peripheral = checked((relative) => {
    if (relative === "packages/core/src/ant/safe-command.ts")
      return { isSafeCommand: () => ports.deny("unselected command permission") };
    if (relative === "packages/api/src/task-query-source.ts") return { TaskQueryError };
    if (relative === "packages/api/src/session-events.ts")
      return {
        DELTA_HIGH_WATER: 16 * 1024,
        toWireSessionEvent: () => ports.deny("unrelated session event"),
      };
  });
  const runtime = checked((manager) => {
    const sessions = {
      historyCatalog: checked(async (input) => {
        remember("history", input);
        return { data: [], rowCursors: [] };
      }),
      openHistory: () => ports.deny("unrelated history open"),
      readHistory: () => ports.deny("unrelated history read"),
      closeHistory: checked(async () => {
        remember("history-close");
      }),
      resume: checked(async (id, cwd) => {
        remember("resume", { id, cwd });
        return { id, history: [] };
      }),
      sendSubmission: checked(async (id, text, options) => {
        remember("submission", { id, text });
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
      }),
    };
    const scoutRuntime = {
      sessions,
      listSkillsView: checked(async () => ({ skills: [] })),
      catalogSkills: checked(async (input) => {
        remember("skills", input);
        return {
          data: [],
          version: "a".repeat(64),
          configVersion: "1",
          globalEnabled: true,
          complete: true,
          namespaces: ["project", "user", "builtin"].map((scope) => ({ scope, enumerated: true })),
        };
      }),
      setSkill: () => ports.deny("unrelated skill mutation"),
      memory: {
        catalog: checked(async (target, after, limit) => {
          remember("memory", { target, after, limit });
          return [];
        }),
      },
    };
    const taskQueries = {
      status: checked((id) => {
        remember("scheduler", { id });
        return {
          source: "runtime",
          enabled: true,
          maxParallelAnts: 1,
          maxTurnsPerSubtask: 1,
          thresholdPersist: false,
          stopped: false,
          failed: false,
          observedAt: ports.now(),
          threshold: {
            loaded: true,
            source: "fixture",
            unsaved: false,
            pendingSaves: 0,
            saveFailed: false,
          },
        };
      }),
    };
    const bus = {
      subscribe: checked(() => ({ replay: [], lastSeq: 0, unsubscribe: checked(() => {}) })),
      snapshot: () => ports.deny("unrelated bus snapshot"),
    };
    return {
      bus,
      modelClient: {},
      scoutRuntime,
      taskQueries,
      ...(manager === undefined ? {} : { mcpManager: manager }),
    };
  });
  return {
    core,
    peripheral,
    runtime,
    calls,
    output,
    diagnostics,
    argv: ["node", "/mcp-fixture/codant"],
    exitCode: undefined,
    stdout,
    stderr,
    writes,
    assertSettled: checked(() => {
      assert.ok(calls.length <= 256);
      assert.ok(writes.every((row) => row.callbackCalls === (row.callback ? 1 : 0)));
      for (const stream of [stdout, stderr]) {
        assert.equal(stream.destroyed, false);
        for (const event of ["error", "close"]) assert.equal(stream.listenerCount(event), 0);
      }
    }),
  };
}
