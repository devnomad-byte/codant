import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { ConfigError } from "../model/types.js";
import { findSavedSessionFile } from "./history-catalog.js";
import type { SessionHistoryPersistence } from "./session-history-persistence.js";
import type { SessionOperations } from "./session-operations.js";
import type { SessionStart } from "./session-start.js";
import type { ScoutSession, SessionHeadlessOptions, SessionManagerDeps } from "./session-types.js";

/** Complete headless admission borrows the original Session owners and cold restore. */
export class SessionHeadless {
  constructor(
    private readonly deps: Pick<SessionManagerDeps, "beforeHeadlessComplete">,
    private readonly operations: SessionOperations,
    private readonly signal: AbortSignal,
    private readonly starter: SessionStart,
    private readonly history: SessionHistoryPersistence,
    private readonly host: {
      hasEntry: (id: string) => boolean;
      enqueue: (id: string, operation: () => Promise<ScoutSession>) => Promise<ScoutSession>;
      restore: (
        dir: string,
        id: string,
        root: string,
        options: SessionHeadlessOptions,
      ) => Promise<ScoutSession>;
    },
  ) {}

  start(workspaceRoot: string, options: SessionHeadlessOptions): Promise<ScoutSession> {
    return this.operations.own(async () => {
      if (this.deps.beforeHeadlessComplete === undefined)
        throw new ConfigError("非交互宿主结果门未装配，执行未受理。");
      const selected = await this.starter.prepareHeadless(options);
      if (!isAbsolute(workspaceRoot) || workspaceRoot.includes("\0"))
        throw new ConfigError("非交互工作目录必须是宿主绝对路径。");
      const canonical = await realpath(workspaceRoot);
      this.signal.throwIfAborted();
      const info = await stat(canonical);
      this.signal.throwIfAborted();
      if (!info.isDirectory()) throw new ConfigError("非交互工作目录不是目录，未创建会话。");
      await this.history.recoverPending(selected.historyDirectory, this.signal);
      return this.starter.start(canonical, undefined, selected);
    });
  }

  /** Startup settles original audit batches, without a model or business task. */
  recover(historyDirectory: string): Promise<void> {
    if (!isAbsolute(historyDirectory) || historyDirectory.includes("\0"))
      return Promise.reject(new ConfigError("非交互审计恢复来源必须是宿主绝对路径。"));
    return this.operations.own(() => this.history.recoverPending(historyDirectory, this.signal));
  }

  resume(
    sessionId: string,
    workspaceRoot: string,
    options: SessionHeadlessOptions,
  ): Promise<ScoutSession> {
    return this.operations.own(async () => {
      if (!isAbsolute(workspaceRoot) || workspaceRoot.includes("\0"))
        throw new ConfigError("非交互工作目录必须是宿主绝对路径。");
      if (options.ephemeral) throw new ConfigError("临时会话不支持历史恢复，原记录保留。");
      if (this.deps.beforeHeadlessComplete === undefined)
        throw new ConfigError("非交互宿主结果门未装配，执行未受理。");
      const selected = await this.starter.prepareHeadless(options);
      return this.host.enqueue(sessionId, async () => {
        if (this.host.hasEntry(sessionId))
          throw new ConfigError("原会话仍驻场，未替换其授权或执行owner。");
        const dir = selected.historyDirectory;
        await this.history.writer(dir, sessionId).recover();
        const file = await findSavedSessionFile(dir, sessionId, this.signal, this.history.views);
        this.signal.throwIfAborted();
        if (file === undefined) throw new ConfigError(`会话不存在：${sessionId}`);
        return this.host.restore(dir, sessionId, workspaceRoot, selected);
      });
    });
  }
}
