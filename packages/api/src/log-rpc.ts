import type { RuntimeLogs } from "./runtime-logs.js";
import { logMethods } from "./log-client.js";
import { INPUT_QUEUE_PROTOCOL_VERSION } from "./session-queue-protocol.js";

interface LogDependencies {
  readonly logs: RuntimeLogs | undefined;
  readonly version: string;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string, code: number, message: string): void;
}
export class LogRequests {
  #pending = false;
  constructor(private readonly deps: LogDependencies) {}
  handle(id: string, method: string, params: unknown): boolean {
    if (method !== "log/status" && method !== "log/list" && method !== "log/read") return false;
    const logs = this.deps.logs;
    if (this.deps.version !== INPUT_QUEUE_PROTOCOL_VERSION || !logs) {
      this.deps.fail(id, -32601, "后台不支持日志查询，请升级daemon或使用 logs --offline。");
      return true;
    }
    const parsed = logMethods[method][0].safeParse(params);
    if (!parsed.success) {
      this.deps.fail(id, -32602, "无效日志参数。");
      return true;
    }
    if (this.#pending) {
      this.deps.fail(id, -32039, "上一条日志查询仍在执行。");
      return true;
    }
    this.#pending = true;
    this.deps.run(
      async () => {
        try {
          const result =
            method === "log/status"
              ? logs.status()
              : method === "log/list"
                ? await logs.list(logMethods["log/list"][0].parse(parsed.data))
                : await logs.read(logMethods["log/read"][0].parse(parsed.data));
          const safe = logMethods[method][1].parse(result);
          if (Buffer.byteLength(JSON.stringify(safe)) > 32768) throw new Error("日志页过大。");
          this.deps.send({ jsonrpc: "2.0", id, result: safe });
        } finally {
          this.#pending = false;
        }
      },
      () => {
        this.#pending = false;
        this.deps.fail(
          id,
          -32039,
          "日志读取失败或来源已变化（source-changed）；原文件保留，请检查 logs status。",
        );
      },
    );
    return true;
  }
}
