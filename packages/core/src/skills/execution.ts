import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { sameFileMetadata } from "../ant/file-version.js";
import type { NeutralMessage } from "../model/types.js";
import {
  readSkillContext,
  skillContextHasBody,
  skillContextMessage,
} from "../context/skill-context.js";
import type { SkillBodyContext, SkillToolContext } from "../context/skill-context.js";
import { projectPostToolResult } from "../context/history-view.js";
import { filesystemPathKey } from "../platform.js";
import { discoverSkills } from "./discovery.js";
import type { DiscoveryResult } from "./discovery.js";
import { buildSkillIndexSection, buildSkillInjections, loadSkillContent } from "./inject.js";
import type { LoadedSkillContent } from "./inject.js";
import type { SkillsRuntimeConfig } from "./index.js";
import { matchSkillsWithFeedback } from "./matcher.js";
import type { SkillRecord } from "./model.js";
import { assertSkillRead, SkillReadError, SkillReadInterruption } from "./read.js";
import type { SkillReadContext } from "./read.js";
import type { SkillPublicationObserver } from "./publication-state.js";

export interface SkillExecutionSnapshot {
  readonly config: SkillsRuntimeConfig;
  readonly scene: object;
  readonly publicationRevision: number;
}

export interface ActiveSkill {
  readonly id: string;
  readonly skill: SkillRecord;
  readonly loaded: LoadedSkillContent;
}

interface SkillExecutionDeps {
  readonly workspaceRoot: string;
  readonly getConfig: () => SkillsRuntimeConfig | undefined;
  readonly getScene: () => object | undefined;
  readonly readContext: SkillReadContext;
  readonly publicationObserver?: SkillPublicationObserver;
}

/** One Worker's existing scene, configuration and read owner; no independent lifecycle. */
export class SkillExecution {
  readonly #secret = randomUUID();
  #serial = 0;
  #sceneStart = 1;
  #snapshot: SkillExecutionSnapshot | undefined;
  #discovery: DiscoveryResult | undefined;
  readonly #active = new Map<string, ActiveSkill>();
  readonly #issued = new Map<string, SkillToolContext>();
  #admitted = new Map<string, number>();
  readonly #visible = new Set<string>();
  readonly #pending = new Set<string>();
  #used: string[] = [];

  constructor(private readonly deps: SkillExecutionDeps) {}

  snapshot(): SkillExecutionSnapshot {
    assertSkillRead(this.deps.readContext);
    const config = this.deps.getConfig(),
      scene = this.deps.getScene();
    const publicationRevision = this.deps.publicationObserver?.revision() ?? 0;
    if (config?.enabled !== true || scene === undefined) {
      this.#reset();
      throw new SkillReadError("disabled-or-no-execution");
    }
    if (!Number.isInteger(config.maxActive) || config.maxActive < 1 || config.maxActive > 8)
      throw new SkillReadError("invalid-active-limit");
    if (
      this.#snapshot?.config !== config ||
      this.#snapshot.scene !== scene ||
      this.#snapshot.publicationRevision !== publicationRevision
    ) {
      this.#reset();
      this.#snapshot = { config, scene, publicationRevision };
    }
    return this.#snapshot;
  }

  assert(snapshot: SkillExecutionSnapshot): void {
    assertSkillRead(this.deps.readContext);
    if (
      snapshot !== this.#snapshot ||
      snapshot.config !== this.deps.getConfig() ||
      snapshot.scene !== this.deps.getScene() ||
      snapshot.publicationRevision !== (this.deps.publicationObserver?.revision() ?? 0) ||
      !snapshot.config.enabled
    )
      throw new SkillReadError("scene-or-config-changed");
  }

  readContext(
    snapshot: SkillExecutionSnapshot,
    output?: SkillReadContext["unconfirmedOutput"],
  ): SkillReadContext {
    return {
      ...this.deps.readContext,
      assertCurrent: () => this.assert(snapshot),
      ...(output === undefined ? {} : { unconfirmedOutput: output }),
    };
  }

  async fresh(snapshot: SkillExecutionSnapshot): Promise<DiscoveryResult> {
    this.assert(snapshot);
    const discovery = await discoverSkills(this.deps.workspaceRoot, {
      enabled: true,
      disabled: snapshot.config.disabled,
      readContext: this.readContext(snapshot),
      ...(snapshot.config.dataDirectory === undefined
        ? {}
        : { dataDirectory: snapshot.config.dataDirectory }),
    });
    this.assert(snapshot);
    this.#discovery = discovery;
    for (const [name, entry] of this.#active) {
      const winner = discovery.skills.find((skill) => skill.name === name);
      if (winner === undefined || !this.sameObservation(entry.skill, winner)) this.#forget(name);
    }
    return discovery;
  }

  sameObservation(left: SkillRecord, right: SkillRecord): boolean {
    if (
      left.name !== right.name ||
      left.scope !== right.scope ||
      filesystemPathKey(left.bodyPath) !== filesystemPathKey(right.bodyPath)
    )
      return false;
    if (left.scope === "builtin") return true;
    const a = left.source,
      b = right.source;
    return (
      a !== undefined &&
      b !== undefined &&
      sameFileMetadata(a.version, b.version) &&
      a.version.bytes === b.version.bytes &&
      a.version.digest === b.version.digest &&
      (["anchorPath", "anchorRoot", "namespaceRoot", "skillRoot", "path"] as const).every(
        (key) => filesystemPathKey(a[key]) === filesystemPathKey(b[key]),
      )
    );
  }

  register(
    snapshot: SkillExecutionSnapshot,
    skill: SkillRecord,
    loaded: LoadedSkillContent,
  ): ActiveSkill {
    this.assert(snapshot);
    const old = this.#active.get(skill.name);
    if (
      old !== undefined &&
      this.sameObservation(old.skill, skill) &&
      old.loaded.sourceVersion === loaded.sourceVersion
    )
      return old;
    this.#forget(skill.name);
    if (this.#active.size >= snapshot.config.maxActive) throw new SkillReadError("active-limit");
    const serial = (++this.#serial).toString(16).padStart(16, "0");
    const id = serial + this.#signature(serial, skill.name, skill.scope, loaded.sourceVersion);
    const entry = { id, skill, loaded };
    this.#active.set(skill.name, entry);
    return entry;
  }

  active(id: string): ActiveSkill | undefined {
    return [...this.#active.values()].find((entry) => entry.id === id);
  }

  canActivate(name: string): boolean {
    return (
      this.#snapshot !== undefined &&
      (this.#active.has(name) || this.#active.size < this.#snapshot.config.maxActive)
    );
  }

  current(): boolean {
    assertSkillRead(this.deps.readContext);
    return (
      this.#snapshot !== undefined &&
      this.#snapshot.config === this.deps.getConfig() &&
      this.#snapshot.scene === this.deps.getScene() &&
      this.#snapshot.publicationRevision === (this.deps.publicationObserver?.revision() ?? 0) &&
      this.#snapshot.config.enabled
    );
  }

  available(): boolean {
    return this.current() && (this.#discovery?.skills.length ?? 0) > 0;
  }

  admittedEnd(id: string): number | undefined {
    return this.#admitted.get(id);
  }

  recordTool(snapshot: SkillExecutionSnapshot, value: SkillToolContext): void {
    this.assert(snapshot);
    const key = this.#rangeKey(value),
      previous = this.#issued.get(key);
    if (
      previous !== undefined &&
      (previous.totalBytes !== value.totalBytes ||
        (!previous.text.startsWith(value.text) && !value.text.startsWith(previous.text)))
    )
      throw new SkillReadError("inconsistent-resource-evidence");
    if (previous === undefined || value.text.length > previous.text.length)
      this.#issued.set(key, value);
    this.#pending.add(value.skillId);
    if (this.#issued.size > 64) {
      const oldest = this.#issued.keys().next().value;
      if (oldest !== undefined) this.#issued.delete(oldest);
    }
  }

  async prepare(text: string): Promise<Extract<NeutralMessage, { role: "system" }>[]> {
    this.#used = [];
    if (this.deps.getConfig()?.enabled !== true) {
      this.#reset();
      assertSkillRead(this.deps.readContext);
      return [];
    }
    const snapshot = this.snapshot(),
      discovery = await this.fresh(snapshot);
    const feedback = matchSkillsWithFeedback(text, discovery.skills, {
      implicit: snapshot.config.implicit,
      maxActive: snapshot.config.maxActive,
    });
    const wanted = new Set(feedback.matches.map((match) => match.skill.name));
    const retainedBudget = { remainingBytes: 2 * 1024 * 1024 };
    for (const [name, entry] of this.#active) {
      if (wanted.has(name)) continue;
      if (
        (!this.#visible.has(entry.id) && !this.#pending.has(entry.id)) ||
        this.#active.size + [...wanted].filter((name) => !this.#active.has(name)).length >
          snapshot.config.maxActive
      ) {
        this.#forget(name);
        continue;
      }
      const winner = discovery.skills.find((skill) => skill.name === name);
      if (winner === undefined) {
        this.#forget(name);
        continue;
      }
      try {
        const loaded = await loadSkillContent(winner, this.readContext(snapshot), retainedBudget);
        if (loaded?.sourceVersion !== entry.loaded.sourceVersion) this.#forget(name);
      } catch (error) {
        this.#forget(name);
        if (error instanceof SkillReadError) continue;
        if (error instanceof SkillReadInterruption) throw error.cause;
        throw error;
      }
    }
    const injections = await buildSkillInjections(
      feedback.matches,
      this.readContext(snapshot),
      (skill, loaded) => this.register(snapshot, skill, loaded).id,
    );
    this.assert(snapshot);
    const messages: Extract<NeutralMessage, { role: "system" }>[] = [];
    const index = buildSkillIndexSection(discovery.skills);
    if (index !== undefined) messages.push({ role: "system", content: index });
    messages.push(
      ...injections.map((injection) => ({ role: "system" as const, content: injection.content })),
      ...feedback.notices.map((notice) =>
        skillContextMessage({
          version: 1,
          source: "skill-context",
          kind: "notice",
          code: notice.code,
          note: notice.note,
        }),
      ),
    );
    return messages;
  }

  /** Only the current model copy is projected; raw history objects remain intact. */
  projectHistory(history: readonly NeutralMessage[]): NeutralMessage[] {
    const current = this.current(),
      config = this.deps.getConfig();
    return history.map((message) => {
      if (message.role !== "tool") return message;
      const value = readSkillContext(message);
      if (value?.kind !== "tool") return message;
      const owned = this.#owned(value);
      const entry = current && owned ? this.active(value.skillId) : undefined;
      if (entry !== undefined && this.#validContent(value, entry)) return message;
      const status =
        config?.enabled !== true || config.disabled.includes(value.name)
          ? "disabled"
          : !owned || Number.parseInt(value.skillId.slice(0, 16), 16) < this.#sceneStart || !current
            ? "sceneChanged"
            : "stale";
      return projectPostToolResult(message, {
        ...message,
        content: skillContextMessage({
          ...value,
          text: "",
          offset: 0,
          nextOffset: 0,
          status,
          note: "旧技能结果保留在原始历史；当前模型步不可继续使用，请重新load_skill。",
        }).content,
      });
    });
  }

  /** Final admitted ranges, not matches or a successful IO cache, determine use and dedup. */
  observeRequest(messages: readonly NeutralMessage[]): readonly string[] {
    this.#admitted = new Map();
    this.#used = [];
    this.#visible.clear();
    this.#pending.clear();
    if (!this.current()) return this.#used;
    const used = new Set<string>();
    for (const message of messages) {
      const value = readSkillContext(message);
      if ((value?.kind !== "body" && value?.kind !== "tool") || !this.#owned(value)) continue;
      const entry = this.active(value.skillId);
      if (entry === undefined || !this.#validContent(value, entry)) continue;
      if (
        value.status === "loaded" ||
        value.status === "alreadyLoaded" ||
        value.status === "omitted"
      )
        this.#visible.add(value.skillId);
      if (skillContextHasBody(message)) {
        used.add(value.name);
        if (value.path === "SKILL.md" && value.offset === 0)
          this.#admitted.set(
            value.skillId,
            Math.max(this.#admitted.get(value.skillId) ?? 0, Buffer.byteLength(value.text)),
          );
      }
    }
    for (const [name, entry] of this.#active) if (!this.#visible.has(entry.id)) this.#forget(name);
    this.#used = [...used];
    return this.#used;
  }

  used(): readonly string[] {
    return this.#used;
  }

  #validContent(value: SkillBodyContext | SkillToolContext, entry: ActiveSkill): boolean {
    if (value.sourceVersion !== entry.loaded.sourceVersion || value.scope !== entry.skill.scope)
      return false;
    if (value.path === "SKILL.md") {
      const bytes = Buffer.from(entry.loaded.body),
        shown = Buffer.from(value.text);
      return (
        value.resourceVersion === entry.loaded.resourceVersion &&
        value.totalBytes === bytes.length &&
        bytes.subarray(value.offset, value.offset + shown.length).equals(shown)
      );
    }
    const original = this.#issued.get(this.#rangeKey(value));
    return (
      original !== undefined &&
      original.totalBytes === value.totalBytes &&
      original.text.startsWith(value.text)
    );
  }

  #owned(value: SkillBodyContext | SkillToolContext): boolean {
    const serial = value.skillId.slice(0, 16);
    const expected = serial + this.#signature(serial, value.name, value.scope, value.sourceVersion);
    return timingSafeEqual(Buffer.from(expected), Buffer.from(value.skillId));
  }

  #signature(serial: string, name: string, scope: string, version: string): string {
    return createHmac("sha256", this.#secret)
      .update(JSON.stringify([serial, name, scope, version]))
      .digest("hex")
      .slice(0, 48);
  }

  #rangeKey(value: SkillBodyContext | SkillToolContext): string {
    return JSON.stringify([value.skillId, value.path, value.resourceVersion, value.offset]);
  }

  #forget(name: string): void {
    const entry = this.#active.get(name);
    if (entry === undefined) return;
    this.#active.delete(name);
    this.#admitted.delete(entry.id);
    this.#visible.delete(entry.id);
    this.#pending.delete(entry.id);
    for (const [key, value] of this.#issued)
      if (value.skillId === entry.id) this.#issued.delete(key);
  }

  #reset(): void {
    this.#snapshot = undefined;
    this.#discovery = undefined;
    this.#active.clear();
    this.#issued.clear();
    this.#admitted.clear();
    this.#visible.clear();
    this.#pending.clear();
    this.#used = [];
    this.#sceneStart = this.#serial + 1;
  }
}
