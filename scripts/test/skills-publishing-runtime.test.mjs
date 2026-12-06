// S5 C NEW: actual two Worker loops/WTE publish, capture raw results and fence the final request.
import assert from "node:assert/strict";
import test from "node:test";
import * as path from "node:path";
import { createPublishingFixture } from "./fixtures/skills-publishing-loader.mjs";
import {
  entries,
  place,
  doc,
  valueOf,
  call,
  tools,
  packageValues,
  latestPackage,
  observer,
  manager,
  settled,
  hasCause,
  workspaceRoot,
  dataRoot,
  projectRoot,
} from "./fixtures/skills-publishing-helpers.mjs";

// Only fixed error metadata: no request/body/environment dumps, no new IO, original errors stay attached.
function boundedFailure(error) {
  const seen = new Set(),
    rows = [];
  const visit = (value, label, depth) => {
    if (
      value === null ||
      typeof value !== "object" ||
      seen.has(value) ||
      seen.size >= 8 ||
      depth > 5
    )
      return;
    seen.add(value);
    rows.push(
      label +
        ": " +
        String(value.code ?? value.name ?? "Error").slice(0, 80) +
        ": " +
        String(value.message ?? "").slice(0, 240),
    );
    if (typeof value.stack === "string")
      rows.push(value.stack.split("\n").slice(1, 4).join("\n").slice(0, 600));
    if (value.cause !== undefined) visit(value.cause, label + ".cause", depth + 1);
    if (Array.isArray(value.errors))
      value.errors
        .slice(0, 4)
        .forEach((item, index) => visit(item, label + ".errors[" + index + "]", depth + 1));
  };
  visit(error, "failure", 0);
  return rows.join("\n").slice(0, 4096);
}

test(
  "DDD22 S5 C: real Worker message and task loops consume publications without widening grants or losing raw results",
  { timeout: 30000 },
  async () => {
    // Fixed C flow: 39 model responses and 11 publications retain every per-await guard.
    const h = await createPublishingFixture({ actionBudget: 450000 });
    await settled(h, async () => {
      let serial = 0;
      const shared = observer();
      const make = (mode, name, options = {}) => {
        const number = ++serial,
          id = "C-agent-" + number,
          taskId = "C-task-" + number;
        const holder = {
          config: {
            enabled: options.enabled ?? true,
            implicit: false,
            maxActive: 2,
            disabled: [],
            dataDirectory: dataRoot,
          },
        };
        const controller = h.controller(),
          owner = h.owner(),
          history = [],
          persisted = [],
          text = options.text ?? "$" + name;
        h.task(taskId, id, text);
        const worker = new h.worker.WorkerAnt({
          id,
          caste: options.caste ?? "worker",
          bus: h.bus,
          modelClient: h.modelClient,
          workspaceRoot,
          skillsWorkspaceRoot: workspaceRoot,
          skillsDataDirectory: dataRoot,
          skillPublicationObserver: shared,
          getSkillsConfig: () => holder.config,
          readResources: owner,
          signal: controller.signal,
          hooks: h.hooks,
          getMode: () => options.permission ?? "auto",
          memory: mode === "task" ? h.memory : undefined,
          limits: { maxTurns: 5, maxToolRounds: 5, trailAmount: 1, idleTimeoutS: 600 },
          approvalHandler: h.approval,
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
                  sessionId: "C-session-" + number,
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
        return { worker, taskId, holder, owner, controller, history, persisted, persist, run };
      };
      const enqueue = (name, source, status = "published-available", scope = "project") => {
        h.state.plans.push((request) => {
          assert.ok(request.tools.some((tool) => tool.name === "inspect_skill_package"));
          return {
            calls: [
              call(name + "-inspect", "inspect_skill_package", {
                source: { kind: "local", path: source },
              }),
            ],
          };
        });
        h.state.plans.push((request) => {
          const inspected = latestPackage(request);
          assert.equal(inspected.status, "inspected");
          return {
            calls: [
              call(name + "-publish", "publish_skill", {
                packageId: inspected.packageId,
                scope,
                operation: "create",
              }),
            ],
          };
        });
        h.state.plans.push((request) => {
          assert.equal(
            packageValues(request).findLast((value) => value.actionId !== undefined)?.status,
            status,
          );
          if (status === "published-available")
            assert.ok(JSON.stringify(request.messages).includes("BODY_" + name));
          else
            assert.ok(
              !request.messages.some((message) => h.skillContext.skillContextHasBody(message)),
            );
          return {};
        });
      };
      for (const mode of ["message", "task"]) {
        const name = "loop-" + mode,
          source = place(
            h,
            path.join(workspaceRoot, "input-" + name),
            entries(name, "BODY_" + name),
          );
        const entry = make(mode, name),
          start = h.state.requests.length;
        h.state.postHook = () => "SEPARATE_PUBLISH_HOOK";
        enqueue(name, source);
        await entry.run();
        h.state.postHook = undefined;
        assert.equal(h.state.requests.length - start, 3);
        const actual = tools(entry.history);
        assert.equal(actual.length, 2);
        for (const result of actual) {
          assert.doesNotThrow(() => JSON.parse(result.content));
          assert.ok(result.content.length <= 8192);
          assert.ok(!result.content.includes("SEPARATE_PUBLISH_HOOK"));
          assert.ok(
            entry.history.some(
              (message) =>
                message.role === "assistant" &&
                message.toolCalls?.some(
                  (item) => item.callId === result.toolCallId && item.name === result.name,
                ),
            ),
          );
          assert.ok(
            entry.persisted.some((history) =>
              tools(history).some(
                (saved) =>
                  saved.content === result.content && saved.toolCallId === result.toolCallId,
              ),
            ),
          );
        }
        assert.ok(
          entry.history.some(
            (message) =>
              message.role === "system" && message.content.includes('"source":"post-tool-hook"'),
          ),
        );
        assert.equal(JSON.parse(actual[1].content).status, "published-available");
        assert.equal(h.bus.executionSnapshot(entry.taskId).execution.receipt.outcome, "succeeded");
        assert.equal(entry.owner.hasActiveWork, false);
        assert.equal(h.state.timers.size, 0);
        // End-of-scene clears the original opaque draft even on the same Worker instance.
        const oldId = JSON.parse(actual[0].content).packageId,
          hookCount = h.state.hooks.length;
        h.state.plans.push(
          {
            calls: [
              call(name + "-stale", "publish_skill", {
                packageId: oldId,
                scope: "project",
                operation: "create",
              }),
            ],
          },
          {},
        );
        await entry.run();
        assert.equal(JSON.parse(tools(entry.history).at(-1).content).status, "refused");
        assert.equal(h.state.hooks.length, hookCount);
      }
      // Targeted prompt evals: real builtins reach the adapter, then the original inspect/publish flow runs.
      for (const [builtin, mode, scope] of [
        ["skill-creator", "message", "project"],
        ["skill-installer", "task", "user"],
      ]) {
        const name = "eval-" + builtin,
          data = entries(name, "EVAL_BODY_" + builtin);
        const source = place(h, path.join(workspaceRoot, "draft-" + builtin), data);
        const entry = make(mode, name, {
          text: "$" + builtin + " use the prepared local directory",
        });
        h.state.plans.push((request) => {
          const body = request.messages
            .map((message) => h.skillContext.readSkillContext(message))
            .find((value) => value?.kind === "body" && value.name === builtin);
          assert.ok(
            body &&
              body.status === "loaded" &&
              body.text.includes("inspect_skill_package") &&
              body.text.includes("publish_skill"),
          );
          assert.ok(body.text.includes("expectedBundleVersion") && body.text.includes("不自动"));
          assert.ok(
            request.tools.some((tool) => tool.name === "inspect_skill_package") &&
              request.tools.some((tool) => tool.name === "publish_skill"),
          );
          return {
            calls: [
              call(builtin + "-inspect", "inspect_skill_package", {
                source: { kind: "local", path: source },
              }),
            ],
          };
        });
        h.state.plans.push((request) => {
          const inspected = latestPackage(request);
          assert.equal(inspected.entries, data.length);
          return {
            calls: [
              call(builtin + "-publish", "publish_skill", {
                packageId: inspected.packageId,
                scope,
                operation: "create",
              }),
            ],
          };
        });
        h.state.plans.push((request) => {
          assert.equal(packageValues(request).at(-1).status, "published-available");
          return {};
        });
        await entry.run();
        const target =
          scope === "project" ? path.join(projectRoot, name) : path.join(dataRoot, "skills", name);
        assert.deepEqual(
          h.fs.bytes(path.join(target, "assets", "raw.bin")),
          Buffer.from([0, 255, 1, 128]),
        );
        assert.ok(h.fs.exists(path.join(target, "empty")));
        assert.equal(JSON.parse(tools(entry.history).at(-1).content).status, "published-available");
        if (scope === "user")
          assert.ok(
            h.state.approvals.some((row) => row.tool === "publish_skill" && row.path === target),
          );
      }
      for (const mode of ["message", "task"]) {
        const name = "no-writer-" + mode,
          source = place(
            h,
            path.join(workspaceRoot, "input-" + name),
            entries(name, "BODY_" + name),
          );
        const entry = make(mode, name);
        enqueue(name, source);
        await entry.run(null);
        assert.equal(entry.persisted.length, 0);
        assert.equal(tools(entry.history).length, 2);
        assert.equal(
          JSON.parse(tools(entry.history)[1].content).status,
          "published-available",
          "the caller's original array retains acquired action result",
        );
      }
      const plannedSource = place(
          h,
          path.join(workspaceRoot, "input-plan"),
          entries("planned", "BODY_planned"),
        ),
        planned = make("message", "planned", { permission: "plan" });
      h.state.plans.push({
        calls: [
          call("plan-inspect", "inspect_skill_package", {
            source: { kind: "local", path: plannedSource },
          }),
        ],
      });
      h.state.plans.push(
        (request) => ({
          calls: [
            call("plan-publish", "publish_skill", {
              packageId: latestPackage(request).packageId,
              scope: "project",
              operation: "create",
            }),
          ],
        }),
        {},
      );
      await planned.run();
      assert.equal(JSON.parse(tools(planned.history)[1].content).status, "refused");
      assert.ok(!h.fs.exists(path.join(projectRoot, "planned")));
      assert.equal(
        h.state.hooks.filter(
          (row) => row.tool_name === "publish_skill" && row.session_id.endsWith(String(serial)),
        ).length,
        0,
      );
      const scout = make("task", "scout-denied", { caste: "scout" }),
        scoutHooks = h.state.hooks.length;
      h.state.plans.push((request) => {
        assert.ok(
          request.tools.every(
            (tool) => !["publish_skill", "inspect_skill_package"].includes(tool.name),
          ),
        );
        return {
          calls: [
            call("scout-import", "inspect_skill_package", {
              source: { kind: "local", path: plannedSource },
            }),
          ],
        };
      }, {});
      await scout.run();
      assert.equal(h.state.hooks.length, scoutHooks);
      assert.match(tools(scout.history)[0].content, /侦察蚁/);
      const offName = "global-off",
        offSource = place(
          h,
          path.join(workspaceRoot, "input-off"),
          entries(offName, "BODY_" + offName),
        );
      const off = make("message", offName, { enabled: false });
      enqueue(offName, offSource, "published-disabled");
      await off.run();
      assert.equal(off.holder.config.enabled, false);
      assert.ok(h.fs.exists(path.join(projectRoot, offName, "SKILL.md")));
      // Manual changes are discovered on the real next request; no inspection draft becomes an automatic body cache.
      h.fs.put(
        path.join(projectRoot, "loop-message", "SKILL.md"),
        doc("loop-message", "MANUAL_FRESH_BODY"),
      );
      const manual = make("message", "loop-message");
      h.state.plans.push((request) => {
        assert.ok(JSON.stringify(request.messages).includes("MANUAL_FRESH_BODY"));
        assert.ok(!JSON.stringify(request.messages).includes("BODY_loop-message"));
        return {};
      });
      await manual.run();
      // Another publisher changes the shared observer inside the last Git/memory await after preparation.
      for (const mode of ["message", "task"]) {
        const name = "observer-" + mode,
          oldRoot = place(
            h,
            path.join(projectRoot, name),
            entries(name, "BEFORE_SHARED_PUBLICATION"),
          );
        const publisher = manager(h, "C-other-" + mode, { observer: shared });
        const baseline = valueOf(
          await publisher.inspect({ kind: "installed", scope: "project", name }),
        );
        const newRoot = place(
          h,
          path.join(workspaceRoot, "observer-input-" + mode),
          entries(name, "AFTER_SHARED_PUBLICATION"),
        );
        const draft = valueOf(await publisher.inspect({ kind: "local", path: newRoot }));
        const consumer = make(mode, name);
        let replaced = false;
        const replace = async () => {
          if (replaced) return;
          replaced = true;
          assert.equal(
            valueOf(await publisher.publish(draft.packageId, "project", baseline.bundleVersion))
              .status,
            "published-available",
          );
        };
        if (mode === "message") h.state.gitHook = replace;
        else h.state.searchHook = replace;
        h.state.plans.push((request) => {
          assert.ok(replaced);
          assert.ok(
            !request.messages.some((message) => h.skillContext.skillContextHasBody(message)),
          );
          assert.ok(!JSON.stringify(request.messages).includes("BEFORE_SHARED_PUBLICATION"));
          return {};
        });
        await consumer.run();
        h.state.gitHook = undefined;
        h.state.searchHook = undefined;
        assert.ok(
          h.fs
            .bytes(path.join(oldRoot, "SKILL.md"))
            .includes(Buffer.from("AFTER_SHARED_PUBLICATION")),
        );
        const fresh = make(mode, name);
        h.state.plans.push((request) => {
          assert.ok(JSON.stringify(request.messages).includes("AFTER_SHARED_PUBLICATION"));
          return {};
        });
        await fresh.run();
      }
      // Raw action facts survive a post-hook error and a failing host history writer; neither replays publishing.
      for (const mode of ["message", "task"]) {
        const name = "capture-" + mode,
          source = place(
            h,
            path.join(workspaceRoot, "input-" + name),
            entries(name, "CAPTURE_BODY"),
          ),
          entry = make(mode, name);
        const failure =
          mode === "message"
            ? h.error("PUBLISH_POST_HOOK")
            : h.storageFailure("PUBLISH_HISTORY_WRITE");
        h.state.plans.push({
          calls: [
            call(name + "-inspect", "inspect_skill_package", {
              source: { kind: "local", path: source },
            }),
          ],
        });
        h.state.plans.push((request) => ({
          calls: [
            call(name + "-publish", "publish_skill", {
              packageId: latestPackage(request).packageId,
              scope: "project",
              operation: "create",
            }),
          ],
        }));
        if (mode === "message")
          h.state.postHook = (payload) => {
            if (payload.tool_name === "publish_skill") throw failure;
          };
        await assert.rejects(
          entry.run(
            mode === "task"
              ? async () => {
                  await entry.persist();
                  if (tools(entry.history).some((message) => message.name === "publish_skill"))
                    throw failure;
                }
              : entry.persist,
          ),
          (error) => hasCause(error, failure),
        );
        h.state.postHook = undefined;
        const published = tools(entry.history).find((message) => message.name === "publish_skill");
        assert.ok(published);
        assert.equal(JSON.parse(published.content).status, "published-available");
        assert.ok(h.fs.exists(path.join(projectRoot, name, "SKILL.md")));
        assert.ok(
          entry.persisted.some((history) =>
            tools(history).some((message) => message.content === published.content),
          ),
        );
        assert.equal(h.bus.executionSnapshot(entry.taskId).execution.receipt.outcome, "succeeded");
      }
      assert.equal(h.state.plans.length, 0);
      assert.equal(h.state.timers.size, 0);
      assert.equal(h.state.denied, 0);
    }).catch((error) => {
      throw new AggregateError(
        [error],
        `S5 C failure after ${h.state.requests.length} model requests; ${h.state.plans.length} planned replies remain\n${boundedFailure(error)}`,
        { cause: error },
      );
    });
  },
);
