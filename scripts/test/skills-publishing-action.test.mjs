// S5 B NEW: actual publish transaction, Actions/Lease, pending discovery and portable restart evidence.
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { createPublishingFixture } from "./fixtures/skills-publishing-loader.mjs";
import {
  entries,
  place,
  valueOf,
  manager,
  readContext,
  settled,
  hasCause,
  workspaceRoot,
  dataRoot,
  projectRoot,
  userRoot,
} from "./fixtures/skills-publishing-helpers.mjs";

test(
  "DDD22 S5 B: original publish actions preserve full old material and refuse ambiguous completion",
  { timeout: 30000 },
  async () => {
    const h = await createPublishingFixture({ platform: "win32" });
    await settled(h, async () => {
      const discovery = await h.load("skills/discovery"),
        modes = await h.load("skills/bundle-modes");
      const context = readContext(h),
        discover = () =>
          discovery.discoverSkills(workspaceRoot, {
            enabled: true,
            dataDirectory: dataRoot,
            readContext: context,
          });
      // Leaf publisher receives the actual immutable inspected bundle; opacity itself is exercised by A and C.
      const m = manager(h, "B-create"),
        originalEntries = [
          ...entries("portable", "OLD_BODY", true),
          {
            kind: "file",
            path: "user-extra.bin",
            content: Buffer.from([5, 0, 9]),
            executable: false,
          },
        ];
      const original = h.bundle.makeSkillBundle(originalEntries),
        id = randomUUID();
      const initial = valueOf(
        await h.publishing.executeSkillPublishAction(
          { ...m.deps, isHumanTurn: true },
          { packageId: id, scope: "project", operation: "create" },
          {
            id,
            name: "portable",
            bundle: original,
            origin: { kind: "github", repo: "demo/skills", ref: "main", commit: "1".repeat(40) },
          },
          undefined,
          m.taskId,
          1,
          "auto",
          m.context,
        ),
      );
      assert.equal(initial.status, "published-available");
      assert.equal(initial.bundleVersion, original.version);
      assert.ok(m.changed.revision() >= 4);
      const target = path.join(projectRoot, "portable"),
        pointerPath = path.join(projectRoot, ".publish-state", "portable.json");
      const pointer = JSON.parse(h.fs.bytes(pointerPath)),
        operation = path.join(workspaceRoot, ".codant", "skill-operations", pointer.actionId);
      const completePath = path.join(operation, "complete.json"),
        manifestPath = path.join(operation, "bundle-manifest.json");
      const oldComplete = h.fs.bytes(completePath),
        oldManifest = h.fs.bytes(manifestPath),
        oldPointer = h.fs.bytes(pointerPath);
      assert.equal(JSON.parse(oldComplete).manifestDigest, h.hash(oldManifest));
      assert.equal(
        h.fs.sync.lstatSync(path.join(target, "run.sh"), { bigint: true }).mode & 0o111n,
        0n,
      );
      const restart = manager(h, "B-restarted"),
        baseline = valueOf(
          await restart.inspect({ kind: "installed", scope: "project", name: "portable" }),
        );
      assert.equal(
        baseline.bundleVersion,
        original.version,
        "a fresh owner recovers portable modes without cached draft state",
      );
      assert.equal(baseline.packageId, undefined);
      const incoming = entries("portable", "NEW_BODY", false).filter((e) => e.path !== "empty");
      const incomingRoot = place(h, path.join(workspaceRoot, "update-portable"), incoming),
        draft = valueOf(await restart.inspect({ kind: "local", path: incomingRoot }));
      const published = valueOf(
        await restart.publish(draft.packageId, "project", baseline.bundleVersion),
      );
      assert.equal(published.status, "published-available");
      assert.deepEqual(h.fs.bytes(path.join(target, "user-extra.bin")), Buffer.from([5, 0, 9]));
      assert.ok(h.fs.exists(path.join(target, "empty")));
      assert.deepEqual(
        h.fs.bytes(path.join(published.locations.history, "run.sh")),
        original.entries.find((e) => e.path === "run.sh").content,
      );
      const archived = await h.bundleRead.readSkillPackage(
        workspaceRoot,
        published.locations.history,
        context,
        undefined,
        modes.skillBundleFileModes(original),
      );
      assert.equal(
        archived.bundle.version,
        original.version,
        "history uses old modes even when incoming differs",
      );
      const installed = await h.publication.readPublishedSkillPackage(
        workspaceRoot,
        projectRoot,
        "portable",
        context,
      );
      assert.equal(installed.bundle.version, published.bundleVersion);
      assert.equal(installed.bundle.entries.find((e) => e.path === "run.sh").executable, false);
      assert.deepEqual(h.fs.bytes(completePath), oldComplete);
      assert.deepEqual(h.fs.bytes(manifestPath), oldManifest);
      const currentPointer = JSON.parse(h.fs.bytes(pointerPath)),
        currentOperation = path.join(
          workspaceRoot,
          ".codant",
          "skill-operations",
          currentPointer.actionId,
        );
      assert.deepEqual(
        h.fs.bytes(path.join(currentOperation, "previous-pointer.json")),
        oldPointer,
      );
      assert.ok(
        h.fs.events.every((e) => e.kind !== "rename" || !e.path.endsWith(path.sep + "stage")),
        "target is created exclusively, never rename-overwritten",
      );
      // Full baseline CAS includes immutable mode evidence; no staging when that identity has changed.
      const cas = manager(h, "B-cas"),
        casBase = valueOf(
          await cas.inspect({ kind: "installed", scope: "project", name: "portable" }),
        );
      const casDraft = valueOf(await cas.inspect({ kind: "local", path: incomingRoot })),
        currentManifest = path.join(currentOperation, "bundle-manifest.json"),
        sameBytes = h.fs.bytes(currentManifest);
      h.fs.put(currentManifest, sameBytes);
      const writes = h.fs.events.filter((e) => e.kind === "open" && e.flags === "wx").length;
      assert.equal(
        valueOf(await cas.publish(casDraft.packageId, "project", casBase.bundleVersion)).status,
        "refused",
      );
      assert.equal(h.fs.events.filter((e) => e.kind === "open" && e.flags === "wx").length, writes);
      await assert.rejects(
        h.bundleRead.assertSkillPackageSnapshot(installed, context),
        (e) => e.code === "source-changed",
      );
      // Manual bytes remain readable but no longer inherit a stale executable proof.
      h.fs.put(path.join(target, "run.sh"), "USER_EDITED_SCRIPT", true);
      const manual = await h.publication.readPublishedSkillPackage(
        workspaceRoot,
        projectRoot,
        "portable",
        context,
      );
      assert.equal(manual.bundle.entries.find((e) => e.path === "run.sh").executable, false);
      assert.notEqual(manual.bundle.version, published.bundleVersion);
      h.fs.put(currentManifest, Buffer.from("{}"));
      await assert.rejects(
        h.publication.readPublishedSkillPackage(workspaceRoot, projectRoot, "portable", context),
      );
      h.fs.put(currentManifest, sameBytes);
      // Publication pointer first-absence and the final tree await are both real compare-and-swap boundaries.
      const appearingRoot = place(
        h,
        path.join(projectRoot, "appearing"),
        entries("appearing", "APPEARING"),
      );
      const appearingPointer = path.join(projectRoot, ".publish-state", "appearing.json");
      let appeared = false;
      h.fs.onIO((event) => {
        if (
          !appeared &&
          event.kind === "fd.read" &&
          event.path === path.join(appearingRoot, "SKILL.md")
        ) {
          appeared = true;
          h.fs.put(
            appearingPointer,
            JSON.stringify({ version: 1, name: "appearing", actionId: randomUUID() }),
          );
        }
      });
      await assert.rejects(
        h.publication.readPublishedSkillPackage(workspaceRoot, projectRoot, "appearing", context),
      );
      h.fs.onIO(undefined);
      assert.equal(appeared, true);
      const observeStart = h.fs.events.length;
      await h.publication.readPublishedSkillPackage(
        workspaceRoot,
        projectRoot,
        "portable",
        context,
      );
      const rootChecks = h.fs.events
        .slice(observeStart)
        .filter((e) => e.kind === "lstat" && e.path === target).length;
      assert.ok(rootChecks > 1);
      let seenChecks = 0,
        pointerReplaced = false;
      h.fs.onIO((event) => {
        if (event.kind === "lstat" && event.path === target && ++seenChecks === rootChecks) {
          pointerReplaced = true;
          h.fs.put(pointerPath, h.fs.bytes(pointerPath));
        }
      });
      await assert.rejects(
        h.publication.readPublishedSkillPackage(workspaceRoot, projectRoot, "portable", context),
      );
      h.fs.onIO(undefined);
      assert.equal(pointerReplaced, true);
      // A close failure retains the exact original descriptor and forbids speculative ordinary fallback.
      const closeContext = readContext(h),
        closeFailure = h.error("MANIFEST_ORIGINAL_CLOSE");
      h.fs.fail("fd.close", currentManifest, closeFailure);
      await assert.rejects(
        h.publication.readPublishedSkillPackage(
          workspaceRoot,
          projectRoot,
          "portable",
          closeContext,
        ),
        (e) => hasCause(e, closeFailure),
      );
      assert.equal(closeContext.owner.hasActiveWork, true);
      assert.deepEqual(Array.from(await closeContext.owner.drain()), []);
      // Legacy complete without a mode digest remains readable; it makes no executable claim on Windows.
      const legacyTarget = place(h, path.join(projectRoot, "legacy"), entries("legacy", "LEGACY")),
        legacyId = randomUUID();
      h.fs.put(
        path.join(projectRoot, ".publish-state", "legacy.json"),
        JSON.stringify({ version: 1, name: "legacy", actionId: legacyId }),
      );
      const legacyBundle = await h.bundleRead.readSkillPackage(
        workspaceRoot,
        legacyTarget,
        context,
      );
      h.fs.put(
        path.join(workspaceRoot, ".codant", "skill-operations", legacyId, "complete.json"),
        JSON.stringify({
          version: 1,
          name: "legacy",
          actionId: legacyId,
          phase: "complete",
          bundleVersion: legacyBundle.bundle.version,
        }),
      );
      assert.equal(
        (
          await h.publication.readPublishedSkillPackage(
            workspaceRoot,
            projectRoot,
            "legacy",
            context,
          )
        ).bundle.version,
        legacyBundle.bundle.version,
      );
      // A concurrent empty directory appearing at exclusive mkdir is untouched and blocks lower-scope fallback.
      place(h, path.join(userRoot, "raced"), entries("raced", "LOWER_SHOULD_NOT_WIN"));
      const racer = manager(h, "B-racer"),
        raceSource = place(h, path.join(workspaceRoot, "race-input"), entries("raced", "INCOMING"));
      const raceDraft = valueOf(await racer.inspect({ kind: "local", path: raceSource })),
        raceTarget = path.join(projectRoot, "raced");
      let raced = false;
      h.fs.onIO((event) => {
        if (!raced && event.kind === "mkdir" && event.path === raceTarget) {
          raced = true;
          h.fs.directory(raceTarget);
        }
      });
      const raceResult = valueOf(await racer.publish(raceDraft.packageId));
      h.fs.onIO(undefined);
      assert.equal(raced, true);
      assert.equal(raceResult.status, "failed");
      assert.ok(h.fs.exists(raceTarget));
      assert.ok(!h.fs.exists(path.join(raceTarget, "SKILL.md")));
      assert.ok(h.fs.exists(raceResult.locations.stage));
      assert.ok(!(await discover()).skills.some((skill) => skill.name === "raced"));
      await assert.rejects(
        h.publication.readPublishedSkillPackage(workspaceRoot, projectRoot, "raced", context),
      );
      // Update after the history move may fail; old tree and partial target remain, with no false complete.
      const partial = manager(h, "B-partial"),
        partialTarget = place(h, path.join(projectRoot, "partial"), entries("partial", "ORIGINAL"));
      const partBase = valueOf(
        await partial.inspect({ kind: "installed", scope: "project", name: "partial" }),
      );
      const partSource = place(
        h,
        path.join(workspaceRoot, "partial-input"),
        entries("partial", "UPDATED"),
      );
      const partDraft = valueOf(await partial.inspect({ kind: "local", path: partSource })),
        writeFailure = h.error("TARGET_WRITE_UNCONFIRMED");
      h.fs.fail("fd.write", path.join(partialTarget, "SKILL.md"), writeFailure);
      const partResult = valueOf(
        await partial.publish(partDraft.packageId, "project", partBase.bundleVersion),
      );
      assert.equal(partResult.status, "unknown");
      assert.ok(h.fs.exists(partResult.locations.stage));
      assert.ok(h.fs.exists(partResult.locations.history));
      assert.ok(
        h.fs
          .bytes(path.join(partResult.locations.history, "SKILL.md"))
          .includes(Buffer.from("ORIGINAL")),
      );
      assert.ok(h.fs.exists(partialTarget));
      assert.ok(!(await discover()).skills.some((skill) => skill.name === "partial"));
      assert.equal(h.bus.executionSnapshot(partial.taskId).execution.receipt.outcome, "unknown");
      // Original read failure + original close + durable settlement failure all survive without retry.
      const failing = manager(h, "B-failing"),
        failSource = place(h, path.join(workspaceRoot, "fail-input"), entries("faulted", "FAULT"));
      const failDraft = valueOf(await failing.inspect({ kind: "local", path: failSource }));
      const readFailure = h.error("STAGE_READ_FAILURE"),
        closing = h.error("STAGE_CLOSE_FAILURE"),
        storage = h.storageFailure("SETTLE_FAILURE");
      let injected = false;
      h.fs.onIO((event) => {
        if (
          !injected &&
          event.kind === "open" &&
          event.flags === "r" &&
          event.path.endsWith(path.sep + "stage" + path.sep + "SKILL.md")
        ) {
          injected = true;
          h.fs.fail("fd.read", event.path, readFailure);
          h.fs.fail("fd.close", event.path, closing);
        }
      });
      h.state.storageFault = (label) => {
        if (label === "action.settle") throw storage;
      };
      await assert.rejects(
        failing.publish(failDraft.packageId),
        (e) => hasCause(e, readFailure) && hasCause(e, closing) && hasCause(e, storage),
      );
      h.fs.onIO(undefined);
      h.state.storageFault = undefined;
      assert.equal(injected, true);
      assert.equal(failing.captured.length, 1);
      assert.equal(valueOf(failing.captured[0]).status, "unknown");
      assert.equal(failing.context.owner.hasActiveWork, true);
      assert.deepEqual(Array.from(await failing.context.owner.drain()), []);
      // User publishing follows the original explicit approval and reports actual disabled/covered states.
      const user = manager(h, "B-user"),
        userSource = place(h, path.join(workspaceRoot, "user-input"), entries("user-only", "USER"));
      user.holder.config = { ...user.holder.config, enabled: false };
      const userDraft = valueOf(await user.inspect({ kind: "local", path: userSource }));
      assert.equal(
        valueOf(await user.publish(userDraft.packageId, "user")).status,
        "published-disabled",
      );
      assert.ok(
        h.state.approvals.some(
          (row) => row.tool === "publish_skill" && row.path === path.join(userRoot, "user-only"),
        ),
      );
      const denied = manager(h, "B-denied"),
        deniedSource = place(
          h,
          path.join(workspaceRoot, "deny-input"),
          entries("user-denied", "DENIED"),
        );
      const deniedDraft = valueOf(await denied.inspect({ kind: "local", path: deniedSource }));
      h.state.approvalHook = () => "denied";
      assert.equal(valueOf(await denied.publish(deniedDraft.packageId, "user")).status, "refused");
      h.state.approvalHook = undefined;
      const planned = manager(h, "B-plan"),
        planDraft = valueOf(await planned.inspect({ kind: "local", path: userSource }));
      const beforePlan = h.fs.events.length;
      assert.equal(
        valueOf(
          await planned.run(
            "publish_skill",
            { packageId: planDraft.packageId, scope: "project", operation: "create" },
            "plan",
          ),
        ).status,
        "refused",
      );
      assert.equal(h.fs.events.length, beforePlan);
      // One real lease-loss window: the original guard stops target work and retains stage evidence.
      const expired = manager(h, "B-expired"),
        expiredSource = place(
          h,
          path.join(workspaceRoot, "expired-input"),
          entries("expired", "EXPIRED_BODY"),
        );
      const expiredDraft = valueOf(await expired.inspect({ kind: "local", path: expiredSource })),
        expiredTarget = path.join(projectRoot, "expired");
      let revoked = false;
      h.fs.onIO((event) => {
        if (!revoked && event.kind === "mkdir" && event.path === expiredTarget) {
          revoked = true;
          h.expire();
        }
      });
      await assert.rejects(expired.publish(expiredDraft.packageId), (error) => {
        const pending = [error],
          seen = new Set();
        while (pending.length > 0 && seen.size < 16) {
          const cause = pending.pop();
          if (cause === null || typeof cause !== "object" || seen.has(cause)) continue;
          seen.add(cause);
          if (cause.code === "staleLease") return true;
          pending.push(cause.cause);
          if (Array.isArray(cause.errors)) pending.push(...cause.errors.slice(0, 4));
        }
        return false;
      });
      h.fs.onIO(undefined);
      assert.equal(revoked, true);
      assert.equal(expired.captured.length, 1);
      const expiredResult = valueOf(expired.captured[0]);
      assert.equal(expiredResult.status, "unknown");
      assert.ok(h.fs.exists(expiredResult.locations.stage));
      assert.ok(!h.fs.exists(path.join(expiredTarget, "SKILL.md")));
      const expiredPointer = JSON.parse(
        h.fs.bytes(path.join(projectRoot, ".publish-state", "expired.json")),
      );
      assert.ok(
        !h.fs.exists(
          path.join(
            workspaceRoot,
            ".codant",
            "skill-operations",
            expiredPointer.actionId,
            "complete.json",
          ),
        ),
      );
      assert.equal(h.state.timers.size, 0);
    });
  },
);
