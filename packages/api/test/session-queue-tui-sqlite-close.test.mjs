// Real CLI submission owner and SQLite worker; only transport is an in-memory controlled port.
// Requires a private fixture parent; it never launches a daemon, model, network or child process.
// The new fixture is retained. SQLite may remove its own transaction journal inside that fixture.
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";

import { TuiQueueSubmissions } from "../../cli/dist/tui/queue-submissions.js";
import { SqliteOutbox } from "../dist/sqlite-outbox.js";

const configured = process.env.CODANT_OUTBOX_TEST_ROOT;
const pathKey = (path) => (process.platform === "win32" ? path.toLowerCase() : path);

test(
  "closing a client preserves the blocked attempt and the saved unsent draft in SQLite",
  { skip: configured === undefined ? "CODANT_OUTBOX_TEST_ROOT is required" : false, timeout: 30_000 },
  async (t) => {
    assert.ok(configured);
    const parent = realpathSync(resolve(configured));
    const facts = lstatSync(parent);
    assert.ok(facts.isDirectory() && !facts.isSymbolicLink());
    for (const variable of ["TEMP", "TMP", "TMPDIR"]) {
      assert.ok(process.env[variable], `${variable} must point to the private fixture parent`);
      assert.equal(pathKey(realpathSync(resolve(process.env[variable]))), pathKey(parent));
    }
    const root = mkdtempSync(join(parent, "codant-ddd33-close-"));
    assert.equal(pathKey(realpathSync(root)), pathKey(root));
    assert.equal(pathKey(dirname(root)), pathKey(parent));
    assert.ok(basename(root).startsWith("codant-ddd33-close-"));
    t.diagnostic(`Retained SQLite fixture: ${root}`);

    let markEntered;
    const entered = new Promise((resolveEntered) => {
      markEntered = resolveEntered;
    });
    let releaseFirst;
    const blocked = new Promise((resolveBlocked) => {
      releaseFirst = resolveBlocked;
    });
    let markSaved;
    let markSaveFailed;
    const secondSaved = new Promise((resolveSaved, rejectSaved) => {
      markSaved = resolveSaved;
      markSaveFailed = rejectSaved;
    });

    const sent = [];
    const pair = {
      client: {
        supported: true,
        interactive: true,
        async claim() {},
        async list() {
          return { queueVersion: 0 };
        },
      },
      body: {
        async send(target, body) {
          sent.push({ target, body });
          if (sent.length !== 1) throw new Error("A second transmission must not start");
          markEntered(target.command.operationId);
          await blocked;
          throw new Error("Controlled transport outcome is unknown");
        },
      },
    };
    const client = { connected: true, instanceId: "fixture-daemon", inputQueue: pair };
    const owner = {
      client,
      pair,
      sessionId: "fixture-session",
      permissionMode: "confirm",
      current: () => true,
    };
    const firstBody = { text: "first, already attempted", intent: "message" };
    const secondBody = {
      text: "second, saved but not sent",
      intent: "message",
      permissionCeiling: "plan",
      images: [{ mime: "image/png", dataB64: "iVBORw==" }],
      files: [{ path: "notes/example.txt" }],
    };
    const outbox = new SqliteOutbox(root);
    const queue = new TuiQueueSubmissions(outbox);
    let firstAction;
    let secondAction;
    let recovered;
    try {
      firstAction = queue.submit(owner, firstBody, () => {}, () => {});
      const firstId = await Promise.race([
        entered,
        firstAction.then(() => {
          throw new Error("The first submission ended before its transport was held");
        }),
      ]);
      secondAction = queue.submit(
        owner,
        secondBody,
        (feedback) => {
          if (feedback.phase === "saved") markSaved(feedback.operationId);
          else if (feedback.phase === "unconfirmed" && !feedback.localSaved)
            markSaveFailed(new Error("The second draft was not saved"));
        },
        () => {},
      );
      const secondId = await secondSaved;
      assert.notEqual(firstId, secondId);
      assert.equal((await outbox.read(firstId)).recordedPhase, "attempted");
      assert.equal((await outbox.read(secondId)).recordedPhase, "saved");
      assert.equal(sent.length, 1);

      // Close while the first transport remains suspended; the second never enters it.
      await queue.close();
      releaseFirst();
      await Promise.all([firstAction, secondAction]);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].target.command.operationId, firstId);

      recovered = new SqliteOutbox(root);
      const first = await recovered.read(firstId);
      const second = await recovered.read(secondId);
      assert.equal(first.status, "unknown");
      assert.equal(first.recordedPhase, "attempted");
      assert.ok(first.attempt);
      assert.equal(first.envelope.body.text, firstBody.text);
      assert.equal(second.status, "refused");
      assert.equal(second.recordedPhase, "refused");
      assert.equal(second.refusal, "not_sent");
      assert.equal(second.attempt, undefined);
      assert.deepEqual(second.envelope.body, secondBody);
      assert.equal((await recovered.list(owner.sessionId)).length, 2);
      assert.equal(sent.length, 1, "Reopening the outbox must not transmit either draft");
    } finally {
      // Synchronous fencing precedes release even when an assertion or a save fails.
      const closing = queue.close();
      releaseFirst();
      const results = await Promise.allSettled([
        closing,
        ...(firstAction === undefined ? [] : [firstAction]),
        ...(secondAction === undefined ? [] : [secondAction]),
        ...(recovered === undefined ? [] : [recovered.close()]),
      ]);
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length > 0) throw new AggregateError(failures, "Fixture resources did not close");
    }
  },
);
