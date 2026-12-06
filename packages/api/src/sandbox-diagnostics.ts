import { isAbsolute } from "node:path";
import {
  inspectSandboxInstallation,
  sandboxInstallationDirectory,
  SandboxNativeCloseError,
} from "@codant/core/sandbox";
import type { NetworkAccess, SandboxRuntime } from "@codant/core/sandbox";
import { SandboxResources } from "./sandbox-resources.js";
import { sandboxStatusParamsSchema, sandboxStatusResponseSchema } from "./sandbox-protocol.js";
import type {
  SandboxStatusParams,
  SandboxStatusResponse,
  SandboxResourcesParams,
  SandboxResourcesResponse,
} from "./sandbox-protocol.js";

/** One host reader. Online facts come from the same daemon owners used for execution. */
export class SandboxDiagnostics {
  readonly #resources: SandboxResources;
  readonly #pending = new Set<Promise<unknown>>();
  readonly #nativeClosures = new Set<SandboxNativeCloseError>();
  readonly #controller = new AbortController();
  #closed = false;
  constructor(
    readonly dataRoot: string,
    readonly source: "daemon" | "offline",
    private readonly runtime?: SandboxRuntime,
    private readonly network?: NetworkAccess,
  ) {
    this.#resources = new SandboxResources(dataRoot, source);
  }
  async status(input: SandboxStatusParams = {}): Promise<SandboxStatusResponse> {
    this.#controller.signal.throwIfAborted();
    const params = sandboxStatusParamsSchema.parse(input);
    const workspace = params.workspace ?? process.cwd();
    if (!isAbsolute(workspace)) throw new Error("工作区必须是绝对路径。");
    // Keep the original close capability; an RPC error projection is not an FD owner.
    for (const failure of this.#nativeClosures) {
      failure.confirmClose();
      this.#nativeClosures.delete(failure);
    }
    let actual: ReturnType<typeof inspectSandboxInstallation>;
    try {
      actual = inspectSandboxInstallation({
        workspaceRoot: workspace,
        mode: params.mode,
        dataDirectory: this.dataRoot,
      });
    } catch (error) {
      if (error instanceof SandboxNativeCloseError) this.#nativeClosures.add(error);
      throw error;
    }
    const runtime = this.runtime?.snapshot;
    return sandboxStatusResponseSchema.parse({
      version: 1,
      source: this.source,
      dataRoot: this.dataRoot,
      workspace,
      platform: ["win32", "linux", "darwin"].includes(actual.platform) ? actual.platform : "other",
      mode: params.mode,
      helper: actual.helper,
      layout: actual.layout,
      setup: actual.setup,
      network: {
        mode: this.network?.policy.mode ?? "unknown",
        ownerId: this.network?.ownerId ?? null,
        policyId: this.network?.policyId ?? null,
      },
      runtime: runtime ?? { ownerId: null, state: "unknown", active: 0, retained: 0, confirmed: 0 },
      treeClosure: actual.treeClosure,
      nativeVerification: "not_verified",
      nextStep:
        actual.layout.state !== "inspected"
          ? "检查工作区路径及 .git/.codant/.agents 元数据布局后重新查询；命令尚未执行。"
          : actual.helper.state !== "verified"
            ? actual.platform === "win32"
              ? actual.windowsWorkspaceOverlap === true
                ? "工作区与 Windows 沙箱安装目录重叠。请切换到与安装目录互不包含的独立项目后重新查询。"
                : "安装与当前版本、架构匹配的 Codant 原生产物，再显式运行 codant sandbox setup；保留原目录。"
              : actual.platform === "linux"
                ? actual.linuxOverlap === "workspace"
                  ? "工作区包含沙箱安装位置，请使用不包含安装目录的独立项目工作区后重试。"
                  : actual.linuxOverlap === "process"
                    ? this.source === "daemon"
                      ? "后台工作目录包含沙箱安装位置；请先确认项目不包含安装目录及所有任务结束，在宿主终端手动运行 codant stop，确认停止后进入独立项目目录重新启动；若仍失败请查看状态。"
                      : "本次离线检查的工作目录包含沙箱安装位置；请确认项目不包含安装目录，切换到独立项目目录后重试，并查询在线状态确认已有后台。"
                    : "请检查或重新安装随包 bubblewrap 和匹配的 Codant 原生助手；Linux 还需支持用户命名空间，旧系统包未必包含安全修复。"
                : "当前平台执行器不可确认；检查系统支持及安装状态，不会回退为普通进程执行。"
            : actual.platform === "darwin" && actual.treeClosure === "native_required"
              ? "增强助手及签名已核验；运行仍需 macOS 27、Apple ES 授权和原身份接口，由本次执行检查，不运行 Windows setup。非 root 后代不支持 setuid/setgid 程序；原生能力未验证。"
              : actual.setup.state === "required" || actual.setup.state === "unknown"
                ? "原生初始化尚未确认；显式运行 codant sandbox setup 并查看分阶段结果，不会自动重试。"
                : actual.treeClosure === "unavailable"
                  ? "Seatbelt 可用，但增强整树助手未安装；增强能力需 macOS 27 和 Apple ES 授权签名。当前执行后资源保留为 unknown，不能确认全部派生进程已停止。"
                  : "安装与布局仅经只读检查；命令仍经原授权和native gate，原生隔离未在本机验收。",
    });
  }
  resources(
    input: SandboxResourcesParams = {},
    signal?: AbortSignal,
  ): Promise<SandboxResourcesResponse> {
    if (this.#closed) return Promise.reject(new Error("沙箱诊断已经关闭。"));
    const operation = Promise.resolve().then(() => {
      const observed = signal
        ? AbortSignal.any([signal, this.#controller.signal])
        : this.#controller.signal;
      observed.throwIfAborted();
      return this.#resources.list(input, observed, sandboxInstallationDirectory());
    });
    this.#pending.add(operation);
    void operation.finally(() => this.#pending.delete(operation)).catch(() => undefined);
    return operation;
  }
  stop(): void {
    this.#closed = true;
    this.#controller.abort(new Error("原沙箱诊断正在关闭。"));
  }
  async drain(): Promise<void> {
    this.stop();
    await Promise.allSettled([...this.#pending]);
    const failures: unknown[] = [];
    try {
      await this.#resources.close();
    } catch (error) {
      failures.push(error);
    }
    for (const failure of this.#nativeClosures) {
      try {
        failure.confirmClose();
        this.#nativeClosures.delete(failure);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "原沙箱诊断资源关闭未确认。");
  }
}
