import { randomUUID } from "node:crypto";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { assertHistorySource } from "../ant/session-history-source.js";
import { MEMORY_RAW_BYTES } from "./card-edit.js";
import type { MemoryCommitFiles } from "./commit-files.js";
import { memorySnapshotBytes } from "./commit-plan.js";
import type { MemoryCommitOp, MemoryCommitSnapshot } from "./commit-plan.js";

/** The Store owns candidate handles; candidate files stay private and are never cleaned away. */
export class MemoryCommitCards {
  readonly #handles = new Set<FileHandle>();
  constructor(readonly files: MemoryCommitFiles) {}

  get hasResources(): boolean {
    return this.#handles.size !== 0;
  }
  async drain(): Promise<void> {
    const failures: unknown[] = [];
    for (const file of this.#handles) {
      try {
        await file.close();
        this.#handles.delete(file);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "记忆候选句柄释放未确认，原owner保留");
  }

  async path(snapshot: MemoryCommitSnapshot, create = false): Promise<string> {
    memorySnapshotBytes(snapshot);
    const directory = await this.files.directory(dirname(snapshot.logicalPath), create);
    if (directory === undefined) return join(this.files.root, snapshot.logicalPath);
    return join(directory, basename(snapshot.logicalPath));
  }

  /** Recovery accepts complete before/after bytes only; it never treats a partial file as absent. */
  async state(op: MemoryCommitOp): Promise<"before" | "after"> {
    const target = (op.after ?? op.before)!;
    const raw = await this.files.read(target.logicalPath, MEMORY_RAW_BYTES);
    const matches = (snapshot: MemoryCommitSnapshot | null): boolean =>
      snapshot === null ? raw === undefined : raw?.equals(memorySnapshotBytes(snapshot)) === true;
    if (matches(op.after)) return "after";
    if (matches(op.before)) return "before";
    throw new Error("记忆卡片不是原计划完整before/after，保留计划和当前原文");
  }

  async #candidate(snapshot: MemoryCommitSnapshot, guard: () => void): Promise<string> {
    guard();
    const target = await this.path(snapshot, true);
    guard();
    const relative = `${dirname(snapshot.logicalPath)}/.memory-commit-${randomUUID()}.tmp`;
    const candidate = join(dirname(target), basename(relative));
    const file = await open(candidate, "wx", 0o600);
    this.#handles.add(file);
    let failed = false,
      cause: unknown;
    try {
      await file.writeFile(memorySnapshotBytes(snapshot));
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
          ? new AggregateError([cause, error], "记忆候选写入和关闭均失败", { cause })
          : error;
      }
    }
    if (!(await this.files.read(relative, MEMORY_RAW_BYTES))?.equals(memorySnapshotBytes(snapshot)))
      throw new Error("记忆完整候选原字节未确认，未发布卡片");
    return candidate;
  }

  /** Only a current authorized guard can start a new knowledge effect; recovery reads need none. */
  async apply(
    op: MemoryCommitOp,
    guard: () => void,
    verifySource?: () => Promise<void>,
  ): Promise<void> {
    await this.drain();
    if ((await this.state(op)) === "after") return;
    guard();
    const snapshot = (op.after ?? op.before)!;
    const target = await this.path(snapshot);
    const original = op.before === null ? undefined : await lstat(target, { bigint: true });
    const candidate = op.after === null ? undefined : await this.#candidate(op.after, guard);
    if (verifySource !== undefined) await verifySource();
    if ((await this.state(op)) !== "before")
      throw new Error("记忆卡片在发布候选前变化，未覆盖或删除");
    if (original !== undefined) {
      const current = await lstat(target, { bigint: true });
      if (!current.isFile() || current.isSymbolicLink()) throw new Error("记忆卡片来源已变化");
      assertHistorySource(current, original);
    }
    guard();
    if (op.after === null) await unlink(target);
    else if (op.before !== null) await rename(candidate!, target);
    else {
      try {
        await link(candidate!, target);
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "EEXIST"
        )
          throw error;
        if ((await this.state(op)) !== "after") throw error;
      }
    }
    // Confirm the effect before a caller checks cancellation for its next phase.
    if ((await this.state(op)) !== "after") throw new Error("记忆卡片已操作但后态未确认，保原计划");
  }
}
