import { useEffect, useRef, useState } from "react";
import type { Key } from "ink";

import type { SwarmPanelState } from "./daemon-types.js";
import type { ScreenModel, ScreenProps } from "./view.js";
import { swarmAntGroups } from "./swarm-view.js";
import { formatRelative } from "./relative-time.js";
import { useTaskBrowser } from "./task-browser.js";
import type { TaskQueryTransport } from "./task-browser.js";
import type { TaskInspectParams } from "@codant/api/protocol";
import { useTaskHistoryBrowser } from "./task-history-browser.js";
import type { TaskHistoryCommand } from "../task-history-args.js";
import { useTaskChangeBrowser } from "./task-change-browser.js";
import type { TaskChangeCommand } from "../task-change-args.js";

type Selection = NonNullable<ScreenModel["swarmSelection"]>;
interface PanelState {
  open: boolean;
  group: "caste" | "status";
  view: "main" | "matrix";
  antId: string | undefined;
  taskId: string | undefined;
  detail: Selection | undefined;
  scroll: number;
}

/** DDD17：面板选择持有ID，Enter只使用本帧真正可见的同一项。 */
export function useSwarmPanel(
  swarm: SwarmPanelState,
  refresh: () => Promise<void>,
  query: TaskQueryTransport,
  ascii = false,
): {
  props: Pick<
    ScreenProps,
    | "swarmOpen"
    | "swarmGroup"
    | "swarmView"
    | "swarmSelectedId"
    | "swarmDetail"
    | "swarmDetailScroll"
    | "taskQuery"
    | "taskHistory"
    | "taskChanges"
  >;
  openPanel: () => void;
  openTask: (target: TaskInspectParams) => void;
  openHistory: (command?: TaskHistoryCommand) => void;
  openChanges: (command: TaskChangeCommand) => void;
  handleKey: (input: string, key: Key, model: ScreenModel | undefined) => void;
} {
  const taskBrowser = useTaskBrowser(query);
  const historyBrowser = useTaskHistoryBrowser(query, ascii);
  const changeBrowser = useTaskChangeBrowser(query, ascii);
  const changesReturnToHistory = useRef(false);
  const navigation = useRef(0);
  const returnToHistory = useRef(false);
  useEffect(() => {
    if (swarm.phase === "disconnected") {
      navigation.current++;
      taskBrowser.disconnected();
      historyBrowser.disconnected();
      changeBrowser.disconnected();
    }
  }, [swarm.phase, taskBrowser, historyBrowser, changeBrowser]);
  const [state, setState] = useState<PanelState>({
    open: false,
    group: "caste",
    view: "main",
    antId: undefined,
    taskId: undefined,
    detail: undefined,
    scroll: 0,
  });
  const antId = swarm.ants.find((ant) => ant.id === state.antId)?.id ?? swarm.ants[0]?.id;
  const taskId = swarm.tasks.find((task) => task.id === state.taskId)?.id ?? swarm.tasks[0]?.id;
  useEffect(() => {
    setState((prev) =>
      prev.antId === antId && prev.taskId === taskId ? prev : { ...prev, antId, taskId },
    );
  }, [antId, taskId]);
  const ants = [...swarmAntGroups(swarm.ants, state.group).values()].flat();
  const selected =
    state.view === "main"
      ? (ants.find((ant) => ant.id === state.antId) ?? ants[0])
      : (swarm.tasks.find((task) => task.id === state.taskId) ?? swarm.tasks[0]);
  let detail: string | undefined;
  if (state.detail?.kind === "ant") {
    const ant = swarm.ants.find((ant) => ant.id === state.detail?.id);
    detail =
      ant === undefined
        ? ascii
          ? `Agent ${state.detail.id} is absent from the latest snapshot`
          : `码蚁 ${state.detail.id} 已不在最近快照中`
        : ascii
          ? `${ant.id} | ${ant.caste} | ${ant.status} | depth ${ant.depth}\nPath ${ant.agentPath}\nSpawned ${new Date(ant.spawnedAt).toLocaleString("en-US", { timeZone: "UTC" }).replace(/\s/gu, " ")} UTC\nLast active ${formatRelative(ant.lastActiveAt, undefined, true)}\nActivity ${ant.detail ?? "none"}`
          : `${ant.id} · ${ant.caste} · ${ant.status} · 深度${ant.depth}\n路径：${ant.agentPath}\n出生：${new Date(ant.spawnedAt).toLocaleString("zh-CN")}\n最近活跃：${formatRelative(ant.lastActiveAt)}\n当前动作：${ant.detail ?? "（无）"}`;
  } else if (state.detail?.kind === "task") {
    const task = swarm.tasks.find((task) => task.id === state.detail?.id);
    detail =
      task === undefined
        ? ascii
          ? `Task ${state.detail.id} is absent from the latest snapshot`
          : `任务 ${state.detail.id} 已不在最近快照中`
        : (ascii
            ? `${task.id}\nTitle ${task.title}\nStatus ${task.status}\nOwner ${task.claimedBy ?? "unclaimed"}\n`
            : `${task.id}\n标题：${task.title}\n状态：${task.status}\n归属：${task.claimedBy ?? "未认领"}\n`) +
          ["trail", "intent", "doubt", "alarm", "success"]
            .map((type) => {
              const signal = swarm.pheromones.find(
                (signal) => signal.taskId === task.id && signal.type === type,
              );
              return ascii
                ? `${type} intensity ${signal?.effective ?? 0} | count ${signal?.count ?? 0}`
                : `${type}：有效浓度 ${signal?.effective ?? 0} · 有效条数 ${signal?.count ?? 0}`;
            })
            .join("\n");
  }
  const openPanel = (): void => {
    navigation.current++;
    changeBrowser.close();
    returnToHistory.current = false;
    void historyBrowser.close();
    taskBrowser.cancel();
    setState((prev) => ({ ...prev, open: true, detail: undefined, scroll: 0 }));
    void refresh();
  };
  const openTaskDetail = async (
    target: TaskInspectParams,
    evidence?: "evidence" | "collaboration",
  ): Promise<void> => {
    const token = ++navigation.current;
    changeBrowser.close();
    returnToHistory.current = historyBrowser.state.open;
    await (returnToHistory.current ? historyBrowser.suspend() : historyBrowser.close());
    if (token !== navigation.current) return;
    setState((prev) => ({ ...prev, open: true, detail: undefined, scroll: 0 }));
    await taskBrowser.open(target);
    if (evidence !== undefined && token === navigation.current)
      await taskBrowser.showEvidence(evidence);
  };
  const openTask = (target: TaskInspectParams): void => {
    void openTaskDetail(target);
  };
  const openHistory = (command?: TaskHistoryCommand): void => {
    const token = ++navigation.current;
    changeBrowser.close();
    returnToHistory.current = false;
    void taskBrowser.closeObservation().then(() => {
      if (token !== navigation.current) return;
      setState((prev) => ({ ...prev, open: true, detail: undefined, scroll: 0 }));
      return historyBrowser.open(command);
    });
  };
  const openChanges = (command: TaskChangeCommand): void => {
    const token = ++navigation.current;
    changeBrowser.close();
    changesReturnToHistory.current = historyBrowser.state.open;
    const leaveHistory =
      changesReturnToHistory.current || returnToHistory.current
        ? historyBrowser.suspend()
        : historyBrowser.close();
    void leaveHistory
      .then(() => (token === navigation.current ? taskBrowser.suspendObservation() : undefined))
      .then(() => {
        if (token !== navigation.current) return;
        setState((prev) => ({ ...prev, open: true, detail: undefined, scroll: 0 }));
        return changeBrowser.open(command);
      });
  };
  const handleKey = (input: string, key: Key, model: ScreenModel | undefined): void => {
    if (key.eventType === "release" || key.ctrl || key.meta || key.shift || key.super || key.hyper)
      return;
    if (changeBrowser.state.open) {
      changeBrowser.handleKey(input, key, model?.swarmDetailViewport);
      if (!changeBrowser.state.open && changesReturnToHistory.current) {
        changesReturnToHistory.current = false;
        void historyBrowser.resume();
      }
      return;
    }
    if (historyBrowser.state.open) {
      const id = historyBrowser.selectedTask();
      if (input === "f" && id !== undefined)
        openChanges({ method: "task/changeList", params: { taskId: id } });
      else if ((input === "s" || input === "e" || input === "m") && id !== undefined)
        void openTaskDetail(
          { taskId: id },
          input === "e" ? "evidence" : input === "m" ? "collaboration" : undefined,
        );
      else historyBrowser.handleKey(input, key, model?.swarmDetailViewport);
      return;
    }
    if (taskBrowser.state.target !== undefined) {
      if (input === "w" && taskBrowser.state.inspection?.status === "found") {
        openChanges({
          method: "task/changeList",
          params: { taskId: taskBrowser.state.inspection.task.id },
        });
        return;
      }
      if (key.escape && returnToHistory.current) {
        const token = ++navigation.current;
        returnToHistory.current = false;
        void taskBrowser
          .closeObservation()
          .then(() => (token === navigation.current ? historyBrowser.resume() : undefined));
        return;
      }
      if (input === "h" && taskBrowser.state.inspection?.status === "found") {
        openHistory({
          method: "task/history",
          params: { taskId: taskBrowser.state.inspection.task.id },
        });
        return;
      }
      if (key.escape) taskBrowser.cancel();
      else taskBrowser.handleKey(input, key, model?.swarmDetailViewport);
      return;
    }
    if (input === "h") openHistory();
    else if (key.escape)
      setState((prev) => ({
        ...prev,
        open: prev.detail !== undefined,
        detail: undefined,
        scroll: 0,
      }));
    else if (input === "r") void refresh();
    else if (state.detail !== undefined) {
      const viewport = model?.swarmDetailViewport;
      if (viewport === undefined) return;
      const delta = key.upArrow
        ? -1
        : key.downArrow
          ? 1
          : key.pageUp
            ? -viewport.capacity
            : key.pageDown
              ? viewport.capacity
              : 0;
      if (delta !== 0 || key.home || key.end)
        setState((prev) => ({
          ...prev,
          scroll: key.home
            ? 0
            : key.end
              ? viewport.maxStart
              : Math.min(
                  viewport.maxStart,
                  Math.max(0, Math.min(prev.scroll, viewport.maxStart) + delta),
                ),
        }));
    } else if (key.tab)
      setState((prev) => ({ ...prev, view: prev.view === "main" ? "matrix" : "main", scroll: 0 }));
    else if (input === "m" && state.view === "main")
      setState((prev) => ({ ...prev, group: prev.group === "caste" ? "status" : "caste" }));
    else if (key.upArrow || key.downArrow || key.home || key.end)
      setState((prev) => {
        const items =
          prev.view === "main"
            ? [...swarmAntGroups(swarm.ants, prev.group).values()].flat()
            : swarm.tasks;
        const id = prev.view === "main" ? prev.antId : prev.taskId;
        const index = Math.max(
          0,
          items.findIndex((item) => item.id === id),
        );
        const next = key.home
          ? 0
          : key.end
            ? items.length - 1
            : Math.max(0, Math.min(items.length - 1, index + (key.upArrow ? -1 : 1)));
        return {
          ...prev,
          ...(prev.view === "main" ? { antId: items[next]?.id } : { taskId: items[next]?.id }),
        };
      });
    else if (key.return && state.view === "matrix") {
      const visible = model?.swarmSelection;
      if (visible?.kind === "task" && visible.id === selected?.id) openTask({ taskId: visible.id });
    } else if (key.return || (input === "i" && state.view === "matrix"))
      setState((prev) => {
        const visible = model?.swarmSelection;
        const items =
          prev.view === "main"
            ? [...swarmAntGroups(swarm.ants, prev.group).values()].flat()
            : swarm.tasks;
        const id = prev.view === "main" ? prev.antId : prev.taskId;
        const item = items.find((item) => item.id === id) ?? items[0];
        return visible?.kind === (prev.view === "main" ? "ant" : "task") && visible.id === item?.id
          ? { ...prev, detail: visible, scroll: 0 }
          : prev;
      });
  };
  return {
    openPanel,
    openTask,
    openHistory,
    openChanges,
    handleKey,
    props: {
      swarmOpen: state.open,
      swarmGroup: state.group,
      swarmView: state.view,
      ...(selected !== undefined ? { swarmSelectedId: selected.id } : {}),
      ...(detail !== undefined ? { swarmDetail: detail } : {}),
      swarmDetailScroll: state.scroll,
      ...(taskBrowser.state.target === undefined ? {} : { taskQuery: taskBrowser.state }),
      ...(historyBrowser.state.open ? { taskHistory: historyBrowser.state } : {}),
      ...(changeBrowser.state.open ? { taskChanges: changeBrowser.state } : {}),
    },
  };
}
