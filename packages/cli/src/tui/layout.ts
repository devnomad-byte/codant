// 按可用列数与行数计算确定性布局：品牌（蚁群+字标）按预算逐级收缩，
// 输入与状态永远优先。所有断点来自 DDD 02 §5.1 的参考尺寸表；
// 本模块纯计算，不触碰终端。

import { ANT_WIDTH, WORDMARK_BASE_COLUMNS } from "./brand.js";

export type LayoutTier = "full" | "compact" | "narrow" | "minimal" | "critical";
export type WordmarkMode = "wide" | "base" | "inline" | "none";

export interface Layout {
  readonly tier: LayoutTier;
  readonly usableColumns: number;
  readonly maxFrameRows: number;
  readonly brandRows: number;
  readonly smallLeader: boolean;
  readonly showAnts: boolean;
  readonly wordmark: WordmarkMode;
  readonly messageRows: number;
  /** 仅系统提示（无对话）时的窄条行数。 */
  readonly noteRows: number;
  readonly inputRows: number;
  readonly showSeparator: boolean;
}

export interface LayoutInput {
  readonly columns: number;
  readonly rows: number;
  /** 真实对话存在（user/assistant/tool）：记录对话预算，不强制折叠开场品牌。 */
  readonly hasMessages: boolean;
  /** 仅有系统提示：不动品牌，窄条显示（DDD10 验收：logo 不因提示消失）。 */
  readonly hasNotes?: boolean;
}

// 状态/提示等固定行数（标语、工作区、版本+模型、探测状态、空行×2、分隔线、提示行）。
const FIXED_ROWS = 8;
const BIG_ANT_ROWS = 11;
const SMALL_ANT_ROWS = 6;
const WORDMARK_ROWS = 7;

export function computeLayout({ columns, rows, hasMessages, hasNotes }: LayoutInput): Layout {
  const usableColumns = Math.max(1, columns - 1);
  const maxFrameRows = Math.max(0, rows - 1);
  const critical = columns < 24 || rows < 10;
  const inputRows = 1;
  // 主屏正文含开场品牌和消息，实际视口由 conversation-view 分配。
  const messageRows = hasMessages ? Math.max(1, maxFrameRows - 5 - inputRows) : 0;
  const noteRows = hasMessages ? 0 : hasNotes === true ? 2 : 0;
  if (critical) {
    return {
      tier: "critical",
      usableColumns,
      maxFrameRows,
      brandRows: 0,
      smallLeader: false,
      showAnts: false,
      wordmark: "none",
      messageRows: 0,
      noteRows: 0,
      inputRows: 1,
      showSeparator: false,
    };
  }
  let budget = maxFrameRows - FIXED_ROWS - inputRows;
  budget = Math.max(0, budget);

  const bigLeader = columns >= ANT_WIDTH;
  const antsRows = bigLeader ? BIG_ANT_ROWS : SMALL_ANT_ROWS;
  // 宽字标阈值 110：DDD §5.1 表规定 80×24 用基础字标、120×40 用 70 列宽字标。
  const fullWordmark: WordmarkMode =
    columns >= 110 ? "wide" : columns >= WORDMARK_BASE_COLUMNS ? "base" : "inline";
  const fullWordmarkRows = fullWordmark === "inline" ? 1 : WORDMARK_ROWS;

  if (budget >= antsRows + fullWordmarkRows && bigLeader) {
    return finish("full", fullWordmark, antsRows, true, false);
  }
  if (budget >= SMALL_ANT_ROWS + fullWordmarkRows) {
    return finish("compact", fullWordmark, SMALL_ANT_ROWS, true, true);
  }
  if (budget >= fullWordmarkRows) {
    return finish("narrow", fullWordmark, fullWordmarkRows, false, false);
  }
  if (budget >= 1) {
    return finish("minimal", "inline", 1, false, false);
  }
  return finish("minimal", "none", 0, false, false);

  function finish(
    tier: LayoutTier,
    wordmark: WordmarkMode,
    brandRows: number,
    showAnts: boolean,
    smallLeader: boolean,
  ): Layout {
    return {
      tier,
      usableColumns,
      maxFrameRows,
      brandRows,
      smallLeader,
      showAnts,
      wordmark,
      messageRows,
      noteRows,
      inputRows,
      showSeparator: rows >= 12,
    };
  }
}
