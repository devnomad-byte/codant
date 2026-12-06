/**
 * 生命周期 hooks（DDD32 A 组）：用户配置命令在事件触发（格式化/通知/拦截）。
 * 命令只交给绑定真实执行权的调用者；本模块不启动宿主进程。
 * 每个在途调用由引擎持有至真实结算，调用者负责审批、沙箱和持久动作。
 */

import { RE2JS } from "re2js";

import { normalizeHookEntries } from "./hook-config.js";
import {
  windowsCommandBrokerFailureSchema,
  type WindowsNativeFailureFact,
} from "./sandbox/windows-native-failure.js";

export const HOOK_EVENTS = [
  "pre_tool_use",
  "post_tool_use",
  "turn_start",
  "turn_end",
  "session_start",
  "session_end",
  "approval_request",
  "pre_compact",
  "post_compact",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookConfigEntry {
  readonly command: readonly string[] | string;
  readonly matcher?: string;
  readonly timeoutMs?: number;
  readonly timeout_ms?: number;
}

/** config.toml [hooks] 表形状 + codex legacy notify 兼容键。 */
export interface HooksConfig {
  readonly notify?: readonly string[] | string;
  readonly [event: string]: unknown;
}

export interface HookPayload {
  readonly hook_event_name: HookEvent;
  readonly session_id: string;
  readonly cwd: string;
  readonly at: number;
  readonly tool_name?: string;
  readonly tool_input?: string;
  readonly tool_input_truncated?: boolean;
  readonly tool_response?: string;
  readonly tool_response_truncated?: boolean;
  readonly tool_is_error?: boolean;
  readonly source_task_id?: string;
  readonly root_task_id?: string;
  readonly agent_id?: string;
  readonly generation?: number;
  readonly status?: "completed" | "failed" | "interrupted";
  readonly reply?: string;
  readonly duration_ms?: number;
  readonly workspace_root?: string;
  readonly tool?: string;
  readonly path?: string;
  readonly trigger?: string;
  readonly compact_phase?: "pre" | "post";
  readonly message_count?: number;
  readonly token_estimate?: number;
  readonly summary_tokens?: number;
  readonly original_tokens?: number;
  readonly compacted_tokens?: number;
  readonly model_used?: string;
}

export interface PreToolHookOutcome {
  readonly blocked: boolean;
  readonly reason: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;
export const POST_INJECT_LIMIT = 2048;

function utf8Prefix(value: string, limit: number): string {
  const bytes = Buffer.from(value, "utf8");
  let end = Math.min(bytes.length, limit);
  while (end > 0 && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return bytes.toString("utf8", 0, end);
}

/** matcher 编译（非法→undefined=该条停用；缺省=全匹配）。 */
export function compileMatcher(pattern: string | undefined): RE2JS | undefined {
  try {
    if (pattern !== undefined && (Buffer.byteLength(pattern) > 512 || pattern.includes("\0")))
      return undefined;
    const regex = RE2JS.compile(pattern || "(?:)");
    return regex.programSize() <= 2048 ? regex : undefined;
  } catch {
    return undefined;
  }
}

/** 归一化配置：notify 兼容键→turn_end 单命令；非法条目剔除（记警告）。 */
export function normalizeHooks(
  config: unknown,
  warn: (message: string) => void = () => undefined,
): Map<HookEvent, readonly HookConfigEntry[]> {
  return normalizeHookEntries(
    config,
    HOOK_EVENTS,
    (pattern) => compileMatcher(pattern) !== undefined,
    warn,
  );
}

export interface HookDiagnostic {
  readonly seq: number;
  readonly at: number;
  readonly event?: HookEvent;
  readonly sessionId?: string;
  readonly taskId?: string;
  readonly rootTaskId?: string;
  readonly phase: "configured" | "started" | "succeeded" | "failed" | "unknown" | "rejected";
  /** Fixed host explanation; never command, arguments, stdout, stderr or credentials. */
  readonly message: string;
}

export interface HookCommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly outcome: "succeeded" | "failed" | "unknown";
  readonly windowsFailure?: WindowsNativeFailureFact;
  /** Host-only cause from preparation before the first action attempt or dispatch. */
  readonly preparationFailure?: { readonly cause: unknown };
}

/** Internal capability supplied by the execution owner, never by hook payload/config. */
export type HookCommandExecutor = (
  entry: HookConfigEntry,
  payload: HookPayload,
  options: { timeoutMs: number; signal: AbortSignal },
) => Promise<HookCommandResult>;

function hookTimeout(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(value, MAX_TIMEOUT_MS)
    : DEFAULT_TIMEOUT_MS;
}

export interface HookEngineDeps {
  /** stderr 日志出口（默认 console.error——daemon 落 daemon.log）。 */
  readonly log?: (message: string) => void;
}

export class HookEngine {
  readonly #hooks: Map<HookEvent, readonly HookConfigEntry[]>;
  readonly #log: (message: string) => void;
  readonly #stop = new AbortController();
  readonly #owned = new Set<Promise<HookCommandResult>>();
  readonly #unknown = new Map<Promise<HookCommandResult>, unknown>();
  readonly #observers = new Set<(value: HookDiagnostic) => void>();
  readonly #recent: HookDiagnostic[] = [];
  #sequence = 0;
  #draining: Promise<void> | undefined;

  constructor(config: unknown, deps: HookEngineDeps = {}) {
    const defaultLog: (message: string) => void = (message) => {
      process.stderr.write(`${message}\n`);
    };
    this.#log = (message) => {
      try {
        (deps.log ?? defaultLog)(message);
      } catch {
        /* Diagnostics cannot replace an execution result or reject an unowned notification. */
      }
    };
    this.#hooks = normalizeHooks(config, (message) => {
      this.#log(`[hooks] ${message}`);
      this.#diagnose("rejected", message);
    });
    if (this.#hooks.size > 0)
      this.#diagnose(
        "configured",
        `已配置${this.#hooks.size}类/总${[...this.#hooks.values()].reduce((total, entries) => total + entries.length, 0)}条hooks，尚未执行验证`,
      );
  }

  get enabled(): boolean {
    return this.#hooks.size > 0;
  }

  get hasActiveWork(): boolean {
    return this.#owned.size > 0 || this.#unknown.size > 0;
  }

  snapshot(): {
    readonly events: readonly { event: HookEvent; count: number }[];
    readonly diagnostics: readonly HookDiagnostic[];
    readonly active: number;
    readonly unknown: number;
  } {
    return {
      events: [...this.#hooks].map(([event, entries]) => ({ event, count: entries.length })),
      diagnostics: [...this.#recent],
      active: this.#owned.size,
      unknown: this.#unknown.size,
    };
  }

  observe(observer: (value: HookDiagnostic) => void): () => void {
    if (this.#observers.size >= 16) throw new Error("hook 诊断观察者已满");
    this.#observers.add(observer);
    return () => {
      this.#observers.delete(observer);
    };
  }

  diagnose(phase: HookDiagnostic["phase"], message: string, payload?: HookPayload): void {
    this.#diagnose(phase, message, payload);
  }

  #diagnose(phase: HookDiagnostic["phase"], message: string, payload?: HookPayload): void {
    const value: HookDiagnostic = Object.freeze({
      seq: ++this.#sequence,
      at: Date.now(),
      phase,
      message: message.slice(0, 256),
      ...(payload === undefined
        ? {}
        : {
            event: payload.hook_event_name,
            ...(payload.session_id.length === 0 ? {} : { sessionId: payload.session_id }),
            ...(payload.source_task_id === undefined ? {} : { taskId: payload.source_task_id }),
            ...(payload.root_task_id === undefined ? {} : { rootTaskId: payload.root_task_id }),
          }),
    });
    this.#recent.push(value);
    if (this.#recent.length > 64) this.#recent.shift();
    for (const observer of this.#observers) {
      try {
        observer(value);
      } catch {
        /* Observers cannot decide hook execution. */
      }
    }
  }

  entriesFor(event: HookEvent): readonly HookConfigEntry[] {
    return this.#hooks.get(event) ?? [];
  }

  /** Execution owners await lifecycle commands before releasing their lease. */
  async emit(event: HookEvent, payload: HookPayload, execute?: HookCommandExecutor): Promise<void> {
    const compact = event === "pre_compact" || event === "post_compact";
    for (const entry of this.matching(event, compact ? payload.trigger : payload.tool_name)) {
      const result = await this.#run(entry, payload, execute);
      const known = this.#known(result, event);
      if (compact && !known)
        throw new Error(`hook ${event} 未成功完成，原结果已保留`, {
          cause: result,
        });
      if (this.#stop.signal.aborted) {
        if (compact) this.#stop.signal.throwIfAborted();
        return;
      }
    }
  }

  /** pre_tool_use 同步；所有非成功、超时或未确认结果都阻断目标工具。 */
  async preToolUse(
    payload: HookPayload,
    execute?: HookCommandExecutor,
  ): Promise<PreToolHookOutcome> {
    for (const entry of this.matching("pre_tool_use", payload.tool_name)) {
      const result = await this.#run(entry, payload, execute);
      if (
        result.outcome === "failed" &&
        result.code === null &&
        !result.timedOut &&
        result.preparationFailure !== undefined
      )
        throw result.preparationFailure.cause;
      if (
        this.#stop.signal.aborted ||
        result.outcome !== "succeeded" ||
        result.code !== 0 ||
        result.timedOut
      ) {
        return {
          blocked: true,
          reason: "hook 未成功完成或结果未确认，目标工具未执行",
        };
      }
    }
    return { blocked: false, reason: "" };
  }

  /** Known successful stdout: complete UTF8 injection including prefix/marker is at most 2048 bytes. */
  async postToolUse(
    payload: HookPayload,
    execute?: HookCommandExecutor,
  ): Promise<string | undefined> {
    let output = "",
      truncated = false;
    for (const entry of this.matching("post_tool_use", payload.tool_name)) {
      const result = await this.#run(entry, payload, execute);
      const known = this.#known(result, "post_tool_use");
      if (this.#stop.signal.aborted) return undefined;
      if (!known) continue;
      const out = result.stdout.trim();
      if (out.length > 0) {
        const combined = `${output}${output ? "\n" : ""}${out}`;
        truncated ||= Buffer.byteLength(combined, "utf8") > POST_INJECT_LIMIT - 8;
        output = utf8Prefix(combined, POST_INJECT_LIMIT - 8);
      }
    }
    const marker = truncated ? "\n[hook output truncated]" : "";
    return output
      ? `[hooks] ${utf8Prefix(output, POST_INJECT_LIMIT - 8 - Buffer.byteLength(marker))}${marker}`
      : undefined;
  }

  #known(result: HookCommandResult, event: HookEvent): boolean {
    if (result.outcome === "unknown" || result.timedOut) {
      if (event === "pre_compact" || event === "post_compact")
        throw new Error(`hook ${event} 结果待核查；不启动后续命令`, {
          cause: result,
        });
      throw new Error(`hook ${event} 结果待核查；不启动后续命令`, { cause: result });
    }
    if (
      result.outcome === "failed" &&
      result.code === null &&
      result.preparationFailure !== undefined
    )
      throw result.preparationFailure.cause;
    if (result.outcome === "succeeded" && result.code === 0) return true;
    this.#log(`[hooks] ${event} 未执行或已确认失败；原结果保留于执行所有者`);
    return false;
  }

  #run(
    entry: HookConfigEntry,
    payload: HookPayload,
    execute: HookCommandExecutor | undefined,
  ): Promise<HookCommandResult> {
    if (execute === undefined || this.#stop.signal.aborted) {
      const stderr = "缺少有效执行上下文或引擎已关闭，hook 命令未启动";
      this.#log(`[hooks] ${payload.hook_event_name} ${stderr}`);
      this.#diagnose("rejected", "缺少有效执行上下文或引擎已关闭，命令未启动", payload);
      return Promise.resolve({
        code: null,
        stdout: "",
        stderr,
        timedOut: false,
        outcome: "failed",
      });
    }
    if (this.#unknown.size > 0)
      return Promise.reject(
        new Error("hook原执行尚未确认，不派发后续命令", {
          cause: this.#unknown.values().next().value,
        }),
      );
    if (this.#owned.size >= 32) return Promise.reject(new Error("hook 在途数量已满"));
    let dispatched = false;
    const operation = Promise.resolve().then(() => {
      this.#stop.signal.throwIfAborted();
      dispatched = true;
      this.#diagnose("started", "原执行所有者开始处理配置hook", payload);
      return execute(entry, payload, {
        timeoutMs: hookTimeout(entry.timeoutMs),
        signal: this.#stop.signal,
      });
    });
    this.#owned.add(operation);
    const release = (result: HookCommandResult): void => {
      this.#owned.delete(operation);
      if (result.outcome === "unknown") this.#unknown.set(operation, result);
      const phase =
        result.outcome === "unknown"
          ? "unknown"
          : result.outcome === "succeeded" && result.code === 0 && !result.timedOut
            ? "succeeded"
            : "failed";
      const message =
        phase === "unknown"
          ? "hook执行结果未确认，原所有权保留"
          : phase === "succeeded"
            ? "hook已确认成功"
            : "hook未执行或已确认失败";
      const failure =
        phase === "succeeded"
          ? undefined
          : windowsCommandBrokerFailureSchema.safeParse(result.windowsFailure);
      const detail = failure?.success ? ` [${failure.data.stage}/${failure.data.code}]` : "";
      this.#diagnose(phase, message + detail, payload);
    };
    void operation.then(release, (error: unknown) => {
      this.#owned.delete(operation);
      if (dispatched) this.#unknown.set(operation, error);
      this.#diagnose(
        dispatched ? "unknown" : "rejected",
        dispatched ? "hook执行抛出未确认错误，原所有权保留" : "hook派发前已停止",
        payload,
      );
    });
    return operation;
  }

  close(): void {
    this.#stop.abort(new Error("Hook engine closed"));
  }

  drain(): Promise<void> {
    if (!this.#stop.signal.aborted) return Promise.reject(new Error("Close hooks before drain"));
    this.#draining ??= (async () => {
      while (this.#owned.size > 0) await Promise.allSettled([...this.#owned]);
      if (this.#unknown.size > 0)
        throw new Error("hook原执行资源仍未确认，不能宣称已收束", {
          cause: this.#unknown.values().next().value,
        });
    })();
    return this.#draining;
  }

  matching(event: HookEvent, toolName: string | undefined): readonly HookConfigEntry[] {
    const list = this.#hooks.get(event);
    if (list === undefined) return [];
    return list.filter((entry) => {
      const regex = compileMatcher(entry.matcher);
      if (regex === undefined) return false;
      return regex.test(toolName ?? "");
    });
  }
}

/* ── 进程级单例（DDD32 A 设计变更：免 WorkerAnt 四注入点扩散） ──
 * daemon 启动 / exec 入口 initHooks(userConfig) 一次；
 * 未初始化=空引擎（零配置零开销）。观测者语义：全局合理（同日志）。 */
let globalEngine: HookEngine | undefined;

export function initHooks(
  config:
    { hooks?: Readonly<Record<string, unknown>>; notify?: string | readonly string[] } | undefined,
  deps: HookEngineDeps = {},
): HookEngine {
  const merged: HooksConfig = {
    ...(config?.hooks as Record<string, unknown> | undefined),
    ...(config?.notify !== undefined ? { notify: config.notify } : {}),
  };
  globalEngine = new HookEngine(merged as HooksConfig, deps);
  return globalEngine;
}

export function hookEngine(): HookEngine {
  return globalEngine ?? new HookEngine(undefined);
}
