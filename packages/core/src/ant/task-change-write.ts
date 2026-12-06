import { isAbsolute, relative, sep } from "node:path";
import type { FileSnapshot } from "./file-version.js";
import type { TaskChangeIdentity, TaskChangeRow } from "../context/task-change-schema.js";
import type { TaskChangeStore } from "./task-change-store.js";
import { changeBytes } from "./task-change-files.js";
import type { ToolResult } from "./tools.js";

export interface WriteChangeObserver {
  prepare(
    path: string,
    before: FileSnapshot | null,
    after: string | Uint8Array | null,
    operation?: TaskChangeRow["operation"],
  ): Promise<{ confirm: () => Promise<void> }>;
}
/** The original call owns outcomes: a failed audit confirmation never repeats a physical write. */
export class TaskWriteChanges implements WriteChangeObserver {
  #failure: unknown;
  #confirmed = 0;
  constructor(
    private readonly store: TaskChangeStore,
    private readonly identity: TaskChangeIdentity,
    private readonly executionRoot: string,
    private readonly guard: () => void,
  ) {}
  async prepare(
    path: string,
    before: FileSnapshot | null,
    after: string | Uint8Array | null,
    operation?: TaskChangeRow["operation"],
  ): Promise<{ confirm: () => Promise<void> }> {
    this.guard();
    const local = relative(this.executionRoot, path);
    if (isAbsolute(local) || local === "" || local === ".." || local.startsWith(".." + sep))
      throw new Error("成果路径超原写入根");
    try {
      const prepared = await this.store.prepare(
        {
          identity: this.identity,
          source: "writes",
          path: local.split(sep).join("/"),
          operation: operation ?? (before === null ? "add" : after === null ? "delete" : "modify"),
          before: before === null ? null : changeBytes(before.content),
          after: after === null ? null : changeBytes(after),
        },
        this.guard,
      );
      return {
        confirm: async () => {
          // Deliberately no execution-current check: this only records an already acquired fact.
          this.#confirmed++;
          try {
            await this.store.confirm(prepared);
          } catch (error) {
            this.#failure ??= error;
          }
        },
      };
    } catch (error) {
      this.#failure ??= error;
      throw error;
    }
  }
  observation(): { notice: string; readFailure?: ToolResult["readFailure"] } {
    const notice =
      this.#failure === undefined
        ? this.#confirmed > 0
          ? "\n已保存本次文件成果及原始对照。"
          : ""
        : this.#confirmed > 0
          ? "\n文件实际提交事实保留，但成果审查记录未确认；不要因此重复执行写入。"
          : "\n成果附件准备未确认；未据此发布文件，可查看已保存的prepared记录。";
    return {
      notice,
      ...(this.store.files.hasUnconfirmedClose
        ? {
            readFailure: {
              kind: "unconfirmed" as const,
              cause: this.#failure ?? new Error("成果原FD关闭未确认"),
              confirmClose: () => this.store.files.confirmFailed(),
            },
          }
        : {}),
    };
  }
}
