import stringWidth from "string-width";

import { splitGraphemes } from "./composer.js";
import { imageDraftLines } from "./image-draft-view.js";
import { ellipsize, joinFitting, sanitize } from "./screen-text.js";
import type { ScreenModel, ScreenProps, Seg } from "./screen-model-types.js";

interface DraftView {
  readonly cursorY: number | undefined;
  readonly cursorX: number | undefined;
}

/** 追加输入区行；返回光标绝对行号与显示列（按清理后的可见宽度计，V05）。 */
export function pushDraft(lines: Seg[][], props: ScreenProps, withLabel: boolean): DraftView {
  const width = props.layout.usableColumns;
  const marker = props.ascii ? "~" : "…";
  const total = props.draftLines.length;
  for (const text of imageDraftLines(props)) lines.push([{ text, tone: "dim" }]);
  if (props.approvalDraftHint)
    lines.push([{ text: ellipsize(props.approvalDraftHint, width, marker), tone: "warn" }]);
  if (props.approvalQueueHint)
    lines.push([{ text: ellipsize(props.approvalQueueHint, width, marker), tone: "dim" }]);
  for (const hint of props.approvalMenuHint ?? [])
    lines.push([{ text: ellipsize(hint, width, marker), tone: "warn" }]);
  if (props.sendMode) lines.push([{ text: ellipsize(props.sendMode, width, marker), tone: "dim" }]);
  const visible = Math.max(1, props.layout.inputRows);
  const draftEmpty = total === 0 || (total === 1 && props.draftLines[0]?.text === "");
  if (withLabel && draftEmpty) {
    // 空稿：占位提示与光标同一行（对齐 codex/claude code 输入惯例）。
    const label = draftLabel(props, width);
    const segs = draftSegs(label, Number.MAX_SAFE_INTEGER, width);
    lines.push(segs.segs);
    return { cursorY: lines.length - 1, cursorX: segs.x };
  }
  let start = 0;
  if (total > visible) {
    start = Math.min(Math.max(0, props.cursorVisual.row - visible + 1), total - visible);
  }
  let cursorY: number | undefined;
  let cursorX: number | undefined;
  for (let i = start; i < Math.min(start + visible, total); i++) {
    const draftLine = props.draftLines[i];
    if (draftLine === undefined) continue;
    // 首个可见行带 > 前缀、续行缩进两列：草稿文本与提示符同一行。
    const prefix = withLabel && i === start ? "> " : "  ";
    const budget = draftTextWidth(width);
    if (i === props.cursorVisual.row) {
      const segs = draftSegs(draftLine.text, props.cursorVisual.column, budget);
      lines.push([{ text: prefix }, ...segs.segs]);
      cursorY = lines.length - 1;
      cursorX = stringWidth(prefix) + segs.x;
    } else {
      // 空行同样以单空格占位：空内容会被 Ink 折叠为零行（V05）。
      lines.push([{ text: prefix + (sanitize(draftLine.text) || " ") }]);
    }
  }
  return { cursorY, cursorX };
}

/** 输入区标签：粘贴模式在窄窗按优先级收缩，不截半个键名（V05）。 */
function draftLabel(props: ScreenProps, width: number): string {
  if (props.setupOpen && props.ascii) return "> Session draft";
  if (props.ascii) {
    if (props.pasteMode) return `> ${joinFitting(width - 2, ["Paste mode", "Ctrl+P exit"], true)}`;
    return props.daemon?.model === "未配置"
      ? "> Run /model setup (draft kept)"
      : "> Enter a task or /help";
  }
  if (!props.pasteMode)
    return props.daemon?.model === "未配置"
      ? "> /model setup 完成首配 · 草稿保留"
      : "> 输入任务草稿或 /help";
  const full = "粘贴模式：Enter=换行 · Ctrl+P 退出";
  if (stringWidth(full) <= width - 2) return `> ${full}`;
  // 精简形态保住两个关键入口：模式指示与 Ctrl+P 退出（V05）。
  return `> ${joinFitting(width - 2, ["粘贴模式", "Ctrl+P 退出"])}`;
}

/**
 * 草稿文本可用列宽：每个草稿行带 2 列前缀（> 或缩进），折行与光标定位
 * 必须按同一预算计算，否则光标会越出可用列（V05）。
 */
export function draftTextWidth(width: number): number {
  return Math.max(4, width - 2);
}

/**
 * 光标行分段：三段全部经显示层清理（R02）；x 为清理后前缀的显示列宽，
 * 光标落在行尾且追加占位会超宽时改为覆盖前一簇，保证整行 ≤ width（V05）。
 */
function draftSegs(text: string, column: number, width: number): { segs: Seg[]; x: number } {
  const clusters = splitGraphemes(text);
  let before = "";
  let columns = 0;
  let cursorIndex = clusters.length;
  for (let i = 0; i < clusters.length; i++) {
    const w = Math.max(1, stringWidth(clusters[i] ?? ""));
    if (columns + w > column) {
      cursorIndex = i;
      break;
    }
    before += clusters[i] ?? "";
    columns += w;
  }
  let beforeText = sanitize(before);
  let cursorCluster = sanitize(clusters[cursorIndex] ?? "") || " ";
  if (
    cursorIndex === clusters.length &&
    stringWidth(beforeText) + stringWidth(cursorCluster) > width
  ) {
    // 行尾追加光标占位会超宽：把光标覆盖到前一个可见簇上。
    const visible = [...beforeText];
    const last = visible.pop() ?? " ";
    beforeText = visible.join("");
    cursorCluster = last;
  }
  const after = sanitize(clusters.slice(cursorIndex + 1).join(""));
  const x = stringWidth(beforeText);
  return {
    segs: [{ text: beforeText }, { text: cursorCluster, inverse: true }, { text: after }],
    x,
  };
}

export function cursorOf(props: ScreenProps, draft: DraftView): ScreenModel["cursor"] {
  if (draft.cursorY === undefined || draft.cursorX === undefined) return undefined;
  return { x: draft.cursorX, y: draft.cursorY };
}
