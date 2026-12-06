/**
 * 记忆 diff 审计+回滚（DDD14 §2.6 / I1-I2 + DDD19 E 组接线）：
 * 兼容 memory_changes.log 旧快照和 memory_changes.jsonl 新版审计、diff 报告与 rollback。
 * 红线：日志只追加永不删改；rollback 拒绝手写卡（manual）；rollback 本身也入日志。
 */
import { mkdir, open, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import type { MemoryStore } from "./store.js";
import { ConfigError } from "../model/types.js";
import { encodeChange, recoveryRejection, snapshotStatus } from "./audit-record.js";
import type { ChangeSnapshot } from "./audit-record.js";
import { decodeAuditChange, MemoryAuditReader } from "./audit-reader.js";
import type { MemoryChangeRecord } from "./commit-audit.js";
import { MemoryCommitFiles } from "./commit-files.js";

/** 内容快照上限（防日志膨胀；超限截断并标记——rollback 提示不可完整恢复）。 */
export { SNAPSHOT_MAX_CHARS } from "./audit-record.js";

export interface LegacyChangeRecord {
  readonly version?: 1;
  readonly ts: number;
  readonly op: "ADD" | "UPDATE" | "DELETE" | "MERGE" | "SUPERSEDE" | "ROLLBACK";
  readonly id: string;
  readonly title: string;
  readonly scope?: string;
  readonly type?: string;
  readonly manual?: boolean;
  readonly before_hash?: string;
  readonly after_hash?: string;
  /** DDD19：内容快照（rollback 的恢复源；16K 截断）。 */
  readonly before_content?: string;
  readonly after_content?: string;
  readonly before_snapshot?: ChangeSnapshot;
  readonly after_snapshot?: ChangeSnapshot;
}

export type ChangeRecord = LegacyChangeRecord | MemoryChangeRecord;

export interface DiffReport {
  readonly id: string;
  readonly generatedAt: number;
  readonly changes: readonly ChangeRecord[];
  readonly summary: string;
}

/** 追加操作日志到 memory_changes.log。 */
export async function logChange(
  memoryRoot: string,
  record: LegacyChangeRecord,
): Promise<LegacyChangeRecord> {
  const encoded = encodeChange(record);
  const path = join(memoryRoot, "memory_changes.log");
  try {
    await mkdir(memoryRoot, { recursive: true });
    const file = await open(path, "a+");
    try {
      const { size } = await file.stat();
      let separator = "";
      if (size > 0) {
        const tail = Buffer.alloc(1);
        const { bytesRead } = await file.read(tail, 0, 1, size - 1);
        if (bytesRead !== 1) throw new Error("读取审计日志末字节失败");
        if (tail[0] !== 10) separator = "\n";
      }
      await file.appendFile(`${separator}${JSON.stringify(encoded)}\n`, "utf8");
    } finally {
      await file.close();
    }
    return encoded;
  } catch (error) {
    throw new ConfigError("记忆审计追加失败，未重复尝试写入", { cause: error });
  }
}

/** 读取全部操作日志。 */
export async function readChanges(memoryRoot: string): Promise<ChangeRecord[]> {
  return new MemoryAuditReader(new MemoryCommitFiles(memoryRoot)).readChanges();
}

/** 生成 diff 报告（保存为 markdown 文件）。 */
export async function generateDiffReport(
  memoryRoot: string,
  selection?: number | readonly ChangeRecord[],
): Promise<DiffReport> {
  const all =
    selection !== undefined && typeof selection !== "number"
      ? selection.map(decodeAuditChange)
      : await readChanges(memoryRoot);
  const changes = typeof selection === "number" ? all.filter((c) => c.ts > selection) : all;
  const generatedAt = Date.now();
  const id = `diff-${generatedAt.toString(36)}-${randomUUID()}`;
  const lines: string[] = [
    `# 记忆变更报告 ${id}`,
    `生成时间：${new Date(generatedAt).toISOString()}`,
    `变更数：${changes.length}`,
    "",
  ];
  for (const change of changes) {
    const icon =
      change.op === "ADD"
        ? "＋"
        : change.op === "DELETE"
          ? "－"
          : change.op === "UPDATE"
            ? "±"
            : "⟳";
    lines.push(`- ${icon} [${change.op}] ${change.title} (${change.id})`);
    if (change.version === 2) {
      lines.push(`  变更身份：${change.changeId}；完整恢复依据私有原像及当前卡片保护。`);
      for (const side of ["before", "after"] as const) {
        const preview = change[`${side}_snapshot`];
        if (preview !== undefined)
          lines.push(`  ${side} 脱敏正文预览：${preview.truncated ? "已截断" : "完整预览"}`);
      }
    } else
      lines.push(
        `  正文快照：before ${snapshotStatus(change, "before")} / after ${snapshotStatus(change, "after")}`,
      );
    if (change.manual === true) lines.push("  手编记忆受保护。");
    else if (
      change.version === 2 ||
      (change.op === "UPDATE" && recoveryRejection(change) === undefined)
    )
      lines.push(`  按卡ID回滚入口：/memory rollback ${change.id}`);
  }
  if (changes.length === 0) lines.push("（无变更）");
  lines.push("", "回滚按卡ID；旧日志只证明正文资格，新版依据私有完整原像，当前保护仍须检查。", "");

  const reportPath = join(memoryRoot, `${id}.md`);
  await writeFile(reportPath, lines.join("\n"), { encoding: "utf8", flag: "wx", mode: 0o600 });

  return {
    id,
    generatedAt,
    changes,
    summary: `${changes.length} 条变更（+${changes.filter((c) => c.op === "ADD").length}/-${changes.filter((c) => c.op === "DELETE").length}/±${changes.filter((c) => c.op === "UPDATE").length}）`,
  };
}

/** 列出所有 diff 报告文件。 */
export async function listDiffReports(
  memoryRoot: string,
): Promise<{ id: string; generatedAt: number }[]> {
  return new MemoryAuditReader(new MemoryCommitFiles(memoryRoot)).listReports();
}

/** 内容哈希（用于 before/after 对比）。 */
export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export interface RollbackResult {
  readonly ok: boolean;
  readonly action: "restored" | "removed";
  readonly restoredId?: string;
  readonly reason?: string;
}

/**
 * The actual Store owns the FIFO, original accepted plan and complete inverse effects.
 */
export async function rollbackMemory(
  memoryRoot: string,
  store: MemoryStore,
  cardId: string,
): Promise<RollbackResult> {
  if (resolve(memoryRoot) !== resolve(store.root))
    throw new ConfigError("记忆回滚根目录与实际Store owner不符，未扩大授权");
  return store.rollback(cardId);
}
