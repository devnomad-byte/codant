import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";

import { ConfigError } from "../model/types.js";
import { decodeChange } from "./audit-record.js";
import { decodeMemoryChange } from "./commit-audit.js";
import { MemoryCommitFiles } from "./commit-files.js";
import { decodeMemoryCommitPlan } from "./commit-plan.js";
import { decodeMemoryCommitReceipt, receiptKey } from "./commit-receipts.js";
import type { ChangeRecord } from "./workspace.js";

const FULL_BYTES = 64 * 1024 * 1024;
const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** Version dispatch is explicit; a malformed modern fact never becomes a legacy fact. */
export function decodeAuditChange(value: unknown): ChangeRecord {
  if (typeof value === "object" && value !== null && "version" in value && value.version === 2)
    return decodeMemoryChange(value);
  return decodeChange(value);
}

/** A failed standalone read still owns its failed-close handles for explicit drain. */
export class MemoryAuditReadError extends ConfigError {
  constructor(
    readonly files: MemoryCommitFiles,
    cause: unknown,
  ) {
    super("记忆审计读取未确认，原原因及读取owner保留，未作为空历史处理", { cause });
  }
}

/** Passive evidence only. Store rollback prepares its accepted bytes before using this reader. */
export class MemoryAuditReader {
  constructor(readonly files: MemoryCommitFiles) {}

  async readStreams(): Promise<{ log: ChangeRecord[]; jsonl: ChangeRecord[] }> {
    const streams: { log: ChangeRecord[]; jsonl: ChangeRecord[] } = { log: [], jsonl: [] };
    try {
      for (const name of ["log", "jsonl"] as const) {
        await this.files.scan(
          `memory_changes.${name}`,
          (line, lineNumber) => {
            try {
              const fact = decodeAuditChange(JSON.parse(line));
              if (fact.version === 2 && !line.endsWith("\n"))
                throw new Error("新版审计末行未完整，未按旧格式接受");
              streams[name].push(fact);
            } catch (cause) {
              throw new ConfigError(`记忆审计${name}第${lineNumber}行无效或版本不支持`, { cause });
            }
          },
          name === "log",
        );
      }
      return streams;
    } catch (cause) {
      throw new MemoryAuditReadError(this.files, cause);
    }
  }

  async readChanges(): Promise<ChangeRecord[]> {
    const { log, jsonl } = await this.readStreams();
    // This stable merge is for display only; physical stream order remains available to undo.
    return [...log, ...jsonl].sort((a, b) => a.ts - b.ts);
  }

  async listReports(): Promise<{ id: string; generatedAt: number }[]> {
    try {
      const directory = await this.files.directory("");
      if (directory === undefined) return [];
      const reports: { id: string; generatedAt: number }[] = [];
      for (const name of await readdir(directory)) {
        if (!name.startsWith("diff-") || !name.endsWith(".md")) continue;
        const modern = /^diff-v2-([a-f0-9]{64})\.md$/u.exec(name);
        if (modern === null) {
          if (name.startsWith("diff-v2-")) throw new Error("新版记忆报告身份无效，未当旧报告处理");
          const raw = await this.files.read(name, FULL_BYTES);
          if (raw === undefined) continue;
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
          const issued = /^diff-([0-9a-z]+)(?:-|\.md$)/u.exec(name);
          const time = issued === null ? NaN : Number.parseInt(issued[1]!, 36);
          // Legacy files carry no full-plan receipt guarantee; an unknown timestamp stays unknown.
          reports.push({
            id: name.slice(0, -3),
            generatedAt: Number.isSafeInteger(time) ? time : 0,
          });
          continue;
        }
        const batchId = modern[1]!;
        const rawPlan = await this.files.read(`changes/${batchId}/plan.jsonl`, FULL_BYTES);
        if (rawPlan === undefined) throw new Error("新版记忆报告缺原受理计划，未按文件名确认");
        const plan = decodeMemoryCommitPlan(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawPlan),
        );
        if (plan.batchId !== batchId || plan.report?.name !== name)
          throw new Error("记忆报告与原计划身份不符");
        const planHash = hash(rawPlan);
        const facts = new Set<string>();
        await this.files.scan(`changes/${batchId}/receipts.jsonl`, (line) => {
          const fact = decodeMemoryCommitReceipt(line, plan, planHash, facts);
          facts.add(receiptKey(fact.phase, fact.opId));
        });
        if (!facts.has(receiptKey("report", null))) continue;
        const raw = await this.files.read(name, FULL_BYTES);
        if (
          raw === undefined ||
          !raw.equals(Buffer.from(plan.report.body)) ||
          hash(raw) !== plan.report.sha256
        )
          throw new Error("已确认记忆报告完整正文或指纹不符，未略过坏事实");
        reports.push({ id: name.slice(0, -3), generatedAt: plan.issuedAt });
      }
      if ((await this.files.directory("")) !== directory)
        throw new Error("记忆报告目录在读取期间变化");
      return reports.sort((a, b) => b.generatedAt - a.generatedAt || a.id.localeCompare(b.id));
    } catch (cause) {
      throw new MemoryAuditReadError(this.files, cause);
    }
  }
}
