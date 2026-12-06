// DDD23 S6 NEW: actual browser/facade/Root sources, finite external IO only.
import assert from "node:assert/strict";
import test from "node:test";
import { withMcpTuiRoot } from "./fixtures/mcp-tui-profile.mjs";
import { installMcpViews } from "./fixtures/mcp-tui-data.mjs";

const managementMethods = new Set([
  "mcp/enable",
  "mcp/disable",
  "mcp/refresh",
  "mcp/reconnect",
  "mcp/reload",
]);
const mutations = (ctx) =>
  ctx.peer.state.requests.filter((row) => managementMethods.has(row.method));
const copied = (value) => JSON.parse(JSON.stringify(value));
function completeFragments(detail) {
  assert.ok(detail.totalFragments > 2 && detail.totalFragments < 16);
  const fragments = [];
  detail.home();
  for (let index = 0; index < detail.totalFragments; index++) {
    assert.equal(detail.fragment, index);
    assert.equal(detail.offsets[index], fragments.join("").length);
    assert.ok(detail.current.length <= 4096);
    assert.ok(!/[\uD800-\uDBFF]$/u.test(detail.current));
    assert.ok(!/^[\uDC00-\uDFFF]/u.test(detail.current));
    fragments.push(detail.current);
    detail.page(1);
  }
  assert.equal(fragments.join(""), detail.text);
  assert.equal(detail.offsets.at(-1), detail.text.length);
  assert.equal(fragments[0].length, 4095);
  assert.ok(fragments[1].startsWith("😀"));
  return detail.text;
}

test(
  "DDD23 S6 A: complete actual browser pages, typed client details and continuous Unicode fragments",
  { timeout: 12000 },
  async (t) => {
    await withMcpTuiRoot(t, async ({ mount, env }) => {
      const { McpBrowser } = await env.loadActual("mcp-browser.ts");
      let data, started;
      await mount(
        "browser-complete",
        async (ctx) => {
          await ctx.wait(() => ctx.daemon?.mcp?.availability === "ready" && started.request);
          assert.equal(ctx.daemon.state.sessionId, undefined);
          const firstClientRequests = ctx.peer.state.requests.length;
          assert.equal(ctx.daemon.mcp.isCurrent(), true);
          const first = await ctx.daemon.mcp.list({ limit: 20 });
          assert.equal(first.data.length, 20);
          assert.equal(first.total, 22);
          assert.equal(mutations(ctx).length, 0);
          assert.ok(ctx.peer.state.requests.length > firstClientRequests);
          ctx.peer.release(started, { result: { sessionId: "fixture-session" } });
          await ctx.wait(() => ctx.daemon.state.sessionId === "fixture-session");
          assert.equal(ctx.daemon.mcp.isCurrent(), true);
          const after = await ctx.daemon.mcp.list({ limit: 20 });
          assert.equal(after.total, 22);

          const browser = new McpBrowser(ctx.daemon.mcp, () => {});
          browser.show();
          assert.equal(await browser.home(), true);
          assert.equal(browser.state.servers.data.length, 20);
          assert.equal(browser.state.servers.total, 22);
          assert.ok(browser.state.servers.nextCursor);
          browser.move(4);
          assert.equal(browser.selectedServer.serverId, "server_4");
          assert.equal(await browser.page(1), true);
          assert.equal(browser.state.servers.data.length, 2);
          assert.equal(browser.state.servers.data[0].serverId, "server_20");
          assert.equal(await browser.page(-1), true);
          browser.move(4);
          assert.equal(await browser.openServer("server_0"), true);
          assert.equal(browser.state.layer, "server");
          const serverDetail = browser.state.detail;
          const serverText = completeFragments(serverDetail);
          assert.deepEqual(JSON.parse(serverText), data.serverView());
          assert.ok(serverText.includes("trusted_configuration_baseline"));
          assert.ok(serverText.includes("http_headers"));
          assert.equal(ctx.calls("mcp/show").length, 2);
          browser.scroll(4, 30, 5);
          const serverBookmark = { fragment: serverDetail.fragment, scroll: serverDetail.scroll };

          assert.equal(await browser.openTools(), true);
          assert.equal(browser.state.layer, "tools");
          assert.equal(browser.state.tools.data.length, 20);
          assert.equal(browser.state.tools.total, 41);
          browser.move(3);
          assert.equal(browser.selectedTool.toolId, "tool_3");
          assert.equal(await browser.page(1), true);
          assert.equal(browser.state.tools.data[0].toolId, "tool_20");
          assert.equal(await browser.page(1), true);
          assert.equal(browser.state.tools.data.length, 1);
          assert.equal(browser.state.tools.data[0].toolId, "tool_40");
          assert.equal(await browser.page(-1), true);
          browser.move(3);
          assert.equal(browser.selectedTool.toolId, "tool_23");
          assert.equal(await browser.openTool(), true);
          const toolDetail = browser.state.detail;
          const toolText = completeFragments(toolDetail);
          assert.deepEqual(JSON.parse(toolText), data.toolView("tool_23"));
          assert.ok(toolText.includes("完整元数据尾部"));
          assert.equal(ctx.calls("mcp/tool").length, 2);
          await browser.back();
          assert.equal(browser.state.layer, "tools");
          assert.equal(browser.selectedTool.toolId, "tool_23");
          assert.equal(browser.state.tools.cursor, "tools-page-20");
          await browser.back();
          assert.equal(browser.state.layer, "server");
          assert.equal(browser.state.detail.fragment, serverBookmark.fragment);
          assert.equal(browser.state.detail.scroll, serverBookmark.scroll);
          await browser.back();
          assert.equal(browser.state.layer, "servers");
          assert.equal(browser.selectedServer.serverId, "server_4");
          assert.ok(data.servers[0].name.includes("\u001b[31m"));

          data.servers[0].status = "auth_required";
          data.servers[0].inspectionOnly = true;
          delete data.servers[0].counts;
          assert.equal(await browser.home(), true);
          assert.equal(browser.state.servers.data[0].status, "auth_required");
          assert.equal(browser.state.servers.data[0].counts, undefined);
          assert.equal(browser.state.servers.data[0].lastSuccessfulCounts.available, 41);
          assert.equal(mutations(ctx).length, 0);
          assert.equal(ctx.sends().length, 0);
          const originalTool = copied(data.tools[0]);
          for (let index = 41; index < 661; index++)
            data.tools.push({
              ...originalTool,
              toolId: "tool_" + index,
              name: "普通工具" + index,
              modelName: "mcp__ordinary__tool_" + index,
            });
          assert.equal(data.tools.length, 661);
          assert.equal(await browser.openTools("server_0"), true);
          assert.equal(await browser.home(), true);
          for (let page = 0; page < 33; page++) assert.equal(await browser.page(1), true);
          assert.equal(browser.state.tools.previous.length, 32);
          assert.equal(browser.state.tools.evicted, true);
          for (let page = 0; page < 32; page++) assert.equal(await browser.page(-1), true);
          assert.equal(await browser.page(-1), false);
          assert.match(browser.state.notice, /较早游标已淘汰/u);
          assert.equal(await browser.home(), true);
          assert.equal(browser.state.tools.cursor, undefined);
          assert.equal(browser.state.tools.previous.length, 0);
          assert.equal(browser.state.tools.evicted, false);
          assert.equal(mutations(ctx).length, 0);
          browser.cancel();
          assert.equal(browser.state.stale, true);
        },
        {
          setup(peer) {
            data = installMcpViews(peer, env.checked);
            started = peer.hold("session/start");
          },
        },
      );
    });
  },
);

async function closeMcp(ctx) {
  for (let step = 0; step < 5 && ctx.panel().open; step++) await ctx.key("", { escape: true });
  assert.equal(ctx.panel().open, false);
}
async function visibleAction(ctx, action) {
  await ctx.wait(
    () =>
      ctx.panel().browser.state.menu &&
      ctx.model()?.mcpSelection?.kind === "action" &&
      ctx.model().mcpSelection.action === action,
  );
  const proof = ctx.model().mcpSelection,
    browser = ctx.panel().browser;
  assert.equal(proof.owner, browser.owner);
  assert.equal(proof.menuToken, browser.state.menu.token);
  assert.equal(proof.serverId, browser.state.menu.serverId);
  return proof;
}

test(
  "DDD23 S6 B: visible operations keep original promises and unknown requires a later current read",
  { timeout: 12000 },
  async (t) => {
    await withMcpTuiRoot(t, async ({ mount, env }) => {
      let data;
      await mount(
        "original-operations",
        async (ctx) => {
          await ctx.wait(() => ctx.daemon?.state.sessionId === "fixture-session");
          const labels = [
            "启用服务器",
            "停用服务器",
            "刷新服务器工具目录",
            "重新连接服务器",
            "重载可信用户配置",
          ];
          for (const [index, action] of [
            "enable",
            "disable",
            "refresh",
            "reconnect",
            "reload",
          ].entries()) {
            const before = mutations(ctx).length;
            const result = action === "reload" ? data.reload() : data.operation(action);
            ctx.peer.reply("mcp/" + action, result, (params) => {
              if (action === "reload") assert.deepEqual(params, {});
              else assert.equal(params.serverId, "server_0");
            });
            await ctx.command("/mcp " + action + (action === "reload" ? "" : " server_0"));
            await visibleAction(ctx, action);
            assert.equal(
              mutations(ctx).length,
              before,
              "Editor command only opens a readonly-selected menu",
            );
            if (index === 0) await ctx.frame("five-action-menu", labels);
            await ctx.key("", { return: true });
            await ctx.wait(
              () => !ctx.panel().browser.state.operating && ctx.panel().browser.state.receipt,
            );
            assert.equal(mutations(ctx).length, before + 1);
            assert.equal(mutations(ctx).at(-1).method, "mcp/" + action);
            assert.deepEqual(copied(ctx.panel().browser.state.receipt), result);
            await ctx.key("", { return: true });
            assert.equal(
              mutations(ctx).length,
              before + 1,
              "Stale post-operation view cannot repeat it",
            );
            await closeMcp(ctx);
          }

          const held = ctx.peer.hold("mcp/disable", (params) =>
            assert.equal(params.serverId, "server_0"),
          );
          await ctx.command("/mcp disable server_0");
          await visibleAction(ctx, "disable");
          const originalBrowser = ctx.panel().browser,
            beforeHeld = mutations(ctx).length;
          await ctx.key("", { return: true });
          await ctx.wait(() => held.request && originalBrowser.state.operating);
          assert.equal(mutations(ctx).length, beforeHeld + 1);
          await ctx.key("", { return: true });
          assert.equal(mutations(ctx).length, beforeHeld + 1);
          await closeMcp(ctx);
          assert.equal(originalBrowser.state.operating, true);

          const priorList = [...ctx.calls("mcp/list")]
            .reverse()
            .find((row) => row.params.limit === 20 && row.params.cursor === undefined);
          assert.ok(priorList);
          const priorResult = copied(
            ctx.peer.state.responses.find((row) => row.id === priorList.id).result,
          );
          const oldRead = ctx.peer.hold("mcp/list", (params) => assert.equal(params.limit, 20));
          // The real command reopens the original pending operation as a readonly view.
          await ctx.command("/mcp show server_0");
          await ctx.wait(() => oldRead.request && originalBrowser.state.loading);
          assert.equal(ctx.panel().browser, originalBrowser);
          assert.equal(originalBrowser.state.operating, true);
          assert.equal(mutations(ctx).length, beforeHeld + 1);
          ctx.peer.release(held, {
            error: { code: -32603, message: "Ordinary original operation unconfirmed" },
          });
          await ctx.wait(() => !originalBrowser.state.operating && originalBrowser.state.unknown);
          ctx.peer.release(oldRead, { result: priorResult });
          await ctx.wait(
            () => !originalBrowser.state.loading && originalBrowser.state.layer === "server",
          );
          assert.equal(
            originalBrowser.state.unknown,
            true,
            "Read started before settlement cannot unlock unknown",
          );
          assert.equal(originalBrowser.state.stale, true);
          assert.equal(await originalBrowser.home(), true);
          assert.equal(await originalBrowser.page(1), true);
          assert.equal(
            originalBrowser.state.unknown,
            true,
            "Local fragment navigation supplies no new RPC evidence",
          );
          originalBrowser.openMenu("enable");
          assert.equal(originalBrowser.state.menu, undefined);
          assert.equal(mutations(ctx).length, beforeHeld + 1);

          await ctx.key("r");
          await ctx.wait(() => !originalBrowser.state.loading && !originalBrowser.state.unknown);
          assert.equal(originalBrowser.state.stale, false);
          assert.equal(
            mutations(ctx).length,
            beforeHeld + 1,
            "Successful readonly verification never replays",
          );
          ctx.peer.reply("mcp/enable", data.operation("enable"));
          await ctx.key("a");
          await visibleAction(ctx, "enable");
          await ctx.key("", { return: true });
          await ctx.wait(
            () =>
              !originalBrowser.state.operating &&
              originalBrowser.state.receipt?.action === "enable",
          );
          assert.equal(
            mutations(ctx).length,
            beforeHeld + 2,
            "A new visible user decision may perform a new action",
          );
          assert.equal(ctx.calls("mcp/disable").length, 2);
          await closeMcp(ctx);

          const late = ctx.peer.hold("mcp/refresh");
          await ctx.command("/mcp refresh server_0");
          await visibleAction(ctx, "refresh");
          await ctx.key("", { return: true });
          await ctx.wait(() => late.request && originalBrowser.state.operating);
          const oldOwner = originalBrowser.owner,
            beforeNewScene = mutations(ctx).length;
          await closeMcp(ctx);
          await ctx.command("/new");
          await ctx.wait(
            () =>
              ctx.daemon.mcp.owner !== oldOwner && originalBrowser.owner === ctx.daemon.mcp.owner,
          );
          assert.equal(originalBrowser.state.operating, true);
          assert.equal(originalBrowser.state.receipt, undefined);
          ctx.peer.release(late, { result: data.operation("refresh") });
          await ctx.wait(() => !originalBrowser.state.operating);
          assert.equal(originalBrowser.state.unknown, true);
          assert.equal(
            originalBrowser.state.receipt,
            undefined,
            "Old owner receipt cannot paint the replacement scene",
          );
          assert.equal(mutations(ctx).length, beforeNewScene);
          await ctx.command("/mcp");
          await ctx.wait(() => !originalBrowser.state.loading && !originalBrowser.state.unknown);
          assert.equal(mutations(ctx).length, beforeNewScene);
          assert.equal(ctx.sends().length, 0);
          await ctx.frame("verified-new-owner", ["MCP服务器", "普通服务器"]);
        },
        {
          setup(peer) {
            data = installMcpViews(peer, env.checked);
          },
        },
      );

      let empty;
      await mount(
        "empty-global-reload",
        async (ctx) => {
          await ctx.wait(() => ctx.daemon?.state.sessionId === "fixture-session");
          await ctx.command("/mcp");
          await ctx.wait(
            () =>
              ctx.panel().browser.state.servers.total === 0 && !ctx.panel().browser.state.loading,
          );
          assert.equal(ctx.model().mcpSelection, undefined);
          assert.equal(ctx.model().mcpActionsVisible, true);
          await ctx.frame("empty-management", ["未配置MCP服务器", "a重载可信配置"]);
          ctx.peer.reply("mcp/reload", empty.reload(), (params) => assert.deepEqual(params, {}));
          await ctx.key("a");
          const proof = await visibleAction(ctx, "reload");
          assert.equal(proof.serverId, undefined);
          assert.equal(mutations(ctx).length, 0);
          await ctx.key("", { return: true });
          await ctx.wait(
            () => !ctx.panel().browser.state.operating && ctx.panel().browser.state.receipt,
          );
          assert.equal(mutations(ctx).length, 1);
          assert.equal(ctx.calls("mcp/reload").length, 1);
          assert.equal(ctx.panel().browser.state.receipt.baselineAccepted, true);
          assert.equal(ctx.panel().browser.state.receipt.servers.length, 0);
          await ctx.frame("global-reload-receipt", ["配置基线", "已采纳", "daemon_runtime"]);
          assert.equal(ctx.sends().length, 0);
        },
        {
          setup(peer) {
            empty = installMcpViews(peer, env.checked, { serverCount: 0, toolCount: 0 });
          },
        },
      );
    });
  },
);

test(
  "DDD23 S6 C: mounted Root manages before model bootstrap and preserves drafts and attachments",
  { timeout: 12000 },
  async (t) => {
    await withMcpTuiRoot(t, async ({ mount, env }) => {
      let data, sessionBootstrap;
      await mount(
        "first-use-commands",
        async (ctx) => {
          await ctx.wait(
            () => ctx.daemon?.mcp?.availability === "ready" && sessionBootstrap.request,
          );
          assert.equal(ctx.daemon.state.sessionId, undefined);
          assert.equal(ctx.calls("session/start").length, 1);
          assert.equal(ctx.calls("model/list").length, 0);
          const image = await ctx.addImage("ordinary-attachment");
          const invalid = "/mcp tool server_0";
          await ctx.command(invalid);
          assert.equal(ctx.draft(), invalid);
          assert.equal(ctx.attachments()[0], image);
          assert.equal(ctx.calls("mcp/list").length, 0);
          assert.equal(ctx.sends().length, 0);
          await ctx.frame("invalid-keeps-draft", ["MCP完整管理", "server_0"]);
          const multiline = "/mcp list\n普通第二行";
          await ctx.command(multiline);
          assert.equal(ctx.draft(), multiline);
          assert.equal(ctx.attachments()[0], image);
          assert.equal(ctx.calls("mcp/list").length, 0);
          await ctx.command("/mcp help");
          assert.equal(ctx.draft(), "");
          assert.equal(ctx.attachments()[0], image);
          assert.equal(ctx.calls("mcp/list").length, 0);

          await ctx.command("/mcp");
          await ctx.wait(
            () =>
              !ctx.panel().browser.state.loading && ctx.panel().browser.state.servers.total === 22,
          );
          assert.equal(ctx.draft(), "");
          assert.equal(ctx.attachments()[0], image);
          assert.equal(ctx.daemon.state.sessionId, undefined);
          assert.equal(ctx.calls("session/start").length, 1);
          assert.equal(ctx.calls("model/list").length, 0);
          assert.equal(ctx.model().mcpSelection.serverId, "server_0");
          await ctx.frame("first-use-management", ["MCP服务器", "server_0", "可用", "最后成功"]);
          const openDraft = ctx.draft();
          await ctx.type("打开管理时不粘贴");
          assert.equal(ctx.draft(), openDraft);
          assert.equal(ctx.attachments()[0], image);
          assert.equal(ctx.sends().length, 0);
          await closeMcp(ctx);

          ctx.peer.release(sessionBootstrap, {
            result: { sessionId: "fixture-session" },
          });
          await ctx.wait(() => ctx.daemon.state.sessionId === "fixture-session");
          assert.equal(ctx.daemon.mcp.isCurrent(), true);
          for (const entry of [
            { command: "/mcp list", layer: "servers", frame: ["MCP服务器", "server_0"] },
            {
              command: "/mcp show server_0",
              layer: "server",
              frame: ["服务器完整详情", "安全投影"],
            },
            { command: "/mcp tools server_0", layer: "tools", frame: ["工具目录", "tool_0"] },
            {
              command: "/mcp tool server_0 tool_40",
              layer: "tool",
              frame: ["工具完整详情", "安全投影"],
            },
          ]) {
            await ctx.command(entry.command);
            await ctx.wait(
              () =>
                !ctx.panel().browser.state.loading &&
                ctx.panel().browser.state.layer === entry.layer,
            );
            assert.equal(ctx.draft(), "");
            assert.equal(ctx.attachments()[0], image);
            assert.equal(ctx.sends().length, 0);
            assert.equal(mutations(ctx).length, 0);
            await ctx.frame("command-" + entry.layer, entry.frame);
            if (entry.layer === "tool") {
              const detail = ctx.panel().browser.state.detail;
              assert.deepEqual(JSON.parse(detail.text), data.toolView("tool_40"));
              for (let fragment = 1; fragment < detail.totalFragments; fragment++)
                await ctx.key("", { pageDown: true });
              assert.equal(detail.fragment, detail.totalFragments - 1);
              await ctx.frame("complete-tool-tail", ["完整元数据尾部", "Esc"]);
            }
            await closeMcp(ctx);
          }
          assert.equal(ctx.attachments().length, 1);
          assert.equal(ctx.attachments()[0], image);
          assert.equal(mutations(ctx).length, 0);
          assert.equal(ctx.sends().length, 0);
        },
        {
          setup(peer) {
            data = installMcpViews(peer, env.checked);
            sessionBootstrap = peer.hold("session/start");
          },
        },
      );
    });
  },
);

test(
  "DDD23 S6 D: actual Root prioritizes both approval inputs, visible frames and current owners",
  { timeout: 12000 },
  async (t) => {
    await withMcpTuiRoot(t, async ({ mount, env }) => {
      let data;
      await mount(
        "approval-visible-owner",
        async (ctx) => {
          await ctx.wait(() => ctx.daemon?.state.sessionId === "fixture-session");
          const image = await ctx.addImage("approval-attachment");
          await ctx.setDraft("普通保留草稿");
          ctx.panel().openPanel();
          await ctx.wait(
            () =>
              !ctx.panel().browser.state.loading && ctx.panel().browser.state.servers.total === 22,
          );
          const browser = ctx.panel().browser;
          await ctx.key("a");
          await visibleAction(ctx, "enable");
          const selected = browser.state.servers.selected,
            menuSelected = browser.state.menu.selected;
          const draft = ctx.draft(),
            readonlyCount = ctx.peer.state.requests.filter((row) =>
              /^mcp\/(?:list|show|tools|tool)$/u.test(row.method),
            ).length;
          ctx.peer.notify("approval/request", {
            approvalId: "mcp-original-approval",
            tool: "fixture_read",
            path: "virtual-only",
          });
          await ctx.advance();
          await ctx.wait(() => ctx.daemon.approval !== undefined);
          assert.equal(ctx.model().mcpSelection, undefined);
          await ctx.type("/mcp reload\n审批期粘贴不能穿透");
          await ctx.key("a");
          await ctx.key("r");
          await ctx.key("", { upArrow: true });
          assert.equal(browser.state.servers.selected, selected);
          assert.equal(browser.state.menu.selected, menuSelected);
          assert.equal(ctx.draft(), draft);
          assert.equal(ctx.attachments()[0], image);
          assert.equal(mutations(ctx).length, 0);
          assert.equal(
            ctx.peer.state.requests.filter((row) =>
              /^mcp\/(?:list|show|tools|tool)$/u.test(row.method),
            ).length,
            readonlyCount,
          );
          await ctx.frame("approval-two-input-shield", ["fixture_read", "拒绝"], ["MCP操作"]);
          await ctx.key("", { escape: true });
          await ctx.wait(() => ctx.daemon.approval === undefined);
          assert.equal(ctx.calls("approval/respond").at(-1).params.decision, "denied");
          assert.equal(ctx.panel().open, true);
          await visibleAction(ctx, "enable");

          await ctx.resize(32, 12);
          await ctx.frame("narrow-visible-menu", ["启用服务器", "Enter"]);
          assert.equal(ctx.model().mcpSelection.action, "enable");
          await ctx.resize(20, 8);
          assert.equal(ctx.model().mcpSelection, undefined);
          await ctx.key("a");
          await ctx.key("t");
          await ctx.key("", { return: true });
          assert.equal(
            mutations(ctx).length,
            0,
            "No current visible action exists on the critical frame",
          );
          assert.equal(browser.state.menu.selected, menuSelected);
          assert.equal(ctx.draft(), draft);
          assert.equal(ctx.attachments()[0], image);
          await ctx.frame("critical-no-hidden-action", ["Ctrl+C"]);
          await ctx.resize(120, 36);
          await visibleAction(ctx, "enable");
          ctx.peer.reply("mcp/enable", data.operation("enable"));
          await ctx.key("", { return: true });
          await ctx.wait(
            () => !browser.state.operating && browser.state.receipt?.action === "enable",
          );
          assert.equal(mutations(ctx).length, 1);
          await ctx.frame("expanded-visible-confirmation", ["启用服务器", "已确认", "MCP服务器"]);
          assert.equal(ctx.draft(), draft);
          assert.equal(ctx.attachments()[0], image);

          const oldRead = ctx.peer.hold("mcp/list", (params) => assert.equal(params.limit, 20));
          await ctx.key("r");
          await ctx.wait(() => oldRead.request && browser.state.loading);
          const oldFacade = ctx.daemon.mcp,
            sameSession = ctx.daemon.state.sessionId;
          await ctx.daemon.resumeSession(sameSession);
          await ctx.flush();
          assert.equal(ctx.daemon.state.sessionId, sameSession);
          assert.equal(oldFacade.isCurrent(), false);
          assert.notEqual(ctx.daemon.mcp.owner, oldFacade.owner);
          assert.equal(browser.state.stale, true);
          ctx.peer.release(oldRead, { result: { data: [], total: 0, viewHash: "b".repeat(64) } });
          await ctx.flush();
          assert.equal(
            browser.state.servers.total,
            22,
            "An old scene cannot replace the retained page with its late reply",
          );
          assert.equal(mutations(ctx).length, 1);
          await ctx.key("r");
          await ctx.wait(() => !browser.state.loading && !browser.state.stale);
          assert.equal(browser.state.servers.total, 22);
          await ctx.frame("current-owner-readback", ["MCP服务器", "server_0"]);
          assert.equal(ctx.sends().length, 0);
          assert.equal(ctx.attachments()[0], image);
          await closeMcp(ctx);
          assert.equal(ctx.draft(), draft);
        },
        {
          setup(peer) {
            data = installMcpViews(peer, env.checked);
          },
        },
      );

      await mount(
        "legacy-no-management-rpc",
        async (ctx) => {
          await ctx.wait(() => ctx.daemon?.state.sessionId === "fixture-session");
          assert.equal(ctx.daemon.mcp.availability, "unsupported");
          await ctx.command("/mcp");
          await ctx.wait(() => ctx.panel().open && !ctx.panel().browser.state.loading);
          assert.equal(ctx.panel().browser.state.servers.total, undefined);
          await ctx.frame("legacy-explicit-upgrade", ["协议0.8", "升级daemon/client"]);
          await ctx.key("a");
          await ctx.key("", { return: true });
          await closeMcp(ctx);
          await ctx.command("/mcp tools server_0");
          await ctx.wait(() => !ctx.panel().browser.state.loading);
          assert.equal(
            ctx.peer.state.requests.filter((row) => row.method.startsWith("mcp/")).length,
            0,
          );
          assert.equal(ctx.sends().length, 0);
        },
        { version: "0.7" },
      );
    });
  },
);
