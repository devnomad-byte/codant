import type { GitMetadataPolicy } from "../sandbox/git-metadata-policy.js";
import type { SandboxRuntime } from "../sandbox/sandbox-runtime.js";
import { dirname } from "node:path";

import { workspaceDiffParamsSchema } from "../context/workspace-diff-schema.js";
import type {
  WorkspaceDiffParams,
  WorkspaceDiffResponse,
} from "../context/workspace-diff-schema.js";
import { SessionWorkspaceDiffAccess } from "./session-workspace-diff-access.js";
import type { WorkspaceDiffOwner } from "./session-workspace-diff-access.js";
import { ConfigError } from "../model/types.js";
import { dataRoot } from "../platform.js";
import type {
  FileSuggestionParams,
  FileSuggestionPage,
} from "../context/file-suggestion-schema.js";
import { attachmentsDir } from "./image-session.js";
import { SessionFileSuggestions } from "./session-file-suggestions.js";
import type { SessionOperations } from "./session-operations.js";
import type { SessionEntry } from "./session-types.js";
import type { ToolReadOwner } from "./tool-read.js";

/** Original transport owner, issued by the host; never part of RPC input. */
export interface FileSuggestionOwner {
  readonly signal: AbortSignal;
}

/** Thin Session facade supplies original entries and its actual admission/exit state. */
export class SessionFileSuggestionAccess {
  readonly #suggestions: SessionFileSuggestions;
  readonly #diff: SessionWorkspaceDiffAccess;

  constructor(
    operations: SessionOperations,
    reads: ToolReadOwner,
    signal: AbortSignal,
    private readonly entryOf: (sessionId: string) => SessionEntry | undefined,
    private readonly isClosing: (entry: SessionEntry) => boolean,
    private readonly dataDirectory?: string,
    gitMetadataPolicy?: GitMetadataPolicy,
    sandbox?: SandboxRuntime,
  ) {
    this.#suggestions = new SessionFileSuggestions(operations, reads, signal);
    this.#diff = new SessionWorkspaceDiffAccess(
      operations,
      reads,
      signal,
      dataDirectory,
      gitMetadataPolicy,
      sandbox,
    );
  }

  get hasActiveWork(): boolean {
    return this.#suggestions.hasActiveWork || this.#diff.hasActiveWork;
  }

  query(
    sessionId: string,
    params: FileSuggestionParams,
    owner: FileSuggestionOwner,
  ): Promise<FileSuggestionPage> {
    const entry = this.entryOf(sessionId);
    if (entry === undefined || this.isClosing(entry))
      return Promise.reject(new ConfigError("原会话不存在或正在关闭，文件建议未扫描。"));
    const session = entry.session,
      scope = entry.scout,
      workspaceRoot = session.workspaceRoot;
    return this.#suggestions.query(
      {
        sessionId,
        workspaceRoot,
        scope,
        owner,
        signal: owner.signal,
        excludedRoots: Object.freeze([
          dataRoot(this.dataDirectory),
          dirname(attachmentsDir(sessionId, session.historyDirectory)),
        ]),
        assertCurrent: () => {
          if (
            this.entryOf(sessionId) !== entry ||
            entry.session !== session ||
            entry.scout !== scope ||
            session.workspaceRoot !== workspaceRoot ||
            this.isClosing(entry)
          )
            throw new ConfigError("原会话已关闭或归属改变，本页文件建议未交付。");
        },
      },
      params,
    );
  }

  /** Original physical close remains accepted after Manager stop. */
  release(sessionId: string, owner?: object): Promise<void> {
    return this.#suggestions.releaseSession(sessionId, owner);
  }

  get workspaceDiffSupported(): boolean {
    return this.#diff.supported;
  }

  workspaceDiff(
    sessionId: string,
    input: WorkspaceDiffParams,
    owner: WorkspaceDiffOwner,
  ): Promise<WorkspaceDiffResponse> {
    const params = workspaceDiffParamsSchema.parse(input);
    if (params.kind === "close") return this.#diff.close(sessionId, params.queryId, owner);
    const entry = this.entryOf(sessionId);
    if (entry === undefined || this.isClosing(entry))
      return Promise.reject(new ConfigError("原会话不存在或正在关闭，差异查询未捕获。"));
    const session = entry.session,
      scope = entry.scout,
      workspaceRoot = session.workspaceRoot;
    return this.#diff.query(
      {
        sessionId,
        workspaceRoot,
        scope,
        owner,
        excludedRoots: Object.freeze([
          dataRoot(this.dataDirectory),
          dirname(attachmentsDir(sessionId, session.historyDirectory)),
        ]),
        assertCurrent: () => {
          if (
            this.entryOf(sessionId) !== entry ||
            entry.session !== session ||
            entry.scout !== scope ||
            session.workspaceRoot !== workspaceRoot ||
            this.isClosing(entry)
          )
            throw new ConfigError("原会话已关闭或归属改变，差异快照未交付。");
        },
      },
      params,
    );
  }
  releaseWorkspaceDiff(sessionId: string, owner?: object): Promise<void> {
    return this.#diff.releaseSession(sessionId, owner);
  }
  /** Manager exit joins both original read families; ordinary suggestion release remains suggestion-only. */
  async releaseAll(sessionId: string): Promise<void> {
    const results = await Promise.allSettled([
      this.release(sessionId),
      this.releaseWorkspaceDiff(sessionId),
    ]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length !== 0) throw new AggregateError(failures, "原会话只读查询关闭仍未确认。");
  }

  async drain(): Promise<unknown[]> {
    const results = await Promise.allSettled([this.#suggestions.drain(), this.#diff.drain()]);
    return results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : result.value,
    );
  }
}
