// Actual TUI submission owner and API schemas; persistence and transport are controlled in RAM.
// The source loader only reads source files. No filesystem writes, cleanup, network, or subprocesses.
import assert from "node:assert/strict";
import test from "node:test";
import { createSourceLoader, deferred, flush, sourceUrl, until } from "./fixtures/source-vm.mjs";

test(
  "normal close records only never-attempted originals and preserves uncertain operations",
  { timeout: 5000 },
  async () => {
    const loader = createSourceLoader();
    const modes = ["plan", "confirm", "auto", "full"];
    const api = await loader.sourceGraph(
      [
        ["attemptFor", "api/client-outbox-schema"],
        ["verifyOutboxReceipt", "api/client-outbox-schema"],
        ["SessionQueueClientError", "api/session-queue-client"],
        ["queuedInputBodySchema", "api/session-queue-protocol"],
        ["queuedInputSnapshotSchema", "api/session-queue-protocol"],
        ["sessionActivityIdentitySchema", "api/session-queue-protocol"],
        ["sessionClaimInputControlParamsSchema", "api/session-queue-protocol"],
      ],
      new Map([
        [
          "@codant/core/ant",
          {
            constrainPermissionMode: (mode, ceiling) =>
              modes[Math.min(modes.indexOf(mode), modes.indexOf(ceiling ?? mode))],
          },
        ],
      ]),
    );

    // Mirrors the SQLite owner's save/busy/stop sequencing, with explicitly controlled I/O results.
    class RamOutbox {
      rows = [];
      closeStarted = false;
      constructor(controls = {}, closeFailure = false) {
        this.controls = controls;
        this.closeFailure = closeFailure;
      }
      create(envelope) {
        const control = this.controls[envelope.body.text] ?? {};
        const row = {
          envelope,
          phase: "saving",
          busy: true,
          stopped: false,
          attempts: 0,
          notSent: 0,
        };
        this.rows.push(row);
        const ready = (control.save?.promise ?? Promise.resolve())
          .then(() => {
            if (control.failSave) throw new Error("save unconfirmed");
            row.phase = "saved";
          })
          .finally(() => {
            row.busy = false;
          });
        row.pending = ready;
        const run = (kind, gate, finish) => {
          row[kind] += 1;
          if (row.stopped || row.busy || row.phase === "saving")
            return Promise.reject(new Error("owner stopped or busy"));
          row.busy = true;
          const work = (gate?.promise ?? Promise.resolve()).then(finish).finally(() => {
            row.busy = false;
          });
          row.pending = work;
          return work;
        };
        return {
          ready,
          attempted: () =>
            run("attempts", control.attempt, () => {
              row.phase = "attempted";
            }),
          notSent: () =>
            run("notSent", control.notSent, () => {
              if (control.failNotSent) throw new Error("not-sent unconfirmed");
              assert.equal(row.phase, "saved");
              row.phase = "refused";
              row.refusal = "not_sent";
            }),
          confirmed: async () => assert.fail("No fixture receives a commit receipt"),
          refused: async () => assert.fail("No fixture receives a remote refusal"),
        };
      }
      async close() {
        this.closeStarted = true;
        for (const row of this.rows) row.stopped = true;
        await Promise.allSettled(this.rows.map((row) => row.pending));
        if (this.closeFailure) throw new Error("close unconfirmed");
      }
    }

    const timers = new Map();
    let nextTimer = 0;
    const entry = await loader.sourceGraph(
      [["TuiQueueSubmissions", "cli/tui/queue-submissions"]],
      new Map([
        [
          "@codant/api/sqlite-outbox",
          {
            SqliteOutbox: RamOutbox,
            SqliteOutboxRuntimeError: class extends Error {},
            attemptFor: api.attemptFor,
            verifyOutboxReceipt: api.verifyOutboxReceipt,
          },
        ],
        [
          "@codant/api/session-queue-protocol",
          {
            queuedInputBodySchema: api.queuedInputBodySchema,
            queuedInputSnapshotSchema: api.queuedInputSnapshotSchema,
            sessionActivityIdentitySchema: api.sessionActivityIdentitySchema,
            sessionClaimInputControlParamsSchema: api.sessionClaimInputControlParamsSchema,
          },
        ],
        [
          "@codant/api/session-queue-client",
          { SessionQueueClientError: api.SessionQueueClientError },
        ],
      ]),
      {
        setTimeout: (callback, delay) => {
          assert.equal(delay, 30_000);
          const id = ++nextTimer;
          timers.set(id, callback);
          return id;
        },
        clearTimeout: (id) => timers.delete(id),
      },
    );
    const makeOwner = ({ claim = async () => {}, send = async () => {} } = {}) => {
      const pair = {
        client: {
          supported: true,
          interactive: true,
          claim,
          async list() {
            return { queueVersion: 0 };
          },
        },
        body: { send },
      };
      return {
        pair,
        client: { connected: true, instanceId: "daemon", inputQueue: pair },
        sessionId: "session",
        permissionMode: "confirm",
        current: () => true,
      };
    };

    // A owns a pending transport; B saves independently and closes from a reentrant notification.
    const sendStarted = deferred(),
      releaseSend = deferred(),
      releaseSave = deferred();
    const blockedOutbox = new RamOutbox({ B: { save: releaseSave } });
    const blockedQueue = new entry.TuiQueueSubmissions(blockedOutbox);
    const blockedOwner = makeOwner({
      send: async () => {
        sendStarted.resolve();
        await releaseSend.promise;
        throw new Error("transport outcome unknown");
      },
    });
    const first = blockedQueue.submit(
      blockedOwner,
      { text: "A" },
      () => {},
      () => {},
    );
    await sendStarted.promise;
    let closing;
    const second = blockedQueue.submit(
      blockedOwner,
      { text: "B", permissionCeiling: "plan" },
      ({ phase }) => {
        if (phase === "saving") closing = blockedQueue.close();
      },
      () => {},
    );
    assert.ok(closing, "close ran reentrantly after B was registered");
    assert.equal(blockedOutbox.rows.length, 2);
    await flush();
    assert.equal(blockedOutbox.closeStarted, false, "pending B save retains its owner");
    releaseSave.resolve();
    await closing;
    const [a, b] = blockedOutbox.rows;
    assert.equal(a.phase, "attempted");
    assert.equal(a.notSent, 0);
    assert.equal(b.phase, "refused");
    assert.equal(b.refusal, "not_sent");
    assert.equal(b.notSent, 1);
    assert.equal(b.envelope.body.text, "B");
    assert.equal(b.envelope.body.permissionCeiling, "plan");
    assert.equal(b.attempts, 0);
    releaseSend.resolve();
    await Promise.all([first, second]);

    // Closing from the sending notification must fence the immediately following claim.
    let claims = 0,
      duringNotice;
    const noticeOutbox = new RamOutbox();
    const noticeQueue = new entry.TuiQueueSubmissions(noticeOutbox);
    const noticeOwner = makeOwner({
      claim: async () => {
        claims += 1;
      },
    });
    const noticed = noticeQueue.submit(
      noticeOwner,
      { text: "notice" },
      ({ phase }) => {
        if (phase === "sending") duringNotice = noticeQueue.close();
      },
      () => {},
    );
    await noticed;
    await duringNotice;
    assert.equal(claims, 0);
    assert.equal(noticeOutbox.rows[0].phase, "refused");

    // An existing notSent operation is shared by close; a failed/unknown result is never retried.
    for (const failNotSent of [false, true]) {
      const releaseNotSent = deferred();
      const outbox = new RamOutbox({ pending: { notSent: releaseNotSent, failNotSent } });
      const queue = new entry.TuiQueueSubmissions(outbox);
      const owner = makeOwner({
        claim: async () => {
          throw new Error("claim failed");
        },
      });
      const action = queue.submit(
        owner,
        { text: "pending" },
        () => {},
        () => {},
      );
      await until(() => outbox.rows[0]?.notSent === 1);
      const close = queue.close();
      await flush();
      assert.equal(outbox.closeStarted, false);
      assert.equal(outbox.rows[0].notSent, 1);
      releaseNotSent.resolve();
      if (failNotSent) await assert.rejects(close, /本地原稿保存/);
      else await close;
      await action;
      assert.equal(outbox.rows[0].notSent, 1);
      assert.equal(outbox.rows[0].phase, failNotSent ? "saved" : "refused");
      assert.equal(outbox.closeStarted, true);
    }

    // Calling attempted, even without its acknowledgement, excludes the original from notSent.
    const releaseAttempt = deferred();
    const attemptedOutbox = new RamOutbox({ attempt: { attempt: releaseAttempt } });
    const attemptedQueue = new entry.TuiQueueSubmissions(attemptedOutbox);
    const attempted = attemptedQueue.submit(
      makeOwner(),
      { text: "attempt" },
      () => {},
      () => {},
    );
    await until(() => attemptedOutbox.rows[0]?.attempts === 1);
    const attemptClose = attemptedQueue.close();
    await flush();
    assert.equal(attemptedOutbox.rows[0].notSent, 0);
    releaseAttempt.resolve();
    await Promise.all([attempted, attemptClose]);
    assert.equal(attemptedOutbox.rows[0].phase, "attempted");

    // Save and close failures both reach the caller; no unknown save is marked not-sent.
    const failedOutbox = new RamOutbox({ bad: { failSave: true } }, true);
    const failedQueue = new entry.TuiQueueSubmissions(failedOutbox);
    let failedClose;
    const failed = failedQueue.submit(
      makeOwner(),
      { text: "bad" },
      ({ phase }) => {
        if (phase === "saving") failedClose = failedQueue.close();
      },
      () => {},
    );
    let failure;
    try {
      await failedClose;
    } catch (error) {
      failure = error;
    }
    assert.ok(failure);
    assert.deepEqual([...failure.errors].map((error) => error.message).sort(), [
      "close unconfirmed",
      "save unconfirmed",
    ]);
    await failed;
    assert.equal(failedOutbox.rows[0].notSent, 0);
    assert.equal(failedOutbox.closeStarted, true);

    // Synchronous create failure must still hand off the original before reentrant close.
    const syncOutbox = new RamOutbox(),
      syncQueue = new entry.TuiQueueSubmissions(syncOutbox);
    syncOutbox.create = () => {
      throw new Error("sync save failed");
    };
    let syncClose;
    const syncAction = syncQueue.submit(
      makeOwner(),
      { text: "sync" },
      ({ phase }) => {
        if (phase === "saving") syncClose = syncQueue.close();
      },
      () => {},
    );
    assert.ok(syncClose);
    await assert.rejects(syncClose, /本地原稿保存/);
    await syncAction;
    assert.equal(syncQueue.list()[0].locallyUnsent, true);
    assert.equal(syncQueue.original(syncQueue.list()[0].operationId).text, "sync");
    assert.equal(syncOutbox.closeStarted, true);

    // A hung save cannot hold the TUI forever or start a late not-sent write after exit.
    const lateSave = deferred();
    const hangingOutbox = new RamOutbox({ hung: { save: lateSave } });
    const hangingQueue = new entry.TuiQueueSubmissions(hangingOutbox);
    let lateClaims = 0,
      lateSends = 0;
    const lateAction = hangingQueue.submit(
      makeOwner({
        claim: async () => {
          lateClaims += 1;
        },
        send: async () => {
          lateSends += 1;
        },
      }),
      { text: "hung" },
      () => {},
      () => {},
    );
    const timedClose = hangingQueue.close();
    await flush();
    assert.equal(timers.size, 1);
    [...timers.values()][0]();
    await assert.rejects(timedClose, /超过30秒.*未确认/);
    assert.equal(hangingOutbox.closeStarted, true);
    lateSave.resolve();
    await lateAction;
    await flush();
    assert.equal(hangingOutbox.rows[0].phase, "saved");
    assert.equal(hangingOutbox.rows[0].notSent, 0);
    assert.equal(hangingOutbox.rows[0].attempts, 0);
    assert.equal(lateClaims, 0);
    assert.equal(lateSends, 0);
    assert.equal(timers.size, 0);

    // An already-started not-sent write remains owned and is not restarted at the deadline.
    const lateNotSent = deferred();
    const pendingOutbox = new RamOutbox({ pendingTimeout: { notSent: lateNotSent } });
    const pendingQueue = new entry.TuiQueueSubmissions(pendingOutbox);
    const pendingAction = pendingQueue.submit(
      makeOwner({
        claim: async () => {
          throw new Error("claim failed");
        },
      }),
      { text: "pendingTimeout" },
      () => {},
      () => {},
    );
    await until(() => pendingOutbox.rows[0]?.notSent === 1);
    const pendingClose = pendingQueue.close();
    await flush();
    assert.equal(timers.size, 1);
    [...timers.values()][0]();
    await assert.rejects(pendingClose, /超过30秒.*未确认/);
    assert.equal(pendingOutbox.closeStarted, true);
    lateNotSent.resolve();
    await pendingAction;
    await flush();
    assert.equal(pendingOutbox.rows[0].notSent, 1);
    assert.equal(pendingOutbox.rows[0].phase, "refused");
    assert.equal(pendingOutbox.rows[0].attempts, 0);
    assert.equal(timers.size, 0);
  },
);

test("expired TUI close releases the original outbox worker without terminating it", async () => {
  const loader = createSourceLoader(),
    workers = [],
    timers = [];
  class WorkerStub {
    unrefs = 0;
    constructor() {
      workers.push(this);
    }
    once() {
      return this;
    }
    on() {
      return this;
    }
    postMessage() {}
    unref() {
      this.unrefs += 1;
    }
  }
  const entry = await loader.sourceGraph(
    [["SqliteOutbox", "api/sqlite-outbox"]],
    new Map([
      ["node:worker_threads", { Worker: WorkerStub }],
      ["@codant/core/platform", { dataRoot: () => "RAM-home" }],
      [
        sourceUrl("api/sqlite-outbox-runtime"),
        {
          SqliteOutboxRuntime: class {
            assertAvailable() {}
            assertClosed() {}
          },
        },
      ],
      [
        sourceUrl("api/client-outbox-schema"),
        {
          clientOutboxEnvelopeSchema: { parse: (value) => value },
          attemptFor: () => undefined,
          verifyOutboxReceipt: () => undefined,
        },
      ],
      [sourceUrl("api/session-queue-client"), { SessionQueueClientError: class extends Error {} }],
    ]),
    {
      setTimeout: (callback, delay) => {
        const timer = {
          callback,
          delay,
          unrefCalled: false,
          unref() {
            this.unrefCalled = true;
          },
        };
        timers.push(timer);
        return timer;
      },
      clearTimeout: () => {},
    },
  );

  const immediate = new entry.SqliteOutbox();
  void immediate.list("session"); // A worker request that never replies; no real I/O.
  await assert.rejects(immediate.close(0), /超时.*未确认/);
  assert.equal(workers[0].unrefs, 1);

  const alreadyClosing = new entry.SqliteOutbox();
  void alreadyClosing.list("session");
  const first = alreadyClosing.close();
  await flush();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 30_000);
  assert.strictEqual(alreadyClosing.close(0), first);
  assert.equal(workers[1].unrefs, 1);
  assert.equal(timers[0].unrefCalled, true);
  timers[0].callback();
  await assert.rejects(first, /超过30秒.*未确认/);
});
