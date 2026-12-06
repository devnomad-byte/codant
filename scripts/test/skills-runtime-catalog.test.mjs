// S3 NEW: real owned discovery -> complete projection -> versioned provider state.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createSkillsRuntimeFixture,
  workspaceRoot,
  dataRoot,
  projectRoot,
} from "./fixtures/skills-runtime-loader.mjs";

const name = "catalog-proof";
const document = (description = "Catalog proof", extras = "") =>
  `---\nname: ${name}\ndescription: ${description}\n${extras}---\nBODY_NEVER_IN_CATALOG\n`;
const winner = (page) =>
  page.data.find((item) => item.kind === "skill" && item.name === name && item.scope === "project");
const selected = (page, enabled, row = winner(page)) => ({
  workspaceRoot,
  name,
  recordId: row.recordId,
  enabled,
  version: page.version,
});
const reached = (gate, promise) =>
  Promise.race([
    gate.promise,
    promise.then(
      () => assert.fail("original operation missed gate"),
      (error) => {
        throw error;
      },
    ),
  ]);

test(
  "DDD22 S3: catalog, winner identity and state remain owned, bounded and current",
  { timeout: 20_000 },
  async () => {
    const h = await createSkillsRuntimeFixture();
    let primary;
    try {
      const file = h.fs.addSkill(
        "project",
        name,
        document(
          "Project metadata",
          "license: Apache-2.0\ncompatibility: local\nmetadata:\n  author: example\nallowed-tools: read_file\n",
        ),
      );
      h.fs.addSkill("user", name, document("Covered user metadata"));
      const config = { enabled: true, implicit: false, maxActive: 4, disabled: [name] };
      const make = (settings = config, signal = new AbortController().signal) =>
        h.service(
          new h.provider.ScoutSkills(settings, {
            readResources: h.owner(),
            signal,
            dataDirectory: dataRoot,
          }),
        );
      const provider = make(),
        frozen = provider.executionConfig;
      config.disabled.length = 0;
      assert.ok(Object.isFrozen(frozen) && Object.isFrozen(frozen.disabled));
      assert.deepEqual([...frozen.disabled], [name]);
      const all = await provider.catalogSkills({ workspaceRoot, limit: 50 });
      assert.equal(all.complete, true);
      assert.equal(all.globalEnabled, true);
      assert.equal(all.configVersion, "0");
      const project = winner(all),
        covered = all.data.find(
          (item) => item.kind === "skill" && item.name === name && item.scope === "user",
        );
      assert.equal(project.status, "disabled");
      assert.equal(project.configuredDisabled, true);
      assert.equal(covered.status, "overridden");
      assert.notEqual(project.recordId, covered.recordId);
      assert.equal(project.license, "Apache-2.0");
      assert.equal(project.metadata.author, "example");
      assert.equal(project.allowedTools, "read_file");
      assert.equal(project.compatibility, "local");
      assert.equal(typeof project.sourceVersion.ino, "string");
      assert.match(project.sourceVersion.digest, /^[a-f0-9]{64}$/);
      assert.equal(project.sourcePath, file);
      assert.ok(!JSON.stringify(all).includes("BODY_NEVER_IN_CATALOG"));
      await assert.rejects(provider.setSkill(selected(all, true, covered)), /有效来源/);
      await assert.rejects(
        provider.setSkill({ ...selected(all, true), name: "unknown-name" }),
        /有效来源/,
      );
      assert.equal(provider.executionConfig, frozen);
      const first = await provider.catalogSkills({ workspaceRoot, limit: 1 });
      assert.equal(first.data.length, 1);
      assert.ok(first.nextCursor);
      const second = await provider.catalogSkills({
        workspaceRoot,
        limit: 1,
        cursor: first.nextCursor,
      });
      assert.equal(second.version, first.version);
      assert.notDeepEqual(second.data, first.data);
      await assert.rejects(provider.catalogSkills({ workspaceRoot, cursor: "bad" }), /游标/);
      assert.equal((await provider.setSkill(selected(all, true))).configVersion, "1");
      assert.notEqual(provider.executionConfig, frozen);
      assert.equal(provider.executionConfig.disabled.includes(name), false);
      await assert.rejects(
        provider.catalogSkills({ workspaceRoot, cursor: first.nextCursor }),
        /变化/,
      );
      await assert.rejects(provider.setSkill(selected(all, false)), /变化/);
      const enabled = await provider.catalogSkills({ workspaceRoot, limit: 50 });
      assert.equal(winner(enabled).status, "active");
      assert.equal(winner(enabled).runtimeOverride, true);
      assert.equal(winner(enabled).configuredDisabled, true);
      assert.equal(
        (await provider.setSkill(selected(enabled, true))).configVersion,
        "1",
        "same override is stable",
      );
      h.fs.addSkill("project", name, document("Edited version"));
      await assert.rejects(provider.setSkill(selected(enabled, false)), /变化/);
      const edited = await provider.catalogSkills({ workspaceRoot, limit: 50 });
      assert.notEqual(winner(edited).recordId, project.recordId);
      assert.equal(edited.configVersion, "1");
      const off = make({ enabled: false, implicit: false, maxActive: 4, disabled: [] });
      const disabled = await off.catalogSkills({ workspaceRoot, limit: 50 });
      assert.equal(disabled.globalEnabled, false);
      assert.equal(winner(disabled).status, "disabled");
      await assert.rejects(off.setSkill(selected(disabled, true)), /总开关/);

      h.fs.fail("opendir", projectRoot, "EACCES");
      const incomplete = await provider.catalogSkills({ workspaceRoot, limit: 50 });
      assert.equal(incomplete.complete, false);
      assert.ok(
        incomplete.data.some((item) => item.kind === "diagnostic" && item.code === "permission"),
      );
      const unresolved = incomplete.data.find(
        (item) => item.kind === "skill" && item.name === name && item.scope === "user",
      );
      assert.equal(unresolved.status, "unconfirmed");
      await assert.rejects(provider.setSkill(selected(incomplete, true, unresolved)), /有效来源/);
      await assert.rejects(provider.listSkillsView(workspaceRoot), /不完整/);
      h.fs.fail("opendir", projectRoot, undefined);

      const stable = provider.executionConfig,
        beforeStop = await provider.catalogSkills({ workspaceRoot, limit: 50 });
      const entered = h.gate(),
        release = h.gate();
      let paused = false;
      h.fs.onIO(async (event) => {
        if (!paused && event.op === "file.close" && event.path === file) {
          paused = true;
          entered.release();
          await release.promise;
        }
      });
      const stoppedWrite = h.own(provider.setSkill(selected(beforeStop, false)));
      await reached(entered, stoppedWrite);
      provider.stop();
      release.release();
      await assert.rejects(stoppedWrite, /停止|关闭|收束/);
      h.fs.onIO(undefined);
      assert.equal(
        provider.executionConfig,
        stable,
        "stop after actual read must prevent the override",
      );
      const aborted = new AbortController(),
        cancelled = make({ enabled: true, disabled: [] }, aborted.signal);
      const reason = h.error("owned cancellation");
      aborted.abort(reason);
      const io = h.fs.events.length;
      await assert.rejects(cancelled.catalogSkills({ workspaceRoot }), (error) => error === reason);
      assert.equal(h.fs.events.length, io);

      // Enough complete, legal records to require the existing byte budget, not only limit slicing.
      for (let index = 0; index < 20; index++) {
        const id = `wide-${index}`;
        h.fs.addSkill(
          "project",
          id,
          `---\nname: ${id}\ndescription: ${"界".repeat(1000)}\n---\nBODY\n`,
        );
      }
      const wide = make({ enabled: true, implicit: false, maxActive: 4, disabled: [] });
      const page = await wide.catalogSkills({ workspaceRoot, limit: 50 });
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 48 * 1024);
      assert.ok(page.nextCursor);
      const tail = await wide.catalogSkills({ workspaceRoot, limit: 50, cursor: page.nextCursor });
      assert.equal(tail.version, page.version);
      assert.ok(tail.data.length > 0);
      await assert.rejects(wide.listSkillsView(workspaceRoot), /预算/);
      assert.equal(
        h.fs.files.get(file).bytes.toString(),
        document("Edited version"),
        "state changes do not rewrite SKILL.md",
      );
      assert.ok([...h.state.loaded].some((value) => value.endsWith("/api/src/skill-catalog.ts")));
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      try {
        await h.close();
      } catch (cleanup) {
        if (primary)
          throw new AggregateError([primary, cleanup], "assertion and owner settlement failed", {
            cause: primary,
          });
        throw cleanup;
      }
    }
  },
);
