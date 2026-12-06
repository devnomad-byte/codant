import { SessionWorkspaceDiffRequests } from "./workspace-diff-rpc.js";
import { ConfigError } from "@codant/core/model";
import type { ScoutRuntimeLike } from "./connection-types.js";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import {
  sessionFileSuggestionsParamsSchema,
  sessionFileSuggestionsResponseSchema,
} from "./file-suggestion-protocol.js";

interface FileSuggestionRequestOptions {
  readonly sessions: ScoutRuntimeLike["sessions"] | undefined;
  readonly sessionId: string | undefined;
  readonly protocolVersion: string;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string | null, code: number, message: string): void;
  failOperation(id: string, error: unknown): void;
}
type SuggestionSessions = ScoutRuntimeLike["sessions"] &
  Required<Pick<ScoutRuntimeLike["sessions"], "fileSuggestions" | "releaseFileSuggestions">>;
interface Selection {
  readonly sessionId: string;
  readonly sessions: SuggestionSessions;
  readonly controller: AbortController;
  readonly owner: { readonly signal: AbortSignal };
}

/** Transport owns only its original suggestion Dir, never accepted model work or approval. */
export class SessionFileSuggestionRequests {
  readonly #diff: SessionWorkspaceDiffRequests;
  #selection: Selection | undefined;
  #selectedSessionId: string | undefined;
  #scene = Symbol();
  #disposed = false;
  #pending = false;
  readonly #retired = new Set<Selection>();
  #maintenance: Promise<void> = Promise.resolve();
  #disposal: Promise<void> | undefined;

  constructor(private readonly options: FileSuggestionRequestOptions) {
    this.#diff = new SessionWorkspaceDiffRequests(options);
  }

  get availableCapabilities(): {
    readonly fileSuggestions: boolean;
    readonly workspaceDiff: boolean;
  } {
    return { fileSuggestions: this.supported, workspaceDiff: this.#diff.supported };
  }

  get supported(): boolean {
    const sessions = this.options.sessions;
    return (
      typeof sessions?.fileSuggestions === "function" &&
      typeof sessions.releaseFileSuggestions === "function"
    );
  }

  /** Invalidate synchronously; keep the original owner until physical release confirms. */
  select(sessionId: string | undefined): void {
    this.#diff.select(sessionId);
    if (this.#selectedSessionId === sessionId && !this.#disposed) return;
    this.#selectedSessionId = sessionId;
    this.#scene = Symbol();
    const previous = this.#selection;
    this.#selection = undefined;
    if (previous !== undefined) {
      previous.controller.abort(new ConfigError("文件建议会话已切换，原扫描停止交付。"));
      this.#retired.add(previous);
    }
  }

  handle(id: string, method: string, params: unknown): boolean {
    if (this.#diff.handle(id, method, params)) return true;
    if (method !== "session/fileSuggestions") return false;
    const o = this.options;
    if (Buffer.byteLength(JSON.stringify(id)) > 128) {
      o.fail(null, -32602, "文件建议请求ID超过128字节JSON预算。");
      return true;
    }
    if (o.protocolVersion !== DAILY_PROTOCOL_VERSION || !this.supported) {
      o.fail(id, -32601, "文件建议需要协议0.13及原会话扫描管理器，请升级daemon/client。");
      return true;
    }
    const input = sessionFileSuggestionsParamsSchema.safeParse(params);
    if (!input.success) {
      o.fail(id, -32602, "文件建议参数无效；建议不提供额外文件读取权限。");
      return true;
    }
    if (this.#disposed || input.data.sessionId !== o.sessionId) {
      o.fail(id, -32022, "文件建议不属于本连接当前会话或连接已关闭。");
      return true;
    }
    if (this.#pending) {
      o.fail(id, -32023, "原建议读取仍在收束，请等待原回执或重新连接。");
      return true;
    }
    const sessions = o.sessions as SuggestionSessions;
    this.select(input.data.sessionId);
    const scene = this.#scene;
    this.#pending = true;
    o.run(
      async () => {
        try {
          await this.#release();
          if (
            this.#disposed ||
            this.#scene !== scene ||
            o.sessionId !== input.data.sessionId ||
            o.sessions !== sessions
          )
            throw new ConfigError("原建议连接场景已改变，未发起新扫描。");
          // Do not issue another owner while original physical close remains unconfirmed.
          if (this.#selection === undefined) {
            const controller = new AbortController();
            this.#selection = {
              sessionId: input.data.sessionId,
              sessions,
              controller,
              owner: Object.freeze({ signal: controller.signal }),
            };
          }
          const selected = this.#selection;
          this.#check(selected);
          const { sessionId, ...query } = input.data;
          const page = await selected.sessions.fileSuggestions(sessionId, query, selected.owner);
          this.#check(selected);
          const frame = {
            jsonrpc: "2.0",
            id,
            result: sessionFileSuggestionsResponseSchema.parse(page),
          };
          if (Buffer.byteLength(JSON.stringify(frame) + "\n") > 16 * 1024)
            throw new ConfigError("文件建议响应超过16KiB传输预算，本页未交付。");
          o.send(frame);
        } finally {
          this.#pending = false;
        }
      },
      (error) => o.failOperation(id, error),
    );
    return true;
  }

  endInput(): void {
    // Already accepted file suggestions and worktree diff replies drain on the write side.
  }

  dispose(): Promise<void> {
    if (!this.#disposed) {
      this.#disposed = true;
      this.select(undefined);
    }
    if (this.#disposal !== undefined) return this.#disposal;
    const release = Promise.allSettled([this.#release(), this.#diff.dispose()]).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (failures.length !== 0)
        throw new AggregateError(failures, "原连接会话只读查询关闭仍未确认。");
    });
    this.#disposal = release;
    void release.then(undefined, () => {
      if (this.#disposal === release) this.#disposal = undefined;
    });
    return release;
  }

  /** Failed physical close retains the exact original owner for retry and Manager drain. */
  #release(): Promise<void> {
    const release = this.#maintenance.then(async () => {
      for (const retired of this.#retired) {
        await retired.sessions.releaseFileSuggestions(retired.sessionId, retired.owner);
        this.#retired.delete(retired);
      }
    });
    this.#maintenance = release.then(
      () => undefined,
      () => undefined,
    );
    return release;
  }

  #check(selected: Selection): void {
    selected.controller.signal.throwIfAborted();
    if (
      this.#disposed ||
      this.#selection !== selected ||
      this.options.sessionId !== selected.sessionId ||
      this.options.sessions !== selected.sessions
    )
      throw new ConfigError("文件建议会话/连接归属已改变，本页未交付。");
  }
}
