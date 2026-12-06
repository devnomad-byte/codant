// S3 NEW consumer group only. Never imports or registers old H/S2 tests.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createSkillsRuntimeFixture,
  workspaceRoot,
  worktreeRoot,
  dataRoot,
  projectRoot,
} from "./fixtures/skills-runtime-loader.mjs";

const name = "scope-proof",
  projectBody = "PROJECT_BODY_SENTINEL",
  wrongBody = "WORKTREE_BODY_MUST_NOT_APPEAR";
const skill = (body) =>
  `---\nname: ${name}\ndescription: Explicit S3 scope proof\npolicy:\n  allow-implicit-invocation: false\n---\n${body}\n`;
const textOf = (entry) =>
  entry.request.messages
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    )
    .join("\n");
const reached = (gate, pending) =>
  Promise.race([
    gate.promise,
    pending.then(
      () => assert.fail("Original operation settled before reaching its exact await gate"),
      (error) => {
        throw error;
      },
    ),
  ]);

test(
  "DDD22 S3: real Worker model entries consume one provider and the original project",
  { timeout: 20_000 },
  async () => {
    const h = await createSkillsRuntimeFixture();
    let primary;
    try {
      h.fs.addSkill("project", name, skill(projectBody));
      h.fs.addSkill("worktree", name, skill(wrongBody));
      const owner = h.owner(),
        signal = new AbortController();
      const originalConfig = {
        enabled: true,
        implicit: false,
        maxActive: 4,
        disabled: [],
        dataDirectory: dataRoot,
      };
      const provider = h.service(
        new h.provider.ScoutSkills(originalConfig, {
          readResources: owner,
          signal: signal.signal,
          dataDirectory: dataRoot,
        }),
      );
      const initial = provider.executionConfig;
      assert.ok(Object.isFrozen(initial) && Object.isFrozen(initial.disabled));
      originalConfig.disabled.push(name);
      assert.equal(provider.executionConfig, initial);
      assert.equal(
        initial.disabled.length,
        0,
        "The caller's mutable baseline cannot alter the live snapshot",
      );
      const getSkillsConfig = () => provider.executionConfig;
      const setEnabled = async (enabled) => {
        const catalog = await provider.catalogSkills({ workspaceRoot, limit: 20 });
        const row = catalog.data.find(
          (item) => item.kind === "skill" && item.name === name && item.scope === "project",
        );
        assert.ok(row && row.status !== "overridden" && row.status !== "unconfirmed");
        const result = await provider.setSkill({
          workspaceRoot,
          name,
          recordId: row.recordId,
          enabled,
          version: catalog.version,
        });
        assert.equal(result.ok, true);
        return result;
      };
      // Ordinary message/task consumers use the same Worker class as Session.
      // DDD29 Hunt preparation/physical-capability factory coverage is outside this Skills fixture.
      const workers = [];
      const construct = (taskId, id, caste = "worker", child = false, memory) => {
        h.task(taskId, id);
        const worker = new h.worker.WorkerAnt({
          bus: h.bus,
          modelClient: h.modelClient,
          getSkillsConfig,
          limits: { maxTurns: 3, maxToolRounds: 3, trailAmount: 1, idleTimeoutS: 600 },
          workspaceRoot: child ? worktreeRoot : workspaceRoot,
          semanticWorkspaceRoot: workspaceRoot,
          skillsWorkspaceRoot: workspaceRoot,
          memoryWorkspaceRoot: workspaceRoot,
          skillsDataDirectory: dataRoot,
          signal: signal.signal,
          id,
          getMode: () => "confirm",
          caste,
          readResources: owner,
          hooks: h.hooks,
          onFatal: () => h.deny("unexpected fatal"),
          approvalHandler: () => h.deny("approval"),
          ...(memory === undefined ? {} : { memory }),
        });
        workers.push(worker);
        return worker;
      };
      const message = (worker, taskId, history = []) =>
        h.own(
          worker.runMessage({
            taskId,
            generation: 1,
            sessionId: "fixed-session",
            text: `$${name}`,
            history,
            projectDoc: { content: "", files: [], truncated: false },
            sink: h.sink,
          }),
        );

      // This Worker already exists before the state changes; reconstructing it would mask the old bug.
      const existing = construct("chat-initial", "existing-worker");
      const firstHistory = [];
      h.state.plans.push({});
      await message(existing, "chat-initial", firstHistory);
      assert.ok(textOf(h.state.requests.at(-1)).includes(projectBody));
      assert.ok(
        !JSON.stringify(firstHistory).includes(projectBody),
        "Automatic skill messages stay outside original history",
      );
      await setEnabled(false);
      assert.notEqual(provider.executionConfig, initial);
      h.task("chat-disabled", existing.id);
      h.state.plans.push({});
      const beforeDisabled = h.state.busCalls.length;
      await message(existing, "chat-disabled");
      assert.ok(!textOf(h.state.requests.at(-1)).includes(projectBody));
      assert.equal(
        h.state.busCalls.length,
        beforeDisabled,
        "A disabled next turn cannot reuse previous active names",
      );

      // One real multi-step message loop observes a state update during the controlled readonly tool result.
      await setEnabled(true);
      h.task("chat-next-step", existing.id);
      h.state.plans.push({ tool: true }, {});
      h.state.toolHook = async () => {
        h.state.toolHook = undefined;
        await setEnabled(false);
      };
      const beforeSteps = h.state.requests.length;
      await message(existing, "chat-next-step");
      assert.equal(h.state.requests.length, beforeSteps + 2);
      assert.ok(textOf(h.state.requests[beforeSteps]).includes(projectBody));
      assert.ok(!textOf(h.state.requests[beforeSteps + 1]).includes(projectBody));
      assert.equal(h.state.busCalls.filter((row) => row.id === "chat-next-step").length, 1);

      // Git follows skill reading in the real message loop. A later change invalidates this request's extras.
      await setEnabled(true);
      const lateMessage = construct("chat-late", "late-worker");
      const gitEntered = h.gate(),
        gitRelease = h.gate();
      h.state.gitHook = async () => {
        gitEntered.release();
        await gitRelease.promise;
      };
      h.state.plans.push({});
      const latePending = message(lateMessage, "chat-late");
      await reached(gitEntered, latePending);
      await setEnabled(false);
      gitRelease.release();
      await latePending;
      h.state.gitHook = undefined;
      assert.ok(!textOf(h.state.requests.at(-1)).includes(projectBody));
      assert.ok(!h.state.busCalls.some((row) => row.id === "chat-late"));

      // The task loop's last asynchronous search is later than both Skills and Git.
      await setEnabled(true);
      const lateTask = construct("task-late", "late-task-worker", "worker", true, h.memory);
      const searchEntered = h.gate(),
        searchRelease = h.gate();
      h.state.searchHook = async () => {
        searchEntered.release();
        await searchRelease.promise;
      };
      h.state.plans.push({});
      const taskPending = h.own(lateTask.runTask("task-late", true));
      await reached(searchEntered, taskPending);
      await setEnabled(false);
      searchRelease.release();
      const lateResult = await taskPending;
      h.state.searchHook = undefined;
      assert.equal(lateResult.kind, "answer");
      assert.ok(!textOf(h.state.requests.at(-1)).includes(projectBody));

      // Actual Worker.runTask for ordinary roots, semantic/worktree roots and readonly scout.
      await setEnabled(true);
      for (const [taskId, id, caste, child] of [
        ["root-hunt", "root-worker", "worker", false],
        ["child-hunt", "child-worker", "worker", true],
        ["scout-hunt", "child-scout", "scout", true],
      ]) {
        const worker = construct(taskId, id, caste, child);
        h.state.plans.push({});
        const result = await h.own(worker.runTask(taskId, true));
        assert.equal(result.kind, "answer");
        const last = h.state.requests.at(-1);
        assert.equal(last.mode, "complete");
        assert.ok(textOf(last).includes(projectBody));
        assert.ok(!textOf(last).includes(wrongBody));
        assert.ok(!JSON.stringify(result.history).includes(projectBody));
        if (caste === "scout")
          assert.ok(
            last.request.tools.every((tool) =>
              [
                "read_file",
                "memory_list",
                "memory_read",
                "memory_search",
                "load_skill",
                "read_skill",
              ].includes(tool.name),
            ),
          );
      }
      assert.ok(
        h.state.gitRoots.includes(worktreeRoot),
        "Execution context still uses the worktree",
      );
      assert.ok(
        h.fs.events.some((event) => event.op === "open" && event.path.startsWith(projectRoot)),
      );
      assert.ok(
        !h.fs.events.some((event) => event.op === "open" && event.path.startsWith(worktreeRoot)),
      );
      assert.ok(
        h.state.configRoots.every((root) => root === workspaceRoot),
        "Logical host root is retained for model configuration",
      );
      assert.ok(h.state.toolConstructions.some((deps) => deps.workspaceRoot === worktreeRoot));
      for (const worker of workers) {
        worker.readResources.assertSettled(worker);
        worker.imageFiles.assertSettled(worker);
        worker.assertSandboxSettled();
      }
      assert.equal(owner.hasActiveWork, false);
      assert.equal(h.state.timers.size, 0);
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      try {
        await h.close();
      } catch (cleanup) {
        if (primary)
          throw new AggregateError([primary, cleanup], "assertion and Worker settlement failed", {
            cause: primary,
          });
        throw cleanup;
      }
    }
  },
);
