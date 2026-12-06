// S4 C NEW: actual Worker message/task/scout, real tools, owned raw history and final model view.
import assert from "node:assert/strict";
import test from "node:test";
import * as path from "node:path";
import {
  createSkillToolFixture,
  workspaceRoot,
} from "./fixtures/skills-loading-runtime-loader.mjs";
import { worktreeRoot, dataRoot } from "./fixtures/skills-loading-fs.mjs";
const name = "guide",
  initialText = "请按可用索引协助处理";
const body = "PROJECT_SKILL_BODY_😀\n".repeat(600),
  resource = "RESOURCE_TEXT_中文😀\n".repeat(500);
const doc = (text) =>
  "---\nname: guide\ndescription: Explicit readonly steps\npolicy:\n  allow-implicit-invocation: false\n---\n" +
  text;
const call = (id, tool, args) => ({ callId: id, name: tool, arguments: JSON.stringify(args) });
const values = (request) =>
  request.messages
    .filter((m) => m.role === "tool" && ["load_skill", "read_skill"].includes(m.name))
    .map((m) => JSON.parse(m.content));
const latest = (request, action) =>
  values(request).findLast((value) => value.action === action && value.status === "loaded");
const rawTools = (history) =>
  history.filter((m) => m.role === "tool" && ["load_skill", "read_skill"].includes(m.name));

test(
  "DDD22 S4 C: real Worker loops admit only current skills while retaining actual tool history",
  { timeout: 20_000 },
  async () => {
    const h = await createSkillToolFixture();
    let primary;
    try {
      const source = h.fs.addSkill("project", name, doc(body));
      h.fs.addSkill("worktree", name, doc("WRONG_WORKTREE_BODY"));
      h.fs.resource(path.dirname(source), "references/flow.md", resource);
      let serial = 0;
      const make = (mode, caste = "worker", text = initialText) => {
        const id = "C-worker-" + ++serial,
          taskId = "C-task-" + serial,
          controller = h.controller();
        const holder = {
          config: {
            enabled: true,
            implicit: false,
            maxActive: 2,
            disabled: [],
            dataDirectory: dataRoot,
          },
        };
        h.task(taskId, id, text);
        const owner = h.owner(),
          history = [],
          persisted = [];
        const worker = new h.worker.WorkerAnt({
          id,
          caste,
          bus: h.bus,
          modelClient: h.modelClient,
          workspaceRoot: worktreeRoot,
          memoryWorkspaceRoot: workspaceRoot,
          skillsWorkspaceRoot: workspaceRoot,
          getSkillsConfig: () => holder.config,
          readResources: owner,
          signal: controller.signal,
          hooks: h.hooks,
          getMode: () => "plan",
          memory: mode === "task" ? h.memory : undefined,
          limits: { maxTurns: 5, maxToolRounds: 5, trailAmount: 1, idleTimeoutS: 600 },
          approvalHandler: () => h.deny("approval"),
          onFatal: () => {},
        });
        const persist = async () => {
          assert.ok(persisted.length < 100);
          persisted.push(JSON.parse(JSON.stringify(history)));
        };
        const run = (writer = persist) =>
          h.own(
            mode === "message"
              ? worker.runMessage({
                  sessionId: "C-session-" + serial,
                  taskId,
                  generation: 1,
                  text,
                  history,
                  projectDoc: { content: "", files: [], truncated: false },
                  sink: h.sink,
                  ...(writer == null ? {} : { persistMailbox: writer }),
                })
              : worker.runTask(taskId, true, {
                  history,
                  ...(writer == null ? {} : { persistHistory: writer }),
                }),
          );
        return { worker, taskId, holder, controller, owner, history, persisted, run, persist };
      };
      const enqueueChain = (prefix, repeat = true) => {
        h.state.plans.push({ calls: [call(prefix + "-load", "load_skill", { name })] });
        h.state.plans.push((request) => {
          const first = latest(request, "load_skill");
          assert.ok(first && first.text.includes("PROJECT_SKILL_BODY"));
          assert.ok(first.nextOffset < first.totalBytes);
          return {
            calls: [
              call(prefix + "-read", "read_skill", {
                skillId: first.skillId,
                path: "references/flow.md",
                maxBytes: 1200,
              }),
            ],
          };
        });
        if (repeat)
          h.state.plans.push((request) => {
            assert.ok(latest(request, "read_skill")?.text.includes("RESOURCE_TEXT"));
            return { calls: [call(prefix + "-repeat", "load_skill", { name })] };
          });
        h.state.plans.push({});
      };
      let preserved;
      for (const [mode, caste] of [
        ["message", "worker"],
        ["task", "worker"],
        ["message", "scout"],
        ["task", "scout"],
      ]) {
        const entry = make(mode, caste),
          offset = h.state.requests.length;
        h.state.postHook = () => "HOOK_SEPARATE_JSON_RECORD";
        enqueueChain(entry.taskId);
        const result = await entry.run();
        if (mode === "task") assert.equal(result.kind, "answer");
        assert.equal(h.state.requests.length - offset, 4);
        const requests = h.state.requests.slice(offset);
        assert.equal(
          values(requests[0].request).length,
          0,
          "first request only has index; no automatic match fakes load",
        );
        assert.ok(
          !requests[0].request.messages.some((message) =>
            h.skillContext.skillContextHasBody(message),
          ),
        );
        assert.ok(requests[0].request.tools.some((tool) => tool.name === "load_skill"));
        assert.ok(requests[0].request.tools.some((tool) => tool.name === "read_skill"));
        assert.ok(!JSON.stringify(requests).includes("WRONG_WORKTREE_BODY"));
        if (caste === "scout")
          assert.ok(
            requests.every(({ request }) =>
              request.tools.every((tool) =>
                ["read_file", "memory_read", "memory_search", "load_skill", "read_skill"].includes(
                  tool.name,
                ),
              ),
            ),
          );
        const outputs = rawTools(entry.history);
        assert.equal(outputs.length, 3);
        const parsed = outputs.map((message) => {
          const value = JSON.parse(message.content);
          assert.equal(message.name, value.action);
          assert.ok(message.content.length <= 8192);
          assert.equal(h.skillContext.skillContextSchema.safeParse(value).success, true);
          assert.ok(!message.content.includes("HOOK_SEPARATE_JSON_RECORD"));
          return value;
        });
        assert.equal(parsed[0].status, "loaded");
        assert.equal(parsed[1].status, "loaded");
        assert.equal(parsed[2].status, "alreadyLoaded");
        assert.equal(parsed[2].offset, parsed[0].nextOffset);
        assert.equal(parsed[2].nextOffset, parsed[0].nextOffset);
        assert.equal(parsed[2].totalBytes, Buffer.byteLength(body));
        assert.ok(
          entry.history.some(
            (m) => m.role === "system" && m.content.includes('"source":"post-tool-hook"'),
          ),
        );
        for (const output of outputs) {
          const assistant = entry.history.find(
            (m) =>
              m.role === "assistant" &&
              m.toolCalls?.some(
                (tool) => tool.callId === output.toolCallId && tool.name === output.name,
              ),
          );
          assert.ok(assistant);
          assert.ok(
            entry.persisted.some((snapshot) =>
              snapshot.some(
                (m) =>
                  m.role === "tool" &&
                  m.toolCallId === output.toolCallId &&
                  m.content === output.content,
              ),
            ),
          );
        }
        assert.equal(h.state.busCalls.filter((row) => row.id === entry.taskId).length, 3);
        for (const { request } of requests) {
          assert.ok(
            request.messages.reduce((sum, m) => sum + h.skillContext.skillContextCost(m), 0) <=
              16_000,
          );
          for (const m of request.messages)
            if (h.skillContext.readSkillContext(m))
              assert.ok(
                h.estimate.estimateMessage(m) <=
                  (h.skillContext.readSkillContext(m).kind === "index" ? 2000 : 8000),
              );
        }
        assert.equal(entry.owner.hasActiveWork, false);
        assert.equal(h.state.timers.size, 0);
        preserved ??= [...entry.history];
      }
      h.state.postHook = undefined;
      // Restoration in a different Worker cannot treat a previous host's ID as a current capability.
      const restored = make("message");
      restored.history.push(...preserved);
      const previous = JSON.stringify(restored.history),
        beforeRestore = h.state.requests.length;
      h.state.plans.push({});
      await restored.run();
      const restoredRequest = h.state.requests[beforeRestore].request;
      assert.ok(values(restoredRequest).length > 0);
      assert.ok(values(restoredRequest).every((value) => value.text === ""));
      assert.equal(JSON.stringify(restored.history.slice(0, preserved.length)), previous);
      assert.ok(!h.state.busCalls.some((row) => row.id === restored.taskId));

      for (const change of ["disabled", "source"]) {
        const entry = make("message"),
          start = h.state.requests.length;
        h.state.postHook = (payload) => {
          if (payload.tool_name === "read_skill") {
            if (change === "disabled")
              entry.holder.config = { ...entry.holder.config, disabled: [name] };
            else h.fs.addSkill("project", name, doc("CHANGED_SOURCE_BODY"));
          }
          return "LATE_RESULT_STILL_CAPTURED";
        };
        enqueueChain(entry.taskId, false);
        await entry.run();
        const old = rawTools(entry.history);
        assert.equal(old.length, 2);
        assert.equal(JSON.parse(old[1].content).status, "loaded");
        assert.ok(JSON.parse(old[1].content).text.includes("RESOURCE_TEXT"));
        const final = h.state.requests[start + 2].request;
        assert.ok(values(final).every((value) => value.text === ""));
        assert.ok(
          values(final).some(
            (value) => value.status === (change === "disabled" ? "disabled" : "stale"),
          ),
        );
        assert.equal(h.state.busCalls.filter((row) => row.id === entry.taskId).length, 1);
        h.state.postHook = undefined;
        h.fs.addSkill("project", name, doc(body));
      }
      // The last Git/memory awaits follow preparation. A config change there removes extras and specs synchronously.
      for (const mode of ["message", "task"]) {
        const entry = make(mode, "worker", "$guide"),
          start = h.state.requests.length;
        const disable = () => {
          entry.holder.config = { ...entry.holder.config, disabled: [name] };
        };
        if (mode === "message") h.state.gitHook = disable;
        else h.state.searchHook = disable;
        h.state.plans.push({});
        await entry.run();
        const request = h.state.requests[start].request;
        assert.ok(!request.messages.some((m) => h.skillContext.skillContextHasBody(m)));
        assert.ok(!request.tools.some((tool) => ["load_skill", "read_skill"].includes(tool.name)));
        assert.ok(!h.state.busCalls.some((row) => row.id === entry.taskId));
        h.state.gitHook = undefined;
        h.state.searchHook = undefined;
      }
      // Actual Message writer keeps acquired JSON even when the post-hook fails.
      const failedHook = make("message"),
        hookFailure = h.error("REAL_MESSAGE_POST_FAILURE");
      h.state.postHook = () => {
        throw hookFailure;
      };
      h.state.plans.push({ calls: [call("message-failure", "load_skill", { name })] });
      await assert.rejects(failedHook.run(), (error) => error === hookFailure);
      assert.equal(rawTools(failedHook.history).length, 1);
      assert.equal(JSON.parse(rawTools(failedHook.history)[0].content).status, "loaded");
      assert.ok(failedHook.persisted.some((snapshot) => rawTools(snapshot).length === 1));
      h.state.postHook = undefined;
      // Actual Task capture preserves its result before original writer rejection; no extra model request.
      const failedStore = make("task"),
        cause = h.error("REAL_TASK_STORAGE_FAILURE"),
        storage = new h.BusStorageError(cause);
      h.state.plans.push({ calls: [call("task-storage-failure", "load_skill", { name })] });
      await assert.rejects(
        failedStore.run(async () => {
          await failedStore.persist();
          if (rawTools(failedStore.history).length > 0) throw storage;
        }),
        (error) => error === storage,
      );
      assert.equal(rawTools(failedStore.history).length, 1);
      assert.equal(JSON.parse(rawTools(failedStore.history)[0].content).status, "loaded");
      for (const mode of ["message", "task"]) {
        const library = make(mode);
        enqueueChain(library.taskId, false);
        await library.run(null);
        assert.equal(library.persisted.length, 0);
        assert.equal(
          rawTools(library.history).length,
          2,
          "without a host writer the original in-memory history still owns acquired results",
        );
        assert.ok(
          rawTools(library.history).every(
            (message) => JSON.parse(message.content).status === "loaded",
          ),
        );
      }
      assert.equal(h.state.plans.length, 0);
      assert.equal(h.state.timers.size, 0);
      assert.equal(h.state.denied, 0);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      try {
        await h.close();
      } catch (closing) {
        if (primary !== undefined)
          throw new AggregateError(
            [primary, closing],
            "S4 C assertion and original owner settlement failed",
            { cause: primary },
          );
        throw closing;
      }
    }
  },
);
