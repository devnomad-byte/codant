// DDD22 S2 NEW only. No S1 rerun, native business FS, deletion, model or network.
import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import {
  createSkillsCatalogFixture,
  workspaceRoot,
  userRoot,
  projectRoot,
  customRoot,
  outsideRoot,
} from "./fixtures/skills-catalog-loader.mjs";

const md = (name, description = "catalog", body = "正文 😀\n") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
const code = (expected) => (error) => error?.code === expected;
const names = (rows) => Array.from(rows, (row) => `${row.name}:${row.scope}`);
const events = (h, start, op, target) =>
  h.state.events
    .slice(start)
    .filter((event) => event.op === op && (target === undefined || event.path === target));
const options = (readContext, extra = {}) => ({
  enabled: true,
  readContext,
  ...extra,
});

test(
  "DDD22 S2: bounded discovery, truthful coverage and progressive metadata",
  { timeout: 20000 },
  async () => {
    const h = await createSkillsCatalogFixture();
    try {
      const context = h.readContext();
      h.addSkill("user", "shared", md("shared", "user"));
      const sharedPath = h.addSkill("project", "shared", md("shared", "oldx"));
      h.addSkill("user", "user-only", md("user-only"));
      h.addSkill("user", "blocked", md("blocked", "lower"));
      h.addSkill("project", "blocked", "---\nname: blocked\n---\ninvalid\n");
      h.addSkill("project", "z-last", md("z-last"));
      const linkTarget = path.join(projectRoot, "physical-link");
      h.addDirectory(linkTarget);
      h.addFile(path.join(linkTarget, "SKILL.md"), md("linked-ok"));
      h.directories.get(projectRoot).entries.push({ name: "linked-ok", kind: "link" });
      h.alias(path.join(projectRoot, "linked-ok"), linkTarget);
      const rawCrlf =
        "\uFEFF---\r\nname: crlf-ok\r\ndescription: legal\r\n" +
        "# x\r\n".repeat(3500) +
        "---\r\n" +
        "body\r\n".repeat(2000);
      const crlfPath = h.addSkill("project", "crlf-ok", rawCrlf);
      h.addSkill("project", "double-bom", "\uFEFF\uFEFF" + md("double-bom"));
      const start = "---\nname: split-marker\ndescription: valid\n";
      const splitMarker =
        start + "#" + "x".repeat(8189 - start.length - 2) + "\n---oops\n---\nbody\n";
      assert.equal(Buffer.from(splitMarker).subarray(8189, 8192).toString(), "---");
      const splitPath = h.addSkill("project", "split-marker", splitMarker);

      const result = await h.discovery.discoverSkills(workspaceRoot, options(context));
      assert.equal(result.complete, false);
      assert.ok(
        result.diagnostics.some((item) => item.name === "blocked" && item.phase === "metadata"),
      );
      assert.ok(
        result.diagnostics.some(
          (item) => item.name === "blocked" && item.code === "override-unconfirmed",
        ),
      );
      assert.ok(!result.skills.some((item) => item.name === "blocked"));
      assert.ok(result.all.some((item) => item.name === "blocked" && item.scope === "user"));
      assert.equal(result.skills.find((item) => item.name === "shared").description, "oldx");
      assert.ok(result.skills.some((item) => item.name === "user-only"));
      assert.equal(
        result.skills.find((item) => item.name === "linked-ok").source.skillRoot,
        linkTarget,
      );
      assert.deepEqual(
        names(result.all),
        [...names(result.all)].sort((a, b) => {
          const [an, as] = a.split(":"),
            [bn, bs] = b.split(":");
          return an < bn
            ? -1
            : an > bn
              ? 1
              : { project: 0, user: 1, builtin: 2 }[as] - { project: 0, user: 1, builtin: 2 }[bs];
        }),
      );
      assert.ok(!result.all.some((item) => item.name === "split-marker"));
      assert.ok(
        events(h, 0, "file.read", splitPath).reduce((n, event) => n + event.bytes, 0) > 8192,
      );
      const crlf = result.skills.find((item) => item.name === "crlf-ok");
      assert.ok(crlf, "raw CRLF header >16KiB is legal after S1 normalization");
      assert.ok(!result.all.some((item) => item.name === "double-bom"));
      assert.ok(
        result.diagnostics.some(
          (item) => item.name === "double-bom" && item.code === "missing-header",
        ),
        "the byte reader must preserve BOMs; the single S1 normalization accepts exactly one",
      );
      assert.ok(
        crlf.source.version.bytes < Buffer.byteLength(rawCrlf),
        "discovery does not preload body",
      );
      assert.equal(
        crlf.source.version.digest,
        h.hash(Buffer.from(rawCrlf).subarray(0, crlf.source.version.bytes)),
      );
      assert.equal(await h.inject.loadSkillBody(crlf, context), "body\n".repeat(2000));
      assert.ok(events(h, 0, "file.read", crlfPath).every((item) => item.requested <= 8192));

      const previous = result.skills.find((item) => item.name === "shared");
      h.addFile(sharedPath, md("shared", "newx"), { sameIdentity: true });
      await assert.rejects(h.inject.loadSkillBody(previous, context), code("changed"));
      const refreshed = await h.discovery.discoverSkills(
        workspaceRoot,
        options(context, { disabled: ["shared"] }),
      );
      assert.ok(!refreshed.skills.some((item) => item.name === "shared"));
      assert.equal(refreshed.all.find((item) => item.name === "shared").description, "newx");

      h.missing(projectRoot);
      const missing = await h.discovery.discoverSkills(workspaceRoot, options(context));
      assert.equal(missing.complete, true);
      assert.equal(missing.skills.find((item) => item.name === "shared").scope, "user");
      h.missing(projectRoot, false);

      // Existing links are not absent namespaces, even if resolution reports ENOENT.
      h.alias(projectRoot, path.join(workspaceRoot, "missing-target"));
      const dangling = await h.discovery.discoverSkills(workspaceRoot, options(context));
      assert.equal(dangling.complete, false);
      assert.equal(dangling.skills.length, 0);
      assert.ok(
        dangling.diagnostics.some(
          (item) =>
            item.scope === "project" &&
            item.phase === "enumerate" &&
            ["boundary", "changed"].includes(item.code),
        ),
      );
      h.alias(projectRoot, undefined);
      const parent = path.join(workspaceRoot, ".codant");
      h.alias(parent, path.join(workspaceRoot, "missing-parent"));
      const danglingParent = await h.discovery.discoverSkills(workspaceRoot, options(context));
      assert.equal(danglingParent.complete, false);
      assert.equal(danglingParent.skills.length, 0);
      h.alias(parent, outsideRoot);
      const externalMissing = await h.discovery.discoverSkills(workspaceRoot, options(context));
      assert.equal(externalMissing.complete, false);
      assert.equal(externalMissing.skills.length, 0);
      assert.ok(
        externalMissing.diagnostics.some(
          (item) =>
            item.scope === "project" &&
            item.phase === "enumerate" &&
            ["boundary", "changed"].includes(item.code),
        ),
      );
      h.alias(parent, undefined);
      h.fail("realpath", projectRoot, "EACCES");
      const inaccessible = await h.discovery.discoverSkills(workspaceRoot, options(context));
      assert.equal(inaccessible.complete, false);
      assert.ok(
        inaccessible.diagnostics.some(
          (item) => item.code === "permission" && item.scope === "project",
        ),
      );
      assert.equal(
        inaccessible.skills.length,
        0,
        "unknown higher namespace prevents lower fallback",
      );
      assert.ok(inaccessible.all.some((item) => item.scope === "user"));
      h.fail("realpath", projectRoot, undefined);

      h.fail("dir.read", projectRoot, "EIO");
      const failedRead = await h.discovery.discoverSkills(workspaceRoot, options(context));
      assert.ok(
        failedRead.diagnostics.some((item) => item.code === "io" && item.phase === "enumerate"),
      );
      assert.equal(failedRead.skills.length, 0);
      h.fail("dir.read", projectRoot, undefined);
      h.addDirectory(projectRoot, [
        ...Array.from({ length: 256 }, (_, index) => ({
          name: `.hidden-${index}`,
          kind: "file",
        })),
        { name: "shared", kind: "directory" },
      ]);
      const beforeLimit = h.state.events.length;
      const limited = await h.discovery.discoverSkills(workspaceRoot, options(context));
      assert.equal(limited.complete, false);
      assert.equal(limited.namespaces.find((item) => item.scope === "project").enumerated, false);
      assert.equal(events(h, beforeLimit, "dir.read", projectRoot).length, 257);
      assert.equal(events(h, beforeLimit, "open", sharedPath).length, 0);
      assert.equal(limited.skills.length, 0);
      assert.equal(h.state.maxHandles, 1);

      const beforeNoOwner = h.state.operations;
      await assert.rejects(
        h.discovery.discoverSkills(workspaceRoot, { enabled: true }),
        code("read-owner-required"),
      );
      assert.equal(h.state.operations, beforeNoOwner);
      const disabled = await h.discovery.discoverSkills(workspaceRoot, {
        enabled: false,
      });
      assert.equal(disabled.skills.length, 0);
      assert.equal(h.state.operations, beforeNoOwner);
    } finally {
      await h.close();
    }

    // Sixteen finite unclosed documents consume exactly 4MiB. The final alias reuses
    // one of those source buffers and requires no additional fixture bytes.
    const bounded = await createSkillsCatalogFixture();
    try {
      const context = bounded.readContext();
      const raw = "---\n#" + "x".repeat(256 * 1024 - 5);
      assert.equal(Buffer.byteLength(raw), 256 * 1024);
      for (let index = 0; index < 16; index++) {
        const name = `a-${String(index).padStart(2, "0")}`;
        bounded.addSkill("project", name, raw);
      }
      bounded.directories.get(projectRoot).entries.push({ name: "z-last", kind: "link" });
      bounded.alias(path.join(projectRoot, "z-last"), path.join(projectRoot, "a-00"));
      const result = await bounded.discovery.discoverSkills(workspaceRoot, options(context));
      assert.equal(bounded.state.bytes, 4 * 1024 * 1024);
      assert.equal(result.complete, false);
      assert.ok(
        result.diagnostics.some(
          (item) => item.name === "z-last" && item.code === "discovery-budget",
        ),
      );
      assert.equal(bounded.handles.size, 0);
    } finally {
      await bounded.close();
    }
  },
);

test(
  "DDD22 S2: verified body identity, cancellation and original close ownership",
  { timeout: 20000 },
  async () => {
    const h = await createSkillsCatalogFixture();
    try {
      const context = h.readContext();
      const raw = md("read-ok", "中文😀", "正文😀终行\n");
      const target = h.addSkill("project", "read-ok", raw, { shortRead: 3 });
      let discovered = await h.discovery.discoverSkills(workspaceRoot, options(context));
      let skill = discovered.skills.find((item) => item.name === "read-ok");
      assert.equal(await h.inject.loadSkillBody(skill, context), "正文😀终行\n");
      const injections = await h.inject.buildSkillInjections(
        [{ skill, kind: "explicit" }],
        context,
      );
      assert.equal(injections.length, 1);
      assert.ok(injections[0].content.includes("正文😀终行"));
      const original = Buffer.from(h.files.get(target).bytes);
      assert.deepEqual(h.files.get(target).bytes, original);
      const beforeUnverified = h.state.operations;
      await assert.rejects(
        h.inject.loadSkillBody({ ...skill, source: undefined }, context),
        code("unverified-source"),
      );
      await assert.rejects(h.inject.loadSkillBody(skill), code("unverified-source"));
      assert.equal(h.state.operations, beforeUnverified);

      const oversized = h.addSkill("project", "oversized", Buffer.alloc(256 * 1024 + 1, 120));
      const beforeOversize = h.state.events.length;
      discovered = await h.discovery.discoverSkills(workspaceRoot, options(context));
      assert.ok(
        discovered.diagnostics.some(
          (item) => item.name === "oversized" && item.code === "input-limit",
        ),
      );
      assert.equal(events(h, beforeOversize, "open", oversized).length, 0);

      // The metadata digest proves only its observed prefix. A later full read
      // records its own complete digest, without claiming unseen bytes were frozen.
      const longRaw = md("body-later", "bounded", "a".repeat(20000));
      const longPath = h.addSkill("project", "body-later", longRaw);
      const longDiscovery = await h.discovery.discoverSkills(workspaceRoot, options(context));
      const longSkill = longDiscovery.skills.find((item) => item.name === "body-later");
      assert.ok(longSkill.source.version.bytes < Buffer.byteLength(longRaw));
      const revisedRaw = longRaw.slice(0, -1) + "b";
      h.addFile(longPath, revisedRaw, { sameIdentity: true });
      const full = await h.read.readSkillDocument(
        longPath,
        workspaceRoot,
        context,
        { remainingBytes: 256 * 1024 },
        false,
        longSkill.source,
      );
      assert.equal(full.text, revisedRaw);
      assert.equal(full.source.version.bytes, Buffer.byteLength(revisedRaw));
      assert.equal(full.source.version.digest, h.hash(revisedRaw));
      await assert.rejects(
        h.read.readSkillDocument(
          longPath,
          workspaceRoot,
          context,
          { remainingBytes: 8192 },
          false,
          longSkill.source,
        ),
        code("discovery-budget"),
      );

      // Path replacement between the checked path stat and open cannot reuse identity.
      let replaced = false;
      h.onIO((event) => {
        if (!replaced && event.op === "open" && event.path === target) {
          replaced = true;
          h.addFile(target, raw);
        }
      });
      await assert.rejects(h.inject.loadSkillBody(skill, context), code("changed"));
      h.onIO(undefined);
      assert.equal(h.handles.size, 0);
      discovered = await h.discovery.discoverSkills(workspaceRoot, options(context));
      skill = discovered.skills.find((item) => item.name === "read-ok");

      let changedDuringRead = false;
      h.onIO((event) => {
        if (!changedDuringRead && event.op === "file.read" && event.path === target) {
          changedDuringRead = true;
          h.files.get(target).mtimeNs += 1n;
        }
      });
      await assert.rejects(h.inject.loadSkillBody(skill, context), code("changed"));
      h.onIO(undefined);
      assert.equal(h.handles.size, 0);
      discovered = await h.discovery.discoverSkills(workspaceRoot, options(context));
      skill = discovered.skills.find((item) => item.name === "read-ok");

      h.fail("file.read", target, "EIO");
      h.fail("file.close", target, "EIO");
      const startFailed = h.state.events.length;
      let failure;
      try {
        await h.inject.loadSkillBody(skill, context);
      } catch (error) {
        failure = error;
      }
      assert.ok(failure instanceof h.toolRead.ToolReadFailure);
      assert.equal(typeof failure.confirmClose, "function");
      assert.equal(context.owner.hasActiveWork, true);
      const originalHandle = events(h, startFailed, "file.close", target)[0].id;
      const noMoreIO = h.state.operations;
      await assert.rejects(
        h.discovery.discoverSkills(workspaceRoot, options(context)),
        (error) => error instanceof h.toolRead.ToolReadFailure,
      );
      assert.equal(h.state.operations, noMoreIO);
      assert.equal((await context.owner.drain()).length, 1);
      assert.equal(context.owner.hasActiveWork, true);
      h.fail("file.close", target, undefined);
      assert.equal((await context.owner.drain()).length, 0);
      assert.equal(context.owner.hasActiveWork, false);
      assert.ok(
        events(h, startFailed, "file.close", target).every((event) => event.id === originalHandle),
      );
      h.fail("file.read", target, undefined);
      assert.equal(await h.inject.loadSkillBody(skill, context), "正文😀终行\n");

      h.fail("dir.close", projectRoot, "EIO");
      const beforeDir = h.state.events.length;
      await assert.rejects(
        h.discovery.discoverSkills(workspaceRoot, options(context)),
        (error) => error instanceof h.toolRead.ToolReadFailure,
      );
      assert.equal(events(h, beforeDir, "open").length, 0);
      assert.equal(context.owner.hasActiveWork, true);
      const dirId = events(h, beforeDir, "dir.close", projectRoot)[0].id;
      h.fail("dir.close", projectRoot, undefined);
      assert.equal((await context.owner.drain()).length, 0);
      assert.ok(
        events(h, beforeDir, "dir.close", projectRoot).every((event) => event.id === dirId),
      );

      let cancelled = false;
      const cause = h.fsError("CURRENT_REVOKED");
      const current = h.readContext(() => {
        if (cancelled) throw cause;
      });
      const entered = h.gate(),
        release = h.gate();
      let paused = false;
      h.onIO(async (event) => {
        if (!paused && event.op === "file.read" && event.path === target) {
          paused = true;
          entered.release();
          await release.promise;
        }
      });
      const beforeCancel = h.state.events.length;
      const pending = h.own(h.inject.loadSkillBody(skill, current));
      const rejected = assert.rejects(pending, (error) => error === cause);
      await entered.promise;
      cancelled = true;
      release.release();
      await rejected;
      h.onIO(undefined);
      assert.equal(events(h, beforeCancel, "file.read", target).length, 1);
      assert.equal(events(h, beforeCancel, "file.close", target).length, 1);
      assert.equal(h.handles.size, 0);

      // Boundary changes are rejected before opening an escaped target.
      const outside = h.addFile(path.join(outsideRoot, "outside.md"), raw);
      h.alias(target, outside);
      const beforeEscape = h.state.events.length;
      await assert.rejects(h.inject.loadSkillBody(skill, context), code("boundary"));
      assert.equal(events(h, beforeEscape, "open").length, 0);
      assert.deepEqual(h.files.get(target).bytes, original);
    } finally {
      await h.close();
    }
  },
);

test(
  "DDD22 S2: actual API listing data root, accepted work and shared close owner",
  { timeout: 20000 },
  async () => {
    const h = await createSkillsCatalogFixture();
    const apis = [];
    try {
      h.addSkill("user", "wrong-root", md("wrong-root"));
      const target = h.addSkill("custom", "custom-skill", md("custom-skill"));
      const context = h.readContext();
      const signal = new AbortController();
      const config = {
        enabled: true,
        implicit: false,
        maxActive: 4,
        disabled: [],
      };
      const api = new h.scoutSkills.ScoutSkills(config, {
        readResources: context.owner,
        signal: signal.signal,
        dataDirectory: customRoot,
      });
      apis.push(api);
      const result = await api.listSkills(workspaceRoot);
      assert.ok(result.some((item) => item.name === "custom-skill"));
      assert.ok(!result.some((item) => item.name === "wrong-root"));
      assert.equal(events(h, 0, "opendir", userRoot).length, 0);
      assert.ok(events(h, 0, "opendir", path.join(customRoot, "skills")).length > 0);
      assert.equal(api.hasActiveWork, false);

      const entered = h.gate(),
        release = h.gate();
      let reached = 0;
      h.onIO(async (event) => {
        if (event.op === "opendir" && event.path === projectRoot) {
          if (++reached === 4) entered.release();
          await release.promise;
        }
      });
      const pending = Array.from({ length: 4 }, () => h.own(api.listSkills(workspaceRoot)));
      const settled = Promise.allSettled(pending);
      await entered.promise;
      assert.equal(api.hasActiveWork, true);
      const beforeLimit = h.state.operations;
      await assert.rejects(api.listSkills(workspaceRoot), /4/);
      assert.equal(h.state.operations, beforeLimit);
      let drainSettled = false;
      const drain = h.own(api.drain());
      void drain.then(
        () => {
          drainSettled = true;
        },
        () => {
          drainSettled = true;
        },
      );
      const drainRejected = assert.rejects(drain, (error) => error.errors?.length === 4);
      assert.equal(drainSettled, false, "drain waits for accepted IO to physically return");
      api.stop();
      await assert.rejects(api.listSkills(workspaceRoot), /停止|收束/);
      const cause = h.fsError("RUNTIME_STOPPED");
      signal.abort(cause);
      await assert.rejects(api.listSkills(workspaceRoot), (error) => error === cause);
      const beforeRelease = h.state.events.length;
      release.release();
      const outcomes = await settled;
      await drainRejected;
      h.onIO(undefined);
      assert.ok(outcomes.every((item) => item.status === "rejected" && item.reason === cause));
      assert.equal(api.hasActiveWork, false);
      assert.equal(context.owner.hasActiveWork, false);
      assert.equal(events(h, beforeRelease, "dir.read").length, 0);
      assert.equal(events(h, beforeRelease, "dir.close", projectRoot).length, 4);
      assert.equal(h.handles.size, 0);
      assert.equal(h.state.maxHandles, 4);

      // A rejected list is settled business, but its failed original close remains
      // in the runtime's existing owner until that exact handle is confirmed.
      const second = new h.scoutSkills.ScoutSkills(config, {
        readResources: context.owner,
        signal: new AbortController().signal,
        dataDirectory: customRoot,
      });
      apis.push(second);
      h.fail("file.close", target, "EIO");
      const beforeClose = h.state.events.length;
      await assert.rejects(
        second.listSkills(workspaceRoot),
        (error) => error instanceof h.toolRead.ToolReadFailure,
      );
      assert.equal(context.owner.hasActiveWork, true);
      assert.equal(second.hasActiveWork || context.owner.hasActiveWork, true);
      const originalId = events(h, beforeClose, "file.close", target)[0].id;
      const noIO = h.state.operations;
      await assert.rejects(
        second.listSkills(workspaceRoot),
        (error) => error instanceof h.toolRead.ToolReadFailure,
      );
      assert.equal(h.state.operations, noIO);
      await second.drain();
      assert.equal(context.owner.hasActiveWork, true, "list drain cannot claim owner drain");
      assert.equal((await context.owner.drain()).length, 1);
      h.fail("file.close", target, undefined);
      assert.equal((await context.owner.drain()).length, 0);
      assert.ok(
        events(h, beforeClose, "file.close", target).every((item) => item.id === originalId),
      );
      assert.equal(context.owner.hasActiveWork, false);
      assert.ok(
        (await second.listSkills(workspaceRoot)).some((item) => item.name === "custom-skill"),
      );
      second.stop();
      const stoppedAt = h.state.operations;
      await assert.rejects(second.listSkills(workspaceRoot), /停止|收束/);
      assert.equal(h.state.operations, stoppedAt);
    } finally {
      for (const api of apis) api.stop();
      await h.close();
      await Promise.allSettled(apis.map((api) => api.drain()));
    }
  },
);
