// S4 B NEW: actual tool gates, state, bounded reader and original close owner.
import assert from "node:assert/strict";
import test from "node:test";
import * as path from "node:path";
import {
  createSkillToolFixture,
  workspaceRoot,
  userRoot,
  dataRoot,
  projectRoot,
} from "./fixtures/skills-loading-runtime-loader.mjs";
const name = "guide";
const body = "😀BODY_TEXT\n".repeat(1000);
const document = (n, text = body) =>
  "---\nname: " +
  n +
  "\ndescription: Readonly evidence\npolicy:\n  allow-implicit-invocation: false\n---\n" +
  text;
const graphHas = (root, target, seen = new Set()) => {
  if (root === target) return true;
  if (!root || typeof root !== "object" || seen.has(root)) return false;
  seen.add(root);
  return (
    graphHas(root.cause, target, seen) ||
    (Array.isArray(root.errors) && root.errors.some((x) => graphHas(x, target, seen)))
  );
};
const outputOf = (result) => JSON.parse(result.output);
const toolMessage = (result, callId = "B-call") => ({
  role: "tool",
  name: outputOf(result).action,
  toolCallId: callId,
  content: result.output,
});

test(
  "DDD22 S4 B: real skill tool permission, identity, UTF8 and owner failures",
  { timeout: 20_000 },
  async () => {
    const h = await createSkillToolFixture();
    let primary;
    try {
      const source = h.fs.addSkill("user", name, document(name));
      h.fs.addSkill("user", "other", document("other", "OTHER"));
      const root = path.dirname(source);
      const text = "😀RESOURCE_TEXT\n".repeat(1300);
      const reference = h.fs.resource(root, "references/deep/guide.md", text);
      h.fs.resource(root, "scripts/info.txt", "SCRIPT_TEXT_ONLY_NO_EXECUTION");
      const outside = h.fs.resource(
        path.join(userRoot, "other"),
        "private.txt",
        "OUTSIDE_MUST_NOT_BE_READ",
      );
      const escape = path.join(root, "references", "escape.txt");
      h.fs.link(escape, outside);
      let envNo = 0;
      const make = async (caste = "scout") => {
        const id = "reader-" + ++envNo,
          taskId = "B-" + envNo,
          owner = h.owner(),
          scope = {},
          controller = h.controller();
        const cell = h.task(taskId, id),
          config = {
            enabled: true,
            implicit: false,
            maxActive: 2,
            disabled: [],
            dataDirectory: dataRoot,
          };
        const holder = { config, scene: {} };
        const state = new h.execution.SkillExecution({
          workspaceRoot,
          getConfig: () => holder.config,
          getScene: () => holder.scene,
          readContext: {
            owner,
            scope,
            assertCurrent() {
              controller.signal.throwIfAborted();
              h.bus.assertExecution(taskId, id, 1);
            },
          },
        });
        const skills = new h.skillTools.SkillTools(state);
        const tools = new h.toolExecution.WorkerToolExecution({
          caste,
          bus: h.bus,
          id,
          workspaceRoot,
          readFileState: new h.scout.ReadFileState(),
          readResources: owner,
          readScope: scope,
          bashPolicy: h.deny,
          sandbox: h.deny,
          sessionApproved: new Set(),
          approvalHandler: undefined,
          signal: controller.signal,
          memory: undefined,
          searchFetch: undefined,
          delegate: undefined,
          delegateTaskId: undefined,
          mcp: undefined,
          proxyEnv: undefined,
          writeContext: {},
          authority: new h.authority.WorkerWriteAuthority(h.bus, id, controller.signal),
          skills,
        });
        assert.equal(skills.specs().length, 0);
        await state.prepare("仅获取索引，不匹配名字");
        assert.deepEqual(
          [...skills.specs()].map((x) => x.name),
          ["load_skill", "read_skill"],
        );
        return { id, taskId, owner, scope, controller, cell, holder, state, skills, tools };
      };
      const captures = [],
        hookRecords = [];
      const call = async (env, tool, args, options = {}) => {
        const start = h.fs.events.length;
        const result = await env.tools.executeWithHooksResult(tool, JSON.stringify(args), {
          taskId: env.taskId,
          generation: 1,
          mode: "plan",
          sessionId: "B-session",
          engine: h.hooks,
          taskCapture: {
            capture(value) {
              captures.push(value);
            },
            captureHook(value) {
              hookRecords.push(value);
            },
            async persist() {
              if (options.storage !== undefined) throw options.storage;
            },
          },
        });
        assert.ok(
          h.fs.events.slice(start).reduce((sum, value) => sum + (value.bytes ?? 0), 0) <=
            9 * 1024 * 1024,
        );
        return result;
      };
      const env = await make();
      h.state.postHook = () => "POST_HOOK_SEPARATE";
      const loaded = await call(env, "load_skill", { name });
      assert.ok(!loaded.isError);
      const first = outputOf(loaded);
      assert.equal(first.status, "loaded");
      assert.equal(first.scope, "user");
      assert.equal(first.sourceVersion, h.hash(document(name)));
      assert.equal(first.resourceVersion, h.hash(body));
      assert.ok(first.nextOffset > 0 && first.nextOffset < first.totalBytes);
      assert.equal(loaded.output.length <= 8192, true);
      assert.ok(!loaded.output.includes("POST_HOOK_SEPARATE"));
      assert.equal(hookRecords.at(-1), "POST_HOOK_SEPARATE");
      assert.equal(captures.at(-1), loaded);
      await env.state.prepare("仍然没有自动匹配");
      assert.ok(
        env.state.active(first.skillId),
        "fresh prepare must retain a just-issued result until actual admission",
      );
      assert.deepEqual([...env.state.observeRequest([toolMessage(loaded)])], [name]);
      const repeat = outputOf(await call(env, "load_skill", { name }));
      assert.equal(repeat.status, "alreadyLoaded");
      assert.equal(repeat.text, "");
      assert.equal(repeat.offset, first.nextOffset);
      assert.equal(repeat.nextOffset, first.nextOffset);
      assert.equal(repeat.totalBytes, Buffer.byteLength(body));
      const args = { skillId: first.skillId, path: "SKILL.md" };
      const continuation = outputOf(
        await call(env, "read_skill", {
          ...args,
          offset: first.nextOffset,
          maxBytes: 40,
          resourceVersion: first.resourceVersion,
        }),
      );
      assert.equal(continuation.offset, first.nextOffset);
      assert.equal(
        Buffer.from(body).subarray(continuation.offset, continuation.nextOffset).toString(),
        continuation.text,
      );
      for (const input of [
        { ...args, path: "../private" },
        { ...args, path: "/absolute" },
        { ...args, path: "C:relative" },
        { ...args, path: "\\\\server\\file" },
        { ...args, path: "a\0b" },
        { ...args, path: "a//b" },
        { ...args, path: "." },
        { ...args, path: "a/../b" },
        { ...args, path: Array(66).fill("a").join("/") },
        { ...args, skillId: "0".repeat(64) },
        { ...args, offset: 1 },
        { ...args, offset: 1, resourceVersion: first.resourceVersion },
        { ...args, resourceVersion: "0".repeat(64) },
        { ...args, maxBytes: 1 },
      ]) {
        const hooks = h.state.hooks.length;
        const bad = await call(env, "read_skill", input);
        assert.equal(bad.isError, true);
        assert.equal(h.state.hooks.length, hooks, "invalid known input must fail before hooks");
      }
      const oldHooks = h.state.hooks.length,
        beforeOrdinary = h.fs.events.length;
      const ordinary = await call(env, "read_file", { path: source });
      assert.equal(ordinary.isError, true);
      assert.match(ordinary.output, /越出工作区/);
      assert.equal(h.state.hooks.length, oldHooks);
      assert.equal(h.fs.events.length, beforeOrdinary);
      const denied = await call(env, "write_file", {
        path: "irrelevant.txt",
        content: "NEVER_EXECUTED",
      });
      assert.equal(denied.isError, true);
      assert.equal(h.state.hooks.length, oldHooks);
      const resourceArgs = { skillId: first.skillId, path: "references/deep/guide.md" };
      const long = await call(env, "read_skill", { ...resourceArgs, maxBytes: 6000 });
      const resource = outputOf(long);
      assert.equal(resource.resourceVersion, h.hash(text));
      assert.equal(resource.path, resourceArgs.path);
      assert.equal(resource.nextOffset, Buffer.byteLength(resource.text));
      assert.equal(resource.totalBytes, Buffer.byteLength(text));
      const short = await call(env, "read_skill", { ...resourceArgs, maxBytes: 10 });
      assert.ok(outputOf(short).text.length < resource.text.length);
      const rawLong = toolMessage(long, "long"),
        rawCopy = rawLong.content;
      const projectedLong = env.state.projectHistory([rawLong])[0];
      assert.equal(JSON.parse(projectedLong.content).status, "loaded");
      assert.equal(
        projectedLong.content,
        rawCopy,
        "short re-read must retain longest confirmed prefix",
      );
      const script = outputOf(
        await call(env, "read_skill", { skillId: first.skillId, path: "scripts/info.txt" }),
      );
      assert.equal(script.text, "SCRIPT_TEXT_ONLY_NO_EXECUTION");
      const escaped = await call(env, "read_skill", {
        skillId: first.skillId,
        path: "references/escape.txt",
      });
      assert.equal(escaped.isError, true);
      assert.ok(!h.fs.events.some((event) => event.op === "open" && event.path === outside));
      h.fs.resource(root, resourceArgs.path, text + "VERSION_CHANGED");
      const stale = await call(env, "read_skill", {
        ...resourceArgs,
        offset: resource.nextOffset,
        resourceVersion: resource.resourceVersion,
      });
      assert.equal(stale.isError, true);
      assert.equal(outputOf(stale).code, "resource-version-changed");
      h.fs.resource(root, resourceArgs.path, text);
      const activeOther = outputOf(await call(env, "load_skill", { name: "other" }));
      env.state.observeRequest([
        toolMessage(loaded),
        toolMessage({ output: JSON.stringify(activeOther) }, "other"),
      ]);
      await env.state.prepare("$other");
      assert.ok(
        env.state.active(first.skillId) && env.state.active(activeOther.skillId),
        "active/wanted union fits two slots",
      );
      env.holder.config = { ...env.holder.config, disabled: [name] };
      const rawBefore = rawLong.content;
      const disabled = env.state.projectHistory([rawLong])[0];
      assert.equal(JSON.parse(disabled.content).status, "disabled");
      assert.equal(JSON.parse(disabled.content).text, "");
      assert.equal(rawLong.content, rawBefore);
      assert.deepEqual([...env.state.observeRequest([rawLong])], []);
      await env.state.prepare("无自动匹配");
      assert.equal((await call(env, "load_skill", { name })).isError, true);
      const restored = await make();
      const foreign = restored.state.projectHistory([rawLong])[0];
      assert.equal(JSON.parse(foreign.content).text, "");
      assert.equal(rawLong.content, rawBefore);
      const fresh = outputOf(await call(restored, "load_skill", { name }));
      restored.holder.scene = {};
      const beforeScene = h.fs.events.length;
      assert.equal(
        (await call(restored, "read_skill", { skillId: fresh.skillId, path: "SKILL.md" })).isError,
        true,
      );
      assert.equal(h.fs.events.length, beforeScene);
      h.state.postHook = undefined;
      for (const [relative, bytes] of [
        ["assets/invalid.bin", Buffer.from([0xff, 0xfe])],
        ["assets/nul.txt", Buffer.from("TEXT\0BINARY")],
      ]) {
        h.fs.resource(root, relative, bytes);
        const invalid = await make();
        const id = outputOf(await call(invalid, "load_skill", { name })).skillId;
        await assert.rejects(call(invalid, "read_skill", { skillId: id, path: relative }));
        assert.equal(invalid.owner.hasActiveWork, false);
        assert.equal(captures.at(-1).isError, true);
        assert.equal(outputOf(captures.at(-1)).code, "partial-read-unconfirmed");
      }
      const replaced = await make();
      const replacedId = outputOf(await call(replaced, "load_skill", { name })).skillId;
      let exchanged = false;
      h.fs.onIO((event) => {
        if (event.path === reference && event.op === "file.read" && !exchanged) {
          exchanged = true;
          h.fs.resource(root, resourceArgs.path, "REPLACED_RESOURCE");
        }
      });
      await assert.rejects(
        call(replaced, "read_skill", { skillId: replacedId, path: resourceArgs.path }),
      );
      assert.ok(exchanged);
      assert.equal(captures.at(-1).isError, true);
      assert.equal(replaced.owner.hasActiveWork, false);
      h.fs.onIO(undefined);
      h.fs.resource(root, resourceArgs.path, text);

      // Actual read + original close + storage observer all remain in the exception graph.
      const failed = await make("worker");
      const acquired = outputOf(await call(failed, "load_skill", { name }));
      const readError = h.error("READ_FAULT"),
        closeError = h.error("CLOSE_FAULT"),
        storeCause = h.error("STORE_FAULT");
      const storage = new h.BusStorageError(storeCause);
      let reads = 0,
        closeAttempts = 0,
        originalHandle;
      h.fs.onIO((event) => {
        if (event.path !== reference) return;
        if (event.op === "file.read" && ++reads === 2) throw readError;
        if (event.op === "file.close") {
          closeAttempts++;
          originalHandle = event.id;
          if (closeAttempts === 1) throw closeError;
        }
      });
      let failure;
      try {
        await call(
          failed,
          "read_skill",
          { skillId: acquired.skillId, path: resourceArgs.path },
          { storage },
        );
      } catch (error) {
        failure = error;
      }
      assert.ok(
        failure &&
          graphHas(failure, readError) &&
          graphHas(failure, closeError) &&
          graphHas(failure, storeCause),
      );
      assert.equal(failed.owner.hasActiveWork, true);
      const partial = captures.at(-1);
      assert.equal(partial.isError, true);
      assert.match(partial.output, /RESOURCE_TEXT/);
      assert.match(partial.output, /partial-read-unconfirmed/);
      assert.match(partial.output, /references\/deep\/guide.md/);
      const blockedAt = h.fs.events.length;
      await assert.rejects(call(failed, "load_skill", { name }));
      assert.equal(h.fs.events.length, blockedAt);
      h.fs.onIO(undefined);
      const drained = await failed.owner.drain();
      assert.equal(drained.length, 0);
      assert.equal(failed.owner.hasActiveWork, false);
      const closes = h.fs.events.filter(
        (event) =>
          event.op === "file.close" && event.path === reference && event.id === originalHandle,
      );
      assert.equal(
        closes.length,
        2,
        "drain confirms the same original close and never reopens resource",
      );
      // A result was acquired before a later hook failed: capture survives intact and is not replayed.
      const post = await make("worker"),
        postFailure = h.error("POST_HOOK_FAULT");
      h.state.postHook = () => {
        throw postFailure;
      };
      const beforeCapture = captures.length;
      await assert.rejects(call(post, "load_skill", { name }), (error) => error === postFailure);
      assert.equal(captures.length, beforeCapture + 1);
      assert.equal(outputOf(captures.at(-1)).status, "loaded");
      h.state.postHook = undefined;
      for (const mode of ["stop", "lost"]) {
        const guarded = await make(),
          cause = h.error(mode.toUpperCase() + "_ORIGINAL");
        const id = outputOf(await call(guarded, "load_skill", { name })).skillId;
        h.fs.onIO((event) => {
          if (event.op === "open" && event.path === reference) {
            if (mode === "stop") guarded.controller.abort(cause);
            else guarded.cell.revoked = cause;
          }
        });
        await assert.rejects(
          call(guarded, "read_skill", { skillId: id, path: resourceArgs.path }),
          (error) => graphHas(error, cause),
        );
        h.fs.onIO(undefined);
        const count = h.fs.events.length;
        await assert.rejects(call(guarded, "load_skill", { name }));
        assert.equal(h.fs.events.length, count, "no new IO after stop or lost execution");
      }
      const winnerChanged = await make();
      let projectEnumerations = 0;
      h.fs.onIO((event) => {
        if (event.op === "opendir" && event.path === projectRoot && ++projectEnumerations === 2)
          h.fs.addSkill("project", name, document(name, "NEW_PROJECT_WINNER"));
      });
      await assert.rejects(call(winnerChanged, "load_skill", { name }));
      assert.equal(projectEnumerations, 2);
      assert.equal(outputOf(captures.at(-1)).status, "unconfirmed");
      assert.equal(outputOf(captures.at(-1)).scope, "user");
      h.fs.onIO(undefined);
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
            "S4 B assertion and owner settlement failed",
            { cause: primary },
          );
        throw closing;
      }
    }
  },
);
