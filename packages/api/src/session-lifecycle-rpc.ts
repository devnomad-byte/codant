import type { ScoutRuntimeLike } from "./connection-types.js";
import type { PermissionMode } from "@codant/core/ant";
import { SessionResumeWorkspaceError } from "@codant/core/ant";
import { DAILY_PROTOCOL_VERSION } from "./daily-protocol.js";
import {
  sessionExitParamsSchema,
  sessionRefreshParamsSchema,
  sessionStartParamsSchema,
  sessionResumeV4ParamsSchema,
  sessionResumeSelectionResponseSchema,
  HISTORY_PROTOCOL_VERSION,
  MEMORY_PROTOCOL_VERSION,
  SCHEDULER_PROTOCOL_VERSION,
  SKILLS_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSION,
  EXEC_PROTOCOL_VERSION,
  IMAGE_PROTOCOL_VERSION,
  NETWORK_PROTOCOL_VERSION,
  HUNT_PROTOCOL_VERSION,
} from "./protocol.js";

interface SessionLifecycleOptions {
  readonly runtime: ScoutRuntimeLike | undefined;
  readonly run: (operation: () => Promise<void>, onFailure: (error: unknown) => void) => void;
  readonly send: (value: unknown) => boolean;
  readonly fail: (id: string, code: number, message: string, data?: unknown) => void;
  readonly failOperation: (id: string, error: unknown) => void;
  readonly releaseSession: (sessionId: string) => void;
  readonly notifyStorageFailure: (error: unknown) => void;
  readonly protocolVersion?: string;
  readonly selectSession?: (sessionId: string) => void;
  readonly captureSelection?: () => object;
  readonly assertSelection?: (revision: object) => void;
  readonly commitSelection?: (
    session: Awaited<
      ReturnType<NonNullable<ScoutRuntimeLike["sessions"]["resumeSelection"]>>
    >["session"],
    revision: object,
    assertCurrent: () => void,
  ) => void;
  readonly beginExitSelection?: (sessionId: string) => void;
  startupMode?: { readonly mode: PermissionMode } | undefined;
}

/** Existing lifecycle RPCs; connection retains initialization, approvals and drain ownership. */
export class SessionLifecycleRequests {
  constructor(private readonly options: SessionLifecycleOptions) {}

  handle(id: string, method: string, params: unknown): boolean {
    if (
      ![
        "session/list",
        "session/refresh",
        "session/exit",
        "session/start",
        "session/resume",
        "session/resumeSelection",
      ].includes(method)
    )
      return false;
    const o = this.options;
    const runtime = o.runtime;
    if (method === "session/start") {
      o.run(
        async () => {
          const parsed = sessionStartParamsSchema.safeParse(params);
          if (!parsed.success) {
            o.fail(id, -32602, "Invalid params");
            return;
          }
          if (runtime === undefined || o.selectSession === undefined) {
            o.fail(id, -32601, "Scout runtime not available");
            return;
          }
          const selectionRevision = o.captureSelection?.();
          const preparedMode = o.startupMode;
          const session = await runtime.sessions.start(parsed.data.cwd, preparedMode?.mode);
          if (o.startupMode === preparedMode) o.startupMode = undefined;
          if (selectionRevision !== undefined) o.assertSelection?.(selectionRevision);
          o.selectSession(session.id);
          o.send({ jsonrpc: "2.0", id, result: { sessionId: session.id } });
        },
        (error) => o.failOperation(id, error),
      );
    } else if (method === "session/resume") {
      o.run(
        async () => {
          if (
            ![
              HISTORY_PROTOCOL_VERSION,
              MEMORY_PROTOCOL_VERSION,
              SCHEDULER_PROTOCOL_VERSION,
              SKILLS_PROTOCOL_VERSION,
              MCP_PROTOCOL_VERSION,
              EXEC_PROTOCOL_VERSION,
              IMAGE_PROTOCOL_VERSION,
              NETWORK_PROTOCOL_VERSION,
              HUNT_PROTOCOL_VERSION,
              DAILY_PROTOCOL_VERSION,
            ].includes(o.protocolVersion ?? "")
          ) {
            o.fail(id, -32022, "恢复会话需要支持工作目录的协议0.4，请升级客户端并重新连接。");
            return;
          }
          const parsed = sessionResumeV4ParamsSchema.safeParse(params);
          if (!parsed.success) {
            o.fail(id, -32602, "Invalid params");
            return;
          }
          if (runtime === undefined || o.selectSession === undefined) {
            o.fail(id, -32601, "Scout runtime not available");
            return;
          }
          const selectionRevision = o.captureSelection?.();
          const preparedMode = o.startupMode;
          const session = await runtime.sessions.resume(
            parsed.data.sessionId,
            parsed.data.cwd,
            preparedMode?.mode,
          );
          if (o.startupMode === preparedMode) o.startupMode = undefined;
          if (selectionRevision !== undefined) o.assertSelection?.(selectionRevision);
          o.selectSession(session.id);
          const tail: { role: "user" | "assistant"; text: string }[] = [];
          for (const message of session.history) {
            if (message.role === "user" || message.role === "assistant") {
              const raw =
                typeof message.content === "string"
                  ? message.content
                  : ((message.content as { type: string; text?: string }[] | undefined)
                      ?.filter((part) => part.type === "text")
                      .map((part) => part.text ?? "")
                      .join("\n") ?? "");
              tail.push({ role: message.role, text: raw.slice(0, 200) });
            }
          }
          o.send({
            jsonrpc: "2.0",
            id,
            result: {
              sessionId: session.id,
              restored: session.history.length,
              preview: tail.slice(-8),
            },
          });
        },
        (error) => o.failOperation(id, error),
      );
    } else if (method === "session/resumeSelection") {
      o.run(
        async () => {
          if (
            ![
              HISTORY_PROTOCOL_VERSION,
              MEMORY_PROTOCOL_VERSION,
              SCHEDULER_PROTOCOL_VERSION,
              SKILLS_PROTOCOL_VERSION,
              MCP_PROTOCOL_VERSION,
              EXEC_PROTOCOL_VERSION,
              IMAGE_PROTOCOL_VERSION,
              NETWORK_PROTOCOL_VERSION,
              HUNT_PROTOCOL_VERSION,
              DAILY_PROTOCOL_VERSION,
            ].includes(o.protocolVersion ?? "")
          ) {
            o.fail(id, -32022, "会话现场选择需要支持工作目录的协议0.4，请升级客户端。");
            return;
          }
          const parsed = sessionResumeV4ParamsSchema.safeParse(params);
          if (!parsed.success) {
            o.fail(id, -32602, "Invalid params");
            return;
          }
          if (
            runtime?.sessions.resumeSelection === undefined ||
            runtime.sessions.prepareSelectionExit === undefined ||
            runtime.sessions.get === undefined ||
            o.captureSelection === undefined ||
            o.commitSelection === undefined
          ) {
            // This RPC exists, so -32601 would falsely authorize legacy fallback.
            o.fail(id, -32022, "会话现场选择所需的原 owner 不可用。");
            return;
          }
          const revision = o.captureSelection();
          const preparedMode = o.startupMode;
          const selected = await runtime.sessions
            .resumeSelection(parsed.data.sessionId, parsed.data.cwd, preparedMode?.mode)
            .catch((error: unknown) => {
              if (!(error instanceof SessionResumeWorkspaceError)) throw error;
              if (o.startupMode === preparedMode) o.startupMode = undefined;
              o.fail(id, -32022, error.message, { kind: "session-resume-workspace-rejected" });
              return undefined;
            });
          if (selected === undefined) return;
          if (o.startupMode === preparedMode) o.startupMode = undefined;
          const tail: { role: "user" | "assistant"; text: string }[] = [];
          for (const message of selected.previewHistory()) {
            if (message.role !== "user" && message.role !== "assistant") continue;
            const raw =
              typeof message.content === "string"
                ? message.content
                : ((message.content as { type: string; text?: string }[] | undefined)
                    ?.filter((part) => part.type === "text")
                    .map((part) => part.text ?? "")
                    .join("\n") ?? "");
            tail.push({ role: message.role, text: raw.slice(0, 200) });
          }
          const response = sessionResumeSelectionResponseSchema.parse({
            sessionId: selected.session.id,
            restored: selected.session.history.length,
            preview: tail.slice(-8),
            selection: selected.selection,
          });
          o.commitSelection(selected.session, revision, selected.assertCurrent);
          o.send({ jsonrpc: "2.0", id, result: response });
        },
        (error) => o.failOperation(id, error),
      );
    } else if (method === "session/list") {
      o.run(
        async () => {
          if (runtime === undefined) {
            o.fail(id, -32601, "Scout runtime not available");
            return;
          }
          const sessions = await runtime.sessions.listSaved();
          o.send({ jsonrpc: "2.0", id, result: { sessions } });
        },
        (error) => o.failOperation(id, error),
      );
    } else if (method === "session/refresh") {
      const parsed = sessionRefreshParamsSchema.safeParse(params);
      if (!parsed.success) o.fail(id, -32602, "Invalid params");
      else if (runtime === undefined) o.fail(id, -32601, "Scout runtime not available");
      else {
        const sessions = runtime.sessions;
        o.run(
          async () => {
            if ((await sessions.refresh(parsed.data.sessionId)) !== true) {
              o.fail(id, -32022, "会话已不可用，未清除文件缓存。");
              return;
            }
            o.send({ jsonrpc: "2.0", id, result: { ok: true } });
          },
          (error) => o.failOperation(id, error),
        );
      }
    } else {
      o.run(
        async () => {
          const parsed = sessionExitParamsSchema.safeParse(params);
          if (!parsed.success) {
            o.fail(id, -32602, "Invalid params");
            return;
          }
          if (runtime === undefined) {
            o.fail(id, -32601, "Scout runtime not available");
            return;
          }
          // Exit may be requested by a different client: revoke every original owner of this session.
          o.beginExitSelection?.(parsed.data.sessionId);
          const finishPreparation = runtime.sessions.prepareSelectionExit?.(parsed.data.sessionId);
          try {
            await runtime.desktop?.revoke(parsed.data.sessionId, undefined, true);
            const entry = runtime.sessions.get?.(parsed.data.sessionId);
            const workspaceRoot = entry?.session.workspaceRoot;
            const closing = runtime.sessions.exit(parsed.data.sessionId);
            finishPreparation?.();
            if (entry !== undefined) {
              runtime.approvals?.closeSessionApprovals(entry, closing, () =>
                runtime.sessions.get?.(parsed.data.sessionId) === entry
                  ? entry.session.taskId
                  : undefined,
              );
            }
            await closing;
            o.releaseSession(parsed.data.sessionId);
            if (workspaceRoot !== undefined) {
              try {
                await runtime.scheduleConsolidation?.(parsed.data.sessionId, workspaceRoot);
              } catch (error) {
                o.notifyStorageFailure(error);
                throw new Error(
                  `会话已保存退出，记忆整理未确认受理：${error instanceof Error ? error.message : String(error)}`,
                  { cause: error },
                );
              }
            }
          } finally {
            finishPreparation?.();
          }
          o.send({ jsonrpc: "2.0", id, result: { ok: true } });
        },
        (error) => o.failOperation(id, error),
      );
    }
    return true;
  }
}
