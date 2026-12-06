import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { captureWriteRoot } from "@codant/core/ant";
import { SessionQueueJournal } from "../dist/session-queue-journal.js";
import { readOfflineQueueHistory } from "../dist/session-queue-offline.js";
import { createSessionQueueBodyClient } from "../dist/session-queue-body-client.js";
import { createSessionQueueClient } from "../dist/session-queue-client.js";
import { SessionQueueRequests } from "../dist/session-queue-rpc.js";
import { initializeQueueStore } from "../dist/session-queue-store-schema.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function add(journal, sessionId, position, source, preview, delivery, taskOutcome, physicalState) {
  const [inputId, operationId, submissionId, contentId, recordId] = Array.from({ length: 5 }, () =>
    randomUUID(),
  );
  const body = Buffer.from(JSON.stringify({ text: preview, images: [] }));
  const hash = digest(body);
  const snapshot = {
    sessionId,
    inputId,
    submissionId,
    revision: 1,
    mode: "queue",
    source: "cli",
    delivery,
    taskOutcome,
    physicalState,
    adoption: "none",
    permissionCeiling: "confirm",
    contentSha256: hash,
    contentBytes: body.length,
    textBytes: Buffer.byteLength(preview),
    imageCount: 0,
    fileCount: 0,
    preview,
    createdAt: position + 1,
    updatedAt: position + 1,
  };
  journal.write(
    {
      sessionId,
      inputId,
      operationId,
      kind: "input",
      fingerprint: hash,
      expectedQueueVersion: position,
      recordedAt: position + 1,
    },
    (db) => {
      db.prepare("INSERT INTO input_content VALUES(?,?,?,?)").run(
        contentId,
        sessionId,
        body.length,
        hash,
      );
      db.prepare("INSERT INTO input_chunks VALUES(?,?,?)").run(contentId, 0, body);
      db.prepare("INSERT INTO input_revisions VALUES(?,?,?,?,?,?,?)").run(
        inputId,
        1,
        sessionId,
        submissionId,
        recordId,
        contentId,
        JSON.stringify(snapshot),
      );
      const reserved = delivery === "paused" ? 1 : 0;
      return [
        {
          snapshot,
          position,
          reservedSlots: reserved,
          reservedBytes: reserved * body.length,
          origin: { version: 1, source: { sessionId, ...source } },
        },
      ];
    },
  );
  return inputId;
}

test("offline CLI finds original queue facts in the matching workspace across a filtered page", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "codant-queue-offline-"));
  const [data, workspace, unrelated] = ["data", "workspace", "unrelated"].map((name) =>
    join(fixture, name),
  );
  for (const directory of [data, workspace, unrelated]) await mkdir(directory, { mode: 0o700 });
  const alias = join(fixture, "workspace-alias");
  await symlink(workspace, alias, process.platform === "win32" ? "junction" : "dir");
  const source = captureWriteRoot(workspace);
  const aliasSource = captureWriteRoot(alias);
  const other = captureWriteRoot(unrelated);
  const inputs = join(data, "inputs");
  const store = join(inputs, "input-queue.sqlite");
  await mkdir(inputs, { mode: 0o700 });
  await writeFile(store, "", { flag: "wx", mode: 0o600 });
  const session = "legacy-inputs-no-chat-history";
  let a;
  let b;
  let aliased;
  // Seed old queue-only records using the real SQLite schema and journal. There is no daemon.
  const database = new DatabaseSync(store);
  try {
    initializeQueueStore(database);
    const journal = new SessionQueueJournal({
      database,
      transaction(write) {
        database.exec("BEGIN IMMEDIATE");
        try {
          const value = write(database);
          database.exec("COMMIT");
          return value;
        } catch (error) {
          if (database.isTransaction) database.exec("ROLLBACK");
          throw error;
        }
      },
      publishQueueChange() {},
    });
    for (let index = 0; index < 20; index++) {
      add(
        journal,
        "other-session",
        index,
        other,
        `foreign draft ${index}`,
        "paused",
        "none",
        "none",
      );
    }
    a = add(journal, session, 0, source, "accepted original", "accepted", "unknown", "unknown");
    b = add(journal, session, 1, source, "paused\nwith bidi \u202e", "paused", "none", "none");
    add(
      journal,
      session,
      2,
      { ...source, entity: undefined },
      "unknown origin",
      "paused",
      "none",
      "none",
    );
    aliased = add(journal, session, 3, aliasSource, "logical source", "paused", "none", "none");
  } finally {
    database.close();
  }
  assert.equal(database.isOpen, false);
  const before = digest(await readFile(store));
  const page = await readOfflineQueueHistory(workspace, {}, data);
  assert.deepEqual(page, { entries: [], nextAfter: 20 });
  const second = await readOfflineQueueHistory(workspace, { after: page.nextAfter }, data);
  assert.deepEqual(
    second.entries.map((entry) => [
      entry.inputId,
      entry.revision,
      entry.delivery,
      entry.taskOutcome,
      entry.physicalState,
    ]),
    [
      [a, 1, "accepted", "unknown", "unknown"],
      [b, 1, "paused", "none", "none"],
    ],
  );
  assert.equal(second.nextAfter, undefined);
  const aliasPage = await readOfflineQueueHistory(alias, { sessionId: session }, data);
  assert.deepEqual(
    aliasPage.entries.map((entry) => entry.inputId),
    [aliased],
  );
  const { stdout } = await run(
    process.execPath,
    [cli, "history", "--queue", "--session", session],
    {
      cwd: workspace,
      env: { ...process.env, CODANT_DATA_DIR: data, NODE_DISABLE_COMPILE_CACHE: "1" },
      timeout: 20_000,
    },
  );
  assert.equal(
    stdout.replaceAll("\r\n", "\n"),
    [
      "Saved queue for this workspace (read-only)",
      `"${session}" ${a} r1 | accepted | task unknown | physical unknown | adoption none | "accepted original"`,
      `"${session}" ${b} r1 | paused | task none | physical none | adoption none | "paused\\nwith bidi \\u{202e}"`,
      "",
    ].join("\n"),
  );
  assert.deepEqual(await readdir(inputs), ["input-queue.sqlite"]);
  assert.deepEqual(await readdir(data), ["inputs"]);
  assert.equal(digest(await readFile(store)), before);

  const sidecar = store + "-journal";
  await writeFile(sidecar, "isolated sidecar evidence", { flag: "wx", mode: 0o600 });
  await assert.rejects(
    readOfflineQueueHistory(workspace, {}, data),
    /saved queue could not be read/u,
  );
  assert.equal(await readFile(sidecar, "utf8"), "isolated sidecar evidence");
  assert.equal(digest(await readFile(store)), before);
});

test("offline queue inspection leaves a missing store absent", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "codant-queue-offline-missing-"));
  const missing = join(fixture, "not-created");
  await assert.rejects(
    readOfflineQueueHistory(fixture, {}, missing),
    /saved queue could not be read/u,
  );
  await assert.rejects(lstat(missing), { code: "ENOENT" });
});

test("live saved queue binds original content and opaque pages to the confirmed observation", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "codant-live-saved-queue-"));
  const [workspace, foreign] = await Promise.all(
    ["workspace", "foreign"].map(async (name) => {
      const path = join(fixture, name);
      await mkdir(path, { mode: 0o700 });
      return captureWriteRoot(path);
    }),
  );
  const database = new DatabaseSync(":memory:");
  try {
    initializeQueueStore(database);
    const queueDatabase = {
      database,
      transaction(write) {
        database.exec("BEGIN IMMEDIATE");
        try {
          const value = write(database);
          database.exec("COMMIT");
          return value;
        } catch (error) {
          if (database.isTransaction) database.exec("ROLLBACK");
          throw error;
        }
      },
      observeQueueChanges: () => () => undefined,
      observeUnavailable: () => () => undefined,
      publishQueueChange() {},
    };
    const journal = new SessionQueueJournal(queueDatabase);
    const original = "original-session-without-standard-history";
    const active = "live-session-in-workspace";
    const foreignInput = add(
      journal,
      original,
      0,
      foreign,
      "foreign input",
      "paused",
      "none",
      "none",
    );
    for (let i = 0; i < 19; i++)
      add(journal, "other-session", i, foreign, "foreign record", "paused", "none", "none");
    const a = add(
      journal,
      original,
      1,
      workspace,
      "unconfirmed predecessor",
      "accepted",
      "unknown",
      "unknown",
    );
    const bodyText = "原草稿\nreadonly original";
    const b = add(journal, original, 2, workspace, bodyText, "paused", "none", "none");
    const before = database.prepare("SELECT COUNT(*) AS events FROM input_events").get().events;
    let root = workspace;
    const connects = (supportsSaved = true) => {
      let connected = true;
      let reply;
      const fail = (code, message) => {
        const error = new Error(message);
        reply.reject(Object.assign(error, { code }));
      };
      const requests = new SessionQueueRequests({
        runtime: {
          sessions: {
            status: (sessionId) => {
              assert.equal(
                sessionId,
                active,
                "a saved input does not create or attach its original session",
              );
              return { sessionId, permissionMode: "confirm" };
            },
            inputSource: (sessionId) => ({ ...root, sessionId }),
            observe: () => () => undefined,
            activity: () => undefined,
          },
          approvals: {
            assertInteractiveOwner: () => assert.fail("saved read acquired write control"),
          },
        },
        coordinator: { ready: true, disconnect: async () => undefined },
        ownerId: randomUUID(),
        instanceId: "daemon-instance",
        protocolVersion: "0.14",
        nonInteractive: true,
        accepting: true,
        stopping: false,
        queue: {
          admission: { journal },
          database: queueDatabase,
          frames: { acquire: () => () => undefined },
        },
        run: (operation, onFailure) => void operation().catch(onFailure),
        send(value, complete) {
          complete?.();
          reply.resolve(value.result);
          return true;
        },
        fail: (_id, code, message, complete) => {
          complete?.();
          fail(code, message);
        },
        failOperation: (_id, error, complete) => {
          complete?.();
          reply.reject(error);
        },
        close: () => {
          connected = false;
        },
      });
      let savedCalls = 0;
      const call = (method, params) =>
        new Promise((resolve, reject) => {
          reply = { resolve, reject };
          if (method === "session/inputSaved") {
            savedCalls++;
            if (!supportsSaved) {
              fail(-32601, "Method not found");
              return;
            }
          }
          assert.equal(requests.handle(randomUUID(), method, params), true);
        });
      const client = createSessionQueueClient({
        supportsInputQueue: true,
        interactive: false,
        isCurrent: () => connected,
        call,
        getRpcError: (error) => (typeof error.code === "number" ? { code: error.code } : undefined),
      });
      return { client, call, requests, savedCalls: () => savedCalls };
    };

    const first = connects(),
      second = connects(),
      old = connects(false);
    const firstAck = await first.client.observe(active);
    const secondAck = await second.client.observe(active);
    const oldAck = await old.client.observe(active);
    const scope = { scopeSessionId: active, subscriptionId: firstAck.subscriptionId };
    const query = { ...scope, view: "list" };
    await assert.rejects(second.call("session/inputSaved", query), /confirmed observation/u);
    await assert.rejects(first.call("session/inputSaved", { ...query, workspace: foreign.path }));
    const empty = await first.client.saved(query);
    assert.deepEqual(empty.entries, []);
    assert.ok(empty.nextCursor);
    await assert.rejects(
      second.call("session/inputSaved", {
        ...query,
        subscriptionId: secondAck.subscriptionId,
        cursor: empty.nextCursor,
      }),
      /another observation/u,
    );
    const page = await first.client.saved({ ...query, cursor: empty.nextCursor });
    assert.deepEqual(
      page.entries.map((item) => [
        item.inputId,
        item.delivery,
        item.taskOutcome,
        item.physicalState,
      ]),
      [
        [a, "accepted", "unknown", "unknown"],
        [b, "paused", "none", "none"],
      ],
    );
    const entry = page.entries[1];
    const content = {
      ...scope,
      view: "content",
      sessionId: original,
      inputId: entry.inputId,
      revision: entry.revision,
      sha256: entry.contentSha256,
      offset: 0,
    };
    await assert.rejects(
      first.client.saved({ ...content, inputId: foreignInput }),
      /workspace or saved revision/u,
    );
    await assert.rejects(
      first.client.saved({ ...content, revision: 2 }),
      /workspace or saved revision/u,
    );
    const reader = createSessionQueueBodyClient(first.client);
    assert.equal((await reader.readSaved(page, entry)).text, bodyText);

    if (process.platform === "win32" && /^[a-z]:\\/iu.test(workspace.path)) {
      const alternateDrive = workspace.path.replace(/^[a-z]/iu, (drive) =>
        drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase(),
      );
      const sameDirectory = captureWriteRoot(alternateDrive);
      assert.notEqual(sameDirectory.path, workspace.path);
      assert.equal(sameDirectory.entity, workspace.entity);
      const aliasedDirectoryName = { ...sameDirectory, path: join(fixture, "WORKSPACE") };
      for (const [source, expected] of [
        [sameDirectory, [a, b]],
        [aliasedDirectoryName, []],
      ]) {
        root = source;
        const peer = connects();
        try {
          const { subscriptionId } = await peer.client.observe(active);
          const query = { view: "list", scopeSessionId: active, subscriptionId };
          const firstPage = await peer.client.saved(query);
          const page = await peer.client.saved({ ...query, cursor: firstPage.nextCursor });
          assert.deepEqual(
            page.entries.map(({ inputId }) => inputId),
            expected,
          );
          if (expected.length > 0)
            assert.equal(
              (await createSessionQueueBodyClient(peer.client).readSaved(page, page.entries[1]))
                .text,
              bodyText,
            );
        } finally {
          await peer.requests.dispose();
        }
      }
    }

    root = foreign;
    await assert.rejects(
      second.client.saved({ ...query, subscriptionId: secondAck.subscriptionId }),
      /source is missing, changed or unconfirmed/u,
    );
    await assert.rejects(first.client.saved(content), /source is missing, changed or unconfirmed/u);
    root = workspace;
    const oldQuery = { ...query, subscriptionId: oldAck.subscriptionId };
    assert.equal(await old.client.saved(oldQuery), undefined);
    assert.equal(await old.client.saved(oldQuery), undefined);
    assert.equal(old.savedCalls(), 1);
    await first.client.unobserve({ sessionId: active, subscriptionId: firstAck.subscriptionId });
    await assert.rejects(reader.readSaved(page, entry), /observation is no longer current/u);
    assert.equal(
      database.prepare("SELECT COUNT(*) AS events FROM input_events").get().events,
      before,
    );
    assert.equal(journal.metadata(original, b).delivery, "paused");
    await Promise.all([first, second, old].map(({ requests }) => requests.dispose()));
  } finally {
    database.close();
  }
});
