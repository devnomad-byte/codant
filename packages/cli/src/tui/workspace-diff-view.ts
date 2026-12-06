import type { WorkspaceDiffDecodedRecord } from "@codant/api/workspace-diff-decoder";
import { WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE } from "@codant/api/workspace-diff-protocol";
import {
  deriveWorkspaceDiffStats,
  summarizeWorkspaceDiffStats,
} from "@codant/api/workspace-diff-stats";
import type { WorkspaceDiffBrowserState } from "./workspace-diff-browser.js";
import type { ScreenModel, ScreenProps } from "./view.js";
import { ellipsize, wrapText } from "./screen-text.js";
import { listLines, listRow } from "./list-view.js";

export interface WorkspaceDiffViewport {
  readonly revision: number;
  readonly detail: boolean;
  readonly capacity: number;
  readonly total: number;
  readonly start: number;
  readonly selectedRecord: number | undefined;
}
type Overlay = (
  props: ScreenProps,
  content: (width: number, budget: number) => readonly string[],
  footer: string,
) => ScreenModel;
const labels = { staged: "HEAD→INDEX", worktree: "INDEX→WIP", untracked: "空文件→未跟踪" };
const details = new WeakMap<
  WorkspaceDiffDecodedRecord,
  { width: number; lines: readonly string[] }
>();
function visible(text: string): string {
  return text.replace(
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
function raw(record: WorkspaceDiffDecodedRecord, kind: "patch" | "stderr"): string[] {
  const declared = record.metadata.comparison?.[kind],
    bytes = record[kind];
  if (declared === undefined || bytes === undefined) return [];
  if (declared.encoding === "utf8")
    return [
      kind + "（原UTF8；控制字符以\\u显示，未改原字节）",
      visible(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)),
    ];
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return [kind + "（原二进制base64；全部字节）", btoa(binary)];
}
function detailLines(record: WorkspaceDiffDecodedRecord, width: number): readonly string[] {
  const cached = details.get(record);
  if (cached?.width === width) return cached.lines;
  const lines = [
    "原始字节详情（不等于Git逻辑clean/dirty）",
    statsText(record),
    visible(JSON.stringify(record.metadata, null, 2)),
    ...raw(record, "patch"),
    ...raw(record, "stderr"),
  ].flatMap((line) => wrapText(line, width));
  details.set(record, { width, lines });
  return lines;
}
function statsText(record: WorkspaceDiffDecodedRecord): string {
  const stats = deriveWorkspaceDiffStats(record);
  return stats.kind === "text"
    ? `+${stats.added} / -${stats.deleted} 行`
    : stats.kind === "binary"
      ? "二进制 · 行数不适用"
      : stats.kind === "metadata-only"
        ? "元数据 · 无文本行统计"
        : "行数未知 · " + stats.reason;
}
function notice(state: WorkspaceDiffBrowserState): string {
  if (state.error !== undefined)
    return (state.snapshot === undefined ? "" : "旧快照；") + visible(state.error);
  if (state.phase === "reading")
    return state.retained ? "正在读取新快照；当前显示旧快照。" : "原页读取中；当前操作尚未结算。";
  if (state.snapshot === undefined) return "尚未取得原会话差异。";
  if (state.retained || state.phase === "stale") return "旧快照；当前来源未知，请明确刷新。";
  if (!state.snapshot.summary.complete)
    return "部分结果：" + state.snapshot.summary.reasons.join("、");
  return state.finished
    ? "全部原页已确认；仅原始字节关系。"
    : "已捕获清单；n续读原快照，尚未全部交付。";
}

/** Actual viewport only, with clipped list identity shared by Root key routing. */
export function workspaceDiffOverlay(props: ScreenProps, overlay: Overlay): ScreenModel {
  const state = props.workspaceDiff;
  if (state === undefined) throw new Error("差异浮层缺原浏览器状态。");
  const rows = state.records.filter((record) => record.metadata.view === state.view);
  const summary = state.snapshot?.summary;
  const counts = summary?.views[state.view];
  const externalIgnoreDenied =
    state.phase === "ready" &&
    !state.retained &&
    state.error === undefined &&
    summary?.complete === false &&
    summary.reasons.includes("source-unavailable") &&
    state.conversionHints?.complete === false &&
    state.conversionHints.unresolved.includes(WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE);
  const stats = summarizeWorkspaceDiffStats(rows);
  const textStats =
    stats.text > 0
      ? `已统计${stats.text}项文本 +${stats.added}/-${stats.deleted}行`
      : stats.unknown > 0
        ? "文本增删行未知"
        : "无文本行统计";
  let viewport: WorkspaceDiffViewport | undefined;
  const model = overlay(
    { ...props, helpScroll: 0, mentionPanel: undefined },
    (width, budget) => {
      const header = [
        ellipsize("原始字节 " + labels[state.view], width),
        ellipsize(
          "已载 " + rows.length + "/" + (counts?.records ?? "?") + " · " + notice(state),
          width,
        ),
        ellipsize("转换未执行 · Git逻辑未比较", width),
        ...wrapText(
          `${textStats} · 二进制 ${stats.binary} · 未知 ${stats.unknown} · 元数据 ${stats.metadataOnly}`,
          width,
        ),
        ...(externalIgnoreDenied ? wrapText(WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE, width) : []),
      ];
      if (state.detail) {
        const record = rows[state.selected];
        const body = [
          ...wrapText(
            visible(
              JSON.stringify(
                {
                  error: state.error,
                  phase: state.phase,
                  retained: state.retained,
                  queryId: state.snapshot?.queryId,
                  version: state.snapshot?.version,
                  capturedAt: state.snapshot?.capturedAt,
                  scope: state.scope,
                  allPagesConfirmed: state.finished,
                  conversionHints: state.conversionHints ?? {
                    kind: "not-compared",
                    reason: "原转换来源提示尚未完整交付或该旧页没有提示。",
                  },
                  summary: state.snapshot?.summary,
                },
                null,
                2,
              ),
            ),
            width,
          ),
          ...(record === undefined
            ? ["该原记录尚未加载；n续页或Esc返回目录。"]
            : detailLines(record, width)),
        ];
        const capacity = Math.max(0, budget - header.length);
        const start = Math.min(Math.max(0, state.scroll), Math.max(0, body.length - capacity));
        viewport = {
          revision: state.revision,
          detail: true,
          capacity,
          total: body.length,
          start,
          selectedRecord: capacity > 0 ? record?.record : undefined,
        };
        return [...header, ...body.slice(start, start + capacity)].slice(0, budget);
      }
      const capacity = Math.max(0, budget - header.length);
      const result = listLines({
        items: rows.map((row) => ({ id: String(row.record) })),
        cursor: state.selected,
        width,
        budget: capacity,
        heading: "记录",
        empty: state.finished
          ? state.snapshot?.summary.inventoryComplete &&
            state.snapshot.summary.sourceVersionsConfirmed
            ? "本视图已确认无记录。"
            : "清单未确认；记录是否存在未知。"
          : "本视图尚无已解码记录；n续页。",
        status: undefined,
        row: (index, selected) => {
          const record = rows[index];
          return record === undefined
            ? ""
            : listRow(
                selected ? "▶ " : "  ",
                visible(JSON.stringify(record.metadata.path)),
                record.metadata.status + " · ",
                " · " +
                  statsText(record) +
                  " · s" +
                  record.metadata.stage +
                  (record.metadata.complete ? "" : " 部分"),
                width,
              );
        },
      });
      viewport = {
        revision: state.revision,
        detail: false,
        capacity: Math.max(0, capacity - 1),
        total: rows.length,
        start: 0,
        selectedRecord:
          result.selection === undefined ? undefined : rows[result.selection.index]?.record,
      };
      return [...header, ...result.lines].slice(0, budget);
    },
    props.layout.usableColumns < 45
      ? "Esc n r i 123 ↑↓ ↵"
      : "Esc 返回 · n 续原页 · r 关闭刷新 · i 来源 · 1/2/3 三面 · ↑↓/PgUp/Dn/Home/End · Enter 详情",
  );
  return {
    ...model,
    lines: model.lines.map((line) =>
      line[0]?.text.startsWith("▶ ")
        ? line.map((segment) => ({ ...segment, inverse: true }))
        : line,
    ),
    ...(viewport === undefined ? {} : { workspaceDiffViewport: viewport }),
  };
}
