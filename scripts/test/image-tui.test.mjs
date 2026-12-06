import assert from "node:assert/strict";
import test from "node:test";
import { withImageTuiRoot, diagnosticImageTuiError } from "./fixtures/image-tui-profile.mjs";
import { tinyImages } from "./fixtures/image-runtime-data.mjs";

test(
  "DDD26 D1: actual Root first-use images and original typed receipt",
  { timeout: 12000 },
  async (t) => {
    await withImageTuiRoot(t, async ({ mount }) => {
      await mount(
        "first-use-images",
        async (ctx) => {
          await ctx.wait(
            () => ctx.daemon?.state.status === "connected" && ctx.calls("model/list").length === 1,
          );
          const one = await ctx.addImage("ordinary", tinyImages[0], "low");
          assert.equal(one.mime, "image/png");
          assert.equal(one.detail, "low");
          assert.equal(one.dataB64, tinyImages[0].dataB64);
          await ctx.frame("file-badge", ["待发图片 1/4", "ordinary.png", "1KiB low", "Ctrl+D"]);
          await ctx.command("/image detail 1 original");
          assert.equal(ctx.attachments()[0].detail, "original");
          await ctx.key("d", { ctrl: true, eventType: "release" });
          assert.equal(ctx.attachments().length, 1);
          await ctx.key("d", { ctrl: true });
          assert.equal(ctx.attachments().length, 0);
          await ctx.frame("removed-badge", [], ["待发图片"]);
          const original = await ctx.addImage("image-only", tinyImages[0], "high");
          assert.equal(ctx.daemon.state.sessionId, undefined);
          assert.equal(ctx.sends().length, 0);
          ctx.peer.release(ctx.peer.initialModelHold, {
            result: { models: [{ alias: "finite-model", isDefault: true }] },
          });
          await ctx.wait(() => ctx.daemon.state.sessionId !== undefined && !ctx.daemon.state.busy);
          assert.equal(
            ctx.attachments()[0],
            original,
            "Initial session creation must preserve the captured draft",
          );
          assert.equal(ctx.sends().length, 0);
          const request = ctx.peer.hold("session/send", (params) => {
            assert.equal(params.text, "请描述并分析这些图片。");
            assert.equal(params.intent, "message");
            assert.equal(params.images.length, 1);
            assert.equal(params.images[0].detail, "high");
            assert.equal(params.images[0].dataB64, original.dataB64);
          });
          await ctx.setDraft("");
          await ctx.key("", { return: true });
          await ctx.wait(() => request.request !== undefined);
          assert.equal(ctx.sends().length, 1);
          assert.ok(ctx.calls("session/input/append").length > 0);
          assert.equal(
            ctx.attachments().length,
            1,
            "Original first-use image must remain before its receipt",
          );
          assert.equal(ctx.attachments()[0], original);
          const accepted = ctx.peer.receipt(request);
          ctx.peer.notify("session/taskAccepted", accepted);
          await ctx.wait(() => ctx.attachments().length === 0);
          ctx.peer.release(request, {
            result: { status: "completed", receipt: accepted, reply: "ordinary image-only reply" },
          });
          await ctx.wait(() => !ctx.daemon.state.busy);
          assert.equal(ctx.peer.pool.retainedBytes, 0);
          await ctx.frame(
            "image-only-receipt",
            ["请描述并分析这些图片。", "ordinary image-only reply"],
            ["待发图片"],
          );
        },
        {
          setup(peer) {
            peer.initialModelHold = peer.hold("model/list");
          },
        },
      );
    }).catch((error) => diagnosticImageTuiError(t, error));
  },
);

test(
  "DDD26 D2: actual Root capture failure, capacity and visible badge",
  { timeout: 12000 },
  async (t) => {
    await withImageTuiRoot(t, async ({ mount }) => {
      await mount("capture-failure-and-cap", async (ctx) => {
        await ctx.wait(() => ctx.daemon?.state.sessionId !== undefined && !ctx.daemon.state.busy);
        const original = await ctx.addImage("kept", tinyImages[0], "auto");
        await ctx.setDraft("ordinary text kept after failed clipboard");
        ctx.clipboard.plan({
          error: Object.assign(new Error("finite missing clipboard tool"), { code: "ENOENT" }),
          code: 1,
        });
        await ctx.key("v", { ctrl: true });
        await ctx.wait(() => !ctx.imageDraft.capturing && ctx.clipboard.children.length === 1);
        assert.equal(ctx.attachments()[0], original);
        assert.equal(ctx.draft(), "ordinary text kept after failed clipboard");
        await ctx.frame("clipboard-failure-keeps-draft", [
          "kept.png",
          "未找到剪贴板工具",
          "/image",
        ]);
        ctx.clipboard.plan({ bytes: Buffer.from(tinyImages[0].dataB64, "base64") });
        await ctx.key("v", { ctrl: true });
        await ctx.wait(() => !ctx.imageDraft.capturing && ctx.attachments().length === 2);
        assert.equal(ctx.attachments()[1].name, "剪贴板截图");
        assert.equal(ctx.clipboard.children[1].physicalClosed, true);
        const gate = ctx.ports.defer(),
          path = ctx.seedImage("held-capture", tinyImages[0], { gate });
        await ctx.command("/image " + path);
        await ctx.wait(() => ctx.files.handles.at(-1)?.readCalls === 1);
        await ctx.setDraft("capture is not a submission");
        const sends = ctx.sends().length;
        await ctx.key("", { return: true });
        assert.equal(ctx.sends().length, sends);
        assert.equal(ctx.draft(), "capture is not a submission");
        assert.equal(ctx.attachments().length, 2);
        await ctx.frame("capture-blocks-enter", ["图片仍在采集", "原稿保留", "待发图片 2/4"]);
        gate.resolve();
        await ctx.wait(() => !ctx.imageDraft.capturing && ctx.attachments().length === 3);
        await ctx.addImage("fourth", tinyImages[0], "high");
        const before = ctx.files.calls.length,
          beforeImages = Array.from(ctx.attachments());
        await ctx.command("/image /image-session/work/not-read-fifth.png");
        assert.equal(ctx.files.calls.length, before, "Fifth image must not dispatch acquisition");
        assert.deepEqual(Array.from(ctx.attachments()), beforeImages);
        await ctx.resize(45, 14);
        await ctx.frame("narrow-four-badge", ["待发图片 4/4"]);
        await ctx.command("/image remove 2");
        assert.equal(ctx.attachments().length, 3);
        assert.ok(!ctx.attachments().includes(beforeImages[1]));
        await ctx.frame("explicit-remove", ["待发图片 3/4"]);
      });
    }).catch((error) => diagnosticImageTuiError(t, error));
  },
);

test(
  "DDD26 D3: actual Root late capture and original unknown receipt",
  { timeout: 12000 },
  async (t) => {
    await withImageTuiRoot(t, async ({ mount }) => {
      await mount("late-capture-and-receipt", async (ctx) => {
        await ctx.wait(() => ctx.daemon?.state.sessionId !== undefined && !ctx.daemon.state.busy);
        const gate = ctx.ports.defer(),
          path = ctx.seedImage("old-scene", tinyImages[0], { gate });
        await ctx.command("/image " + path);
        await ctx.wait(() => ctx.files.handles.at(-1)?.readCalls === 1);
        ctx.peer.reply("session/start", { sessionId: "next-session" });
        await ctx.command("/new");
        await ctx.wait(
          () => ctx.daemon.state.sessionId === "next-session" && !ctx.daemon.state.busy,
        );
        gate.resolve();
        await ctx.wait(() => !ctx.imageDraft.capturing);
        assert.equal(ctx.attachments().length, 0);
        assert.equal(ctx.files.handles.at(-1).closed, true);
        const original = await ctx.addImage("original-send", tinyImages[0], "low");
        const request = ctx.peer.hold("session/send");
        await ctx.setDraft("original image question");
        await ctx.key("", { return: true });
        await ctx.wait(() => request.request !== undefined);
        assert.equal(request.request.params.images[0].dataB64, original.dataB64);
        const newer = await ctx.addImage("newer-draft", tinyImages[0], "original");
        await ctx.setDraft("newer ordinary question stays");
        const accepted = ctx.peer.receipt(request);
        ctx.peer.notify("session/taskAccepted", accepted);
        await ctx.wait(() => ctx.attachments().length === 1);
        assert.equal(ctx.attachments()[0], newer);
        assert.equal(ctx.draft(), "newer ordinary question stays");
        ctx.peer.release(request, {
          result: { status: "completed", receipt: accepted, reply: "original late reply" },
        });
        await ctx.wait(() => !ctx.daemon.state.busy);
        await ctx.frame("late-receipt-newer-draft", [
          "newer-draft.png",
          "original",
          "newer ordinary question stays",
          "待发图片 1/4",
        ]);
        const unknown = ctx.peer.hold("session/send");
        await ctx.key("", { return: true });
        await ctx.wait(() => unknown.request !== undefined);
        ctx.peer.release(unknown, {
          error: { code: -32603, message: "finite final acknowledgement lost" },
        });
        await ctx.wait(() => ctx.text().includes("图片提交结果未知"));
        const count = ctx.sends().length;
        await ctx.key("", { return: true });
        await ctx.flush();
        assert.equal(ctx.sends().length, count);
        assert.equal(ctx.attachments()[0], newer);
        assert.equal(ctx.draft(), "newer ordinary question stays");
        await ctx.frame("unknown-no-replay", ["图片提交结果未知", "不会自动重发", "待发图片 1/4"]);
      });
    }).catch((error) => diagnosticImageTuiError(t, error));
  },
);

test(
  "DDD26 D4: actual Root parallel images and original local queue",
  { timeout: 12000 },
  async (t) => {
    await withImageTuiRoot(t, async ({ mount }) => {
      await mount("parallel-and-known-queue", async (ctx) => {
        await ctx.wait(() => ctx.daemon?.state.sessionId !== undefined && !ctx.daemon.state.busy);
        const original = await ctx.addImage("parallel-image", tinyImages[0], "original");
        ctx.peer.reply("scheduler/status", {
          source: "runtime",
          enabled: true,
          maxParallelAnts: 1,
          maxTurnsPerSubtask: 1,
          thresholdPersist: false,
          stopped: false,
          failed: false,
          observedAt: 1,
          threshold: {
            loaded: true,
            source: "finite",
            unsaved: false,
            pendingSaves: 0,
            saveFailed: false,
          },
        });
        const first = ctx.peer.hold("session/send", (params) => {
          assert.equal(params.text, "ordinary parallel image question");
          assert.equal(params.intent, "parallel");
          assert.equal(params.images.length, 1);
          assert.equal(params.images[0].detail, "original");
          assert.equal(params.images[0].dataB64, original.dataB64);
        });
        await ctx.command("/task ordinary parallel image question");
        await ctx.wait(() => first.request !== undefined);
        const accepted = ctx.peer.receipt(first);
        ctx.peer.notify("session/taskAccepted", accepted);
        await ctx.wait(() => ctx.attachments().length === 0 && ctx.draft() === "");
        const queuedImage = await ctx.addImage("queued-image", tinyImages[0], "low");
        const queued = ctx.peer.hold("session/send", (params) => {
          assert.equal(params.text, "ordinary queued image question");
          assert.equal(params.images.length, 1);
          assert.equal(params.images[0].dataB64, queuedImage.dataB64);
          assert.equal(params.images[0].detail, "low");
        });
        await ctx.setDraft("ordinary queued image question");
        await ctx.key("", { return: true });
        await ctx.wait(() => ctx.attachments().length === 0 && ctx.draft() === "");
        assert.equal(
          ctx.sends().length,
          1,
          "Known local FIFO handoff must not dispatch before original turn settles",
        );
        await ctx.frame("known-queue-clears-original", ["排队"], ["待发图片"]);
        ctx.peer.release(first, {
          result: { status: "completed", receipt: accepted, reply: "parallel image reply" },
        });
        await ctx.wait(() => queued.request !== undefined);
        const queueReceipt = ctx.peer.receipt(queued);
        ctx.peer.release(queued, {
          result: { status: "completed", receipt: queueReceipt, reply: "queued image reply" },
        });
        await ctx.wait(() => !ctx.daemon.state.busy);
        assert.equal(ctx.sends().length, 2);
        assert.equal(ctx.peer.pool.retainedBytes, 0);
        await ctx.frame(
          "parallel-queue-receipts",
          ["parallel image reply", "queued image reply"],
          ["待发图片"],
        );
      });
    }).catch((error) => diagnosticImageTuiError(t, error));
  },
);

test(
  "DDD26 D5: actual Root old daemon retains the original image draft",
  { timeout: 12000 },
  async (t) => {
    await withImageTuiRoot(t, async ({ mount }) => {
      await mount(
        "old-daemon-retains-images",
        async (ctx) => {
          await ctx.wait(() => ctx.daemon?.state.sessionId !== undefined && !ctx.daemon.state.busy);
          const original = await ctx.addImage("old-compatible-draft", tinyImages[0], "high");
          await ctx.setDraft("old daemon image question");
          await ctx.key("", { return: true });
          await ctx.wait(() => ctx.text().includes("图片") && ctx.text().includes("升级"));
          assert.equal(ctx.sends().length, 0);
          assert.equal(ctx.calls("session/input/open").length, 0);
          assert.equal(ctx.calls("session/input/append").length, 0);
          assert.equal(ctx.calls("session/input/close").length, 0);
          assert.equal(ctx.attachments()[0], original);
          assert.equal(ctx.draft(), "old daemon image question");
          await ctx.frame("unsupported-image-keeps-draft", [
            "old-compatible-draft.png",
            "待发图片 1/4",
            "升级",
          ]);
        },
        { version: "0.9" },
      );
    }).catch((error) => diagnosticImageTuiError(t, error));
  },
);
