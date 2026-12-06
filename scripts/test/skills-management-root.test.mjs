// DDD22 S6 C NEW: actual Root/Ink management, complete detail, input ownership and mutation feedback.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { withSkillRoot } from "./fixtures/skills-management-root-profile.mjs";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const row = (name, scope = "project", extra = {}) => ({
  kind: "skill",
  recordId: digest(scope + "/" + name),
  name,
  scope,
  description: "完整描述\n" + "中英文 😀 meaningful description ".repeat(25) + "\n完整描述最后一行",
  shortDescription: "简短完整值",
  license: "许可证完整值",
  compatibility: "兼容性完整值",
  metadata: { origin: "元数据末尾" },
  allowedTools: "read_file 声明末尾",
  allowImplicit: false,
  sourcePath: `D:/fixture/${scope}/${name}/SKILL.md`,
  resourceRoot: `D:/fixture/${scope}/${name}`,
  sourceVersion: {
    dev: "1",
    ino: "2",
    size: "100",
    mtimeNs: "4000",
    ctimeNs: "5000",
    bytes: 64,
    digest: digest("observed-prefix"),
  },
  enabled: true,
  configuredDisabled: false,
  status: "active",
  ...extra,
});
const diag = {
  kind: "diagnostic",
  scope: "user",
  phase: "metadata",
  code: "permission",
  path: "D:/fixture/user/broken/SKILL.md",
  name: "broken",
};
const catalog = (data, extra = {}) => ({
  version: digest("catalog"),
  configVersion: "1",
  globalEnabled: true,
  complete: false,
  namespaces: [
    { scope: "project", enumerated: true },
    { scope: "user", enumerated: false },
    { scope: "builtin", enumerated: true },
  ],
  data,
  ...extra,
});
const ready = (ctx) =>
  ctx.wait(() => ctx.daemon?.state.sessionId !== undefined && !ctx.daemon.state.busy);

test(
  "DDD22 S6 C: actual complete management overlay, accessible details and guarded keyboard/paste",
  { timeout: 30000 },
  async (t) => {
    await withSkillRoot(t, async ({ mount }) => {
      await mount("management", async (ctx) => {
        await ready(ctx);
        const image = await ctx.addImage("retained");
        await ctx.command("/skills invalid");
        assert.equal(ctx.skillPanel.open, false);
        assert.equal(ctx.draft(), "/skills invalid");
        assert.equal(ctx.attachments()[0], image);
        const active = row("shared"),
          overridden = row("shared", "user", { status: "overridden", enabled: false });
        const disabled = row("disabled", "project", {
          status: "disabled",
          enabled: false,
          configuredDisabled: true,
          runtimeOverride: false,
        });
        const firstPage = catalog(
          [
            active,
            overridden,
            disabled,
            row("unknown", "project", { status: "unconfirmed", enabled: false }),
            diag,
            ...Array.from({ length: 15 }, (_, i) => row("other-" + i)),
          ],
          { nextCursor: "next-page" },
        );
        const initial = ctx.peer.hold("skills/catalog", (params) => {
          assert.equal(params.limit, 20);
          assert.equal(params.cursor, undefined);
        });
        await ctx.command("/skills");
        await ctx.wait(() => initial.request !== undefined);
        assert.equal(ctx.skillPanel.open, true);
        assert.equal(ctx.draft(), "/skills");
        assert.equal(ctx.attachments()[0], image);
        const draft = ctx.draft(),
          calls = ctx.peer.state.requests.length;
        await ctx.type("不应进入草稿\n");
        await ctx.key("t");
        await ctx.key("", { return: true });
        assert.equal(ctx.draft(), draft);
        assert.equal(ctx.peer.state.requests.length, calls);
        await ctx.frame("loading", ["技能", "读取"], ["当前范围没有技能"]);
        ctx.peer.release(initial, { result: firstPage });
        await ctx.wait(() => !ctx.skillPanel.browser.state.loading);
        const browser = ctx.skillPanel.browser;
        await ctx.frame("catalog", [
          "技能",
          "全局开启",
          "部分目录",
          "已被覆盖",
          "已停用",
          "来源未确认",
          "诊断",
          "Esc",
        ]);
        assert.equal(ctx.inputState().modelRef.current.skillSelection.id, active.recordId);
        await ctx.key("", { return: true });
        assert.equal(browser.state.mode, "detail");
        await ctx.resize(42, 18);
        await ctx.frame("detail-narrow-head", ["详情", "Esc"]);
        const seen = new Set();
        for (let i = 0; i < 96; i++) {
          seen.add(ctx.text().replace(/\s+/gu, ""));
          const viewport = ctx.inputState().modelRef.current.skillViewport;
          assert.ok(viewport && viewport.capacity > 0);
          if (browser.state.scroll >= Math.max(0, viewport.total - viewport.capacity)) break;
          await ctx.key("", { pageDown: true });
          if (i === 95) assert.fail("Complete detail did not reach its end within bounded pages");
        }
        const all = [...seen].join("");
        for (const expected of [
          "完整描述最后一行",
          "简短完整值",
          "许可证完整值",
          "兼容性完整值",
          "元数据末尾",
          "声明末尾",
          "来源版本",
          "不授予权限",
          "重启恢复配置基线",
        ])
          assert.ok(all.includes(expected), "Actual scrolled detail omitted " + expected);
        await ctx.frame("detail-narrow-tail", ["重启恢复配置基线", "Esc"]);
        await ctx.key("", { home: true });
        assert.equal(browser.state.scroll, 0);
        await ctx.key("", { escape: true });
        assert.equal(browser.state.mode, "catalog");
        assert.equal(browser.selected.recordId, active.recordId);
        await ctx.key("", { downArrow: true });
        await ctx.key("", { return: true });
        assert.equal(browser.state.detail.recordId, overridden.recordId);
        const noSet = ctx.calls("skills/set").length;
        await ctx.key("t");
        assert.equal(ctx.calls("skills/set").length, noSet);
        await ctx.key("", { escape: true });
        await ctx.key("", { downArrow: true });
        await ctx.key("", { downArrow: true });
        await ctx.key("", { downArrow: true });
        await ctx.key("", { return: true });
        assert.equal(browser.state.detail.kind, "diagnostic");
        await ctx.resize(100, 30);
        await ctx.frame("diagnostic", ["目录诊断", "permission", "broken", "Esc"]);
        await ctx.key("", { escape: true });
        const secondPage = catalog([row("after-page")]);
        ctx.peer.reply("skills/catalog", secondPage, (params) =>
          assert.equal(params.cursor, "next-page"),
        );
        await ctx.key("", { pageDown: true });
        await ctx.wait(() => browser.state.catalog?.data[0]?.name === "after-page");
        await ctx.frame("next-page", ["after-page", "Esc"]);
        ctx.peer.reply("skills/catalog", firstPage, (params) =>
          assert.equal(params.cursor, undefined),
        );
        await ctx.key("", { pageUp: true });
        await ctx.wait(() => browser.state.catalog?.data[0]?.name === "shared");
        assert.equal(browser.selected.recordId, active.recordId);

        ctx.peer.notify("approval/request", {
          approvalId: "skill-overlay-approval",
          tool: "fixture_read",
          path: "virtual-only",
        });
        await ctx.advance();
        await ctx.wait(() => ctx.daemon.approval !== undefined);
        const oldSelection = browser.state.selected,
          oldDraft = ctx.draft();
        await ctx.type("审批时不粘贴");
        await ctx.key("t");
        await ctx.key("", { downArrow: true });
        assert.equal(browser.state.selected, oldSelection);
        assert.equal(ctx.calls("skills/set").length, noSet);
        assert.equal(ctx.draft(), oldDraft);
        await ctx.frame("approval-priority", ["fixture_read", "拒绝"]);
        await ctx.key("", { escape: true });
        await ctx.wait(() => ctx.daemon.approval === undefined);
        assert.equal(ctx.calls("approval/respond").at(-1).params.decision, "denied");
        assert.equal(ctx.skillPanel.open, true);
        await ctx.resize(20, 8);
        const invisibleCalls = ctx.calls("skills/set").length;
        await ctx.key("t");
        await ctx.key("", { return: true });
        assert.equal(ctx.calls("skills/set").length, invisibleCalls);
        await ctx.frame("critical-exit", ["Ctrl+C"]);
        await ctx.key("", { escape: true });
        assert.equal(ctx.skillPanel.open, false);
        assert.equal(ctx.draft(), "/skills");
        assert.equal(ctx.attachments()[0], image);
        await ctx.resize(100, 30);
        ctx.peer.reply("skills/catalog", firstPage);
        await ctx.command("/skills");
        await ctx.wait(() => !browser.state.loading && !browser.state.stale);
        const mutation = ctx.peer.hold("skills/set", (params) =>
          assert.equal(params.recordId, active.recordId),
        );
        await ctx.key("t");
        await ctx.wait(() => mutation.request !== undefined);
        const mutationCount = ctx.calls("skills/set").length;
        await ctx.key("t");
        assert.equal(ctx.calls("skills/set").length, mutationCount);
        await ctx.key("", { escape: true });
        assert.equal(ctx.skillPanel.open, false);
        await ctx.command("/skills");
        assert.equal(browser.state.operating, true);
        ctx.peer.release(mutation, { result: { ok: true, configVersion: "2" } });
        await ctx.wait(() => !browser.state.operating);
        assert.equal(browser.state.stale, true);
        await ctx.frame("closed-mutation-settled", ["刷新", "Esc"]);
        ctx.peer.reply(
          "skills/catalog",
          catalog([{ ...active, enabled: false, status: "disabled", runtimeOverride: false }], {
            configVersion: "2",
          }),
        );
        await ctx.key("r");
        await ctx.wait(() => browser.selected?.enabled === false && !browser.state.stale);
        const acknowledged = ctx.peer.hold("skills/set");
        ctx.peer.fail("skills/catalog", "catalog refresh failed");
        await ctx.key("t");
        await ctx.wait(() => acknowledged.request !== undefined);
        ctx.peer.release(acknowledged, { result: { ok: true, configVersion: "3" } });
        await ctx.wait(
          () => browser.state.stale && !browser.state.operating && !browser.state.loading,
        );
        await ctx.frame(
          "acknowledged-refresh-failed",
          ["设置已确认", "catalog refresh failed", "Esc"],
          ["当前范围没有技能"],
        );
        ctx.peer.reply(
          "skills/catalog",
          catalog([active], { globalEnabled: false, configVersion: "3" }),
        );
        await ctx.key("r");
        await ctx.wait(() => !browser.state.stale);
        await ctx.key("t");
        await ctx.frame("global-off", ["全局关闭", "不会更改全局配置", "Esc"]);
        assert.equal(ctx.calls("skills/set").length, mutationCount + 1);
        const oldLoad = ctx.peer.hold("skills/catalog");
        await ctx.key("r");
        await ctx.wait(() => oldLoad.request !== undefined);
        const oldOwner = ctx.daemon.skills,
          sameId = ctx.daemon.state.sessionId;
        assert.equal(oldOwner.isCurrent(), true);
        await ctx.daemon.resumeSession(sameId);
        await ctx.flush();
        assert.equal(ctx.daemon.state.sessionId, sameId);
        assert.equal(oldOwner.isCurrent(), false);
        assert.notEqual(ctx.daemon.skills.owner, oldOwner.owner);
        assert.equal(browser.state.stale, true);
        ctx.peer.release(oldLoad, { result: firstPage });
        await ctx.flush();
        assert.equal(browser.state.catalog.globalEnabled, false);
        ctx.peer.drop();
        await ctx.flush();
        await ctx.frame(
          "disconnected-keeps-page",
          ["全局关闭", "变化", "Esc"],
          ["当前范围没有技能"],
        );
        await ctx.key("", { escape: true });
        assert.equal(ctx.draft(), "/skills");
        assert.equal(ctx.attachments()[0], image);
      });

      await mount("empty-and-unsupported", async (ctx) => {
        await ready(ctx);
        ctx.peer.reply("skills/catalog", catalog([], { complete: true }));
        await ctx.command("/skills");
        await ctx.wait(() => !ctx.skillPanel.browser.state.loading);
        await ctx.frame("true-empty", ["当前范围没有技能", "Esc"]);
        ctx.peer.fail("skills/catalog", "bounded source error");
        await ctx.key("r");
        await ctx.wait(
          () => ctx.skillPanel.browser.state.stale && !ctx.skillPanel.browser.state.loading,
        );
        await ctx.frame("read-failed", ["bounded source error", "Esc"], ["当前范围没有技能"]);
      });
      await mount(
        "unsupported-management",
        async (ctx) => {
          await ready(ctx);
          await ctx.command("/skills");
          await ctx.wait(() => !ctx.skillPanel.browser.state.loading);
          assert.equal(ctx.calls("skills/catalog").length, 0);
          assert.equal(ctx.calls("skills/set").length, 0);
          await ctx.frame("upgrade", ["协议0.7", "升级", "Esc"], ["当前范围没有技能"]);
        },
        { version: "0.5" },
      );
    });
  },
);
