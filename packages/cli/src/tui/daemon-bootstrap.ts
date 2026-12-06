import { SqliteRuntimeError, type SqliteRuntime } from "@codant/api/client";
import type { SessionState, TuiDaemonClient } from "./connection.js";
import type { TuiDaemonEvent } from "./daemon-types.js";

interface BootstrapOptions {
  client: TuiDaemonClient;
  ascii?: boolean;
  continueLast: boolean | undefined;
  initializeSession: () => Promise<{ client: TuiDaemonClient; sessionId: string }>;
  updateState: (partial: Partial<SessionState>) => void;
  emit: (event: TuiDaemonEvent) => void;
  getSessionId: () => string | undefined;
  isCurrent: () => boolean;
  isProgressCurrent?: () => boolean;
  onReady?: () => void;
  sqliteRuntime?: SqliteRuntime;
}

export async function bootstrapDaemon(options: BootstrapOptions): Promise<void> {
  const { client, continueLast, updateState, emit, getSessionId, isCurrent } = options;
  const ascii = options.ascii ?? false;
  if (!isCurrent()) return;
  const attempt: { operation: "connect" | "start" | "restore" | "create" } = {
    operation: "connect",
  };
  let automaticStartup = false;
  let startupNotice: string | undefined;
  try {
    try {
      await client.connect();
    } catch {
      if (!isCurrent()) return;
      // DDD10：daemon 未运行时自动拉起后台进程（detached，退出 TUI 不杀）。
      const { ensureDaemon } = await import("../daemon-spawn.js");
      if (!isCurrent()) return;
      attempt.operation = "start";
      emit({ kind: "system", text: ascii ? "Starting the daemon..." : "正在启动后台服务…" });
      let progressOpen = true;
      let ensured: Awaited<ReturnType<typeof ensureDaemon>>;
      try {
        ensured = await ensureDaemon({
          ...(options.sqliteRuntime === undefined ? {} : { sqliteRuntime: options.sqliteRuntime }),
          ...(ascii ? { ascii } : {}),
          onStartupNotice: (notice) => {
            if (isCurrent() && (options.isProgressCurrent?.() ?? true)) startupNotice = notice;
          },
          onStartupProgress: (notice) => {
            if (progressOpen && isCurrent() && (options.isProgressCurrent?.() ?? true))
              emit({ kind: "system", text: notice });
          },
        });
      } finally {
        progressOpen = false;
      }
      if (!isCurrent()) return;
      if (ensured === "failed")
        throw new Error(
          startupNotice ??
            "本次后台启动尚未确认；可稍后运行 codant ping 查看状态，或用 codant logs list --offline 查看日志。",
        );
      automaticStartup = ensured === "spawned";
      attempt.operation = "connect";
      await client.connect();
    }
    if (!isCurrent()) return;
    await client.initialize();
    if (!isCurrent()) return;
    await client.busSubscribe();
    if (!isCurrent()) return;
    if (automaticStartup)
      emit({
        kind: "system",
        text: ascii
          ? "Daemon ready. Use codant stop to stop it."
          : "后台服务已就绪（codant stop 可停止）",
      });
    options.onReady?.();
    attempt.operation = continueLast === true ? "restore" : "create";
    const session = await options.initializeSession();
    if (!isCurrent()) return;
    if (session.client !== client || getSessionId() !== session.sessionId)
      throw new Error("首次会话的原归属已变化，尚未确认会话。");
  } catch (error) {
    if (!isCurrent()) return;
    if (!client.connected && client.reconnectAttempt === 0) updateState({ status: "disconnected" });
    const { operation } = attempt;
    if (operation === "start" && !(options.isProgressCurrent?.() ?? true)) return;
    if (!ascii) {
      const heading = {
        connect: "连接失败",
        start: "后台服务启动未确认",
        restore: "恢复会话失败，尚未恢复会话",
        create: "创建会话失败",
      }[operation];
      emit({
        kind: "system",
        text: `${heading}：${error instanceof Error ? error.message : "未知错误"}`,
      });
      return;
    }
    if (operation === "start") {
      const detail =
        error instanceof SqliteRuntimeError
          ? error.reason === "outdated"
            ? "SQLite 3.53.4 or later is required. Update Codant or use Node.js 22.23.4+ or 24.20.0+."
            : "SQLite safety check unconfirmed. No task database was opened. Update Codant or Node.js and restart."
          : (startupNotice ??
            "Run codant ping. If the daemon is not running, run codant serve for details or use codant logs list --offline.");
      emit({ kind: "system", text: `Daemon startup unconfirmed: ${detail}` });
      return;
    }
    const text = {
      connect: "Daemon connection failed. Press Ctrl+R to check it or run codant ping.",
      restore: "Session was not restored. Use /sessions to try again.",
      create: "Could not create a session. Use /new to try again.",
    }[operation];
    emit({ kind: "system", text });
  }
}
