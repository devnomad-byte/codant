import type { ModelListItem } from "@codant/api/model-list-protocol";
import { listLines, listRow } from "./list-view.js";
import { ellipsize, wrapText } from "./screen-text.js";
import type { ScreenModel, ScreenProps } from "./view.js";
import type { ModelVisibleSelection } from "./model-browser.js";

const scopes = {
  session: "本会话",
  project: "项目worker映射",
  global: "全局默认继承",
  configured: "配置候选",
};
function credential(row: ModelListItem | undefined): string {
  if (row === undefined) return "凭证来源未取得；未进行服务实测";
  const source = row.credentialStatus?.source ?? row.credential;
  return `凭证：${{ env: "环境变量", "auth-file": "认证文件", keyring: "系统密钥", missing: "缺失", none: "无需凭证" }[source]} · 未实测`;
}
export function modelOverlay(
  props: ScreenProps,
  build: (
    content: (width: number, budget: number) => readonly string[],
    footer: string,
  ) => ScreenModel,
): ScreenModel {
  const browser = props.models;
  if (browser === undefined) return build(() => ["会话模型尚未就绪"], "Esc返回");
  const { state, transport } = browser;
  const current = transport.current;
  const currentLine =
    current === undefined
      ? "当前模型：未确认"
      : `当前：${current.target.alias} · ${scopes[current.source]}${transport.status === "ready" ? "" : " · 未确认"}`;
  const attempt = browser.attempt;
  const pending =
    attempt?.status === "unknown"
      ? "结果未确认 · r只查询原ID"
      : attempt?.status === "queued"
        ? "等待原轮收束，旧模型继续有效"
        : undefined;
  const problem = transport.error ?? state.notice;
  let selection: ModelVisibleSelection | undefined, viewport: ScreenModel["modelViewport"];
  const model = build(
    (width, budget) => {
      const catalog = state.mode === "catalog" && state.models.length > 0;
      if (catalog) {
        const prefix = budget >= 6 ? [ellipsize(currentLine, width)] : [];
        const result = listLines({
          items: state.models.map((row) => ({ id: row.alias })),
          cursor: state.selected,
          width,
          budget: Math.max(0, budget - prefix.length),
          heading:
            budget >= 6 ? "模型目录 · 仅当前会话" : "模型 · " + (current?.target.alias ?? "未确认"),
          empty: "尚未配置模型",
          status: { phase: "ready", notice: pending ?? problem ?? "Enter查看目的地 · i恢复继承" },
          row: (index, selected) => {
            const row = state.models[index];
            if (row === undefined) return "";
            const source = row.credentialStatus?.source ?? row.credential;
            return listRow(
              selected ? "▶ " : "  ",
              row.alias,
              `[${row.isDefault ? "默认·" : ""}${source === "missing" ? "缺凭证" : source === "none" ? "无需密钥" : "未实测"}] `,
              " · " + row.provider,
              width,
            );
          },
        });
        viewport = { total: state.models.length, capacity: Math.max(1, result.lines.length - 2) };
        if (
          result.selection !== undefined &&
          !state.loading &&
          !state.stale &&
          transport.isCurrent()
        )
          selection = {
            owner: browser.owner,
            kind: "row",
            alias: result.selection.id,
            fingerprint: undefined,
          };
        return [...prefix, ...result.lines];
      }
      const detail = state.detail?.target,
        row = state.models.find((item) => item.alias === detail?.alias);
      const pendingId = attempt?.input.selectionId ?? transport.state?.pending?.record.selectionId;
      const body = [
        currentLine,
        `全局默认：${state.models.find((item) => item.isDefault)?.alias ?? "未取得"}（本操作不修改）`,
        "范围：只改变当前会话；其它会话、活动子任务与蚁种映射保留。",
        ...(pending === undefined ? [] : [pending]),
        ...(problem === undefined ? [] : [problem]),
        ...(pendingId === undefined
          ? []
          : [
              `选择ID：${pendingId}`,
              `选择状态：${attempt?.status ?? transport.state?.pending?.status ?? "待查询"}`,
            ]),
        ...(transport.state?.failure === null || transport.state?.failure === undefined
          ? []
          : [`上次失败：${transport.state.failure.failureCode} · 原模型保留`]),
        ...(state.mode === "inherit"
          ? [
              "恢复继承：项目worker映射优先，项目未指定时使用全局默认。",
              "继承目标将在后台应用后显示。",
            ]
          : detail === undefined
            ? [
                state.loading
                  ? "读取中…"
                  : state.models.length === 0
                    ? "没有完整目录；r重读。首次配置请使用model setup。"
                    : "目标未确认，请返回目录重读。",
              ]
            : [
                `别名：${detail.alias}`,
                `厂商：${detail.provider}`,
                `型号：${detail.model}`,
                `协议：${detail.wire}`,
                `目的端点：${detail.baseUrl}`,
                `配置来源：${detail.configSource}`,
                credential(row),
                `上下文：${detail.contextWindow} · ${detail.contextBudget.source}（服务未验证）`,
                `模型绑定输出值：${detail.maxOutputTokens === undefined ? "后台未提供绑定值，请求值由后台决定" : `${detail.maxOutputTokens}（单次请求可能不同）`}`,
                `能力：${detail.capabilities.join("、") || "未声明"}`,
                `来源指纹：${detail.fingerprint}`,
                "仅提交已展示的原目标身份；配置漂移将拒绝，原历史与模型保留。",
              ]),
      ].flatMap((line) => wrapText(line, width));
      const canConfirm =
        (state.mode === "inherit" || (state.mode === "detail" && detail !== undefined)) &&
        !state.loading &&
        !state.stale &&
        !browser.blocked &&
        transport.ready &&
        transport.supported &&
        transport.isCurrent();
      const action = canConfirm
        ? wrapText(
            state.mode === "inherit" ? "[Enter] 确认恢复继承" : "[Enter] 确认切换当前会话",
            width,
          )
        : [];
      const all = [...body, ...action],
        capacity = Math.max(0, budget - 1),
        start = Math.min(state.scroll, Math.max(0, all.length - capacity));
      viewport = { total: all.length, capacity };
      if (canConfirm && action.length > 0 && start <= body.length && start + capacity >= all.length)
        selection = {
          owner: browser.owner,
          kind: "confirm",
          alias: detail?.alias,
          fingerprint: detail?.fingerprint,
        };
      return [
        ellipsize(
          state.mode === "catalog"
            ? "会话模型 · 目录状态"
            : state.mode === "inherit"
              ? "恢复继承 · 确认"
              : "模型完整详情 · 确认",
          width,
        ),
        ...all.slice(start, start + capacity),
      ];
    },
    props.layout.usableColumns < 39
      ? state.mode === "catalog"
        ? "Esc · Enter详情 · ↑↓ · i继承 · r"
        : "Esc · End确认 · ↑↓ · r"
      : state.mode === "catalog"
        ? "Esc返回编辑 · ↑↓选择 · Enter详情 · PgUp/PgDn翻页 · i继承 · r核实"
        : "Esc返回目录 · ↑↓滚动 · PgUp/PgDn翻文 · Home/End首尾 · Enter确认 · r核实",
  );
  return {
    ...model,
    ...(selection === undefined ? {} : { modelSelection: selection }),
    ...(viewport === undefined ? {} : { modelViewport: viewport }),
  };
}
