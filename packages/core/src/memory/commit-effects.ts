import { randomUUID } from "node:crypto";
import { link, open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { SessionHistoryWriter } from "../ant/session-history-writer.js";
import { decodeMemoryChange } from "./commit-audit.js";
import type { MemoryCommitFiles } from "./commit-files.js";
import type { MemoryCommitOp, MemoryCommitPlan } from "./commit-plan.js";

/** Owned by the actual commit engine, sharing its Store's guarded file reader. */
export class MemoryCommitEffects {
  #writer: SessionHistoryWriter | undefined;
  readonly #handles = new Set<FileHandle>();
  constructor(readonly files: MemoryCommitFiles) {}
  get hasResources(): boolean {
    return this.#writer !== undefined || this.#handles.size !== 0;
  }

  /** Discover only this stream's original intents, including a cold owner. */
  async prepareAuditRead(): Promise<void> {
    if (this.#writer === undefined) {
      const root = await this.files.directory("");
      if (
        root !== undefined &&
        (await this.files.directory(".writes/memory_changes")) !== undefined
      )
        this.#writer = new SessionHistoryWriter(root, "memory_changes");
    }
    await this.drain();
  }

  async #auditWriter(): Promise<SessionHistoryWriter> {
    const root = await this.files.directory("", true);
    this.#writer ??= new SessionHistoryWriter(root!, "memory_changes");
    return this.#writer;
  }
  async #auditPresent(op: MemoryCommitOp): Promise<boolean> {
    let found = false;
    const expected = decodeMemoryChange(JSON.parse(op.auditLine));
    await this.files.scan("memory_changes.jsonl", (line) => {
      const fact = decodeMemoryChange(JSON.parse(line));
      if (fact.changeId !== op.opId) return;
      if (found || JSON.stringify(fact) !== JSON.stringify(expected))
        throw new Error("记忆原变更身份存在重复或不同审计事实，未追加替代");
      found = true;
    });
    // A match observed before a failed scan is never returned as a confirmed fact.
    return found;
  }
  async audit(op: MemoryCommitOp): Promise<void> {
    const writer = await this.#auditWriter();
    await writer.recover();
    if (await this.#auditPresent(op)) return;
    await writer.append(op.auditLine);
    if (!(await this.#auditPresent(op))) throw new Error("记忆公共审计原事实未确认");
  }

  async report(plan: MemoryCommitPlan): Promise<void> {
    const report = plan.report;
    if (report === null) return;
    const expected = Buffer.from(report.body);
    const present = await this.files.read(report.name, 64 * 1024 * 1024);
    if (present !== undefined) {
      if (!present.equals(expected)) throw new Error("记忆原报告名已有不同或不完整内容，未覆盖");
      return;
    }
    const relative = `changes/${plan.batchId}/.report-${randomUUID()}.tmp`;
    const directory = await this.files.directory(`changes/${plan.batchId}`, true);
    const candidate = join(directory!, relative.split("/").at(-1)!);
    const file = await open(candidate, "wx", 0o600);
    this.#handles.add(file);
    let failed = false,
      cause: unknown;
    try {
      await file.writeFile(expected);
      await file.sync();
    } catch (error) {
      failed = true;
      cause = error;
      throw error;
    } finally {
      try {
        await file.close();
        this.#handles.delete(file);
      } catch (error) {
        throw failed
          ? new AggregateError([cause, error], "记忆报告候选写入和关闭均失败", { cause })
          : error;
      }
    }
    if (!(await this.files.read(relative, 64 * 1024 * 1024))?.equals(expected))
      throw new Error("记忆完整报告候选未确认，未发布");
    if ((await this.files.directory(`changes/${plan.batchId}`)) !== directory)
      throw new Error("记忆报告候选目录在发布前变化");
    const root = await this.files.directory("");
    try {
      await link(candidate, join(root!, report.name));
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "EEXIST"
      )
        throw error;
    }
    if (!(await this.files.read(report.name, 64 * 1024 * 1024))?.equals(expected))
      throw new Error("记忆原报告公开完整字节未确认，保原候选和计划");
  }

  /** Only accepted audit bytes and failed handles; never publishes a new card or report. */
  async drain(): Promise<void> {
    const errors: unknown[] = [];
    if (this.#writer !== undefined) {
      try {
        await this.#writer.drain();
        if (await this.#writer.hasPending()) throw new Error("记忆公共审计接受元件尚未确认");
        this.#writer = undefined;
      } catch (error) {
        errors.push(error);
      }
    }
    for (const file of this.#handles) {
      try {
        await file.close();
        this.#handles.delete(file);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "记忆公共输出资源未结清，原owner保留");
  }
}
