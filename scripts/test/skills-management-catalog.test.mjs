// DDD22 S6 A NEW. Actual SkillBrowser and SkillClient/Zod; all RPCs are finite in-memory replies.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSkillManagementFixture } from "./fixtures/skills-management-loader.mjs";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const workspaceRoot = "/fixture/codant-project";
const plain = (value) => JSON.parse(JSON.stringify(value));
const record = (name, scope = "project", extra = {}) => ({
  kind: "skill",
  recordId: digest(scope + "/" + name),
  name,
  scope,
  description: "完整多行描述 😀\n" + "说明内容 ".repeat(130) + "尾部描述证据",
  shortDescription: "简短描述",
  license: "Apache-2.0\n许可证尾部",
  compatibility: "当前工作区",
  metadata: { owner: "fixture", detail: "元数据完整值" },
  allowedTools: "read_file bash (声明不授予权限)",
  allowImplicit: false,
  sourcePath: `/fixture/${scope}/${name}/SKILL.md`,
  resourceRoot: `/fixture/${scope}/${name}`,
  sourceVersion: {
    dev: "1",
    ino: "2",
    size: "3000",
    mtimeNs: "4000",
    ctimeNs: "5000",
    bytes: 512,
    digest: digest("prefix"),
  },
  status: "active",
  enabled: true,
  configuredDisabled: false,
  ...extra,
});
const diagnostic = {
  kind: "diagnostic",
  scope: "user",
  phase: "metadata",
  code: "permission",
  path: "/fixture/user/broken/SKILL.md",
  name: "broken",
};
const page = (data, extra = {}) => ({
  version: digest("version-one"),
  configVersion: "1",
  globalEnabled: true,
  complete: true,
  namespaces: ["project", "user", "builtin"].map((scope) => ({ scope, enumerated: true })),
  data,
  ...extra,
});
const checkCatalog = (cursor) => (params) =>
  assert.deepEqual(plain(params), {
    workspaceRoot,
    ...(cursor === undefined ? {} : { cursor }),
    limit: 20,
  });

test(
  "DDD22 S6 A: complete catalog, bounded navigation and acknowledged owner-bound setting",
  { timeout: 15000 },
  async () => {
    const h = await createSkillManagementFixture();
    let primary;
    try {
      const p = h.peer();
      let publications = 0;
      const browser = new h.browser.SkillBrowser(p.transport, workspaceRoot, () => {
        assert.ok(++publications < 512);
      });
      const project = record("shared"),
        covered = record("shared", "user", { status: "overridden", enabled: false });
      const disabled = record("off", "project", {
        status: "disabled",
        enabled: false,
        configuredDisabled: true,
        runtimeOverride: false,
      });
      const unknown = record("unknown", "project", { status: "unconfirmed", enabled: false });
      const initial = page([project, covered, disabled, unknown, diagnostic]);
      p.plan("skills/catalog", initial, checkCatalog());
      await browser.home();
      assert.equal(browser.state.stale, false);
      assert.equal(browser.state.loading, false);
      assert.deepEqual(plain(browser.state.catalog), initial);
      browser.move(1);
      assert.equal(browser.selected.recordId, covered.recordId);
      assert.notEqual(h.browser.skillItemId(project), h.browser.skillItemId(covered));
      browser.open();
      assert.equal(browser.state.mode, "detail");
      assert.equal(browser.state.detail.sourcePath, covered.sourcePath);
      assert.match(browser.state.detail.description, /尾部描述证据$/);
      assert.deepEqual(plain(browser.state.detail.metadata), covered.metadata);
      browser.scroll(9999, 180, 5);
      assert.equal(browser.state.scroll, 175);
      browser.scroll(-9999, 180, 5);
      assert.equal(browser.state.scroll, 0);
      browser.back();
      assert.equal(browser.state.mode, "catalog");
      assert.equal(browser.selected.recordId, covered.recordId);
      const blockedStart = h.state.calls.length;
      await browser.toggle();
      assert.equal(h.state.calls.length, blockedStart);
      browser.move(2);
      assert.equal(browser.selected.status, "unconfirmed");
      await browser.toggle();
      browser.move(1);
      browser.open();
      assert.equal(browser.state.detail.kind, "diagnostic");
      assert.equal(h.browser.skillItemId(diagnostic), h.browser.skillItemId({ ...diagnostic }));
      await browser.toggle();
      assert.equal(h.state.calls.length, blockedStart);
      browser.back();
      browser.move(-99);
      assert.equal(browser.selected.recordId, project.recordId);

      const originalPage = browser.state.catalog,
        hold = p.hold("skills/catalog", checkCatalog());
      const reading = browser.load();
      assert.equal(browser.state.loading, true);
      assert.equal(browser.state.catalog, originalPage);
      browser.open();
      assert.equal(browser.state.mode, "catalog");
      await browser.toggle();
      assert.equal(h.state.calls.length, blockedStart + 1);
      hold.resolve(initial);
      await reading;
      assert.equal(browser.state.loading, false);
      p.fail("skills/catalog", new Error("bounded catalog read failure"));
      await browser.load();
      assert.equal(browser.state.catalog.data[0].recordId, project.recordId);
      assert.equal(browser.state.stale, true);
      assert.match(browser.state.notice, /bounded catalog read failure/);
      p.plan("skills/catalog", initial, checkCatalog());
      await browser.retry();
      assert.equal(browser.state.stale, false);

      p.plan(
        "skills/catalog",
        page([project, unknown, diagnostic], {
          complete: false,
          namespaces: [
            { scope: "project", enumerated: true },
            { scope: "user", enumerated: false },
            { scope: "builtin", enumerated: true },
          ],
        }),
      );
      await browser.home();
      assert.equal(browser.state.catalog.complete, false);
      assert.equal(browser.state.catalog.data.length, 3);
      assert.match(browser.state.notice, /不完整/);
      assert.equal(browser.state.catalog.namespaces[1].enumerated, false);
      p.plan("skills/catalog", page([project], { globalEnabled: false }));
      await browser.home();
      const globalOffCalls = h.state.calls.length;
      await browser.toggle();
      assert.equal(h.state.calls.length, globalOffCalls);
      assert.match(browser.state.notice, /全局已关闭/);

      p.plan("skills/catalog", initial);
      await browser.home();
      const setting = p.hold("skills/set", (params) =>
        assert.deepEqual(plain(params), {
          workspaceRoot,
          name: project.name,
          recordId: project.recordId,
          version: initial.version,
          enabled: false,
        }),
      );
      p.plan(
        "skills/catalog",
        page([{ ...project, status: "disabled", enabled: false, runtimeOverride: false }], {
          configVersion: "2",
        }),
        checkCatalog(),
      );
      const changing = browser.toggle();
      assert.equal(browser.state.operating, true);
      assert.equal(browser.selected.enabled, true);
      const whileSetting = h.state.calls.length;
      await browser.toggle();
      await browser.home();
      assert.equal(h.state.calls.length, whileSetting);
      setting.resolve({ ok: true, configVersion: "2" });
      await changing;
      assert.equal(browser.state.operating, false);
      assert.equal(browser.state.stale, false);
      assert.equal(browser.selected.enabled, false);
      assert.equal(browser.selected.runtimeOverride, false);
      assert.equal(browser.state.catalog.configVersion, "2");
      assert.match(browser.state.notice, /设置已确认/);

      p.plan("skills/set", { ok: true, configVersion: "3" });
      p.fail("skills/catalog", new Error("refresh unavailable"));
      await browser.toggle();
      assert.equal(browser.state.operating, false);
      assert.equal(browser.state.stale, true);
      assert.equal(browser.selected.enabled, false);
      assert.match(browser.state.notice, /设置已确认.*refresh unavailable/);
      p.plan("skills/catalog", initial, checkCatalog());
      await browser.retry();
      assert.match(browser.state.notice, /设置已确认/);
      assert.equal(browser.state.stale, false);
      const lostSet = p.hold("skills/set"),
        changingUnknown = browser.toggle();
      lostSet.reject(new Error("write outcome unknown"));
      await changingUnknown;
      assert.equal(browser.selected.enabled, true);
      assert.equal(browser.state.stale, true);
      assert.match(browser.state.notice, /结果未确认.*不自动重试.*write outcome unknown/);
      const unknownCalls = h.state.calls.length;
      await browser.toggle();
      assert.equal(h.state.calls.length, unknownCalls);

      // Page cursors are bounded, but reaching old pages must remain possible via Home.
      p.plan("skills/catalog", page([project], { nextCursor: "page-1" }), checkCatalog());
      await browser.home();
      for (let i = 1; i <= 34; i++) {
        p.plan(
          "skills/catalog",
          page([project], { nextCursor: "page-" + (i + 1) }),
          checkCatalog("page-" + i),
        );
        await browser.load(1);
        assert.ok(browser.state.previous.length <= 32);
      }
      assert.equal(browser.state.previous.length, 32);
      assert.equal(browser.state.evicted, true);
      for (let i = 33; i >= 2; i--) {
        p.plan(
          "skills/catalog",
          page([project], { nextCursor: "page-" + (i + 1) }),
          checkCatalog("page-" + i),
        );
        await browser.load(-1);
      }
      assert.equal(browser.state.previous.length, 0);
      const oldestCalls = h.state.calls.length;
      await browser.load(-1);
      assert.equal(h.state.calls.length, oldestCalls);
      assert.match(browser.state.notice, /Home/);
      p.plan("skills/catalog", page([project], { nextCursor: "page-1" }), checkCatalog());
      await browser.home();
      assert.equal(browser.state.evicted, false);
      assert.equal(browser.state.cursor, undefined);
      const beforeConflict = browser.state.catalog;
      p.plan(
        "skills/catalog",
        page([covered], { version: digest("version-two"), nextCursor: "page-2" }),
        checkCatalog("page-1"),
      );
      await browser.load(1);
      assert.equal(browser.state.catalog, beforeConflict);
      assert.equal(browser.state.cursor, undefined);
      assert.equal(browser.state.stale, true);
      assert.match(browser.state.notice, /版本已变化.*Home/);
      p.plan("skills/catalog", page([covered], { configVersion: "2" }), checkCatalog("page-1"));
      await browser.retry();
      assert.equal(browser.state.catalog, beforeConflict);
      assert.equal(browser.state.stale, true);
      p.plan("skills/catalog", page([covered], { configVersion: "2" }), checkCatalog());
      await browser.home();
      assert.equal(browser.selected.recordId, covered.recordId);
      assert.equal(browser.state.stale, false);
      const terminalCalls = h.state.calls.length;
      await browser.load(1);
      assert.equal(h.state.calls.length, terminalCalls);
      assert.match(browser.state.notice, /末尾/);

      // An old connection cannot publish either a late valid reply or its parse/transport error.
      const q = h.peer(),
        oldRead = p.hold("skills/catalog"),
        oldReading = browser.load();
      const retained = browser.state.catalog;
      p.invalidate();
      browser.bind(q.transport);
      assert.equal(browser.state.stale, true);
      assert.equal(browser.state.catalog, retained);
      q.plan("skills/catalog", page([disabled], { version: digest("fresh") }), checkCatalog());
      await browser.home();
      const freshState = browser.state,
        freshPublications = publications;
      oldRead.resolve(initial);
      await oldReading;
      assert.equal(browser.state, freshState);
      assert.equal(publications, freshPublications);
      q.plan("skills/catalog", { ...initial, extraUnrecognized: true });
      await browser.load();
      assert.equal(browser.state.catalog.data[0].recordId, disabled.recordId);
      assert.equal(browser.state.stale, true);
      q.plan("skills/catalog", initial);
      await browser.home();
      const closeSet = q.hold("skills/set"),
        closingMutation = browser.toggle();
      browser.cancel();
      const closedPublications = publications;
      closeSet.resolve({ ok: true, configVersion: "4" });
      await closingMutation;
      assert.equal(publications, closedPublications);
      assert.equal(browser.state.operating, false);
      assert.equal(browser.state.stale, true);
      q.plan("skills/catalog", initial);
      browser.show();
      await browser.home();
      const reopenSet = q.hold("skills/set"),
        reopenedMutation = browser.toggle();
      browser.cancel();
      browser.show();
      const reopenCalls = h.state.calls.length;
      assert.equal(browser.state.operating, true);
      await browser.home();
      assert.equal(h.state.calls.length, reopenCalls);
      const reopenPublications = publications;
      reopenSet.resolve({ ok: true, configVersion: "5" });
      await reopenedMutation;
      assert.equal(browser.state.operating, false);
      assert.equal(browser.state.stale, true);
      assert.ok(publications > reopenPublications);
      assert.match(browser.state.notice, /刷新/);
      const old = h.peer({ supported: false });
      browser.bind(old.transport);
      const beforeOld = h.state.calls.length;
      await browser.home();
      assert.equal(h.state.calls.length, beforeOld);
      assert.match(browser.state.notice, /协议0\.7/);
      assert.equal(browser.state.catalog.data[0].recordId, project.recordId);
      assert.equal(browser.state.stale, true);
      assert.equal(browser.state.loading, false);
    } catch (error) {
      primary = error;
    }
    let closing;
    try {
      await h.close();
    } catch (error) {
      closing = error;
    }
    if (primary && closing)
      throw new AggregateError(
        [primary, closing],
        "S6 A assertion and original fixture settlement failed",
        { cause: primary },
      );
    if (primary) throw primary;
    if (closing) throw closing;
  },
);
