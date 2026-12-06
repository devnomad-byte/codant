/**
 * 蚁群调度引擎（DDD21 §4.2）：响应阈值（Bonabeau/Theraulaz）的确定性落地——
 * schedule() 纯函数四门（熔断→容量→文件互斥→预算→阈值），决策全留痕入任务卡；
 * θ 表强化=专业化记忆（成功×0.9/失败×1.1，落盘跨重启）。
 * 理论映射：刺激 s=任务基线+trail 加成−doubt 折减；θ=蚁种×任务类型阈值。
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { dataRoot } from "../platform.js";

export type AntKind = "code" | "search" | "review" | "other";
export const ANT_KINDS: readonly AntKind[] = ["code", "search", "review", "other"];

export interface SchedulerConfig {
  readonly enabled: boolean;
  readonly maxParallelAnts: number;
  readonly maxTurnsPerSubtask: number;
  readonly thresholdPersist: boolean;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  enabled: true,
  maxParallelAnts: 3,
  maxTurnsPerSubtask: 20,
  thresholdPersist: true,
};

/** θ 上下限（Bonabeau 模型的有界强化）。 */
export const THRESHOLD_MIN = 2;
export const THRESHOLD_MAX = 9;
/** 刺激基线：任务卡存在即响应价值 5。 */
export const STIMULUS_BASELINE = 5;
/** trail 加成上限（同型顺利历史）。 */
export const TRAIL_BONUS_CAP = 3;

export type CasteThresholds = Record<AntKind, number>;

export const DEFAULT_THRESHOLDS: Readonly<Record<string, CasteThresholds>> = {
  worker: { code: 5, search: 6, review: 6, other: 5 },
  scout: { code: 6, search: 5, review: 6, other: 6 },
};

/** θ 表；异步加载/保存的顺序与生命周期由调用方拥有。 */
export class ThresholdTable {
  #table: Record<string, CasteThresholds>;

  constructor(initial: Record<string, CasteThresholds> = cloneDefaults()) {
    this.#table = initial;
  }

  threshold(caste: string, kind: AntKind): number {
    return this.#table[caste]?.[kind] ?? DEFAULT_THRESHOLDS[caste]?.[kind] ?? 5;
  }

  /** 强化回路：成功→θ×0.9（更愿接）；失败→θ×1.1（更挑剔）。 */
  reinforce(caste: string, kind: AntKind, success: boolean): number {
    const row = (this.#table[caste] ??= {
      code: 5,
      search: 5,
      review: 5,
      other: 5,
    });
    const raw = row[kind] * (success ? 0.9 : 1.1);
    row[kind] = Math.round(clamp(raw, THRESHOLD_MIN, THRESHOLD_MAX) * 10) / 10;
    return row[kind];
  }

  toJSON(): Record<string, CasteThresholds> {
    return JSON.parse(JSON.stringify(this.#table)) as Record<string, CasteThresholds>;
  }

  static fromJSON(raw: unknown): ThresholdTable {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw))
      throw new Error("调度阈值文件必须是蚁种到阈值的对象");
    const table: Record<string, CasteThresholds> = cloneDefaults();
    for (const [caste, kinds] of Object.entries(raw as Record<string, unknown>)) {
      if (kinds === null || typeof kinds !== "object" || Array.isArray(kinds))
        throw new Error("调度阈值行必须是对象");
      const row: CasteThresholds = {
        ...(table[caste] ?? { code: 5, search: 5, review: 5, other: 5 }),
      };
      for (const kind of ANT_KINDS) {
        if (!Object.hasOwn(kinds, kind)) continue;
        const value = (kinds as Record<string, unknown>)[kind];
        if (
          typeof value !== "number" ||
          !Number.isFinite(value) ||
          value < THRESHOLD_MIN ||
          value > THRESHOLD_MAX
        )
          throw new Error("调度阈值必须是 2 到 9 的有限数值");
        row[kind] = value;
      }
      table[caste] = row;
    }
    return new ThresholdTable(table);
  }

  /** 捕获本次独立快照；候选失败不触碰旧状态，临时文件保留供诊断。 */
  async save(path: string): Promise<void> {
    const snapshot = JSON.stringify(this.toJSON());
    if (Buffer.byteLength(snapshot, "utf8") > 64 * 1024) throw new Error("调度阈值快照超过 64KiB");
    await mkdir(dirname(path), { recursive: true });
    const candidate = `${path}.${randomUUID()}.tmp`;
    const file = await open(candidate, "wx", 0o600);
    try {
      await file.writeFile(snapshot, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(candidate, path);
  }

  static async load(
    path: string,
    onSource?: (source: "loaded" | "missing-default") => void,
  ): Promise<ThresholdTable> {
    const file = await open(path, "r").catch((error: unknown) => {
      if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT")
        return undefined;
      throw error;
    });
    if (file === undefined) {
      onSource?.("missing-default");
      return new ThresholdTable();
    }
    const buffer = Buffer.alloc(64 * 1024 + 1);
    let length = 0;
    try {
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
    } finally {
      await file.close();
    }
    if (length > 64 * 1024) throw new Error("调度阈值文件超过 64KiB");
    let raw: unknown;
    try {
      raw = JSON.parse(buffer.subarray(0, length).toString("utf8"));
    } catch {
      // JSON.parse 的错误可包含损坏正文；诊断不携带该正文。
      throw new Error("调度阈值文件不是有效 JSON");
    }
    const table = ThresholdTable.fromJSON(raw);
    onSource?.("loaded");
    return table;
  }
}

export function schedulerStatePath(dataDirectory?: string): string {
  return resolve(dataRoot(dataDirectory), "scheduler.json");
}

/** 刺激值：基线 + trail/10（封顶 3）− doubt/10（下限 1）。 */
export function stimulusOf(input: {
  trailConcentration: number;
  doubtConcentration: number;
}): number {
  const bonus = Math.min(TRAIL_BONUS_CAP, input.trailConcentration / 10);
  const penalty = input.doubtConcentration / 10;
  return Math.max(1, Math.round((STIMULUS_BASELINE + bonus - penalty) * 10) / 10);
}

/** alarm 全局熔断：有效浓度 ≥12 → 暂停新派工 5 分钟（返回解禁时刻）。 */
export const CIRCUIT_ALARM_THRESHOLD = 12;
export const CIRCUIT_COOLDOWN_MS = 5 * 60_000;

export function circuitBreakerUntil(alarmConcentration: number, now: number): number | undefined {
  return alarmConcentration >= CIRCUIT_ALARM_THRESHOLD ? now + CIRCUIT_COOLDOWN_MS : undefined;
}

export interface ScheduleInput {
  readonly caste: string;
  readonly kind: AntKind;
  /** 本子任务声明会写的文件集（缺失/空=保守视为写全库）。 */
  readonly files: readonly string[];
  readonly turns: number;
  readonly threshold: number;
  /** 容量快照（registry 槽位/总量/深度）。 */
  readonly capacity: { slotsFree: boolean; totalFree: boolean; depthOk: boolean };
  /** 运行中任务及其保留文件集（互斥校验数据源）。 */
  readonly running: readonly { taskId: string; files: readonly string[] }[];
  /** Production always supplies the authoritative check, including checked-none. */
  readonly fileScope?: { readonly conflict: { readonly taskId: string } | undefined };
  readonly runningSubAnts: number;
  readonly stimulus: number;
  readonly circuitOpenUntil: number | undefined;
  readonly config: SchedulerConfig;
  readonly now: number;
  /** DDD29 G：父任务 alarm 有效浓度（raid 形态调制——alarm≥7 纵队串行/≥3 收敛 2/平静=群猎面）。 */
  readonly alarm?: number;
}

export interface ScheduleDecision {
  readonly decision: "dispatch" | "queue" | "reject";
  readonly reason: string;
  /** 入任务卡的调度留痕（可解释）。 */
  readonly note: string;
}

/** 规范化：斜杠统一+小写+去前导 ./+词法消 . / ..（纯函数——写端 normalizeClaimPath 为权威）。 */
function normalizeFile(path: string): string {
  const unified = path.replaceAll("\\", "/").toLowerCase();
  const out: string[] = [];
  for (const seg of unified.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join("/");
}

/** 文件集相交判定：空声明=写全库（与一切相交——保守）。 */
export function filesIntersect(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a.map(normalizeFile));
  const setB = new Set(b.map(normalizeFile));
  if (setA.size === 0 || setB.size === 0) return true;
  for (const file of setA) {
    if (setB.has(file)) return true;
  }
  return false;
}

/** 四门调度（纯函数）：熔断→容量→文件互斥→预算→阈值。 */
export function schedule(input: ScheduleInput): ScheduleDecision {
  const mark = (ok: boolean): string => (ok ? "✓" : "✗");
  // 门 0：熔断
  if (input.circuitOpenUntil !== undefined && input.circuitOpenUntil > input.now) {
    const remain = Math.ceil((input.circuitOpenUntil - input.now) / 60_000);
    return {
      decision: "queue",
      reason: "全局告警熔断中",
      note: `调度：熔断✗（alarm≥${CIRCUIT_ALARM_THRESHOLD}，剩 ${remain} 分钟）→ 排队`,
    };
  }
  // 门 1：容量
  const capacityOk = input.capacity.slotsFree && input.capacity.totalFree && input.capacity.depthOk;
  if (!capacityOk) {
    return {
      decision: "queue",
      reason: "蚁群容量已满（槽位/总量/深度）",
      note: `调度：容量${mark(false)}（槽位${mark(input.capacity.slotsFree)} 总量${mark(input.capacity.totalFree)} 深度${mark(input.capacity.depthOk)}）→ 排队`,
    };
  }
  // 门 2：文件互斥（与运行中任务保留集相交=串行化排队）
  const conflict =
    input.fileScope === undefined
      ? input.running.find((task) => filesIntersect(input.files, task.files))
      : input.fileScope.conflict;
  if (conflict !== undefined) {
    return {
      decision: "queue",
      reason: `文件与运行中任务 ${conflict.taskId} 相交（并行写保护）`,
      note: `调度：互斥✗（与 ${conflict.taskId} 文件相交）→ 排队（串行化）`,
    };
  }
  // 门 3：预算（并行度=queue 可恢复；轮次超限=reject 硬拒）
  if (input.turns > input.config.maxTurnsPerSubtask) {
    return {
      decision: "reject",
      reason: `子任务轮次 ${input.turns} 超上限 ${input.config.maxTurnsPerSubtask}`,
      note: `调度：预算✗（turns ${input.turns}>${input.config.maxTurnsPerSubtask}）→ 拒绝`,
    };
  }
  // DDD29 G：raid 形态调制——alarm 高浓度=告警抑制出工（Wilson 浓度分层同 DDD15 语义）：
  // alarm≥7 纵队（串行）；≥3 收敛 2；平静=群猎面（config 上限）。
  const alarmCap =
    input.alarm === undefined
      ? input.config.maxParallelAnts
      : input.alarm >= 7
        ? 1
        : input.alarm >= 3
          ? 2
          : input.config.maxParallelAnts;
  const effectiveCap = Math.min(input.config.maxParallelAnts, alarmCap);
  const raidShape = effectiveCap <= 1 ? "纵队" : "群猎面";
  const budgetOk = input.runningSubAnts < effectiveCap;
  if (!budgetOk) {
    return {
      decision: "queue",
      reason: `并行子蚁已达上限 ${effectiveCap}（${raidShape}）`,
      note: `调度：预算✗（并行 ${input.runningSubAnts}/${effectiveCap}，${raidShape}）→ 排队`,
    };
  }
  // 门 4：阈值（s ≥ θ 才派）
  const thresholdOk = input.stimulus >= input.threshold;
  const gate = `阈值 ${input.stimulus}≥${input.threshold}${mark(thresholdOk)}`;
  if (!thresholdOk) {
    return {
      decision: "queue",
      reason: `刺激值 ${input.stimulus} 未达阈值 ${input.threshold}`,
      note: `调度：容量✓ 互斥✓ 预算✓ ${gate} → 排队`,
    };
  }
  return {
    decision: "dispatch",
    reason: "四门通过",
    note: `调度：容量✓ 互斥✓ 预算✓（并行 ${input.runningSubAnts}/${effectiveCap}，${raidShape}）${gate} → 派发`,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function cloneDefaults(): Record<string, CasteThresholds> {
  return Object.assign(
    Object.create(null) as Record<string, CasteThresholds>,
    JSON.parse(JSON.stringify(DEFAULT_THRESHOLDS)) as Record<string, CasteThresholds>,
  );
}
