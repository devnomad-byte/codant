import type { SkillCatalogItem } from "@codant/api/skills-protocol";
import { skillItemId } from "./skill-browser.js";
import { listLines, listRow } from "./list-view.js";
import { ellipsize, wrapText } from "./screen-text.js";
import type { ScreenModel, ScreenProps } from "./view.js";

const statuses = {
  active: ["Enabled", "已启用"],
  disabled: ["Disabled", "已停用"],
  overridden: ["Overridden", "已被覆盖"],
  unconfirmed: ["Unconfirmed", "来源未确认"],
} as const;
function detailText(row: SkillCatalogItem, ascii: boolean): string[] {
  const label = (plain: string, rich: string): string => (ascii ? plain : rich);
  const yes = label("yes", "是"),
    no = label("no", "否"),
    unset = label("Not declared", "未声明");
  if (row.kind === "diagnostic")
    return [
      label("Catalog diagnostic", "类型：目录诊断"),
      label("Scope ", "范围：") + row.scope,
      label("Phase ", "阶段：") + row.phase,
      label("Code ", "代码：") + row.code,
      label("Name ", "名称：") + (row.name ?? label("unknown", "未知")),
      label("Path ", "路径：") + row.path,
    ];
  return [
    label("Name ", "名称：") + row.name,
    label("Status ", "状态：") + statuses[row.status][ascii ? 0 : 1],
    label("Scope ", "范围：") + row.scope,
    label("Source ID ", "来源ID：") + row.recordId,
    label("Source path ", "来源路径：") + row.sourcePath,
    label("Resources ", "资源目录：") + (row.resourceRoot ?? unset),
    label("Enabled ", "实际启用：") + (row.enabled ? yes : no),
    label("Disabled in config ", "配置停用：") + (row.configuredDisabled ? yes : no),
    label("Daemon override ", "当前daemon覆盖：") +
      (row.runtimeOverride === undefined
        ? label("none", "无")
        : row.runtimeOverride
          ? label("enable", "启用")
          : label("disable", "停用")),
    label("Implicit use ", "隐式使用：") +
      (row.allowImplicit ? label("allowed", "允许") : label("explicit only", "仅显式")),
    label("Full description", "完整描述："),
    row.description,
    label("Short description", "简短描述："),
    row.shortDescription ?? unset,
    label("License", "许可证："),
    row.license ?? unset,
    label("Compatibility", "兼容性："),
    row.compatibility ?? unset,
    label("Metadata", "元数据："),
    JSON.stringify(row.metadata ?? {}, null, 2),
    label(
      "Tool declarations (approval and sandbox rules apply)",
      "工具声明（不授予权限，仍受原审批与沙箱约束）：",
    ),
    row.allowedTools ?? unset,
    label("Source version", "来源版本："),
    row.sourceVersion ? JSON.stringify(row.sourceVersion, null, 2) : label("Unavailable", "未提供"),
  ];
}

export function skillOverlay(
  props: ScreenProps,
  build: (
    content: (width: number, budget: number) => readonly string[],
    footer: string,
  ) => ScreenModel,
): ScreenModel {
  const { ascii } = props;
  const narrow = props.layout.usableColumns < 46;
  const label = (plain: string, rich: string): string => (ascii ? plain : rich);
  const separator = label(" | ", " · ");
  const ellipsis = ascii ? "~" : "…";
  const empty = label("No skills in this scope", "当前范围没有技能");
  const state = props.skills;
  if (!state)
    return build(
      () => [label("Skills panel unavailable", "技能面板尚未就绪")],
      label("Esc", "Esc返回"),
    );
  let selection: ScreenModel["skillSelection"], viewport: ScreenModel["skillViewport"];
  const model = build(
    (width, budget) => {
      const catalog = state.catalog;
      const heading =
        label("Skills", "技能") +
        separator +
        (catalog
          ? catalog.globalEnabled
            ? label("On", "全局开启")
            : label("Off", "全局关闭")
          : label("Unconfirmed", "未确认"));
      const notice = state.operating
        ? label("Applying setting. Waiting for reply...", "正在设置，等待回执…")
        : state.notice;
      if (state.mode === "detail" && state.detail) {
        const body = [
          ...(notice ? [notice] : []),
          ...(catalog
            ? [
                label("Catalog version ", "目录版本：") + catalog.version,
                label("Config version ", "配置版本：") + catalog.configVersion,
                label("Complete catalog ", "完整枚举：") +
                  (catalog.complete ? label("yes", "是") : label("no", "否")),
                ...catalog.namespaces.map(
                  (ns) =>
                    label("Namespace ", "命名空间 ") +
                    ns.scope +
                    (ns.enumerated
                      ? label(" | complete", "：已枚举")
                      : label(" | incomplete", "：未完整枚举")),
                ),
              ]
            : []),
          ...detailText(state.detail, ascii),
          label(
            "Toggles apply to this daemon. Saved settings take effect again after restart.",
            "启停仅作用于当前daemon，重启恢复配置基线；不会改写配置。",
          ),
        ].flatMap((line) => wrapText(line, width));
        const capacity = Math.max(1, budget - 1),
          max = Math.max(0, body.length - capacity);
        const start = Math.min(max, state.scroll);
        viewport = { total: body.length, capacity };
        if (budget > 1) selection = { id: skillItemId(state.detail), index: state.selected };
        return [
          ellipsize(heading + separator + label("Details", "详情"), width, ellipsis),
          ...body.slice(start, start + capacity),
        ];
      }
      const rows = catalog?.data ?? [];
      if (!rows.length)
        return [
          heading,
          ...(notice
            ? wrapText(notice, width)
            : [
                state.loading
                  ? label("Reading...", "读取中…")
                  : catalog
                    ? catalog.complete
                      ? empty
                      : label("Partial catalog. Refresh to check.", "未完整读取，请刷新核实")
                    : label("No catalog yet", "尚未取得目录"),
              ]),
        ]
          .slice(0, budget)
          .map((line) => ellipsize(line, width, ellipsis));
      const result = listLines({
        items: rows.map((row) => ({ id: skillItemId(row) })),
        cursor: state.selected,
        width,
        budget,
        heading: heading + (catalog?.complete ? "" : separator + label("Partial", "部分目录")),
        empty,
        ascii,
        status: {
          phase: "ready",
          notice:
            notice ??
            (catalog?.nextCursor
              ? label("PgDn next page", "PgDn下一页")
              : label("End of catalog", "已到目录末尾")),
        },
        row: (index, selected) => {
          const row = rows[index];
          if (!row) return "";
          return listRow(
            selected ? label("> ", "▶ ") : "  ",
            row.kind === "skill" ? row.name : (row.name ?? row.path),
            row.kind === "skill"
              ? `[${statuses[row.status][ascii ? 0 : 1]}] `
              : label("[Diagnostic] ", "[诊断] "),
            separator + (row.kind === "skill" ? row.scope : row.code),
            width,
            ellipsis,
          );
        },
      });
      selection = result.selection;
      return result.lines;
    },
    state.mode === "detail"
      ? label(
          narrow
            ? "Esc · t toggle · Up/Down · r refresh"
            : "Esc · t toggle · Up/Down scroll · PgUp/PgDn page · r refresh · Home first",
          "Esc返回列表 · ↑↓滚动 · PgUp/PgDn翻文 · t启停 · r刷新 · Home开头",
        )
      : label(
          narrow
            ? "Esc · Enter details · t toggle · PgDn"
            : "Esc · Enter details · t toggle · PgUp/PgDn · Up/Down · r refresh · Home",
          "Esc返回编辑 · ↑↓选择 · Enter详情 · t启停 · PgUp/PgDn翻页 · r刷新 · Home从头",
        ),
  );
  return {
    ...model,
    ...(selection ? { skillSelection: selection } : {}),
    ...(viewport ? { skillViewport: viewport } : {}),
  };
}
