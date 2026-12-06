// DDD22 S6 B NEW: original Root command -> initializeSession -> sender/FIFO -> actual client frames.
import assert from "node:assert/strict";
import test from "node:test";
import { withSkillRoot } from "./fixtures/skills-management-root-profile.mjs";
const complete = (ctx, plan, reply = "fixture complete") =>
  ctx.peer.release(plan, {
    result: {
      status: "completed",
      reply,
      receipt: ctx.peer.receipt(plan),
    },
  });
const ready = (ctx) =>
  ctx.wait(() => ctx.daemon?.state.sessionId !== undefined && !ctx.daemon.state.busy);

test(
  "DDD22 S6 B: first use, full drafts, FIFO admission and original unknown submission identity",
  { timeout: 30000 },
  async (t) => {
    await withSkillRoot(t, async ({ mount }) => {
      let model, start, mode, first, second, third;
      await mount(
        "first-and-fifo",
        async (ctx) => {
          await ctx.wait(() => model.request !== undefined);
          const image = await ctx.addImage("first");
          const text = "/skill create sample\n第一行  😀\n完整末行";
          await ctx.command(text);
          await ctx.wait(() => start.request !== undefined);
          assert.equal(ctx.draft(), text);
          assert.equal(ctx.attachments()[0], image);
          const preparingIds = ctx.uuidCount();
          await ctx.key("", { return: true });
          assert.equal(ctx.calls("session/start").length, 1);
          assert.equal(ctx.uuidCount(), preparingIds);
          assert.equal(ctx.sends().length, 0);
          ctx.peer.release(start, { result: { sessionId: "fixture-session" } });
          await ctx.wait(() => mode.request !== undefined);
          const modeIds = ctx.uuidCount();
          await ctx.key("", { return: true });
          assert.equal(ctx.uuidCount(), modeIds);
          assert.equal(ctx.sends().length, 0);
          assert.equal(ctx.draft(), text);
          ctx.peer.release(mode, { result: {} });
          await ctx.wait(() => first.request !== undefined);
          assert.equal(first.request.params.text, "$skill-creator sample\n第一行  😀\n完整末行");
          assert.deepEqual(first.request.params.images, [
            { mime: image.mime, dataB64: image.dataB64 },
          ]);
          assert.equal(ctx.draft(), text);
          const attemptedIds = ctx.uuidCount();
          await ctx.key("", { return: true });
          assert.equal(ctx.uuidCount(), attemptedIds);
          assert.equal(ctx.sends().length, 1);
          ctx.peer.notify(
            "session/taskAccepted",
            ctx.peer.receipt(first, { sessionId: "other-session" }),
          );
          await ctx.flush();
          assert.equal(ctx.draft(), text);
          assert.equal(ctx.attachments()[0], image);
          ctx.peer.notify("session/taskAccepted", ctx.peer.receipt(first));
          await ctx.wait(() => ctx.draft() === "" && ctx.attachments().length === 0);
          await ctx.frame("accepted", ["已受理"], ["已触发技能"]);
          ctx.peer.release(model, {
            result: { models: [{ alias: "finite-model", isDefault: true }] },
          });
          await ctx.flush();
          assert.equal(ctx.calls("session/start").length, 1);

          const queuedImage = await ctx.addImage("queued");
          await ctx.command("/skill create-release 队列一\n保留换行");
          await ctx.wait(() => ctx.draft() === "");
          assert.equal(ctx.attachments().length, 0);
          assert.equal(ctx.sends().length, 1);
          await ctx.command("/skill installer 队列二");
          await ctx.wait(() => ctx.draft() === "");
          await ctx.frame("queued", ["本地待发"], ["已触发技能"]);
          assert.equal(ctx.sends().length, 1);
          complete(ctx, first);
          await ctx.wait(() => second.request !== undefined);
          assert.equal(second.request.params.text, "$create-release 队列一\n保留换行");
          assert.deepEqual(second.request.params.images, [
            { mime: queuedImage.mime, dataB64: queuedImage.dataB64 },
          ]);
          assert.equal(third.request, undefined);
          complete(ctx, second);
          await ctx.wait(() => third.request !== undefined);
          assert.equal(third.request.params.text, "$installer 队列二");
          assert.equal(third.request.params.images, undefined);
          complete(ctx, third);
          await ready(ctx);
          assert.equal(new Set(ctx.sends().map((row) => row.params.submissionId)).size, 3);
          assert.ok(ctx.calls("mode/set").some((row) => row.params.mode === "confirm"));
        },
        {
          setup(peer) {
            model = peer.hold("model/list");
            start = peer.hold("session/start");
            mode = peer.hold("mode/set");
            first = peer.hold("session/send");
            second = peer.hold("session/send");
            third = peer.hold("session/send");
          },
        },
      );

      await mount("budget-and-unknown", async (ctx) => {
        await ready(ctx);
        const blocking = ctx.peer.hold("session/send");
        await ctx.command("/skill helper 先执行");
        await ctx.wait(() => blocking.request !== undefined);
        const huge = await ctx.addImage("over-frame", 60 * 1024),
          originalDraft = "/skill helper 忙时完整图文";
        const before = ctx.sends().length;
        await ctx.command(originalDraft);
        await ctx.flush();
        assert.equal(ctx.sends().length, before);
        assert.equal(ctx.draft(), originalDraft);
        assert.equal(ctx.attachments()[0], huge);
        assert.match(ctx.text(), /预算|未发送/);
        await ctx.frame("busy-budget-refused", ["未发送"], ["已触发技能"]);
        const feedback = [];
        await ctx.daemon.submitSkill(
          "schema-invalid",
          Array.from({ length: 5 }, () => ({ mime: "image/png", dataB64: "AA==" })),
          (value) => feedback.push(value),
        );
        assert.equal(feedback.at(-1).phase, "refused");
        assert.equal(ctx.sends().length, before);
        complete(ctx, blocking);
        await ready(ctx);
        assert.equal(ctx.sends().length, before, "Refused busy input was never enqueued");
        assert.equal(ctx.draft(), originalDraft);
        assert.equal(ctx.attachments()[0], huge);
      });

      await mount("unknown-original", async (ctx) => {
        await ready(ctx);
        const uncertain = ctx.peer.hold("session/send"),
          unknownText = "/skill install 本地来源\n完整说明";
        await ctx.command(unknownText);
        await ctx.wait(() => uncertain.request !== undefined);
        assert.equal(uncertain.request.params.text, "$skill-installer 本地来源\n完整说明");
        const originalId = uncertain.request.params.submissionId;
        ctx.peer.release(uncertain, {
          error: { code: -32603, message: "fixture write outcome unknown" },
        });
        await ctx.wait(() => ctx.daemon.state.busy === false);
        assert.equal(ctx.draft(), unknownText);
        const count = ctx.sends().length,
          ids = ctx.uuidCount();
        await ctx.key("", { return: true });
        assert.equal(ctx.sends().length, count);
        assert.equal(ctx.uuidCount(), ids);
        assert.equal(ctx.draft(), unknownText);
        await ctx.frame("unknown-original-id", ["/ants --submission", originalId], ["已触发技能"]);
        await ctx.command("/skill helper 独立新稿");
        await ctx.wait(() => ctx.draft() === "");
        assert.equal(
          ctx.sends().length,
          count,
          "Original held FIFO keeps new independent input locally without retrying old input",
        );
        await ctx.setDraft(unknownText);
        const restoredIds = ctx.uuidCount();
        await ctx.key("", { return: true });
        assert.equal(ctx.uuidCount(), restoredIds);
        assert.equal(ctx.sends().length, count);
        assert.equal(ctx.draft(), unknownText);
        assert.ok(ctx.text().includes(originalId));
      });

      await mount("late-draft", async (ctx) => {
        await ready(ctx);
        const oldImage = await ctx.addImage("old"),
          request = ctx.peer.hold("session/send");
        await ctx.command("/skill helper 原稿");
        await ctx.wait(() => request.request !== undefined);
        const newImage = await ctx.addImage("new");
        await ctx.setDraft("/skill helper 后写的新稿");
        ctx.peer.notify("session/taskAccepted", ctx.peer.receipt(request));
        await ctx.flush();
        assert.equal(ctx.draft(), "/skill helper 后写的新稿");
        assert.deepEqual(ctx.attachments(), [newImage]);
        assert.ok(!ctx.attachments().includes(oldImage));
        complete(ctx, request);
        await ready(ctx);
        const next = ctx.peer.hold("session/send");
        await ctx.key("", { return: true });
        await ctx.wait(() => next.request !== undefined);
        assert.equal(next.request.params.images[0].dataB64, newImage.dataB64);
        complete(ctx, next);
        await ready(ctx);
        assert.equal(ctx.draft(), "");
        assert.equal(ctx.attachments().length, 0);
      });

      let attach;
      await mount(
        "resume-first-use",
        async (ctx) => {
          await ctx.wait(() => attach.request !== undefined);
          await ctx.command("/skill helper 恢复后的首次技能\n续行");
          assert.equal(ctx.sends().length, 0);
          const restoreIds = ctx.uuidCount();
          await ctx.key("", { return: true });
          assert.equal(ctx.uuidCount(), restoreIds);
          assert.equal(ctx.sends().length, 0);
          assert.equal(ctx.calls("session/resume").length, 1);
          assert.equal(ctx.calls("session/attach").length, 1);
          ctx.peer.release(attach, {
            result: { sessionId: "fixture-session", status: "idle", mode: "confirm" },
          });
          await ctx.wait(() => ctx.sends().length === 1);
          await ready(ctx);
          assert.equal(ctx.calls("session/resume").length, 1);
          assert.equal(ctx.calls("session/start").length, 0);
          assert.equal(ctx.sends()[0].params.text, "$helper 恢复后的首次技能\n续行");
          assert.equal(ctx.draft(), "");
        },
        {
          continueLast: true,
          setup(peer) {
            attach = peer.hold("session/attach");
            peer.plan("session/send", (request) => ({
              result: {
                status: "completed",
                reply: "resumed",
                receipt: {
                  version: 1,
                  status: "accepted",
                  sessionId: request.params.sessionId,
                  submissionId: request.params.submissionId,
                  taskId: "resumed-task",
                  rootTaskId: "resumed-task",
                  createdAt: 2000,
                },
              },
            }));
          },
        },
      );

      await mount(
        "older-daemon",
        async (ctx) => {
          await ready(ctx);
          const image = await ctx.addImage("legacy");
          await ctx.command("/skill helper 不降级");
          await ctx.flush();
          assert.equal(ctx.sends().length, 0);
          assert.equal(ctx.draft(), "/skill helper 不降级");
          assert.equal(ctx.attachments()[0], image);
          await ctx.frame("upgrade-keeps-draft", ["升级", "保留"], ["已触发技能"]);
        },
        { version: "0.5" },
      );

      let failedStart;
      await mount(
        "first-use-refused",
        async (ctx) => {
          await ctx.wait(() => failedStart.request !== undefined);
          const text = "/skill helper 首用失败\n原输入";
          await ctx.command(text);
          ctx.peer.release(failedStart, {
            error: { code: -32603, message: "fixture cannot create session" },
          });
          await ctx.wait(() => !ctx.daemon.state.busy);
          assert.equal(ctx.sends().length, 0);
          assert.equal(ctx.draft(), text);
          await ctx.frame("bootstrap-refused", ["未确认", "保留"], ["已触发技能"]);
        },
        {
          setup(peer) {
            failedStart = peer.hold("session/start");
          },
        },
      );

      let staleMode;
      await mount(
        "mode-owner-invalidated",
        async (ctx) => {
          await ctx.wait(() => staleMode.request !== undefined);
          assert.equal(staleMode.request.params.mode, "plan");
          const text = "/skill helper 原模式等待中的技能";
          await ctx.command(text);
          const oldOwner = ctx.daemon.skills,
            sameId = ctx.daemon.state.sessionId;
          ctx.peer.fail("session/resume", "finite same-id restore failure");
          await ctx.daemon.resumeSession(sameId);
          await ctx.flush();
          assert.equal(ctx.daemon.state.sessionId, sameId);
          assert.equal(oldOwner.isCurrent(), false);
          ctx.peer.release(staleMode, { result: {} });
          await ctx.flush();
          await ctx.flush();
          assert.equal(ctx.sends().length, 0);
          assert.equal(ctx.draft(), text);
          assert.equal(ctx.daemon.state.permissionMode, "confirm");
          await ctx.frame("old-mode-cannot-publish", ["confirm"], ["已触发技能"]);
        },
        {
          initialMode: "plan",
          setup(peer) {
            staleMode = peer.hold("mode/set");
          },
        },
      );
    });
  },
);
