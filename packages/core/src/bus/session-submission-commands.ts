import { randomUUID } from "node:crypto";

import type { BusCommands } from "./command-draft.js";
import type { Clock } from "./clock.js";
import { BusError } from "./signals.js";
import { sessionSubmissionSchema, recordSessionSubmission } from "./session-submission.js";
import type { SessionSubmission } from "./session-submission.js";
import { taskPermissionCeilingSchema } from "./task-permission-ceiling.js";
import type { TaskPermissionCeiling } from "./task-permission-ceiling.js";
import type { TaskCard } from "./task.js";
import { taskView } from "./views.js";
import type { TaskPublicView } from "./views.js";

export class SessionSubmissionCommands {
  constructor(
    private readonly commands: BusCommands,
    private readonly clock: Clock,
  ) {}

  find(input: SessionSubmission): TaskPublicView | undefined {
    const submission = sessionSubmissionSchema.parse(input);
    const ids = new Map<string, string>();
    let match: TaskCard | undefined;
    for (const task of this.commands.taskCards()) {
      recordSessionSubmission(task, ids);
      if (task.sessionSubmission?.submissionId === submission.submissionId) match = task;
    }
    if (match === undefined) return undefined;
    const original = match.sessionSubmission;
    if (
      original?.sessionId !== submission.sessionId ||
      original.kind !== submission.kind ||
      original.requestFingerprint !== submission.requestFingerprint
    )
      throw new BusError("invalidTaskState", "提交 UUID 已用于不同请求；请查询原提交，勿重发。");
    return taskView(match);
  }

  submit(input: {
    title: string;
    acceptance?: string;
    sessionSubmission: SessionSubmission;
    permissionCeiling?: TaskPermissionCeiling;
  }): {
    task: TaskPublicView;
    created: boolean;
  } {
    const submission = sessionSubmissionSchema.parse(input.sessionSubmission);
    const permissionCeiling =
      input.permissionCeiling === undefined
        ? undefined
        : taskPermissionCeilingSchema.parse(input.permissionCeiling);
    let accepted: TaskPublicView | undefined;
    let created = false;
    this.commands.execute("task.submit", (draft) => {
      // BusCommands executes this lookup after the same store acquires BEGIN IMMEDIATE.
      const now = draft.sample(this.clock.now());
      accepted = this.find(submission);
      if (accepted !== undefined) {
        const original = this.commands.read("task", accepted.id);
        if (original?.kind !== "task" || original.value.permissionCeiling !== permissionCeiling)
          throw new BusError(
            "invalidTaskState",
            "提交 UUID 已用于不同执行上限；请查询原提交，勿重发。",
          );
        return;
      }
      const id = randomUUID();
      const task: TaskCard = {
        id,
        rootTaskId: id,
        title: input.title,
        acceptance: input.acceptance ?? "Task completes without error",
        status: "pending",
        dependencies: [],
        acceptanceMet: false,
        createdAt: now,
        updatedAt: now,
        nextGeneration: 0,
        sessionSubmission: submission,
        ...(permissionCeiling === undefined ? {} : { permissionCeiling }),
      };
      draft.add({ kind: "task.create", task });
      draft.emit({
        kind: "task/created",
        emittedAt: this.clock.now(),
        taskId: id,
        rootTaskId: id,
        note: task.title,
      });
      accepted = taskView(task);
      created = true;
    });
    if (accepted === undefined) throw new Error("Missing original session submission receipt");
    return { task: accepted, created };
  }
}
