import assert from "node:assert/strict";
import test from "node:test";
import { withPatchRuntime } from "./fixtures/patch-runtime-loader.mjs";

const patch = (...lines) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const mutates = (row) =>
  ["writeFile", "FD writeFile", "mkdir", "rename", "link"].includes(row.method);

test("DDD25 B: original ordered plan and commit preserve versions, publication and partial facts", async () => {
  await withPatchRuntime(async (f) => {
    const { planPatch } = await f.load("packages/core/src/ant/patch-plan.ts");
    const { commitPatch } = await f.load("packages/core/src/ant/patch-commit.ts");
    const { readFileSnapshot } = await f.load("packages/core/src/ant/file-version.ts");
    const { BusStorageError } = await f.load("packages/core/src/bus/command-draft.ts");
    const observed = new Map();
    let fences = 0;
    const ctx = {
      workspaceRoot: f.files.root,
      backupDir: f.files.root + "/backups",
      changed: new Map(),
      beforeWrite: f.ports.guard(() => {
        fences++;
      }),
      readFileState: {
        getEntry: f.ports.guard((path) => observed.get(path)),
        record: f.ports.guard((path, mtimeMs, version) => {
          assert.equal(typeof path, "string");
          assert.ok(Number.isFinite(mtimeMs));
          observed.set(path, { mtimeMs, version });
        }),
      },
    };
    const observe = async (name) => {
      const path = f.files.key(name),
        snapshot = await readFileSnapshot(path, 8 * 1024 * 1024);
      observed.set(path, { mtimeMs: 0, version: snapshot.version });
      return snapshot;
    };
    const planned = async (text) => {
      const result = await planPatch(text, ctx);
      assert.equal(result.ok, true, JSON.stringify(result.failures));
      assert.ok(Object.isFrozen(result.plan) && Object.isFrozen(result.plan.operations));
      for (const op of result.plan.operations)
        assert.ok(Object.isFrozen(op) && Object.isFrozen(op.hunk));
      return result.plan;
    };
    const failed = async (text, reason) => {
      const before = f.files.events.filter(mutates).length;
      const result = await planPatch(text, ctx);
      assert.equal(result.ok, false);
      assert.equal("plan" in result, false);
      assert.ok(result.failures.length > 0);
      assert.match(result.failures.map((row) => row.reason).join("\n"), reason);
      assert.equal(
        f.files.events.filter(mutates).length,
        before,
        "failed planning issued no mutation",
      );
      return result;
    };

    // Tolerant matching keeps the original context bytes and newline spelling.
    f.files.seed("original.txt", "head  \r\n \r\n“hello”  \r\nold\r\nlast");
    await observe("original.txt");
    const beforePlan = f.files.events.filter(mutates).length;
    const ordered = await planned(
      patch(
        "*** Update File: original.txt",
        "@@",
        " head",
        " ",
        ' "hello"',
        "-old",
        "+new",
        "*** Add File: new.txt",
        "+新🙂",
      ),
    );
    assert.deepEqual(
      Array.from(ordered.operations, (row) => [row.kind, row.hunkIndex]),
      [
        ["update", 0],
        ["add", 1],
      ],
    );
    assert.equal(
      ordered.operations[0].content.toString("utf8"),
      "head  \r\n \r\n“hello”  \r\nnew\r\nlast",
    );
    assert.equal(ordered.operations[1].content.toString("utf8"), "新🙂\n");
    assert.ok(Object.isFrozen(ordered.operations[0].hunk.chunks[0].contextLines));
    assert.equal(f.files.events.filter(mutates).length, beforePlan);
    const done = await commitPatch(ordered, ctx);
    assert.equal(done.ok, true);
    assert.deepEqual(
      Array.from(done.outcomes, (row) => [
        row.hunkIndex,
        row.status,
        row.targetPublished,
        row.sourceRemoved,
      ]),
      [
        [0, "completed", true, false],
        [1, "completed", true, false],
      ],
    );
    assert.equal(f.files.text("original.txt"), "head  \r\n \r\n“hello”  \r\nnew\r\nlast");
    assert.equal(f.files.text("new.txt"), "新🙂\n");
    assert.equal(
      f.files.text(done.outcomes[0].backupPath),
      "head  \r\n \r\n“hello”  \r\nold\r\nlast",
    );
    assert.equal(f.files.text(done.outcomes[1].stagingPath), "新🙂\n");
    assert.equal(done.outcomes[1].stagingState, "retained");
    assert.equal(ctx.changed.size, 2);
    assert.ok(fences >= 8);
    const publish = f.files.events.filter(
      (row) => row.method === "rename" || row.method === "link",
    );
    assert.deepEqual(
      publish.slice(0, 2).map((row) => row.path),
      [f.files.key("original.txt"), f.files.key("new.txt")],
    );

    f.files.seed("insert.txt", "a\nb");
    f.files.seed("empty.txt", "");
    await observe("insert.txt");
    await observe("empty.txt");
    const insertion = await planned(
      patch(
        "*** Update File: insert.txt",
        "@@ a",
        "+middle",
        "@@",
        "+tail",
        "*** Update File: empty.txt",
        "@@",
        "+one",
      ),
    );
    assert.equal(insertion.operations[0].content.toString("utf8"), "a\nmiddle\nb\ntail\n");
    assert.equal(insertion.operations[1].content.toString("utf8"), "one\n");
    await failed(
      patch("*** Update File: insert.txt", "@@", "-a", "+x", "*** End of File"),
      /找不到|EOF/,
    );
    await failed(patch("*** Add File: empty.txt", "+overwrite"), /原缺失/);
    f.files.seed("folder", "", "directory");
    await failed(patch("*** Add File: folder", "+overwrite"), /原缺失|目录/);

    // Delete and successful Move remain plan-only; binary pure Move is never decoded.
    f.files.seed("binary.bin", Buffer.from([0xff, 0x00, 0x0d, 0x0a]));
    f.files.seed("delete.txt", "ordinary retained source\n");
    await observe("binary.bin");
    await observe("delete.txt");
    const readonlyBefore = f.files.events.filter(mutates).length;
    const readonly = await planned(
      patch("*** Update File: binary.bin", "*** Move to: moved.bin", "*** Delete File: delete.txt"),
    );
    assert.deepEqual(
      Array.from(readonly.operations, (row) => row.kind),
      ["move", "delete"],
    );
    assert.equal(readonly.operations[0].content, readonly.operations[0].snapshot.content);
    assert.deepEqual(Array.from(readonly.operations[0].content), [0xff, 0x00, 0x0d, 0x0a]);
    assert.equal(f.files.events.filter(mutates).length, readonlyBefore);
    assert.equal(f.files.removalDispatch, 0);
    f.files.hardlink("alias.txt", "delete.txt");
    await failed(patch("*** Delete File: delete.txt", "*** Delete File: alias.txt"), /别名|实体/);
    await failed(
      patch("*** Add File: parent", "+one", "*** Add File: parent/child", "+two"),
      /祖先|后代/,
    );

    f.files.seed("stale.txt", "before\n");
    await observe("stale.txt");
    f.files.overwrite("stale.txt", "external\n");
    await failed(patch("*** Update File: stale.txt", "@@", "-before", "+after"), /stale/);
    await observe("stale.txt");
    const staleCommit = await planned(
      patch("*** Update File: stale.txt", "@@", "-external", "+after"),
    );
    f.files.overwrite("stale.txt", "changed after approval\n");
    const staleWrites = f.files.events.filter(mutates).length;
    assert.equal((await commitPatch(staleCommit, ctx)).ok, false);
    assert.equal(f.files.events.filter(mutates).length, staleWrites);
    assert.equal(f.files.text("stale.txt"), "changed after approval\n");

    f.files.seed("backup-failed.txt", "original backup bytes\n");
    await observe("backup-failed.txt");
    const backupPlan = await planned(
      patch("*** Update File: backup-failed.txt", "@@", "-original backup bytes", "+replacement"),
    );
    const backupFence = ctx.beforeWrite,
      backupStop = new Error("authority lost after original backup");
    const backupEvents = f.files.events.length;
    ctx.beforeWrite = f.ports.guard(() => {
      if (
        f.files.events
          .slice(backupEvents)
          .some((row) => row.method === "writeFile" && row.path.startsWith(ctx.backupDir + "/"))
      )
        throw backupStop;
      backupFence();
    });
    const backed = await commitPatch(backupPlan, ctx);
    ctx.beforeWrite = backupFence;
    assert.equal(backed.ok, false);
    assert.equal(backed.failures[0].cause, backupStop);
    assert.equal(backed.outcomes[0].targetPublished, false);
    assert.equal(f.files.text(backed.outcomes[0].backupPath), "original backup bytes\n");
    assert.equal(f.files.text("backup-failed.txt"), "original backup bytes\n");
    assert.match(backed.summary.join("\n"), /已备份/);

    const tampered = await planned(patch("*** Add File: tamper.txt", "+original"));
    tampered.operations[0].content[0] ^= 1;
    assert.equal((await commitPatch(tampered, ctx)).ok, false);
    assert.equal(f.files.records.has(f.files.key("tamper.txt")), false);

    // One ordinary finite source reaches each planner cap without entering a writer.
    f.files.seed("many-lines.txt", "\n".repeat(262144) + "x");
    await observe("many-lines.txt");
    await failed(patch("*** Update File: many-lines.txt", "@@", "-x", "+y"), /262144/);
    f.files.seed("matching-work.txt", ("a".repeat(66) + "\n").repeat(100000));
    await observe("matching-work.txt");
    await failed(
      patch("*** Update File: matching-work.txt", "@@", "-" + "b".repeat(128), "+y"),
      /64MiB/,
    );

    f.files.seed("close.txt", "old\n");
    await observe("close.txt");
    const closeError = new Error("ordinary planned close failure");
    const handlesBefore = f.files.handles.size;
    f.files.plan({ method: "close", path: "close.txt", error: closeError });
    const closeResult = await failed(
      patch(
        "*** Update File: close.txt",
        "@@",
        "-old",
        "+new",
        "*** Add File: later.txt",
        "+not planned",
      ),
      /FD/,
    );
    assert.equal(closeResult.readFailure.kind, "unconfirmed");
    assert.equal(closeResult.readFailure.cause, closeError);
    const retained = Array.from(f.files.handles).at(-1);
    assert.equal(f.files.handles.size, handlesBefore + 1);
    assert.equal(retained.closed, false);
    assert.equal(retained.closeCalls, 1);
    await closeResult.readFailure.confirmClose();
    assert.equal(retained.closed, true);
    assert.equal(retained.closeCalls, 2);
    assert.equal(f.files.handles.size, handlesBefore + 1, "same FD, no reopen or replan");

    // Race at the real exclusive publication port keeps the competing target untouched.
    const raced = await planned(patch("*** Add File: raced.txt", "+ours"));
    const linkGate = f.ports.defer();
    f.files.plan({ method: "link", path: "raced.txt", gate: linkGate });
    const racing = f.ports.ownPromise(commitPatch(raced, ctx), "original race commit");
    for (let turn = 0; turn < 128 && f.files.plans.some((row) => row.gate === linkGate); turn++)
      await Promise.resolve();
    assert.equal(
      f.files.plans.some((row) => row.gate === linkGate),
      false,
    );
    f.files.seed("raced.txt", "other publisher\n");
    linkGate.resolve();
    const lostRace = await racing;
    assert.equal(lostRace.ok, false);
    assert.equal(lostRace.failures[0].cause.cause.code, "EEXIST");
    assert.equal(lostRace.outcomes[0].targetPublished, false);
    assert.equal(lostRace.outcomes[0].stagingState, "retained");
    assert.equal(f.files.text(lostRace.outcomes[0].stagingPath), "ours\n");
    assert.equal(f.files.text("raced.txt"), "other publisher\n");
    assert.equal(
      f.files.events.some(
        (row) => row.method === "rename" && row.path === f.files.key("raced.txt"),
      ),
      false,
    );

    const partial = await planned(
      patch(
        "*** Add File: first.txt",
        "+first",
        "*** Add File: second.txt",
        "+second",
        "*** Add File: third.txt",
        "+third",
      ),
    );
    const publicationError = Object.assign(new Error("ordinary second publication IO"), {
      code: "EIO",
    });
    f.files.plan({ method: "link", path: "second.txt", error: publicationError });
    const interrupted = await commitPatch(partial, ctx);
    assert.equal(interrupted.ok, false);
    assert.deepEqual(
      Array.from(interrupted.outcomes, (row) => [row.hunkIndex, row.status, row.targetPublished]),
      [
        [0, "completed", true],
        [1, "failed", false],
      ],
    );
    assert.equal(interrupted.failures[0].cause.cause, publicationError);
    assert.equal(f.files.text("first.txt"), "first\n");
    assert.equal(f.files.text(interrupted.outcomes[1].stagingPath), "second\n");
    assert.equal(f.files.records.has(f.files.key("third.txt")), false);

    const afterPublish = await planned(patch("*** Add File: captured.txt", "+published"));
    const observerError = new Error("ordinary post-publication observer failure");
    const originalRecord = ctx.readFileState.record;
    ctx.readFileState.record = f.ports.guard(() => {
      throw observerError;
    });
    const captured = await commitPatch(afterPublish, ctx);
    ctx.readFileState.record = originalRecord;
    assert.equal(captured.ok, false);
    assert.equal(captured.failures[0].cause, observerError);
    assert.equal(captured.outcomes[0].targetPublished, true);
    assert.equal(f.files.text("captured.txt"), "published\n");

    const noPermission = await planned(patch("*** Add File: denied.txt", "+denied"));
    const originalFence = ctx.beforeWrite,
      denied = new Error("ordinary authority revoked");
    ctx.beforeWrite = f.ports.guard(() => {
      throw denied;
    });
    const refused = await commitPatch(noPermission, ctx);
    ctx.beforeWrite = originalFence;
    assert.equal(refused.failures[0].cause, denied);
    assert.equal(f.files.records.has(f.files.key("denied.txt")), false);

    const storeCause = new Error("ordinary persistence failure"),
      storeError = new BusStorageError(storeCause);
    ctx.beforeWrite = f.ports.guard(() => {
      throw storeError;
    });
    const storage = await commitPatch(noPermission, ctx);
    ctx.beforeWrite = originalFence;
    assert.equal(storage.storageFailure, storeError);
    assert.equal(storage.storageFailure.cause, storeCause);

    // Real Move publishes its target, then the authority fence stops before any source removal.
    f.files.seed("move-source.bin", Buffer.from([0xff, 0x02]));
    await observe("move-source.bin");
    const move = await planned(
      patch("*** Update File: move-source.bin", "*** Move to: move-target.bin"),
    );
    const stopped = new Error("stop before original source removal");
    ctx.beforeWrite = f.ports.guard(() => {
      if (f.files.records.has(f.files.key("move-target.bin"))) throw stopped;
      originalFence();
    });
    const moved = await commitPatch(move, ctx);
    ctx.beforeWrite = originalFence;
    assert.equal(moved.ok, false);
    assert.equal(moved.failures[0].cause, stopped);
    assert.equal(moved.outcomes[0].targetPublished, true);
    assert.equal(moved.outcomes[0].sourceRemoved, false);
    assert.deepEqual(
      Array.from(f.files.records.get(f.files.key("move-target.bin")).data),
      [0xff, 0x02],
    );
    assert.deepEqual(
      Array.from(f.files.records.get(f.files.key("move-source.bin")).data),
      [0xff, 0x02],
    );
    assert.ok(f.files.records.has(moved.outcomes[0].stagingPath));
    assert.equal(f.files.removalDispatch, 0);
  });
});
