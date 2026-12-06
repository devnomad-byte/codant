import { SANDBOX_PROTOCOL_VERSION, SANDBOX_RESPONSE_BYTES } from "./sandbox-protocol.js";
import { sandboxMethods } from "./sandbox-client.js";
import type { SandboxDiagnostics } from "./sandbox-diagnostics.js";

interface SandboxQueryDependencies {
  readonly diagnostics: SandboxDiagnostics | undefined;
  readonly version: string;
  run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
  send(value: unknown): boolean;
  fail(id: string, code: number, message: string): void;
}
export class SandboxRequests {
  #pending = false;
  readonly #controller = new AbortController();
  constructor(private readonly deps: SandboxQueryDependencies) {}
  dispose(): void {
    this.#controller.abort(new Error("原沙箱查询连接已关闭。"));
  }
  handle(id: string, method: string, params: unknown): boolean {
    if (method !== "sandbox/status" && method !== "sandbox/resources") return false;
    if (this.#controller.signal.aborted) {
      this.deps.fail(id, -32040, "原沙箱查询连接已关闭。");
      return true;
    }
    const diagnostics = this.deps.diagnostics;
    if (this.deps.version !== SANDBOX_PROTOCOL_VERSION || !diagnostics) {
      this.deps.fail(id, -32601, "后台不支持沙箱诊断，请升级daemon或显式使用 --offline。");
      return true;
    }
    const input = sandboxMethods[method][0].safeParse(params);
    if (!input.success) {
      this.deps.fail(id, -32602, "无效沙箱诊断参数。");
      return true;
    }
    if (this.#pending) {
      this.deps.fail(id, -32040, "上一条沙箱查询仍在执行。");
      return true;
    }
    this.#pending = true;
    this.deps.run(
      async () => {
        try {
          this.#controller.signal.throwIfAborted();
          const result =
            method === "sandbox/status"
              ? await diagnostics.status(sandboxMethods["sandbox/status"][0].parse(input.data))
              : await diagnostics.resources(
                  sandboxMethods["sandbox/resources"][0].parse(input.data),
                  this.#controller.signal,
                );
          this.#controller.signal.throwIfAborted();
          const frame = { jsonrpc: "2.0", id, result: sandboxMethods[method][1].parse(result) };
          if (Buffer.byteLength(JSON.stringify(frame)) > SANDBOX_RESPONSE_BYTES)
            throw new Error("沙箱页过大。");
          this.deps.send(frame);
        } finally {
          this.#pending = false;
        }
      },
      () => {
        this.#pending = false;
        this.deps.fail(
          id,
          -32040,
          "沙箱诊断来源不可确认或已变化；没有执行命令或修改配置，请保留原资源并重查。",
        );
      },
    );
    return true;
  }
}
