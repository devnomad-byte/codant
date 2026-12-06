/**
 * 任务事实持久化（DDD29 F 组·最小切片）：append-only JSONL——DDD19 追加纪律同款。
 * 记 submit/claim/terminal/cancel-request/merge-back 事实；daemon 启动恢复：
 * 未终态根→重建 failed("daemon 重启中断——待核查") 摘要卡 + 孤儿 worktree 清理。
 * 全量 SQLite 任务库/未决审批恢复=后置（诚实边界）。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { PheromoneBus } from "@codant/core/bus";

export interface TaskFact {
  readonly t: number;
  readonly type: "submit" | "claim" | "terminal" | "cancel-request" | "merge-back";
  readonly taskId: string;
  readonly rootTaskId: string;
  readonly title?: string;
  readonly status?: string;
  readonly note?: string;
}

function factsDir(dataDir: string): string {
  return join(dataDir, "tasks");
}

function factsPath(dataDir: string, taskId: string): string {
  return join(factsDir(dataDir), taskId.replaceAll("-", "").slice(0, 8), "facts.jsonl");
}

/** 追加一条任务事实（best-effort：落盘失败不阻塞围猎主链）。 */
export function appendTaskFact(dataDir: string, fact: Omit<TaskFact, "t">): void {
  try {
    const path = factsPath(dataDir, fact.taskId);
    mkdirSync(join(path, ".."), { recursive: true });
    appendFileSync(path, JSON.stringify({ ...fact, t: Date.now() }) + "\n", "utf8");
  } catch {
    // 持久化失败=降级为纯内存（WIKI-056 全库后置）
  }
}

export interface RecoveredRoot {
  readonly taskId: string;
  readonly title: string;
}

/**
 * 启动恢复：扫描 facts.jsonl，未终态根 → 重建 failed 摘要卡（可 task/get 查询）。
 * 返回恢复的根清单（诊断/日志用）。bus 恢复卡=新 id，原 id 进标题（bus 公开语义零改）。
 */
export function recoverInterruptedRoots(dataDir: string, bus: PheromoneBus): RecoveredRoot[] {
  const dir = factsDir(dataDir);
  if (!existsSync(dir)) return [];
  const recovered: RecoveredRoot[] = [];
  const roots = new Map<string, { title: string; terminal: boolean }>();
  for (const name of readdirSync(dir)) {
    const path = join(dir, name, "facts.jsonl");
    if (!existsSync(path)) continue;
    let lines: string[];
    try {
      lines = readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l.trim().length > 0);
    } catch {
      continue;
    }
    for (const line of lines) {
      try {
        const fact = JSON.parse(line) as TaskFact;
        const root = fact.rootTaskId;
        const current = roots.get(root) ?? { title: "", terminal: false };
        if (fact.type === "submit" && fact.taskId === root && fact.title !== undefined) {
          current.title = fact.title;
        }
        if (fact.type === "terminal" && fact.taskId === root) {
          current.terminal = true;
        }
        roots.set(root, current);
      } catch {
        // 损坏行跳过（append-only 容忍）
      }
    }
  }
  for (const [rootId, info] of roots) {
    if (info.terminal) continue;
    const short = rootId.replaceAll("-", "").slice(0, 8);
    const card = bus.submit({
      title: `【恢复】${info.title || "未命名任务"}（原任务 ${short} 因 daemon 重启中断——待核查）`,
      acceptance: "人工核查原任务的工作区状态",
    });
    try {
      // 摘要卡直接落终态：failed——重启中断不冒称可继续（诚实边界）
      bus.claim(card.id, "daemon-recovery");
      bus.fail(card.id, "daemon-recovery", 1, `daemon 重启中断（原任务 ${short}）——待核查`);
    } catch {
      // bus 状态异常——摘要卡留 pending 也可查
    }
    appendTaskFact(dataDir, {
      type: "terminal",
      taskId: rootId,
      rootTaskId: rootId,
      status: "interrupted-recovered",
      note: "daemon 重启——重建摘要卡",
    });
    recovered.push({ taskId: rootId, title: info.title });
  }
  return recovered;
}
