import { isAbsolute } from "node:path";

import { discoverSkills } from "@codant/core/skills";
import type { SkillsRuntimeConfig, SkillPublicationObserver } from "@codant/core/skills";
import type { ToolReadOwner } from "@codant/core/ant";

import {
  pageSkillCatalog,
  projectSkillCatalog,
  SKILL_CATALOG_PAGE_BYTES,
} from "./skill-catalog.js";
import type { SkillCatalogSnapshot } from "./skill-catalog.js";
import {
  skillsCatalogParamsSchema,
  skillsCatalogResponseSchema,
  skillsSetParamsSchema,
} from "./skills-protocol.js";
import type {
  SkillsCatalogParams,
  SkillsCatalogResponse,
  SkillsSetParams,
  SkillsSetResponse,
} from "./skills-protocol.js";

export interface SkillListView {
  skills: { name: string; scope: string; description: string; enabled: boolean }[];
  version: string;
  winners: readonly { name: string; recordId: string }[];
}

export class ScoutSkills {
  readonly #skillsConfig: SkillsRuntimeConfig | undefined;
  #executionConfig: SkillsRuntimeConfig | undefined;
  readonly #reads = new Set<Promise<unknown>>();
  #closed = false;
  #draining: Promise<void> | undefined;
  readonly #skillsToggled = new Map<string, boolean>();
  #revision = 0;
  #publicationRevision = 0;
  readonly publicationObserver: SkillPublicationObserver = Object.freeze({
    revision: () => this.#publicationRevision,
    changed: () => {
      this.#publicationRevision++;
      this.#revision++;
    },
  });

  constructor(
    config: SkillsRuntimeConfig | undefined,
    private readonly resources: {
      readResources: ToolReadOwner;
      signal: AbortSignal;
      dataDirectory?: string;
    },
  ) {
    this.#skillsConfig =
      config === undefined
        ? undefined
        : Object.freeze({
            ...config,
            disabled: Object.freeze([...config.disabled]),
          });
    this.#executionConfig = this.#skillsConfig;
  }

  get executionConfig(): SkillsRuntimeConfig | undefined {
    return this.#executionConfig;
  }

  get workerHost() {
    return {
      getSkillsConfig: () => this.#executionConfig,
      skillPublicationObserver: this.publicationObserver,
      ...(this.resources.dataDirectory === undefined
        ? {}
        : { skillsDataDirectory: this.resources.dataDirectory }),
    };
  }

  get hasActiveWork(): boolean {
    return this.#reads.size > 0;
  }

  stop(): void {
    this.#closed = true;
  }

  drain(): Promise<void> {
    if (this.#draining !== undefined) return this.#draining;
    const draining = (this.#draining = Promise.allSettled([...this.#reads]).then((results) => {
      const failures = results
        .filter((result) => result.status === "rejected")
        .map((result) => result.reason as unknown);
      if (failures.length > 0) throw new AggregateError(failures, "技能列表读取未收束");
    }));
    const clear = (): void => {
      if (this.#draining === draining) this.#draining = undefined;
    };
    void draining.then(clear, clear);
    return draining;
  }

  #own<T>(operation: () => Promise<T>): Promise<T> {
    if (this.resources.signal.aborted) return Promise.reject(this.resources.signal.reason);
    if (this.#closed || this.#draining !== undefined)
      return Promise.reject(new Error("技能运行时已停止或正在收束，未受理"));
    if (this.#reads.size >= 4) return Promise.reject(new Error("技能在途请求已达4个，请稍后重试"));
    const read = Promise.resolve().then(operation);
    this.#reads.add(read);
    const settled = (): void => {
      this.#reads.delete(read);
    };
    void read.then(settled, settled);
    return read;
  }

  #assertCurrent(): void {
    this.resources.signal.throwIfAborted();
    if (this.#closed) throw new Error("技能运行时已停止");
    this.resources.readResources.assertSettled(this);
  }

  #assertSnapshot(snapshot: SkillCatalogSnapshot): void {
    this.#assertCurrent();
    if (snapshot.configVersion !== String(this.#revision))
      throw new Error("技能设置已变化，请刷新目录后重试");
  }

  async #scan(workspaceRoot: string): Promise<SkillCatalogSnapshot> {
    if (!isAbsolute(workspaceRoot) || Buffer.byteLength(workspaceRoot) > 4096)
      throw new Error("技能项目根须为绝对路径且不超过4096字节");
    this.#assertCurrent();
    const config = this.#executionConfig;
    const configVersion = String(this.#revision);
    const assertCurrent = (): void => {
      this.#assertCurrent();
      if (config !== this.#executionConfig) throw new Error("技能设置已变化，请刷新目录后重试");
    };
    const dataDirectory = this.resources.dataDirectory ?? config?.dataDirectory;
    const result = await discoverSkills(workspaceRoot, {
      enabled: true,
      ...(dataDirectory === undefined ? {} : { dataDirectory }),
      readContext: {
        owner: this.resources.readResources,
        scope: this,
        assertCurrent,
      },
    });
    assertCurrent();
    return projectSkillCatalog(result, {
      workspaceRoot,
      config,
      configVersion,
      configuredDisabled: this.#skillsConfig?.disabled ?? [],
      overrides: this.#skillsToggled,
    });
  }

  catalogSkills(input: SkillsCatalogParams): Promise<SkillsCatalogResponse> {
    return this.#own(async () => {
      const params = skillsCatalogParamsSchema.parse(input);
      const snapshot = await this.#scan(params.workspaceRoot);
      this.#assertSnapshot(snapshot);
      return skillsCatalogResponseSchema.parse(
        pageSkillCatalog(snapshot, params.cursor, params.limit),
      );
    });
  }

  listSkillsView(workspaceRoot: string): Promise<SkillListView> {
    return this.#own(async () => {
      const snapshot = await this.#scan(workspaceRoot);
      this.#assertSnapshot(snapshot);
      if (!snapshot.complete) throw new Error("技能目录不完整，请升级客户端查看完整诊断");
      const skills = snapshot.data.flatMap((item) =>
        item.kind === "skill"
          ? [
              {
                name: item.name,
                scope: item.scope,
                description: item.shortDescription ?? item.description,
                enabled: item.enabled,
              },
            ]
          : [],
      );
      if (Buffer.byteLength(JSON.stringify({ skills })) > SKILL_CATALOG_PAGE_BYTES)
        throw new Error("技能列表超过旧协议预算，请升级客户端使用分页目录");
      return { skills, version: snapshot.version, winners: snapshot.winners };
    });
  }

  listSkills(workspaceRoot: string): Promise<SkillListView["skills"]> {
    return this.listSkillsView(workspaceRoot).then((view) => view.skills);
  }

  /** Memory override only; the selected, freshly observed winner grants no file access. */
  setSkill(input: SkillsSetParams): Promise<SkillsSetResponse> {
    return this.#own(async () => {
      const params = skillsSetParamsSchema.parse(input);
      const snapshot = await this.#scan(params.workspaceRoot);
      this.#assertSnapshot(snapshot);
      if (this.#draining !== undefined) throw new Error("技能运行时正在收束，未变更设置");
      if (snapshot.version !== params.version) throw new Error("技能目录已变化，请刷新后重试");
      if (
        !snapshot.winners.some(
          (item) => item.name === params.name && item.recordId === params.recordId,
        )
      )
        throw new Error("所选技能不是当前已确认的有效来源，请刷新目录");
      if (!snapshot.globalEnabled || this.#skillsConfig === undefined)
        throw new Error("技能总开关未启用，请先在配置中启用");
      if (this.#skillsToggled.get(params.name) === params.enabled)
        return { ok: true, configVersion: String(this.#revision) };
      if (!this.#skillsToggled.has(params.name) && this.#skillsToggled.size >= 1024)
        throw new Error("技能运行时设置已达1024个上限");
      if (this.#revision >= Number.MAX_SAFE_INTEGER) throw new Error("技能设置版本已达上限");
      this.#skillsToggled.set(params.name, params.enabled);
      const disabled = new Set(this.#skillsConfig.disabled);
      for (const [name, enabled] of this.#skillsToggled) {
        if (enabled) disabled.delete(name);
        else disabled.add(name);
      }
      this.#executionConfig = Object.freeze({
        ...this.#skillsConfig,
        disabled: Object.freeze([...disabled].sort()),
      });
      return { ok: true, configVersion: String(++this.#revision) };
    });
  }
}
