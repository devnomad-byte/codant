import type { QueuePanelState, QueueSelection } from "./queue-panel.js";
import type { ScreenModel, ScreenProps } from "./view.js";
import { ellipsize, wrapText } from "./screen-text.js";
import { listLines, listRow } from "./list-view.js";
import { savedQueueOverlay } from "./queue-saved-view.js";

type Overlay = (
  props: ScreenProps,
  content: (width: number, budget: number) => readonly string[],
  footer: string,
) => ScreenModel;
export function queueOverlay(
  props: ScreenProps,
  state: QueuePanelState,
  overlay: Overlay,
): ScreenModel {
  if (state.saved !== undefined) return savedQueueOverlay(props, state, state.saved, overlay);
  const { ascii } = props;
  const label = (english: string, chinese: string): string => (ascii ? english : chinese);
  const separator = label(" | ", " · ");
  const ellipsis = ascii ? "~" : "…";
  const title = label("Shared input queue", "共享输入队列");
  const unsupported = label(
    "This connection does not support the full shared queue",
    "当前连接未提供完整共享队列能力",
  );
  const busy = state.busy ? separator + label("Checking operation", "操作确认中") : "";
  const noActions = label("No queue actions available.", "当前无可用队列操作。");
  let selection: QueueSelection | undefined;
  const model = overlay(
    { ...props, helpScroll: 0, mentionPanel: undefined },
    (width, budget) => {
      const value = state.value;
      if (value.phase === "unsupported") {
        const notice = state.notice?.trim();
        return [
          title + separator + label("Current connection", "当前连接"),
          unsupported + busy,
          ...(notice && notice.replace(/[.。]+$/u, "") !== unsupported ? [notice] : []),
          noActions,
        ]
          .map((line) => ellipsize(line, width, ellipsis))
          .slice(0, budget);
      }
      const item = value.page?.data[state.selected];
      const header = [
        title + separator + (value.sessionId ?? label("No session", "未选择会话")),
        (value.phase === "disconnected"
          ? label("Queue status unconfirmed", "队列状态未确认")
          : value.phase +
            separator +
            label("Version ", "版本 ") +
            (value.page?.queueVersion ?? label("unconfirmed", "未确认"))) + busy,
        value.activity?.activity
          ? [
              label("Activity ", "活动 ") + value.activity.activity.phase,
              "Task " +
                (value.activity.activity.identity?.taskId ?? label("not created", "尚未创建")),
              label("Steering ", "指导 ") +
                (value.activity.guidanceOpen ? label("open", "开放") : label("closed", "关闭")),
            ].join(separator)
          : label(
              "No confirmed activity. Queue and task outcomes are separate.",
              "当前无已确认活动；队列完成与Task完成分别显示。",
            ),
        state.notice ??
          value.reason ??
          label(
            "/queue mode queue|steer|interrupt-send",
            "/queue mode queue|steer|interrupt-send 选择发送方式",
          ),
        ...(value.phase === "ready"
          ? [
              label("b full text e edit c copy", "b全文 e编辑 c复制新稿"),
              label("p pause s resume w withdraw o check", "p暂停 s恢复 w撤回 o查原操作"),
              state.moving
                ? label("u/d move m before l last", "u/d上下移 m放所选项前 l移尾")
                : label("u/d move m mark/before l last", "u/d上下移 m标源/放前 l移尾"),
              label("t requeue r first n next x cancel", "t改普通队尾 r首页 n下一页 x取消"),
            ]
          : [noActions]),
      ].map((line) => ellipsize(line, width, ellipsis));
      const capacity = Math.max(0, budget - header.length);
      if (state.detail && item !== undefined) {
        const details = [
          [
            label("Input ", "输入 ") + item.inputId,
            label("Revision ", "修订 ") + item.revision,
            label("Source ", "来源 ") + item.source,
          ].join(separator),
          [
            label("Delivery ", "投递 ") + item.delivery,
            "Task " + item.taskOutcome,
            label("Physical ", "物理 ") + item.physicalState,
            label("Adoption ", "采用 ") + item.adoption,
          ].join(separator),
          [
            label("Mode ", "模式 ") + item.mode,
            label("Permission ceiling ", "权限上限 ") + item.permissionCeiling,
          ].join(separator),
          label(
            "c: Copy with attachments as a new message, without the original target or init operation.",
            "c：完整附件复制为普通新消息，不沿用原任务目标或初始化操作。",
          ),
          [
            label("Images ", "图片 ") + item.imageCount,
            label("Files ", "文件 ") + item.fileCount,
            label("Body ", "正文 ") + item.contentBytes + label(" bytes", " 字节"),
          ].join(separator),
          label("Original submission ", "原提交 ") + item.submissionId,
          ...state.operations
            .filter((operation) => operation.inputId === item.inputId)
            .map(
              (operation) =>
                label("Pending operation ", "待确认操作 ") +
                operation.operationId +
                separator +
                label("o check, no resend", "o仅查原操作，不自动重发"),
            ),
          label("Target ", "目标 ") +
            (item.target ? JSON.stringify(item.target) : label("ordinary queue", "普通队列")),
          label("Task receipt ", "Task回执 ") +
            (item.receipt ? JSON.stringify(item.receipt) : label("none", "尚无")),
          item.reason ?? "",
          ...(state.content
            ? [
                label("Full body:", "完整正文："),
                state.content.body.text,
                ...(state.content.body.images ?? []).map(
                  (image, index) =>
                    label("Image ", "图片 ") +
                    (index + 1) +
                    separator +
                    image.mime +
                    separator +
                    (image.detail ?? "auto") +
                    separator +
                    image.dataB64.length +
                    label(
                      " base64 characters (full data retained)",
                      " base64字符（完整数据已保留）",
                    ),
                ),
                ...(state.content.body.files ?? []).map(
                  (file, index) =>
                    label("File ", "文件 ") + (index + 1) + separator + JSON.stringify(file),
                ),
                label("Intent ", "意图 ") +
                  (state.content.body.intent ?? "message") +
                  separator +
                  label("Operation ", "操作 ") +
                  (state.content.body.operation?.kind ?? label("none", "无")),
              ]
            : [label("Preview (b reads full body): ", "预览（b读取完整正文）：") + item.preview]),
        ].flatMap((line) => wrapText(line, width));
        const maxStart = Math.max(0, details.length - capacity);
        const start = Math.min(state.scroll, maxStart);
        if (capacity > 0)
          selection = {
            revision: state.revision,
            inputId: item.inputId,
            detailViewport: { start, maxStart },
          };
        return [...header, ...details.slice(start, start + capacity)].slice(0, budget);
      }
      const rows = value.page?.data ?? [];
      const result = listLines({
        items: rows.map((row) => ({ id: row.inputId })),
        cursor: state.selected,
        width,
        budget: capacity,
        heading: label("Inputs (up to 20 per page)", "输入（本页最多20项）"),
        empty:
          value.phase === "ready"
            ? label("No inputs on this page. r refresh, n next.", "当前页无输入；r刷新，n下一页。")
            : label("Queue is not ready.", "队列尚未就绪。"),
        status: undefined,
        ascii,
        row: (index, selected) => {
          const row = rows[index];
          return row === undefined
            ? ""
            : listRow(
                selected ? "> " : "  ",
                row.preview,
                `${row.mode} ${row.delivery}${separator}`,
                `${separator}${row.adoption} r${row.revision}`,
                width,
                ellipsis,
              );
        },
      });
      if (result.selection) selection = { revision: state.revision, inputId: result.selection.id };
      return [...header, ...result.lines].slice(0, budget);
    },
    state.value.phase === "ready"
      ? state.detail
        ? label("Up/Down scroll · Esc list", "↑↓滚动 Esc列表")
        : label("g saved · Up/Dn · Enter · Esc", "g已保存 · ↑↓选择 · Enter详情 · Esc返回")
      : label("Esc back", "Esc返回"),
  );
  return { ...model, ...(selection ? { queueSelection: selection } : {}) };
}
