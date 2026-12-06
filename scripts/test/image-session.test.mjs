import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { withImageSessionRuntime } from "./fixtures/image-session-loader.mjs";
import { modelConfig, sizedPng, tinyImages } from "./fixtures/image-runtime-data.mjs";

const MiB = 1024 * 1024;
const png = Buffer.from(tinyImages[0].dataB64, "base64");
const plain = (value) => JSON.parse(JSON.stringify(value));
const realFailure = (error) => error?.name !== "AssertionError";

test("DDD26 B: original image owners, persistent references and selected recovery", async () => {
  await withImageSessionRuntime(async (f) => {
    const { LocalImageInputs } = await f.load("packages/api/src/local-image-input.ts");
    const owner = f.ownImageOwner(new LocalImageInputs());
    f.files.seed("/image-session/work", Buffer.alloc(0), "directory");
    f.files.seed("/image-session/work/misleading.txt", png);
    f.files.planOpen({ readLimit: 17 });
    const captured = await owner.readFile(
      "/image-session/work",
      "misleading.txt",
      undefined,
      "original",
    );
    assert.equal(captured.image.mime, "image/png");
    assert.equal(captured.image.detail, "original");
    assert.equal(captured.image.dataB64, tinyImages[0].dataB64);
    assert.equal(captured.sizeBytes, png.length);
    assert.equal(captured.name, "misleading.txt");
    assert.equal(
      f.files.handles[0].closed,
      true,
      "pixels are returned after the original FD closes",
    );
    assert.ok(f.files.handles[0].readCalls > 1);
    f.files.seed(
      "/image-session/work/outside.png",
      Buffer.alloc(0),
      "symlink",
      "/outside/image.png",
    );
    const before = f.files.handles.length;
    await assert.rejects(owner.readFile("/image-session/work", "outside.png"), realFailure);
    assert.equal(f.files.handles.length, before, "escaped target is refused before open");

    f.files.seed("/image-session/work/changed.png", png);
    f.files.planOpen({
      afterRead: (row) => {
        row.tick++;
      },
    });
    await assert.rejects(owner.readFile("/image-session/work", "changed.png"), realFailure);
    assert.equal(f.files.handles.at(-1).closed, true);
    const gate = f.ports.defer(),
      controller = new AbortController(),
      heldStarts = f.files.handles.length;
    f.files.planOpen({ gate });
    const pending = f.ports.ownPromise(
      owner.readFile("/image-session/work", "misleading.txt", controller.signal),
      "original cancelled image read",
    );
    const outcome = pending.then(
      () => assert.fail("cancelled acquisition delivered pixels"),
      (error) => error,
    );
    await f.until(
      () => f.files.handles.length === heldStarts + 1 && f.files.handles.at(-1).readCalls === 1,
      "same newly opened held file read",
    );
    const reason = f.error("ECANCELED", "original image request");
    controller.abort(reason);
    gate.resolve();
    const cancelled = await outcome;
    assert.equal(cancelled.cause, reason);
    assert.equal(f.files.handles.at(-1).closed, true);
    assert.equal(owner.hasActiveWork, false);
  });

  await withImageSessionRuntime(async (f) => {
    const { ImageFiles, ImageFileFailure } = await f.load("packages/core/src/ant/image-files.ts");
    const { ToolReadOwner, ToolReadFailure } = await f.load("packages/core/src/ant/tool-read.ts");
    const images = f.ownImageOwner(new ImageFiles()),
      reads = f.ownImageOwner(new ToolReadOwner()),
      scope = {};
    f.files.seed("/image-session/close.png", png);
    const io = f.error("EIO", "original read"),
      close = f.error("ECLOSE", "original close");
    f.files.planOpen({ readError: io, closeErrors: [close] });
    let failure;
    try {
      await images.read("/image-session/close.png", scope);
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof ImageFileFailure);
    assert.equal(failure.cause.errors[0], io);
    assert.equal(failure.cause.errors[1], close);
    assert.equal(images.hasActiveWork, true);
    const original = f.files.handles[0];
    assert.equal(original.closed, false);
    assert.throws(
      () => reads.capture(scope, failure, "original read result"),
      (error) => error instanceof ToolReadFailure && error.cause === failure.cause,
    );
    assert.throws(
      () => reads.assertSettled(scope),
      (error) => error instanceof ToolReadFailure,
    );
    assert.throws(
      () => images.read("/image-session/close.png", scope),
      (error) => error instanceof ImageFileFailure,
    );
    assert.equal(f.files.handles.length, 1, "unconfirmed scope cannot open a replacement FD");
    assert.deepEqual(Array.from(await reads.drain()), []);
    assert.equal(original.closed, true);
    assert.equal(original.closeCalls, 2);
    assert.equal(images.hasActiveWork, false);
    assert.equal(reads.hasActiveWork, false);
  });

  await withImageSessionRuntime(async (f) => {
    const { ImageFiles } = await f.load("packages/core/src/ant/image-files.ts");
    const { storeUserImageMessage, hydrateImageMessages } = await f.load(
      "packages/core/src/ant/image-history.ts",
    );
    const { recordOf } = await f.load("packages/core/src/ant/history-record.ts");
    const { ModelViewFiles, saveModelView, readModelView } = await f.load(
      "packages/core/src/ant/model-view.ts",
    );
    const { loadModelHistory, toModelMessages } = await f.load(
      "packages/core/src/ant/history-manager.ts",
    );
    const images = f.ownImageOwner(new ImageFiles()),
      owner = { files: images, scope: {} };
    f.files.seed("/image-session/history", Buffer.alloc(0), "directory");
    const content = f.clone([
      { type: "text", text: "before 中文" },
      { ...tinyImages[0], detail: "high" },
      { type: "text", text: "after 🐜" },
    ]);
    const original = JSON.stringify(content);
    f.files.planOpen({ writeLimit: 19 });
    const stored = await storeUserImageMessage(
      { role: "user", content },
      "source-session",
      "/image-session/history",
      owner,
    );
    assert.equal(JSON.stringify(content), original);
    const reference = stored.contentParts[1].image;
    assert.equal(reference.version, 1);
    assert.equal(reference.sourceSessionId, "source-session");
    assert.match(reference.file, /^[a-f0-9-]{36}\.png$/);
    assert.equal(reference.sha256, createHash("sha256").update(png).digest("hex"));
    assert.equal(reference.sizeBytes, png.length);
    assert.equal(reference.detail, "high");
    const attached = "/image-session/history/attachments/source-session/" + reference.file;
    assert.equal(f.files.handles[0].file, attached);
    assert.equal(f.files.handles[0].mode, "wx");
    assert.equal(f.files.handles[0].syncCalls, 1);
    assert.equal(f.files.handles[0].closed, true);
    const raw = recordOf(stored, "user", { id: "user-record", createdAt: 1 });
    assert.deepEqual(plain(raw.contentParts), plain(stored.contentParts));
    assert.equal(JSON.stringify(raw).includes(tinyImages[0].dataB64), false);
    assert.match(raw.content, /before 中文/);
    assert.match(raw.content, /after 🐜/);
    const rawText = JSON.stringify(raw) + "\n";
    f.files.seed("/image-session/history/source-session.jsonl", Buffer.from(rawText));
    const recovered = await loadModelHistory("/image-session/history", "source-session");
    assert.equal(recovered.persistentView, false);
    assert.equal(recovered.items[0].id, "user-record");
    assert.deepEqual(plain(recovered.items[0].message.contentParts), plain(stored.contentParts));

    const views = new ModelViewFiles();
    f.ports.ownOwner(
      views,
      async () => {
        const failures = await views.drain();
        if (failures.length) throw new AggregateError(failures, "same model-view owner drain");
      },
      () => assert.equal(views.hasUnconfirmedClose, false),
      "actual model-view attachment owner",
    );
    f.files.planOpen();
    const viewRef = await saveModelView(
      "/image-session/history",
      "source-session",
      "/image-session/history/source-session.arc-1.jsonl",
      [stored],
      recovered.items,
      views,
    );
    const viewPath = "/image-session/history/views/" + viewRef.file;
    const viewBytes = f.files.records.get(viewPath).bytes;
    const view = JSON.parse(viewBytes.toString("utf8"));
    assert.equal(view.version, 2);
    assert.equal(viewBytes.includes(Buffer.from(tinyImages[0].dataB64)), false);
    assert.deepEqual(view.history[0].message.contentParts, plain(stored.contentParts));
    f.files.planOpen();
    const restoredView = await readModelView(
      "/image-session/history",
      "source-session",
      viewRef,
      views,
    );
    assert.deepEqual(plain(restoredView[0].message.contentParts), plain(stored.contentParts));
    assert.equal(
      f.files.handles.filter((handle) => handle.file === attached).length,
      1,
      "recovering references does not eagerly read pixels",
    );
    const selected = toModelMessages(restoredView);
    const selectedSnapshot = JSON.stringify(selected);
    f.files.planOpen();
    const hydrated = await hydrateImageMessages(
      selected,
      "resumed-session",
      "/image-session/history",
      owner,
    );
    assert.equal(
      f.files.handles.at(-1).file,
      attached,
      "recovery retains original source-session ownership",
    );
    assert.equal(
      JSON.stringify(selected),
      selectedSnapshot,
      "only request copies gain pixel bytes",
    );
    assert.deepEqual(plain(hydrated[0].content), plain(content));
    f.ports.setConfig(modelConfig());
    const { ModelClient } = await f.load("packages/core/src/model/client.ts");
    const client = new ModelClient({ configFile: f.ports.configPath, fetchImpl: f.ports.fetch }),
      bound = await client.bind("chat");
    await client.adapterFor(bound).complete(bound, { messages: hydrated, tools: [] });
    const blocks = f.ports.image.requests[0].body.messages[0].content;
    assert.equal(blocks[0].text, "before 中文");
    assert.equal(blocks[2].text, "after 🐜");
    assert.equal(blocks[1].image_url.url, "data:image/png;base64," + tinyImages[0].dataB64);
    assert.equal(blocks[1].image_url.detail, "high");
    assert.equal(
      f.files.records.get("/image-session/history/source-session.jsonl").bytes.toString(),
      rawText,
    );
    f.files.replaceBytes(attached, Buffer.from(tinyImages[1].dataB64, "base64"));
    f.files.planOpen();
    await assert.rejects(
      hydrateImageMessages(selected, "resumed-session", "/image-session/history", owner),
      realFailure,
    );
    assert.equal(
      f.ports.image.requests.length,
      1,
      "damaged selected source cannot claim another HTTP delivery",
    );
    assert.equal(JSON.stringify(selected), selectedSnapshot);
    await assert.rejects(
      hydrateImageMessages(
        f.clone([
          {
            role: "user",
            content: "missing text",
            contentParts: [
              {
                type: "imageRef",
                image: { ...reference, file: "ffffffff-ffff-4fff-8fff-ffffffffffff.png" },
              },
            ],
          },
        ]),
        "resumed-session",
        "/image-session/history",
        owner,
      ),
      realFailure,
    );
    assert.equal(f.ports.image.requests.length, 1);
  });

  await withImageSessionRuntime(async (f) => {
    const { ImageFiles } = await f.load("packages/core/src/ant/image-files.ts");
    const { loadModelHistory, toModelMessages } = await f.load(
      "packages/core/src/ant/history-manager.ts",
    );
    const { hydrateImageMessages } = await f.load("packages/core/src/ant/image-history.ts");
    const owner = { files: f.ownImageOwner(new ImageFiles()), scope: {} },
      history = "/image-session/data/sessions";
    for (const directory of [
      "/image-session/data",
      history,
      "/image-session/data/attachments",
      "/image-session/data/attachments/ordinary-session",
      history + "/attachments",
      history + "/attachments/exec-session",
    ])
      f.files.seed(directory, Buffer.alloc(0), "directory");
    const legacy = { file: "0123abcd.png", mime: "image/png", sizeBytes: png.length };
    const ordinaryRaw =
      JSON.stringify({ ts: 1, role: "user", content: "ordinary legacy input", images: [legacy] }) +
      "\n";
    const execRaw =
      JSON.stringify({ source: "exec" }) +
      "\n" +
      JSON.stringify({ ts: 2, role: "user", content: "exec legacy input" }) +
      "\n";
    const contextRaw =
      JSON.stringify({
        role: "system",
        name: "codant_session_context",
        version: 1,
        workspaceRoot: "/image-session/work",
        executionOrigin: "exec",
      }) +
      "\n" +
      JSON.stringify({ ts: 2, role: "user", content: "original context image", images: [legacy] }) +
      "\n";
    f.files.seed(history + "/ordinary-session.jsonl", Buffer.from(ordinaryRaw));
    f.files.seed(history + "/exec-session.jsonl", Buffer.from(execRaw));
    f.files.seed(history + "/context-session.jsonl", Buffer.from(contextRaw));
    f.files.seed("/image-session/data/attachments/ordinary-session/" + legacy.file, png);
    f.files.seed(history + "/attachments/context-session", Buffer.alloc(0), "directory");
    f.files.seed(history + "/attachments/context-session/" + legacy.file, png);
    for (const [id, storage, file] of [
      [
        "ordinary-session",
        undefined,
        "/image-session/data/attachments/ordinary-session/" + legacy.file,
      ],
      ["context-session", "history", history + "/attachments/context-session/" + legacy.file],
    ]) {
      const recovered = await loadModelHistory(history, id),
        reference = recovered.items[0].message.contentParts[1].image;
      assert.equal(reference.version, 0);
      assert.equal(reference.sha256, undefined, "legacy provenance never invents a digest");
      assert.equal(reference.storage, storage);
      assert.equal(reference.sourceSessionId, id);
      if (id === "context-session") assert.equal(recovered.hostContext.executionOrigin, "exec");
      f.files.planOpen();
      const selected = await hydrateImageMessages(
        toModelMessages(recovered.items),
        "new-session",
        history,
        owner,
      );
      assert.equal(selected[0].content[1].dataB64, tinyImages[0].dataB64);
      assert.equal(f.files.handles.at(-1).file, file);
    }
    assert.equal(
      f.files.records.get(history + "/ordinary-session.jsonl").bytes.toString(),
      ordinaryRaw,
    );
    assert.equal(f.files.records.get(history + "/exec-session.jsonl").bytes.toString(), execRaw);
    assert.equal(
      f.files.records.get(history + "/context-session.jsonl").bytes.toString(),
      contextRaw,
    );
    const oldExec = await loadModelHistory(history, "exec-session"),
      oldExecFds = f.files.handles.length;
    assert.equal(oldExec.legacyExecutionOrigin, "exec");
    assert.equal(
      oldExec.items[0].message.contentParts,
      undefined,
      "old source header cannot invent an image reference",
    );
    const oldExecRequest = await hydrateImageMessages(
      toModelMessages(oldExec.items),
      "new-session",
      history,
      owner,
    );
    assert.equal(oldExecRequest[0].content, "exec legacy input");
    assert.equal(f.files.handles.length, oldExecFds);
    const { ModelViewFiles, readModelView } = await f.load("packages/core/src/ant/model-view.ts");
    const views = new ModelViewFiles();
    f.ports.ownOwner(
      views,
      async () => {
        const failures = await views.drain();
        if (failures.length) throw new AggregateError(failures, "original inline-view owner");
      },
      () => assert.equal(views.hasUnconfirmedClose, false),
      "actual legacy model-view owner",
    );
    f.files.seed(history + "/views", Buffer.alloc(0), "directory");
    const inline = [{ type: "text", text: "inline legacy text" }, tinyImages[0]];
    const oldView = {
      version: 1,
      kind: "codant-model-view",
      sessionId: "legacy-view",
      createdAt: 1,
      sourceSnapshot: "legacy-view.arc-1.jsonl",
      input: { algorithm: "sha256-json-v1", hash: "0".repeat(64), messageCount: 1 },
      history: [
        {
          id: "legacy-inline",
          createdAt: 1,
          source: "user",
          message: { role: "user", content: inline },
        },
      ],
    };
    const oldBytes = Buffer.from(JSON.stringify(oldView)),
      oldFile = "legacy-view.00000000-0000-4000-8000-000000000001.json";
    f.files.seed(history + "/views/" + oldFile, oldBytes);
    f.files.planOpen();
    const recoveredInline = await readModelView(
      history,
      "legacy-view",
      f.clone({
        version: 1,
        sessionId: "legacy-view",
        file: oldFile,
        hashAlgorithm: "sha256-utf8-v1",
        hash: createHash("sha256").update(oldBytes).digest("hex"),
        bytes: oldBytes.length,
      }),
      views,
    );
    assert.deepEqual(plain(recoveredInline[0].message.content), plain(inline));
    const noPixelRead = f.files.handles.length;
    const requestInline = await hydrateImageMessages(
      toModelMessages(recoveredInline),
      "new-session",
      history,
      owner,
    );
    assert.deepEqual(plain(requestInline[0].content), plain(inline));
    assert.equal(
      f.files.handles.length,
      noPixelRead,
      "legacy inline pixels require no invented attachment source",
    );
    assert.equal(f.files.records.get(history + "/views/" + oldFile).bytes.equals(oldBytes), true);
  });

  for (const linked of ["attachments", "session"])
    await withImageSessionRuntime(async (f) => {
      const { ImageFiles } = await f.load("packages/core/src/ant/image-files.ts");
      const { persistImage } = await f.load("packages/core/src/ant/image-session.ts");
      const owner = { files: f.ownImageOwner(new ImageFiles()), scope: {} };
      f.files.seed("/image-session/history", Buffer.alloc(0), "directory");
      f.files.seed(
        "/image-session/history/attachments",
        Buffer.alloc(0),
        linked === "attachments" ? "symlink" : "directory",
        "/outside/attachments",
      );
      if (linked === "session")
        f.files.seed(
          "/image-session/history/attachments/source-session",
          Buffer.alloc(0),
          "symlink",
          "/outside/session",
        );
      await assert.rejects(
        persistImage("source-session", f.clone(tinyImages[0]), "/image-session/history", owner),
        realFailure,
      );
      assert.equal(
        f.files.calls.filter((call) =>
          ["mkdir", "open", "fd.write", "fd.writeFile"].includes(call.kind),
        ).length,
        0,
        "existing " + linked + " link is refused before first mutation",
      );
      assert.equal(f.files.handles.length, 0);
    });

  await withImageSessionRuntime(async (f) => {
    const { ImageFiles, ImageFileFailure } = await f.load("packages/core/src/ant/image-files.ts");
    const images = f.ownImageOwner(new ImageFiles()),
      scope = {},
      gate = f.ports.defer();
    const largest = Buffer.from(sizedPng(5 * MiB).dataB64, "base64");
    const pending = [];
    for (let index = 0; index < 4; index++) {
      const file = "/image-session/held-" + index + ".png";
      f.files.seed(file, largest);
      f.files.planOpen({ gate });
      pending.push(f.ports.ownPromise(images.read(file, scope), "original 5MiB concurrent image"));
    }
    await f.until(
      () =>
        f.files.handles.length === 4 && f.files.handles.every((handle) => handle.readCalls === 1),
      "four original charged reads",
    );
    f.files.seed("/image-session/over-capacity.png", png);
    f.files.planOpen();
    await assert.rejects(
      images.read("/image-session/over-capacity.png", scope),
      (error) => error instanceof ImageFileFailure && /20MiB/.test(String(error.cause)),
    );
    assert.equal(f.files.handles[4].readCalls, 0);
    assert.equal(f.files.handles[4].closed, true);
    gate.resolve();
    const read = await Promise.all(pending);
    assert.equal(read.length, 4);
    for (const bytes of read) assert.equal(Buffer.compare(bytes, largest), 0);
    assert.equal(images.hasActiveWork, false);
    assert.ok(f.files.handles.every((handle) => handle.closed));
  });

  await withImageSessionRuntime(async (f) => {
    const { readExecImages } = await f.load("packages/cli/src/exec-input.ts");
    const largest = sizedPng(5 * MiB);
    f.files.seed("/image-session/max.png", Buffer.from(largest.dataB64, "base64"));
    f.files.planOpen();
    const images = await readExecImages(f.clone(["max.png"]), "/image-session");
    assert.equal(images[0].dataB64, largest.dataB64);
    assert.equal(images[0].dataB64.length, 6990508);
    assert.equal(images[0].mime, "image/png");
    assert.equal(f.files.handles[0].closed, true);
    f.files.seed(
      "/image-session/too-big.png",
      Buffer.from(sizedPng(5 * MiB + 1).dataB64, "base64"),
    );
    f.files.planOpen();
    await assert.rejects(
      readExecImages(f.clone(["too-big.png"]), "/image-session"),
      (error) => realFailure(error) && /5MiB/.test(error.message),
    );
    assert.equal(f.files.handles[1].readCalls, 0);
    assert.equal(f.files.handles[1].closed, true);
  });
});
