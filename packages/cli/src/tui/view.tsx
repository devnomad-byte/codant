// 视图层：纯函数把状态+布局构建为整屏“行段”模型（含光标坐标），
// TuiView 组件只负责把模型渲染成 Ink 元素。视图不持有状态、不使用终端
// hook（保证 renderToString 可用）；控制字符在显示层统一清除——包括
// 光标所在草稿行；品牌强调色只作用于蚂蚁与字标段。
// fitScreenModel 按最终实际行数兑现 rows-1 预算：装饰逐级收缩，
// 输入与退出入口最后保留（DDD §5.1.2 R03）。

import type { ReactElement } from "react";

import { Box, Text } from "ink";
import { probeLine, statusOverlayLines } from "./status-view.js";
import stringWidth from "string-width";

import {
  buildConversation,
  buildApprovalScreen,
  exitBannerLines,
  exitWarningText,
} from "./conversation-view.js";
import { sanitize, wrapText, joinFitting, ellipsize } from "./screen-text.js";
import { listLines, listRow } from "./list-view.js";
import type { Layout } from "./layout.js";
import { swarmOverlayLayout, swarmPanelFooter } from "./swarm-view.js";
import { taskQueryFooter } from "./task-view.js";
import { historyCatalogLines, historyDetailLayout } from "./history-view.js";
import { memoryOverlay } from "./memory-view.js";
import { skillOverlay } from "./skill-view.js";
import { workspaceDiffOverlay } from "./workspace-diff-view.js";
import { mcpOverlay } from "./mcp-view.js";
import { modelOverlay } from "./model-view.js";
import { modelSetupOverlay } from "./model-setup-view.js";
import { formatRelative } from "./relative-time.js";
import { imageDraftLines } from "./image-draft-view.js";
import { renderMentions } from "./mention-view.js";
import { queueOverlay } from "./queue-view.js";
import { copyOverlay } from "./copy-view.js";
import { computerBanner } from "./computer-view.js";

import { cursorOf, pushDraft } from "./draft-view.js";
import type { ScreenModel, ScreenProps, Seg } from "./screen-model-types.js";

export type {
  DaemonStatus,
  Message,
  ProbeState,
  ScreenModel,
  ScreenProps,
  Seg,
} from "./screen-model-types.js";
export { draftTextWidth } from "./draft-view.js";

export function helpLines(width: number, ascii = false): string[] {
  if (ascii) {
    return [
      "codant help",
      "Session: /new | /resume | /sessions | /status | /refresh | /model | /mode <plan|confirm|auto|full>",
      "Send: /queue mode <queue|steer|interrupt-send>. Esc interrupts the running turn.",
      "Work: /ants [ID or --submission UUID] | /task | /ant <id> <message> | /skills | /skill | /mcp | /sandbox | /network",
      "Context: /compact | /context | /usage | /capacity | /remember [--scope user] | /memory | /forget <ID>",
      "Draft: Enter sends. Ctrl+N adds a line. Ctrl+P toggles paste mode. Ctrl+R checks the daemon.",
      "Edit: arrows, Home/End, Backspace/Delete. PageUp/PageDown scroll messages.",
      "Copy: Ctrl+O or /copy. Source list: /copy select. Copy ranges: /copy <ID|last|draft> [code N|lines A:B|chars A:B].",
      "Images: paste a full workspace image path, use /image <path> or /image paste. Ctrl+D removes the last image.",
      "Host: /computer help, status, revoke, stop. Screenshot: /screen capture window|region|display. /screen cancel stops capture.",
      "Rules: /rules list | /rules revoke <ID>. Saved command approvals remain subject to sandbox rules.",
      "Exit: /exit closes the session and exits. /quit or Ctrl+C closes the client. Unsaved drafts may be lost and require confirmation.",
      "Esc or Ctrl+G returns to the draft.",
    ].flatMap((line) => wrapText(line, width));
  }
  const raw = [
    "codant 帮助",
    "本地命令：/help 帮助 · /status 状态 · /queue mode <queue|steer|interrupt-send> 排队/指导/停止后发送 · /mode <plan|confirm|auto|full> · /refresh 重查 · /compact 压缩上下文 · /context 上下文构成 · /usage 原票据用量 · /capacity 共享容量与显式恢复探测 · /resume 恢复最近 · /sessions 会话列表 · /ants 蚁群面板（<完整ID> 或 --submission <UUID> 查询） · /task 多行并行任务 · /ant <id> <消息> 给蚁发消息 · /skill 技能（/skills 列表） · /mcp 完整服务器/工具管理 · /network 当前工具网络 · /sandbox 沙箱状态与资源分页 · /new 新会话 · /remember 记住（--scope user 跨项目） · /memory 记忆面板（rollback 回滚；usage 用量；recovery list 候选） · /forget <ID>（--title 按标题） · /exit 落盘退出 · /quit 直接退出 · 运行中 Esc=中断当前轮",
    "键位：Enter 确认 · Ctrl+N 换行 · Ctrl+G 帮助 · Ctrl+R 探测 · Ctrl+P 粘贴模式",
    "复制：/copy 或 Ctrl+O 最新完整回答；/copy select 来源列表；/copy <ID|last|draft> [code N|lines A:B|chars A:B]；坐标从1开始，draft为最近非命令草稿；历史详情 c 选字段全文",
    "移动/编辑：左右/上下/Home/End 移动 · Backspace/Delete 删除 · PageUp/PageDown 浏览消息",
    "粘贴：支持 bracketed paste 的终端直接整段粘贴；未支持宿主的多行粘贴请先按 Ctrl+P",
    "图片：可直接粘贴工作区内的完整图片路径，或用 /image <路径>；/image paste 或 Ctrl+V / Ctrl+Alt+V 读取剪贴板图片，Ctrl+D 移除末张",
    "宿主：/computer help 分项授权；status 查目标/期限；revoke 撤权；stop 等待关闭。默认原待发 turn / 15分钟，不继承子任务",
    "命令规则：审批中可在本工作区记住完整命令（跨会话）；/rules list 查阅、/rules revoke <ID> 撤销；不替代显式安全拒绝或沙箱。",
    "截图：/screen capture window|region|display 选择并加入草稿；/screen targets <类型> 查目标，/screen cancel 停止；不自动发送",
    "退出：Ctrl+C（有草稿时二次确认）或 /quit；退出 CLI 不停止 codant serve",
    "边界：任务经本机 daemon 执行；工具写入/命令按 /mode 权限审批",
    "Esc 返回编辑",
  ];
  return raw.flatMap((line) => wrapText(line, width));
}

/** 键位提示按优先级保留，绝不截断半个键名（R07）。 */
export function hintKeys(width: number, pasteMode: boolean, ascii = false): string {
  if (ascii) {
    return joinFitting(
      width,
      pasteMode
        ? ["Paste mode: Enter=new line", "Ctrl+P exit"]
        : ["Ctrl+N new line", "Ctrl+G help", "/mode permissions", "Ctrl+P paste", "Ctrl+R check"],
      true,
    );
  }
  if (pasteMode) return joinFitting(width, ["粘贴模式：Enter=换行", "Ctrl+P 退出"]);
  return joinFitting(width, [
    "Ctrl+N 换行",
    "Ctrl+G 帮助",
    "/mode 权限",
    "Ctrl+P 粘贴模式",
    "Ctrl+R 探测",
  ]);
}

export function buildScreenModel(props: ScreenProps): ScreenModel {
  const { layout } = props;
  const width = layout.usableColumns;
  if (layout.tier === "critical") {
    const model = criticalModel(props, width);
    if (props.approval !== undefined && !props.exitConfirm) {
      return {
        ...model,
        lines: wrapText(
          props.ascii ? "Widen for approval | Esc deny" : "审批受限：请扩窗；Esc 拒绝",
          width,
        )
          .slice(0, Math.max(1, layout.maxFrameRows))
          .map((text) => [{ text }]),
        approvalActionVisible: false,
      };
    }
    return props.approval === undefined ? model : { ...model, approvalActionVisible: false };
  }

  if (props.approval !== undefined) return buildApprovalScreen(props);

  const setup = props.setup;
  if (props.setupOpen && setup)
    return modelSetupOverlay(props, (content, footer) =>
      overlayModel(
        {
          ...props,
          ascii: setup.ascii,
          helpScroll: 0,
          mentionPanel: undefined,
          sendMode: undefined,
        },
        content,
        footer,
      ),
    );

  if (props.modelOpen && props.models)
    return modelOverlay(props, (content, footer) =>
      overlayModel({ ...props, helpScroll: 0, mentionPanel: undefined }, content, footer),
    );

  if (props.mcpOpen && props.mcp)
    return mcpOverlay(props, (content, footer) =>
      overlayModel({ ...props, helpScroll: 0, mentionPanel: undefined }, content, footer),
    );

  if (props.skillOpen && props.skills)
    return skillOverlay(props, (content, footer) =>
      overlayModel({ ...props, helpScroll: 0, mentionPanel: undefined }, content, footer),
    );

  if (props.contextOpen) {
    return overlayModel(
      props,
      (overlayWidth) => {
        const data = props.contextData;
        if (data === undefined)
          return props.ascii ? ["Context breakdown", "Loading..."] : ["上下文构成", "（读取中…）"];
        if (data === null) {
          const setupNeeded = props.daemon?.model === "未配置";
          const lines = props.ascii
            ? [
                "Context breakdown",
                "Context breakdown unavailable.",
                setupNeeded ? "Press Esc, then run /model setup." : "Press Esc and retry /context.",
              ]
            : [
                "上下文构成",
                "暂无法读取上下文构成。",
                setupNeeded ? "按 Esc 返回后运行 /model setup。" : "按 Esc 返回后重试 /context。",
              ];
          return lines.flatMap((line) => wrapText(line, overlayWidth));
        }
        const pct = Math.round(data.ratio * 100);
        const head = props.ascii
          ? `Context breakdown (${pct}% | source: ${data.source === "usage" ? "usage baseline" : "estimate"}${pct >= 85 ? " | at/above compaction threshold" : ""})`
          : `上下文构成（${pct}% · 来源 ${data.source === "usage" ? "用量基线" : "估算"}${pct >= 85 ? " · 已过压缩线" : ""}）`;
        return [
          head,
          props.ascii
            ? `System (agent types + project docs + memory): about ${data.systemEstimate} tok`
            : `system 段（蚁种+项目文档+记忆）：约 ${data.systemEstimate} tok`,
          props.ascii
            ? `History (tool output ${data.toolResults} tok / cleared ${data.clearedResults}): about ${data.historyTokens} tok`
            : `历史区（含工具输出 ${data.toolResults} tok / 已清理 ${data.clearedResults} 条）：约 ${data.historyTokens} tok`,
          props.ascii
            ? `Window ${data.contextWindow} | Used about ${data.usedTokens} | Remaining about ${Math.max(0, data.contextWindow - data.usedTokens)}`
            : `窗口 ${data.contextWindow} · 已用约 ${data.usedTokens} · 剩余约 ${Math.max(0, data.contextWindow - data.usedTokens)}`,
          props.ascii
            ? `Compaction threshold 85% (${Math.floor(data.contextWindow * 0.85)} tok); /compact to compact manually`
            : `压缩线 85%（${Math.floor(data.contextWindow * 0.85)} tok）；/compact 手动压缩`,
          props.ascii
            ? `This session was compacted ${props.compactCount ?? 0} times`
            : `本会话已压缩 ${props.compactCount ?? 0} 次`,
        ].flatMap((line) => wrapText(line, overlayWidth));
      },
      props.ascii
        ? "Esc: back · PgUp/PgDn: page · /compact"
        : "Esc 返回 · PgUp/PgDn 翻页 · /compact 压缩",
    );
  }

  if (props.memoryOpen && props.memory) return memoryOverlay(props, overlayModel);

  if (props.swarmOpen === true) {
    let selection: ScreenModel["swarmSelection"], viewport: ScreenModel["swarmDetailViewport"];
    const changeKeys =
      props.taskChanges?.page.method === "task/changeList"
        ? "Esc Back · Enter diff · PgUp/Dn · n/p"
        : "Esc Back · n/p pages · d/b/a parts";
    const historyKeys =
      props.taskHistory?.page.method === "task/catalog"
        ? "Esc Back · Enter history · n/p pages"
        : "Esc Back · n/p pages · k filter";
    const model = overlayModel(
      { ...props, helpScroll: 0, mentionPanel: undefined },
      (overlayWidth, overlayBudget) => {
        const result = swarmOverlayLayout(props, overlayWidth, overlayBudget);
        selection = result.selection;
        viewport = result.detailViewport;
        return result.lines;
      },
      props.taskChanges !== undefined
        ? props.ascii
          ? changeKeys
          : "Enter 差异 · b/a 前后 · n/p 页 · 1–3 来源 · r 刷新 · Esc 返回"
        : props.taskHistory !== undefined
          ? props.ascii
            ? historyKeys
            : "Esc 返回 · m 通信 · n/p 页 · ↑↓ 滚动 · Enter 正文 · f 成果 · c 子任务 · k 分类 · t 实时 · e 事实 · s 概览"
          : props.taskQuery !== undefined
            ? taskQueryFooter(props.taskQuery, props.ascii, props.layout.usableColumns)
            : swarmPanelFooter(props),
    );
    return {
      ...model,
      ...(selection ? { swarmSelection: selection } : {}),
      ...(viewport ? { swarmDetailViewport: viewport } : {}),
    };
  }

  if (
    props.copy?.open &&
    !props.helpOpen &&
    !props.statusOpen &&
    !props.workspaceDiff?.open &&
    !props.inputQueue?.open
  )
    return copyOverlay(props, props.copy, overlayModel);

  if (props.sessionsOpen) {
    if (props.history) {
      const history = props.history;
      const asciiFooter =
        history.mode === "detail"
          ? width < 40
            ? "Up/Down PgDn Home Esc"
            : "Esc list · Home reopen · PgUp/PgDn · Up/Down · c copy" +
              (history.detail?.errorAction === "retry" ? " · r retry" : "")
          : history.catalog.source === "archives"
            ? width < 40
              ? "Enter/v:view a:sessions"
              : "Enter/v view · Esc back · a sessions · PgUp/PgDn · r refresh · Up/Down"
            : width < 40
              ? "Enter:go v:view a:arc"
              : "Enter resume · Esc back · v view · a archives · PgUp/PgDn · r refresh · Up/Down";
      const fitAsciiFooter = (): string => {
        const keys = asciiFooter.split(" · ");
        while (keys.length > 1 && keys.join(" | ").length > width) keys.pop();
        return keys.join(" | ");
      };
      let viewport: ScreenModel["historyViewport"];
      let selection: ScreenModel["listSelection"];
      const model = overlayModel(
        { ...props, helpScroll: 0 },
        (overlayWidth, overlayBudget) => {
          if (history.mode === "detail") {
            const result = historyDetailLayout(history, overlayWidth, overlayBudget, props.ascii);
            if (result.capacity > 0) viewport = { capacity: result.capacity, total: result.total };
            return result.lines;
          }
          const result = historyCatalogLines(history, overlayWidth, overlayBudget, props.ascii);
          selection = result.selection ? { kind: "sessions", ...result.selection } : undefined;
          return result.lines;
        },
        props.ascii
          ? fitAsciiFooter
          : history.mode === "detail"
            ? history.detail?.pending
              ? "↑↓ 行 · PgUp/PgDn 翻页 · c 复制字段 · r 重试 · Home 重开待打开来源 · Esc 目录"
              : "↑↓ 行 · PgUp/PgDn 翻页 · c 复制字段 · r 重试 · Home 从头 · Esc 目录"
            : history.catalog.source === "archives"
              ? "↑↓ 选择 · Enter/v 查看 · PgUp较新/PgDn较早 · a 会话 · r 刷新 · Esc 返回"
              : "↑↓ 选择 · Enter 继续 · v 查看 · PgUp较新/PgDn较早 · a 归档 · r 刷新 · Esc 返回",
      );
      return {
        ...model,
        ...(viewport ? { historyViewport: viewport } : {}),
        ...(selection ? { listSelection: selection } : {}),
      };
    }
    const separator = props.ascii ? " | " : " · ";
    let selection: ScreenModel["listSelection"];
    const model = overlayModel(
      props,
      (overlayWidth, overlayBudget) => {
        const result = listLines({
          items: props.sessionList,
          cursor: props.sessionCursor,
          width: overlayWidth,
          budget: overlayBudget,
          heading: props.ascii ? "Sessions" : "历史会话",
          empty: props.ascii ? "No resumable sessions." : "（空）没有可恢复的会话",
          status: props.sessionListStatus,
          ascii: props.ascii,
          row: (index, selected) => {
            const entry = props.sessionList[index];
            return entry
              ? listRow(
                  selected ? (props.ascii ? "> " : "▶ ") : "  ",
                  entry.firstUserMessage ?? entry.id,
                  formatRelative(entry.updatedAt, undefined, props.ascii) + separator,
                  separator +
                    (entry.messages < 0
                      ? props.ascii
                        ? "count pending"
                        : "待统计"
                      : entry.messages + (props.ascii ? " msgs" : " 条")),
                  overlayWidth,
                  props.ascii ? "~" : "…",
                )
              : "";
          },
        });
        selection = result.selection ? { kind: "sessions", ...result.selection } : undefined;
        return result.lines;
      },
      props.ascii
        ? "Enter resume · Esc back · Up/Down select"
        : width < 39
          ? "↑↓ Enter恢复 Esc"
          : "↑↓ 选择 · Enter 恢复 · Esc 返回",
    );
    return { ...model, ...(selection ? { listSelection: selection } : {}) };
  }

  if (props.statusOpen) {
    return overlayModel(
      props,
      (overlayWidth, overlayBudget) => statusOverlayLines(props, overlayWidth, overlayBudget),
      props.ascii ? "Esc back to draft · Ctrl+R check again" : "Esc 返回编辑 · Ctrl+R 重探测",
    );
  }

  if (props.helpOpen) {
    return overlayModel(
      props,
      (overlayWidth) => helpLines(overlayWidth, props.ascii),
      props.ascii ? "Esc/Ctrl+G back to draft" : "Esc/Ctrl+G 返回编辑",
    );
  }

  if (props.workspaceDiff?.open) return workspaceDiffOverlay(props, overlayModel);
  if (props.inputQueue?.open) return queueOverlay(props, props.inputQueue, overlayModel);

  const imageRows =
    imageDraftLines(props).length +
    (props.sendMode ? 1 : 0) +
    (props.approvalDraftHint ? 1 : 0) +
    (props.approvalQueueHint ? 1 : 0) +
    (props.approvalMenuHint?.length ?? 0);
  const mention = renderMentions(
    props.mentionPanel,
    width,
    Math.max(0, layout.maxFrameRows - imageRows - 7 - exitBannerLines(props).length),
  );
  const maxFrameRows = Math.max(0, layout.maxFrameRows - imageRows - mention.lines.length);
  const body = buildConversation({ ...props, layout: { ...layout, maxFrameRows } });
  const lines = [...body.lines, ...mention.lines];
  const draftStart = lines.length;
  const draft = pushDraft(
    lines,
    { ...props, layout: { ...layout, inputRows: body.inputRows } },
    true,
  );
  const resumeInputKey =
    !props.exitConfirm && draft.cursorY !== undefined
      ? JSON.stringify({
          lines: lines.slice(draftStart),
          mentionLines: mention.lines,
          mention: mention.visible,
          cursorRow: draft.cursorY - draftStart,
          cursorX: draft.cursorX,
        })
      : undefined;
  if (props.exitConfirm) {
    for (const line of exitBannerLines(props)) {
      lines.push([{ text: line, inverse: true }]);
    }
  }
  lines.push([
    {
      text:
        body.transcript.start < Math.max(0, body.transcript.rows.length - body.transcript.capacity)
          ? joinFitting(
              width,
              props.ascii
                ? ["History", "Esc latest", "PageDown scroll"]
                : ["查看历史", "Esc 最新", "PageDown 向下"],
              props.ascii,
            )
          : props.exitConfirm
            ? joinFitting(
                width,
                props.ascii ? ["Esc back", "Ctrl+C exit"] : ["Esc 返回", "Ctrl+C 退出"],
                props.ascii,
              )
            : hintKeys(width, props.pasteMode, props.ascii),
    },
  ]);
  return {
    lines,
    cursor: cursorOf(props, draft),
    ...(!props.exitConfirm && draft.cursorY !== undefined ? { normalInputVisible: true } : {}),
    ...(resumeInputKey === undefined ? {} : { resumeInputKey }),
    transcript: body.transcript,
    ...(mention.visible === undefined ? {} : { mentionPanel: mention.visible }),
  };
}

/**
 * 帮助/状态详情层：内容滚动 + 输入区 + 确认横幅 + 提示行；
 * 页脚按可用宽度收缩，保证状态层在窄窗也成立（V07/V08）。
 */
function overlayModel(
  props: ScreenProps,
  buildContent: (width: number, budget: number) => readonly string[],
  footer: string | (() => string),
): ScreenModel {
  const lines: Seg[][] = [];
  const width = props.layout.usableColumns;
  const bannerLines = props.exitConfirm
    ? wrapText(
        props.ascii
          ? exitWarningText(props)
          : (props.exitWarning ?? "再次 Ctrl+C 退出并丢弃本次草稿 · Esc 返回编辑"),
        width,
      )
    : [];
  const overhead =
    3 +
    Math.max(1, props.layout.inputRows) +
    bannerLines.length +
    imageDraftLines(props).length +
    (props.approvalDraftHint ? 1 : 0) +
    (props.approvalQueueHint ? 1 : 0) +
    (props.approvalMenuHint?.length ?? 0) +
    (props.sendMode ? 1 : 0);
  const budget = Math.max(1, props.layout.maxFrameRows - overhead);
  const content = buildContent(width, budget);
  const start = Math.min(Math.max(0, content.length - budget), props.helpScroll);
  for (const line of content.slice(start, start + budget)) lines.push([{ text: line }]);
  blankLine(lines);
  const draft = pushDraft(lines, props, true);
  for (const line of bannerLines) lines.push([{ text: line, inverse: true }]);
  const footerText = typeof footer === "string" ? footer : footer();
  lines.push([{ text: joinFitting(width, footerText.split(" · "), props.ascii) }]);
  return {
    lines,
    cursor: cursorOf(props, draft),
    overlayViewport: { start, maxStart: Math.max(0, content.length - budget) },
  };
}

function blankLine(lines: Seg[][]): void {
  lines.push([{ text: " " }]);
}

/** 极小窗口：扩窗提示 + 退出确认横幅 + 退出方式；行数按预算从提示侧收缩（V08）。 */
function criticalModel(props: ScreenProps, width: number): ScreenModel {
  const budget = props.layout.maxFrameRows;
  const bannerLines = props.exitConfirm
    ? wrapText(
        props.ascii
          ? exitWarningText(props)
          : props.exitWarning
            ? "原稿仅在客户端内存，退出可能丢失\nCtrl+C 或 Y 退出\nEsc 取消"
            : "再次 Ctrl+C 退出并丢弃草稿 · Esc 取消",
        width,
      )
    : [];
  const hintItems = props.ascii
    ? ["Ctrl+C exit", "Ctrl+N new line"]
    : ["Ctrl+C 退出", "Ctrl+N 换行"];
  const separator = props.ascii ? "|" : "·";
  const joinedHint = hintItems.join(` ${separator} `);
  const compactHint = hintItems.map((item) => item.replaceAll(" ", "")).join(separator);
  // 联排放不下时逐键一行，键名永不丢弃或截断（V08）。
  const hintLines =
    stringWidth(joinedHint) <= width
      ? [joinedHint]
      : stringWidth(compactHint) <= width
        ? [compactHint]
        : hintItems.filter((item) => stringWidth(item) <= width);
  const prompt = props.ascii
    ? `Widen window to 24x10 (now ${width + 1}x${props.terminalRows ?? budget + 1})`
    : `窗口过小：请扩大到至少 24×10（当前 ${width + 1}×${props.terminalRows ?? budget + 1}）`;
  const promptLines = wrapText(prompt, width);
  const fixed = Math.max(1, budget) - bannerLines.length - hintLines.length;
  const essentials = [...promptLines.slice(0, Math.max(0, fixed)), ...bannerLines, ...hintLines];
  while (essentials.length > Math.max(1, budget) && essentials.length > 1) {
    // 从扩窗提示侧收缩；键位与确认横幅最后保留。
    const firstPrompt = essentials.findIndex((line) =>
      line.includes(props.ascii ? "Widen window" : "窗口过小"),
    );
    if (firstPrompt >= 0) essentials.splice(firstPrompt, 1);
    else essentials.shift();
  }
  return {
    lines: essentials.map((line) => [{ text: line }] as Seg[]),
    cursor: undefined,
    ...(props.exitConfirm
      ? { exitActionVisible: bannerLines.length + hintLines.length <= Math.max(1, budget) }
      : {}),
  };
}

/** 装饰降级阶梯：按最终行数兑现 rows-1 预算；输入与退出入口最后保留（R03）。 */
function fitScreenBody(props: ScreenProps): ScreenModel {
  if (props.approval !== undefined) return buildScreenModel(props);
  const budget = props.layout.maxFrameRows;
  const steps: Array<Partial<Layout>> = [
    {},
    { wordmark: "base" },
    { smallLeader: true },
    { wordmark: "inline" },
    { showAnts: false },
    { messageRows: 2 },
    { messageRows: 0, showSeparator: false },
    { wordmark: "none" },
  ];
  for (const step of steps) {
    const layout: Layout = { ...props.layout, ...step };
    if (layout.tier === "critical") break;
    const candidate = buildScreenModel({ ...props, layout });
    if (candidate.lines.length <= budget && fitsWidth(candidate, layout.usableColumns)) {
      return { ...candidate, ...(!props.exitConfirm ? { resumeFrameVisible: true } : {}) };
    }
  }
  if (props.layout.tier === "critical") return buildScreenModel(props);
  if (props.resumeGuarded && props.exitConfirm)
    return criticalModel(props, props.layout.usableColumns);
  if (props.resumeGuarded) {
    return {
      lines: (props.ascii
        ? ["Widen window", "Ctrl+E draft"]
        : ["窗口过小，请扩窗", "Ctrl+E 返回草稿"]
      )
        .slice(0, Math.max(0, budget))
        .map((text) => [{ text: ellipsize(text, props.layout.usableColumns), tone: "warn" }]),
      cursor: undefined,
    };
  }
  if (props.approvalDraftHint !== undefined && !props.exitConfirm) {
    // In the smallest usable windows, summarize attachments before allowing editing.
    const lines: Seg[][] = [];
    if (props.pendingImages?.length)
      lines.push([
        {
          text: `${props.ascii ? "Draft images" : "待发图片"} ${props.pendingImages.length}/4`,
          tone: "dim",
        },
      ]);
    const draft = pushDraft(
      lines,
      { ...props, pendingImages: [], layout: { ...props.layout, inputRows: 1 } },
      true,
    );
    if (
      lines.length <= budget &&
      fitsWidth({ lines, cursor: undefined }, props.layout.usableColumns)
    )
      return { lines, cursor: cursorOf(props, draft) };
    return {
      lines: (props.ascii
        ? ["Widen to edit", "Ctrl+E approval"]
        : ["窗口过小，请扩窗输入", "Ctrl+E 返回审批"]
      )
        .slice(0, Math.max(0, budget))
        .map((text) => [{ text: ellipsize(text, props.layout.usableColumns), tone: "warn" }]),
      cursor: undefined,
    };
  }
  // 全部降级仍超高：只保留状态/输入/提示的最小集合。
  const lines: Seg[][] = [];
  const width = props.layout.usableColumns;
  for (const line of wrapText(probeLine(props.probe, props.ascii), width))
    lines.push([{ text: line }]);
  const afterProbe = lines.length;
  blankLine(lines);
  const draft = pushDraft(lines, { ...props, layout: { ...props.layout, inputRows: 1 } }, true);
  if (props.exitConfirm) {
    for (const line of wrapText(
      props.ascii
        ? exitWarningText(props)
        : (props.exitWarning ?? "再次 Ctrl+C 退出并丢弃本次草稿 · Esc 返回编辑"),
      width,
    )) {
      lines.push([{ text: line }]);
    }
  }
  lines.push([{ text: hintKeys(width, props.pasteMode, props.ascii) }]);
  let cursor = cursorOf(props, draft);
  if (
    lines.length < budget &&
    props.daemon?.status === "connected" &&
    props.daemon.sessionId !== undefined
  ) {
    lines.splice(afterProbe, 0, [{ text: props.ascii ? "Permissions: /status" : "权限：/status" }]);
    if (cursor !== undefined) cursor = { ...cursor, y: cursor.y + 1 };
  }
  return {
    lines,
    cursor,
    ...(!props.exitConfirm && cursor !== undefined && lines.length <= budget
      ? { normalInputVisible: true }
      : {}),
  };
}

/** Host access remains visible across busy states and overlays without replacing approval choices. */
function fitScreenWithHost(props: ScreenProps): ScreenModel {
  const setup =
    props.approval === undefined && props.layout.tier !== "critical" && props.setupOpen
      ? props.setup
      : undefined;
  const banner = computerBanner(
    props.computer,
    props.layout.usableColumns,
    setup?.ascii ?? props.ascii,
  );
  if (!banner.length) return fitScreenBody(props);
  const retained = banner.slice(0, Math.max(1, props.layout.maxFrameRows - 4));
  const body = fitScreenBody({
    ...props,
    terminalRows: props.terminalRows ?? props.layout.maxFrameRows + 1,
    layout: {
      ...props.layout,
      maxFrameRows: Math.max(1, props.layout.maxFrameRows - retained.length),
    },
  });
  return {
    ...body,
    lines: [...retained.map((text) => [{ text, tone: "warn" as const }]), ...body.lines],
    cursor: body.cursor ? { ...body.cursor, y: body.cursor.y + retained.length } : undefined,
  };
}

/** Only this confirmation's complete visible frame can authorize discarding local originals. */
export function fitScreenModel(props: ScreenProps): ScreenModel {
  const body = fitScreenWithHost(props);
  const visible =
    body.lines.length <= props.layout.maxFrameRows && fitsWidth(body, props.layout.usableColumns);
  const textLines = body.lines.map((line) => line.map((segment) => segment.text).join(""));
  const draftMode = props.approvalDraftMode;
  const { memoryForgetFrame, ...visibleBody } = body;
  const model: ScreenModel = {
    ...visibleBody,
    ...(visible && memoryForgetFrame !== undefined ? { memoryForgetFrame } : {}),
    ...(body.normalInputVisible === true && !visible ? { normalInputVisible: false } : {}),
    ...(body.resumeFrameVisible === true && !visible ? { resumeFrameVisible: false } : {}),
    ...(props.approval?.approvalId === undefined || !visible
      ? {}
      : { approvalFrameId: props.approval.approvalId }),
    ...(props.approvalDraftHint === undefined
      ? {}
      : {
          approvalDraftReady:
            visible &&
            body.cursor !== undefined &&
            body.cursor.y < props.layout.maxFrameRows &&
            textLines.includes(props.approvalDraftHint) &&
            draftMode !== undefined &&
            textLines.some((line) => line.startsWith(draftMode)),
        }),
    ...(props.approvalMenuHint === undefined
      ? {}
      : {
          approvalDraftMenuVisible:
            visible && props.approvalMenuHint.every((hint) => textLines.includes(hint)),
        }),
  };
  if (!props.exitConfirm) return model;
  const text = model.lines
    .map((line) => line.map((segment) => segment.text).join(""))
    .join("")
    .replace(/\s/gu, "");
  const riskVisible =
    model.exitActionVisible === true ||
    (model.exitActionVisible !== false &&
      text.includes(exitWarningText(props).replace(/\s/gu, "")));
  const exitVisible =
    riskVisible &&
    model.lines.length <= props.layout.maxFrameRows &&
    fitsWidth(model, props.layout.usableColumns);
  return {
    ...model,
    exitActionVisible: exitVisible,
    ...(exitVisible && props.exitConfirmation !== undefined
      ? { exitConfirmation: props.exitConfirmation }
      : {}),
  };
}

function fitsWidth(model: ScreenModel, width: number): boolean {
  // 整行（含光标占位）合计宽度不超过可用列（V05）。
  return model.lines.every(
    (segments) =>
      segments.reduce((sum, segment) => sum + stringWidth(sanitize(segment.text)), 0) <= width,
  );
}

export function TuiView({
  model,
  accent,
}: {
  readonly model: ScreenModel;
  readonly accent: string | undefined;
}): ReactElement {
  const colorEnabled = (process.env.NO_COLOR ?? "") === "";
  return (
    <Box flexDirection="column">
      {model.lines.map((segments, index) => (
        <Box key={index} minHeight={1}>
          {segments.map((segment, segIndex) => (
            <Text
              key={segIndex}
              wrap="truncate"
              {...(colorEnabled && (segment.tone === "brand" || segment.accent)
                ? accent !== undefined
                  ? { color: accent }
                  : {}
                : segment.tone === "user"
                  ? { ...(colorEnabled ? { color: "cyan" } : {}), bold: true }
                  : segment.tone === "dim"
                    ? { dimColor: true }
                    : segment.tone === "toolRun" || segment.tone === "warn"
                      ? { bold: true }
                      : segment.tone === "toolDone"
                        ? { ...(colorEnabled ? { color: "green" } : {}), bold: true }
                        : segment.tone === "toolError" || segment.tone === "error"
                          ? { ...(colorEnabled ? { color: "red" } : {}), bold: true }
                          : {})}
              {...(segment.inverse ? { inverse: true } : {})}
            >
              {segment.text}
            </Text>
          ))}
        </Box>
      ))}
    </Box>
  );
}
