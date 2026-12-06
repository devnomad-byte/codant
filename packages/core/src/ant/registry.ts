/**
 * 蚁群注册表（DDD15 §3.5）：AntHandle+AntStatus+容量/深度/RAII 槽位。
 * codex AgentRegistry 同款。
 */
import { randomUUID } from "node:crypto";
import { getCasteConfig } from "./caste.js";

export type AntStatus =
  "pending-init" | "running" | "interrupted" | "completed" | "failed" | "shutdown";

export interface AntHandle {
  readonly id: string;
  readonly caste: string;
  readonly agentPath: string;
  readonly parent?: string;
  readonly depth: number;
  status: AntStatus;
  readonly spawnedAt: number;
  lastActiveAt: number;
  /** DDD17：当前动作摘要（"bash: pnpm test"）；高频更新不通知，快照可读。 */
  detail?: string;
  /** 本轮中断控制器（每轮重置——resetAbort；中断终态不污染下一轮）。 */
  abortController: AbortController;
}

/** 蚁群总量上限。 */
const MAX_TOTAL_ANTS = 16;

/** 注册表变更通知（DDD17：SwarmHub 转发为 ant/* 事件的数据源）。 */
export interface RegistryChange {
  readonly kind: "registered" | "status" | "unregistered";
  readonly ant: AntHandle;
  /** unregistered 时的注销原因（completed/idle-timeout/interrupted…）。 */
  readonly reason?: string;
}

export class AntRegistry {
  readonly #ants = new Map<string, AntHandle>();
  readonly #slots = new Map<string, number>();
  #onChange: ((change: RegistryChange) => void) | undefined;
  readonly #listeners = new Set<(change: RegistryChange) => void>();

  /** Independent owners subscribe without replacing SwarmHub's existing hook. */
  subscribe(listener: (change: RegistryChange) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** DDD17：变更钩子（观察者异常吞掉——转发失败不得影响注册表本身）。 */
  setOnChange(listener: (change: RegistryChange) => void): () => void {
    this.#onChange = listener;
    return () => {
      if (this.#onChange === listener) this.#onChange = undefined;
    };
  }

  #notify(change: RegistryChange): void {
    try {
      this.#onChange?.(change);
    } catch {
      // 观察者失败不影响注册表语义
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(change);
      } catch {
        // Each observer is isolated from the registry and other observers.
      }
    }
  }

  #childDepth(parent?: string): number | undefined {
    if (parent === undefined) return 0;
    const handle = this.#ants.get(parent);
    if (handle === undefined) return undefined;
    const depth = handle.depth + 1;
    return depth <= getCasteConfig(handle.caste).spawnDepth ? depth : undefined;
  }

  /** 注册（容量+深度+RAII 槽位检查）。 */
  register(caste: string, parent?: string): AntHandle {
    const config = getCasteConfig(caste);
    const depth = this.#childDepth(parent);
    if (depth === undefined) throw new Error(`父蚁 '${parent}' 不存在或谱系深度超限。`);

    // 蚁群总量
    if (this.#ants.size >= MAX_TOTAL_ANTS) {
      throw new Error(`蚁群已满（${MAX_TOTAL_ANTS} 只），请先关闭已完成的蚁。`);
    }

    // 同蚁种并发
    const current = this.#slots.get(caste) ?? 0;
    if (current >= config.maxConcurrency) {
      throw new Error(
        `蚁种 ${caste} 并发已满（${current}/${config.maxConcurrency}），建议先关闭已完成的实例。`,
      );
    }

    const id = `ant-${randomUUID().slice(0, 8)}`;
    const agentPath =
      parent !== undefined
        ? `${this.#ants.get(parent)?.agentPath}/${caste}-${id.slice(4)}`
        : `/queen/${caste}-${id.slice(4)}`;

    const handle: AntHandle = {
      id,
      caste,
      agentPath,
      ...(parent !== undefined ? { parent } : {}),
      depth,
      status: "pending-init",
      spawnedAt: Date.now(),
      lastActiveAt: Date.now(),
      abortController: new AbortController(),
    };

    this.#ants.set(id, handle);
    this.#slots.set(caste, current + 1);
    this.#notify({ kind: "registered", ant: handle });
    return handle;
  }

  /** 注销（close/中断/回收时释放槽位）。 */
  unregister(antId: string, reason?: string): void {
    const handle = this.#ants.get(antId);
    if (handle === undefined) return;
    this.#slots.set(handle.caste, Math.max(0, (this.#slots.get(handle.caste) ?? 0) - 1));
    this.#ants.delete(antId);
    this.#notify({
      kind: "unregistered",
      ant: handle,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  setStatus(antId: string, status: AntStatus): void {
    const handle = this.#ants.get(antId);
    if (handle !== undefined) {
      handle.status = status;
      handle.lastActiveAt = Date.now();
      this.#notify({ kind: "status", ant: handle });
    }
  }

  get(antId: string): AntHandle | undefined {
    return this.#ants.get(antId);
  }

  /** DDD17：更新当前动作摘要（高频、静默——不触发 onChange，防事件洪泛）。 */
  /** DDD21 C：容量快照（调度四门数据源——只读，不占用槽位）。 */
  capacityOf(
    caste: string,
    parent?: string,
  ): { slotsFree: boolean; totalFree: boolean; depthOk: boolean } {
    const config = getCasteConfig(caste);
    const used = [...this.#ants.values()].filter((ant) => ant.caste === caste).length;
    return {
      slotsFree: used < config.maxConcurrency,
      totalFree: this.#ants.size < MAX_TOTAL_ANTS,
      depthOk: this.#childDepth(parent) !== undefined,
    };
  }

  /** DDD20 A：换新中断控制器（轮次开始时调用——上轮中断不污染本轮）。 */
  resetAbort(antId: string): void {
    const ant = this.#ants.get(antId);
    if (ant !== undefined) ant.abortController = new AbortController();
  }

  setDetail(antId: string, detail: string): void {
    const handle = this.#ants.get(antId);
    if (handle !== undefined) {
      handle.detail = detail;
      handle.lastActiveAt = Date.now();
    }
  }

  listByCaste(caste: string): AntHandle[] {
    return [...this.#ants.values()].filter((a) => a.caste === caste);
  }

  listRunning(): AntHandle[] {
    return [...this.#ants.values()].filter((a) => a.status === "running");
  }

  list(): readonly AntHandle[] {
    return [...this.#ants.values()];
  }

  hasSlot(caste: string): boolean {
    return (this.#slots.get(caste) ?? 0) < getCasteConfig(caste).maxConcurrency;
  }
}
