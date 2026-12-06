import stringWidth from "string-width";
import { formatRelative } from "./relative-time.js";
import { ellipsize, wrapText } from "./screen-text.js";
import type { ScreenModel, ScreenProps } from "./view.js";
import { taskOverlayLayout } from "./task-view.js";
import { taskHistoryOverlay } from "./task-history-view.js";
import { taskChangeOverlay } from "./task-change-view.js";

type Ant = NonNullable<ScreenProps["swarm"]>["ants"][number];

/** 展示与键盘移动共享分组顺序；组头本身不可选。 */
export function swarmAntGroups(
  ants: readonly Ant[],
  group: "caste" | "status",
): ReadonlyMap<string, readonly Ant[]> {
  const groups = new Map<string, Ant[]>();
  for (const ant of ants) {
    const key = group === "caste" ? ant.caste : ant.status;
    const bucket = groups.get(key) ?? [];
    bucket.push(ant);
    groups.set(key, bucket);
  }
  return groups;
}

export function swarmPanelFooter(
  props: Pick<ScreenProps, "ascii" | "swarmDetail" | "swarmView">,
): string {
  if (props.swarmDetail !== undefined)
    return props.ascii
      ? "Esc · Up/Down scroll · PgUp/PgDn page · Home/End · r refresh"
      : "↑↓ 滚动 · PgUp/PgDn 翻页 · Home/End 首尾 · r 刷新 · Esc 返回";
  if (props.swarmView === "matrix")
    return props.ascii
      ? "Esc · i signals · Enter task · Tab main · Up/Down select · r refresh"
      : "i 浓度 · Enter 任务 · ↑↓ 选择 · Tab 主视图 · r 刷新 · Esc 返回";
  return props.ascii
    ? "Esc · Enter details · Tab matrix · Up/Down select · m group · r refresh"
    : "↑↓ 选择 · Enter 详情 · m 分组 · Tab 矩阵 · r 刷新 · Esc 返回";
}

/** DDD17 §6.1：蚁群面板（三区主视图 + 信息素矩阵视图；窄屏逐级降列）。 */
export function swarmOverlayLayout(
  props: ScreenProps,
  width: number,
  budget: number,
): {
  lines: string[];
  selection?: NonNullable<ScreenModel["swarmSelection"]>;
  detailViewport?: NonNullable<ScreenModel["swarmDetailViewport"]>;
} {
  if (props.taskChanges !== undefined)
    return taskChangeOverlay(props.taskChanges, width, budget, props.ascii);
  if (props.taskHistory !== undefined)
    return taskHistoryOverlay(props.taskHistory, width, budget, props.ascii);
  if (props.taskQuery !== undefined)
    return taskOverlayLayout(props.taskQuery, width, budget, props.ascii);
  const ascii = props.ascii;
  const label = (plain: string, rich: string): string => (ascii ? plain : rich);
  const truncation = ascii ? "~" : "…";
  const clip = (line: string): string => ellipsize(line, width, truncation);
  const divider = label(" | ", " · ");
  const pointer = label(">", "▶");
  const swarm = props.swarm;
  const phase = swarm?.phase;
  const error = swarm?.error ?? label("Unknown error", "未知错误");
  const feedback =
    phase === "loading"
      ? label("Reading swarm snapshot...", "正在读取蚁群快照…")
      : phase === "failed"
        ? label("Read failed | r retry", "读取失败 · r 重试")
        : phase === "unsupported"
          ? label("Swarm panel unavailable | r retry", "当前 daemon 不支持蚁群面板 · r 重试")
          : phase === "disconnected" || swarm === undefined
            ? label("Daemon disconnected", "（未连接）daemon 已断开")
            : label("Latest snapshot | r refresh", "最近一次读取快照 · r 刷新");
  const notices = [
    clip(feedback),
    ...wrapText(
      label(
        "h history | /ants history filters tasks",
        "h 持久历史 · /ants history 筛选已完成或失败任务",
      ),
      width,
    ),
  ];
  if (swarm?.loaded && phase !== undefined)
    notices.push(clip(label("Last successful snapshot", "以下为上次成功快照")));
  if (phase === "failed") notices.push(clip(error));
  if (swarm === undefined || !swarm.loaded)
    return { lines: [label("Swarm", "蚁群"), ...notices].slice(0, budget) };
  if (props.swarmDetail !== undefined) {
    const title = phase
      ? label("Swarm | Last snapshot details", "蚁群 · 上次快照详情")
      : label("Swarm | Details", "蚁群 · 详情");
    const header = [clip(title), ...notices].slice(0, Math.max(0, budget - 1));
    const rows = wrapText(props.swarmDetail, width);
    const capacity = Math.max(0, budget - header.length);
    const maxStart = Math.max(0, rows.length - capacity);
    const start = Math.max(0, Math.min(maxStart, props.swarmDetailScroll ?? 0));
    return {
      lines: [...header, ...rows.slice(start, start + capacity)],
      detailViewport: { start, maxStart, capacity, total: rows.length },
    };
  }
  const header = [...notices];
  const rows: string[] = [];
  let selectedRow = -1;
  let selection: ScreenModel["swarmSelection"];
  if (props.swarmView === "matrix") {
    const idWidth = Math.max(1, width - 13);
    header.push(
      `${ellipsize(label("  Task", "  任务"), idWidth + 2, truncation)}${" ".repeat(Math.max(0, idWidth - 4))}  T I D A S`,
    );
    const legend = "T=trail I=intent D=doubt A=alarm S=success";
    if (ascii && width < 24) header.push("T=trail I=intent", "D=doubt A=alarm", "S=success");
    else if (ascii && width < legend.length)
      header.push("T=trail I=intent D=doubt", "A=alarm S=success");
    else header.push(...wrapText(legend, width));
    if (header.length < budget - 1)
      header.splice(
        notices.length,
        0,
        clip(
          label(
            `Matrix (${swarm.tasks.length}) | .=0, 1-4 levels`,
            `信息素矩阵（${swarm.tasks.length} 任务 × 5 类；░▒▓█=浓度档）`,
          ),
        ),
      );
    const selected =
      swarm.tasks.find((task) => task.id === props.swarmSelectedId) ?? swarm.tasks[0];
    if (swarm.tasks.length === 0) {
      rows.push(label("No tasks", "（空）还没有任务卡"));
    }
    for (const task of swarm.tasks) {
      const cells = (["trail", "intent", "doubt", "alarm", "success"] as const)
        .map((type) => {
          const found = swarm.pheromones.find((p) => p.taskId === task.id && p.type === type);
          const value = found?.effective ?? 0;
          const level =
            value >= 75
              ? label("4", "█")
              : value >= 50
                ? label("3", "▓")
                : value >= 25
                  ? label("2", "▒")
                  : value > 0
                    ? label("1", "░")
                    : label(".", "·");
          return level;
        })
        .join(" ");
      const marker = task.id === selected?.id ? pointer : " ";
      if (marker === pointer) {
        selectedRow = rows.length;
        selection = { kind: "task", id: task.id };
      }
      const id = ellipsize(task.id, idWidth, truncation);
      rows.push(`${marker} ${id}${" ".repeat(Math.max(0, idWidth - stringWidth(id)))}  ${cells}`);
    }
  } else {
    // 主视图：任务区（≥80 列）+ 蚁行区（分组）+ 信息素条（≥64 列）。
    const wide = width >= 80;
    const showPheromones = width >= 64;
    if (wide) {
      header.push(label(`Tasks (${swarm.tasks.length})`, `任务（${swarm.tasks.length}）`));
      if (swarm.tasks.length === 0) header.push(label("  No tasks", "  （空）还没有任务卡"));
      for (const task of swarm.tasks.slice(0, 4)) {
        header.push(
          clip(
            `  ${task.status}${divider}${task.id}${divider}${task.title}${task.claimedBy !== undefined ? divider + task.claimedBy : ""}`,
          ),
        );
      }
    }
    // 蚁行区：分组（caste/status）+ 计数
    const groups = swarmAntGroups(swarm.ants, props.swarmGroup ?? "caste");
    const selected = swarm.ants.find((ant) => ant.id === props.swarmSelectedId) ?? swarm.ants[0];
    header.push(
      label(
        `Swarm (${swarm.ants.length} agents, grouped by ${props.swarmGroup ?? "caste"})`,
        `蚁群（${swarm.ants.length} 只 · 按${(props.swarmGroup ?? "caste") === "caste" ? "蚁种" : "状态"}分组）`,
      ),
    );
    if (swarm.ants.length === 0) {
      rows.push(
        label("  No agents are active", "  （空）还没有蚁在活动——用 hunt 或让模型派工试试"),
      );
    }
    for (const [group, ants] of groups) {
      rows.push(`  ${group} ${label("x", "×")} ${ants.length}`);
      for (const ant of ants) {
        const dot =
          ant.status === "running"
            ? label("*", "●")
            : ant.status === "interrupted"
              ? label("x", "⊘")
              : ant.status === "failed"
                ? label("!", "✗")
                : label("o", "○");
        const marker = ant.id === selected?.id ? pointer : " ";
        const detail = ant.detail !== undefined ? divider + ant.detail : "";
        rows.push(
          `${marker} ${dot} ${ant.status}${divider}${ant.id} [${ant.caste}]${detail}${divider}${label("depth ", "深度")}${ant.depth}${divider}${formatRelative(ant.lastActiveAt, undefined, ascii)}`,
        );
        if (marker === pointer) {
          selectedRow = rows.length - 1;
          selection = { kind: "ant", id: ant.id };
        }
      }
    }
    if (showPheromones) {
      const byType = new Map<string, number>();
      for (const p of swarm.pheromones) {
        byType.set(p.type, Math.max(byType.get(p.type) ?? 0, p.effective));
      }
      rows.push(label("Pheromones (peak intensity /100)", "信息素（各任务峰值浓度 /100）"));
      for (const type of ["trail", "intent", "doubt", "alarm", "success"]) {
        const value = byType.get(type) ?? 0;
        const filled = Math.round((Math.max(0, Math.min(100, value)) / 100) * 10);
        rows.push(
          `  ${type.padEnd(7)} ${label("#", "█").repeat(filled)}${label("-", "░").repeat(10 - filled)} ${value.toFixed(1)}`,
        );
      }
    }
  }
  // 先给选中项留一行；短窗口压缩概览，不能让键盘选择落到屏幕外。
  const visibleHeader = header.slice(0, Math.max(0, budget - (selection ? 1 : 0))).map(clip);
  const capacity = Math.max(0, budget - visibleHeader.length);
  const start = Math.max(
    0,
    Math.min(Math.max(0, rows.length - capacity), selectedRow - Math.floor(capacity / 2)),
  );
  const visible = selectedRow >= start && selectedRow < start + capacity;
  return {
    lines: [...visibleHeader, ...rows.slice(start, start + capacity).map(clip)],
    ...(visible && selection ? { selection } : {}),
  };
}
