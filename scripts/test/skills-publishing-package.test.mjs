// S5 A NEW: full binary package identity, bounded Github reader and owned descriptor closure.
import assert from "node:assert/strict";
import test from "node:test";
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
} from "./fixtures/skills-publishing-helpers.mjs";

test(
  "DDD22 S5 A: complete packages and fixed Github material preserve bytes, modes and original read owners",
  { timeout: 30000 },
  async () => {
    for (const platform of ["linux", "win32"]) {
      const h = await createPublishingFixture({ platform });
      await settled(h, async () => {
        const modes = await h.load("skills/bundle-modes"),
          values = entries("bundle-a", "BODY_A"),
          bundle = h.bundle.makeSkillBundle(values);
        const root = place(h, path.join(workspaceRoot, "incoming-a"), values),
          context = readContext(h);
        const proofs = modes.skillBundleFileModes(bundle),
          plain = await h.bundleRead.readSkillPackage(workspaceRoot, root, context);
        assert.equal(
          plain.bundle.entries.find((e) => e.path === "run.sh").executable,
          platform === "linux",
        );
        const restored = await h.bundleRead.readSkillPackage(
          workspaceRoot,
          root,
          context,
          undefined,
          proofs,
        );
        assert.equal(restored.bundle.version, bundle.version);
        assert.deepEqual(
          Buffer.from(restored.bundle.entries.find((e) => e.path === "assets/raw.bin").content),
          Buffer.from([0, 255, 1, 128]),
        );
        assert.ok(
          restored.bundle.entries.some((e) => e.path === "empty" && e.kind === "directory"),
        );
        assert.equal(
          h.fs.sync.lstatSync(path.join(root, "run.sh"), { bigint: true }).mode & 0o111n,
          platform === "linux" ? 0o100n : 0n,
        );
        h.fs.put(path.join(root, "run.sh"), "MANUALLY_CHANGED_BYTES", false);
        const changed = await h.bundleRead.readSkillPackage(
          workspaceRoot,
          root,
          context,
          undefined,
          proofs,
        );
        assert.equal(changed.bundle.entries.find((e) => e.path === "run.sh").executable, false);
        assert.notEqual(changed.bundle.version, bundle.version);
        await assert.rejects(
          h.bundleRead.assertSkillPackageSnapshot(restored, context),
          (e) => e.code === "source-changed",
        );
        place(h, root, values);
        if (platform === "linux") {
          const conflicting = proofs.map((proof) => ({ ...proof, executable: false }));
          assert.equal(
            (
              await h.bundleRead.readSkillPackage(
                workspaceRoot,
                root,
                context,
                undefined,
                conflicting,
              )
            ).bundle.version,
            bundle.version,
            "POSIX keeps native mode, not portable proof",
          );
        }
        for (const malformed of [
          [
            ...values,
            { kind: "file", path: "../outside", content: Buffer.from("x"), executable: false },
          ],
          [
            ...values,
            { kind: "file", path: "skill.MD", content: Buffer.from("x"), executable: false },
          ],
          [
            ...values,
            { kind: "file", path: "huge", content: Buffer.alloc(1048577), executable: false },
          ],
        ])
          assert.throws(() => h.bundle.makeSkillBundle(malformed));
        assert.notEqual(
          h.bundle.makeSkillBundle(values.filter((e) => e.path !== "empty")).version,
          bundle.version,
        );
        assert.notEqual(
          h.bundle.makeSkillBundle(
            values.map((e) => (e.path === "run.sh" ? { ...e, executable: false } : e)),
          ).version,
          bundle.version,
        );
        const m = manager(h, "A-" + platform),
          inspected = valueOf(await m.inspect({ kind: "local", path: root }));
        assert.equal(inspected.status, "inspected");
        assert.match(inspected.packageId, /^[0-9a-f-]{36}$/);
        const alien = manager(h, "A-alien-" + platform);
        assert.equal(valueOf(await alien.publish(inspected.packageId)).status, "refused");
        m.packages.finishScene();
        assert.equal(valueOf(await m.publish(inspected.packageId)).status, "refused");
        const renewed = valueOf(await m.inspect({ kind: "local", path: root }));
        m.holder.config = { ...m.holder.config };
        assert.equal(valueOf(await m.publish(renewed.packageId)).status, "refused");
        const finite = manager(h, "A-limit-" + platform);
        assert.equal(
          valueOf(await finite.inspect({ kind: "local", path: root })).status,
          "inspected",
        );
        assert.equal(
          valueOf(await finite.inspect({ kind: "local", path: root })).status,
          "inspected",
        );
        assert.equal(
          valueOf(await finite.inspect({ kind: "local", path: root })).status,
          "refused",
        );
        const beforeBoundary = h.fs.events.length;
        assert.equal(
          valueOf(await finite.inspect({ kind: "local", path: "../outside" })).status,
          "refused",
        );
        assert.equal(h.fs.events.length, beforeBoundary);
        const file = path.join(root, "assets", "raw.bin"),
          readFailure = h.error("ACTUAL_READ_FAILURE"),
          closeFailure = h.error("ORIGINAL_CLOSE_FAILURE");
        h.fs.fail("fd.read", file, readFailure);
        h.fs.fail("fd.close", file, closeFailure);
        let acquired;
        await assert.rejects(
          h.bundleRead.readSkillPackageFile(
            workspaceRoot,
            file,
            context,
            { remainingBytes: 100 },
            100,
          ),
          (error) => {
            acquired = error;
            return (
              hasCause(error, readFailure) &&
              hasCause(error, closeFailure) &&
              typeof error.confirmClose === "function"
            );
          },
        );
        assert.equal(context.owner.hasActiveWork, true);
        assert.throws(() => context.owner.assertSettled(context.scope));
        const opens = h.fs.events.filter((e) => e.kind === "open").length;
        assert.deepEqual(Array.from(await context.owner.drain()), []);
        assert.equal(context.owner.hasActiveWork, false);
        assert.equal(
          h.fs.events.filter((e) => e.kind === "open").length,
          opens,
          "drain closes original FD without reopening",
        );
        assert.ok(acquired);
        // Real fixed HTTP reader and materializer; only fetch, OS sandbox and business FS are finite ports.
        h.net.packageRoutes(values);
        const importer = manager(h, "A-import-" + platform),
          imports = [];
        importer.deps.sandbox = () => ({
          workspaceRoot,
          async execute(argv, options) {
            assert.equal(argv[1], "--use-env-proxy");
            assert.equal(options.mode, "workspace-write");
            assert.equal(options.timeoutMs, 120000);
            assert.equal(options.maxOutputBytes, 65536);
            options.beforeSpawn();
            const input = JSON.parse(options.hookInput.stdin);
            imports.push(input);
            assert.equal(input.workspaceRoot, workspaceRoot);
            assert.equal(options.hookInput.event, "skill-import");
            const result = await h.github.fetchGithubSkillPackage(
              input,
              "http://127.0.0.1:19001",
              importer.controller.signal,
            );
            const receipt = await h.github.materializeGithubSkillPackage(
              input,
              result,
              importer.controller.signal,
            );
            return {
              outcome: "succeeded",
              exitCode: 0,
              timedOut: false,
              denied: false,
              assemblyFailure: false,
              isError: false,
              stdout: JSON.stringify(receipt),
              stderr: "",
            };
          },
        });
        const imported = valueOf(
          await importer.inspect({ kind: "github", repo: "demo/skills", ref: "main", path: "" }),
        );
        assert.equal(imported.status, "inspected");
        assert.equal(imported.bundleVersion, bundle.version);
        assert.equal(imported.origin.commit, "1".repeat(40));
        assert.ok(imported.packageId && imported.actionId);
        assert.equal(importer.captured.length, 1);
        assert.equal(valueOf(importer.captured[0]).packageId, imported.packageId);
        const action = h.bus.executionSnapshot(importer.taskId).execution;
        assert.equal(action.receipt.outcome, "succeeded");
        assert.equal(action.activeAction, undefined);
        assert.equal(
          h.state.approvals.filter((row) => row.tool === "inspect_skill_package").length,
          1,
        );
        assert.ok(h.fs.exists(path.join(imported.locations.importStage, "empty")));
        assert.deepEqual(
          h.fs.bytes(path.join(imported.locations.importStage, "assets/raw.bin")),
          Buffer.from([0, 255, 1, 128]),
        );
        assert.ok(
          !h.fs.exists(path.join(workspaceRoot, ".codant", "skills", "bundle-a")),
          "inspection does not install",
        );
        const input = imports[0],
          fetch = () =>
            h.github.fetchGithubSkillPackage(
              input,
              "http://127.0.0.1:19001",
              importer.controller.signal,
            );
        h.net.modify(() => ({ status: 302, bytes: Buffer.alloc(0) }));
        await assert.rejects(fetch(), (e) => e.code === "github-redirect");
        h.net.modify(() => ({ bytes: Buffer.alloc(2 * 1024 * 1024 + 1, 32) }));
        await assert.rejects(fetch(), (e) => e.code === "transfer-limit");
        const transfer = h.error("HTTP_READ_FAILURE"),
          httpClose = h.error("HTTP_CLOSE_FAILURE");
        h.net.modify(() => ({ readError: transfer, closeError: httpClose }));
        await assert.rejects(fetch(), (e) => hasCause(e, transfer) && hasCause(e, httpClose));
        h.net.modify((row) => {
          const url = new URL(row.url);
          if (!url.pathname.includes("/git/blobs/")) return undefined;
          const original = JSON.parse(h.net.routes.get(url.pathname).bytes);
          original.content = Buffer.from("BAD_SAME_LENGTH_OR_NOT").toString("base64");
          return { bytes: Buffer.from(JSON.stringify(original)) };
        });
        await assert.rejects(fetch());
        h.net.modify(undefined);
        h.net.assertSettled();
        assert.throws(() =>
          h.github.skillImportProxy({
            HTTP_PROXY: "http://127.0.0.1:19001",
            HTTPS_PROXY: "http://127.0.0.1:19001",
            NO_PROXY: "*",
          }),
        );
        assert.equal(h.state.timers.size, 0);
      });
    }
  },
);
