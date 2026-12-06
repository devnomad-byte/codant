import { resolve } from "node:path";

import type { PheromoneBus } from "../bus/bus.js";
import { sessionSubmissionSchema } from "../bus/session-submission.js";
import type { SessionSubmission } from "../bus/session-submission.js";
import { ConfigError } from "../model/types.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { SessionEntry } from "./session-types.js";
import { captureWritableTargets, captureWriteRoot } from "./write-domain.js";
import type { WriteRoot } from "./write-domain.js";

const owners = new WeakMap<ExecutionLease, SessionInitOwner>();
const allowed = new Set([
  "read_file",
  "list_dir",
  "glob",
  "grep",
  "update_plan",
  "write_file",
  "git_status",
  "git_diff",
  "git_log",
  "git_blame",
]);

/** Issued only by the original accepted host turn; no model or RPC field is a capability. */
export class SessionInitOwner {
  readonly #root: WriteRoot;
  readonly #taskId: string;
  readonly #generation: number;
  readonly #agentId: string;
  readonly #submissionId: string;
  readonly #submission: Readonly<SessionSubmission>;
  #published = false;
  #created = false;

  constructor(
    private readonly entry: SessionEntry,
    private readonly execution: ExecutionLease,
    private readonly bus: PheromoneBus,
    originalSubmission: SessionSubmission,
    private readonly assertSourceCurrent: () => void,
  ) {
    const submission = Object.freeze(sessionSubmissionSchema.parse(originalSubmission));
    const generation = entry.session.generation;
    if (
      submission.kind !== "message" ||
      generation === undefined ||
      submission.sessionId !== entry.session.id ||
      submission.submissionId !== entry.session.submissionId ||
      entry.session.executionOrigin === "exec"
    )
      throw new ConfigError("初始化缺少原会话提交 owner，未授权创建");
    this.#taskId = execution.taskId;
    this.#generation = generation;
    this.#agentId = entry.scout.id;
    this.#submissionId = submission.submissionId;
    this.#submission = submission;
    this.assertCurrent();
    this.#root = captureWriteRoot(entry.session.workspaceRoot);
    this.assertWritable();
  }

  get created(): boolean {
    return this.#created;
  }
  get published(): boolean {
    return this.#published;
  }
  get target(): string {
    return resolve(this.#root.path, "AGENTS.md");
  }

  assertCurrent(): void {
    const entry = this.entry;
    if (
      entry.execution !== this.execution ||
      entry.session.taskId !== this.#taskId ||
      entry.session.generation !== this.#generation ||
      entry.scout.id !== this.#agentId ||
      entry.session.submissionId !== this.#submissionId
    )
      throw new ConfigError("初始化原会话执行身份已变化");
    this.execution.assertFor(this.bus, this.#taskId, this.#agentId, this.#generation);
    this.assertSourceCurrent();
    const accepted = this.bus.findSessionSubmission(this.#submission);
    if (accepted?.id !== this.#taskId || accepted.rootTaskId !== this.#taskId)
      throw new ConfigError("初始化原任务提交已变化");
  }

  assertInvocation(taskId: string, generation: number, workspaceRoot: string): void {
    this.assertCurrent();
    if (
      taskId !== this.#taskId ||
      generation !== this.#generation ||
      resolve(workspaceRoot) !== this.#root.path
    )
      throw new ConfigError("初始化不能借用其他任务或工作区的创建权限");
  }

  assertMessage(sessionId: string, taskId: string, generation: number): void {
    this.assertInvocation(taskId, generation, this.#root.path);
    if (sessionId !== this.entry.session.id)
      throw new ConfigError("初始化不能借用其他会话模型请求");
  }

  assertWritable(): void {
    this.assertCurrent();
    if (this.#published) throw new ConfigError("原初始化已发布文件，不能重放创建");
    const target = captureWritableTargets(this.#root, ["AGENTS.md"])[0];
    if (
      target === undefined ||
      !target.missing ||
      target.path !== this.target ||
      target.physical !== resolve(this.#root.physical, "AGENTS.md")
    )
      throw new ConfigError("AGENTS.md 已存在或真实目标不符，未覆盖");
  }

  reject(name: string, args: string): string | undefined {
    this.assertCurrent();
    if (!allowed.has(name))
      return "错误：初始化只允许项目只读、计划和 AGENTS.md 排他创建工具，未执行。";
    if (name !== "write_file") return undefined;
    let input: unknown;
    try {
      input = JSON.parse(args);
    } catch {
      return "错误：初始化参数不是合法 JSON。";
    }
    if (
      input === null ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      !("path" in input) ||
      input.path !== "AGENTS.md" ||
      !("content" in input) ||
      typeof input.content !== "string" ||
      !input.content.trim()
    )
      return "错误：初始化 write_file 只接受规范 AGENTS.md 和非空完整指南。";
    this.assertWritable();
    return undefined;
  }

  /** Acquired publication facts survive a later observer, storage, cancellation or close failure. */
  publishedFile(): void {
    this.#published = true;
  }
  confirmedFile(): void {
    if (!this.#published) throw new ConfigError("初始化没有原文件发布事实");
    this.#created = true;
  }
}

export function beginSessionInitialization(
  entry: SessionEntry,
  execution: ExecutionLease,
  bus: PheromoneBus,
  submission: SessionSubmission,
  assertSourceCurrent: () => void,
): SessionInitOwner {
  if (owners.has(execution)) throw new ConfigError("原初始化 owner 已存在，不能重复签发");
  const owner = new SessionInitOwner(entry, execution, bus, submission, assertSourceCurrent);
  owners.set(execution, owner);
  return owner;
}

export function sessionInitialization(
  execution: ExecutionLease | undefined,
): SessionInitOwner | undefined {
  return execution === undefined ? undefined : owners.get(execution);
}
