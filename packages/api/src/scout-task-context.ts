import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  compactionAttemptSchema,
  envelopesOf,
  snapshotSession,
  taskContextSourceSchema,
  taskContextViewSchema,
} from "@codant/core/ant";
import type {
  CompactionAttempt,
  SessionHistoryPersistence,
  SessionHistoryWriter,
  TaskContextSource,
  TaskContextStore,
  TaskContextView,
} from "@codant/core/ant";
import { ConfigError } from "@codant/core/model";
import type { NeutralMessage } from "@codant/core/model";

/** Auxiliary records share the original raw writer and never enter its message cursor. */
export class ScoutTaskContext implements TaskContextStore {
  #pending: string | undefined;
  #source: TaskContextSource | undefined;

  constructor(
    private readonly deps: {
      identity: {
        taskId: string;
        rootTaskId: string;
        agentId: string;
        generation: number;
        workspaceRoot: string;
      };
      dir: string;
      writer: SessionHistoryWriter;
      files: SessionHistoryPersistence["views"];
      history: NeutralMessage[];
      append(): Promise<void>;
      assertOriginal(): void;
      assertCurrent(): void;
      evidence(text: string): void;
    },
  ) {}

  get hasUnconfirmedWork(): boolean {
    return (
      this.#pending !== undefined ||
      this.deps.files.hasUnconfirmedCloseFor(this.deps.identity.taskId)
    );
  }

  /** Original accepted payload can settle after cancellation, without creating a new model call. */
  async settle(): Promise<void> {
    this.deps.assertOriginal();
    await this.deps.files.confirmFailed();
    const payload = this.#pending;
    if (payload === undefined) return;
    await this.deps.writer.append(payload);
    this.deps.assertOriginal();
    if (this.#pending !== payload) throw new ConfigError("Task context原待写批次变化");
    this.#pending = undefined;
  }

  async #append(fields: Record<string, unknown>): Promise<void> {
    this.deps.assertOriginal();
    if (this.#pending !== undefined) throw new ConfigError("Task context原辅助批次未确认");
    this.#pending =
      JSON.stringify({
        ...fields,
        version: 1,
        source: "worker-task-context",
        ...this.deps.identity,
        ts: Date.now(),
      }) + "\n";
    await this.settle();
  }

  async snapshot(rawCount: number): Promise<TaskContextSource> {
    this.deps.assertCurrent();
    await this.deps.append();
    this.deps.assertCurrent();
    if (rawCount !== this.deps.history.length || rawCount < 1)
      throw new ConfigError("Task压缩原始水位变化，未创建快照");
    const latest = envelopesOf(this.deps.history).at(-1);
    if (latest === undefined) throw new ConfigError("Task压缩缺少原记录身份");
    const sourceSnapshot = basename(
      await snapshotSession(this.deps.dir, this.deps.identity.taskId, this.deps.files),
    );
    this.deps.assertCurrent();
    const { taskId, rootTaskId, agentId, generation } = this.deps.identity;
    this.#source = taskContextSourceSchema.parse({
      taskId,
      rootTaskId,
      agentId,
      generation,
      rawCount,
      lastRecordId: latest.id,
      sourceSnapshot,
    });
    await this.#append({
      name: "codant_task_context",
      status: "started",
      contextSource: this.#source,
    });
    this.deps.evidence(`子任务上下文压缩中；原始水位 ${rawCount}；来源 ${sourceSnapshot}。`);
    return this.#source;
  }

  async attempt(fact: CompactionAttempt): Promise<void> {
    await this.#append({
      name: "codant_compaction_attempt",
      fact: compactionAttemptSchema.parse(fact),
    });
  }

  async failed(reason: string): Promise<void> {
    this.deps.assertCurrent();
    await this.#append({
      name: "codant_task_context",
      status: "failed",
      reason: reason.slice(0, 300),
    });
    this.deps.evidence(
      `子任务上下文压缩未采用：${reason.slice(0, 300)}。原始轨迹和原模型视图保留。`,
    );
  }

  async adopt(input: TaskContextView): Promise<void> {
    this.deps.assertCurrent();
    const view = taskContextViewSchema.parse(input);
    if (this.#source === undefined || JSON.stringify(view.source) !== JSON.stringify(this.#source))
      throw new ConfigError("Task context采用来源与原快照不符");
    const records = envelopesOf(this.deps.history.slice(0, view.source.rawCount));
    const ids = new Set(records.map((item) => item.id));
    if (
      records.at(-1)?.id !== view.source.lastRecordId ||
      view.keptRecordIds.some((id) => !ids.has(id))
    )
      throw new ConfigError("Task context采用记录不属于原水位");
    const directory = join(await realpath(this.deps.dir), "views");
    await mkdir(directory, { recursive: true });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new ConfigError("Task模型视图目录来源无效");
    const file = `${view.source.taskId}.${view.viewId}.json`;
    const raw = JSON.stringify(view);
    const bytes = Buffer.byteLength(raw);
    if (bytes > 1024 * 1024) throw new ConfigError("Task模型视图超过1MiB，未采用");
    this.deps.assertCurrent();
    const handle = await this.deps.files.open(join(directory, file), "wx", view.source.taskId);
    let failure: unknown;
    try {
      await handle.writeFile(raw, "utf8");
      await handle.sync();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.deps.files.close(handle);
      } catch (close) {
        throw failure === undefined
          ? close
          : new AggregateError([failure, close], "Task视图写入和关闭未确认");
      }
    }
    this.deps.assertCurrent();
    await this.#append({
      name: "codant_task_context",
      status: "adopted",
      viewId: view.viewId,
      contextSource: view.source,
      reference: {
        file,
        bytes,
        hashAlgorithm: "sha256-utf8-v1",
        hash: createHash("sha256").update(raw).digest("hex"),
      },
    });
    this.deps.evidence(
      `子任务上下文已压缩：${view.beforeTokens} → ${view.afterTokens} token（估算）；` +
        `视图 ${view.viewId}；来源 ${view.source.sourceSnapshot}；模型视图 ${join(directory, file)}。原始轨迹保留。`,
    );
  }
}
