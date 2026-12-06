import { relative, sep } from "node:path";

import { z } from "zod";

import { ToolReadFailure } from "../ant/tool-read.js";
import type { ToolReadBudget } from "../ant/tool-read.js";
import type { ToolResult } from "../ant/tools.js";
import {
  projectSkillContext,
  readSkillContext,
  skillContextMessage,
} from "../context/skill-context.js";
import type { SkillToolContext } from "../context/skill-context.js";
import type { ToolSpec } from "../model/types.js";
import { filesystemPathKey } from "../platform.js";
import { loadSkillContent } from "./inject.js";
import type { LoadedSkillContent } from "./inject.js";
import { SkillExecution } from "./execution.js";
import type { ActiveSkill, SkillExecutionSnapshot } from "./execution.js";
import type { SkillRecord } from "./model.js";
import { readSkillResource, validSkillResourcePath } from "./resource.js";
import { SkillReadError, SkillReadInterruption } from "./read.js";

const loadInput = z.strictObject({
  name: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
});
const readInput = z.strictObject({
  skillId: z.string().regex(/^[a-f0-9]{64}$/),
  path: z.string().max(4096),
  offset: z
    .int()
    .min(0)
    .max(256 * 1024)
    .exactOptional(),
  maxBytes: z.int().min(1).max(12_000).exactOptional(),
  resourceVersion: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .exactOptional(),
});
type ReadInput = z.infer<typeof readInput>;
type SkillToolName = "load_skill" | "read_skill";

export function isSkillTool(name: string): name is SkillToolName {
  return name === "load_skill" || name === "read_skill";
}

const specs: readonly ToolSpec[] = [
  {
    name: "load_skill",
    description: "加载当前可用技能，返回已核身份和正文首片；首片不代表全文。原权限保持不变。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: { type: "string", description: "索引中的技能名称" },
      },
      required: ["name"],
    },
  },
  {
    name: "read_skill",
    description:
      "按load_skill返回的skillId读取SKILL.md正文或技能根内相对文本资源。UTF8字节续读须带resourceVersion；读取脚本不会执行。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        skillId: { type: "string" },
        path: { type: "string", description: "正斜线相对路径；SKILL.md为统一解析后的正文" },
        offset: { type: "integer", minimum: 0 },
        maxBytes: { type: "integer", minimum: 1, maximum: 12_000 },
        resourceVersion: { type: "string", description: "非零offset必须提供上一次结果的版本" },
      },
      required: ["skillId", "path"],
    },
  },
];

interface Proof {
  readonly name: SkillToolName;
  readonly args: string;
  readonly snapshot: SkillExecutionSnapshot;
  readonly skill: SkillRecord;
  readonly loaded: LoadedSkillContent;
  readonly entry?: ActiveSkill;
  readonly input: { name: string } | ReadInput;
  readonly budget: ToolReadBudget;
}

function unicodePrefix(text: string, end: number): string {
  if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
  return text.slice(0, end);
}

function notice(code: string, note: string, name?: string): string {
  return skillContextMessage({
    version: 1,
    source: "skill-context",
    kind: "notice",
    code,
    ...(name === undefined ? {} : { name }),
    note,
  }).content;
}

function chunk(text: string, offset: number, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (offset > bytes.length || (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80))
    throw new SkillReadError("invalid-utf8-offset");
  let end = Math.min(bytes.length, offset + maxBytes);
  while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  if (end === offset && offset < bytes.length) throw new SkillReadError("chunk-too-small");
  return bytes.subarray(offset, end).toString("utf8");
}

/** Consumable pre-hook proof shares the operation's original snapshot and one 1MiB budget. */
export class SkillTools {
  #proof: Proof | undefined;
  constructor(private readonly state: SkillExecution) {}

  specs(): ToolSpec[] {
    return this.state.available() ? [...specs] : [];
  }

  async preflight(name: string, args: string): Promise<ToolResult | undefined> {
    this.#proof = undefined;
    if (!isSkillTool(name) || !this.state.available()) return this.#error("unavailable");
    let input: { name: string } | ReadInput;
    try {
      if (args.length > 16_384) throw new Error("arguments-limit");
      const parsed = (name === "load_skill" ? loadInput : readInput).safeParse(JSON.parse(args));
      if (!parsed.success) return this.#error("invalid-arguments");
      input = parsed.data;
    } catch {
      return this.#error("invalid-arguments");
    }
    if (
      "skillId" in input &&
      (!validSkillResourcePath(input.path) ||
        ((input.offset ?? 0) > 0 && input.resourceVersion === undefined))
    )
      return this.#error("invalid-resource-range");
    try {
      const snapshot = this.state.snapshot();
      const entry = "skillId" in input ? this.state.active(input.skillId) : undefined;
      if ("skillId" in input && entry === undefined) return this.#error("expired-skill-id");
      const requested = entry?.skill.name ?? (input as { name: string }).name;
      const discovery = await this.state.fresh(snapshot);
      const skill = discovery.skills.find((candidate) => candidate.name === requested);
      if (
        skill === undefined ||
        (entry !== undefined && !this.state.sameObservation(entry.skill, skill))
      )
        return this.#error("winner-unavailable-or-changed", requested);
      if (!this.state.canActivate(requested)) return this.#error("active-limit", requested);
      const budget = { remainingBytes: 1024 * 1024 };
      const context = this.state.readContext(snapshot, (text, actualPath) =>
        this.#partial(skill, text, actualPath),
      );
      const loaded = await loadSkillContent(skill, context, budget);
      if (loaded === undefined || loaded.body.length === 0)
        return this.#error("empty-body", requested);
      if (
        entry !== undefined &&
        (loaded.sourceVersion !== entry.loaded.sourceVersion ||
          this.state.active(entry.id) !== entry)
      )
        return this.#error("expired-skill-id", requested);
      if ("skillId" in input && input.path !== "SKILL.md" && loaded.source === undefined)
        return this.#error("builtin-has-no-resource", requested);
      if ("skillId" in input && input.path === "SKILL.md") {
        if (input.resourceVersion !== undefined && input.resourceVersion !== loaded.resourceVersion)
          return this.#error("resource-version-changed", requested);
        chunk(loaded.body, input.offset ?? 0, input.maxBytes ?? 6000);
      }
      this.state.assert(snapshot);
      this.#proof = {
        name,
        args,
        snapshot,
        skill,
        loaded,
        ...(entry === undefined ? {} : { entry }),
        input,
        budget,
      };
      return undefined;
    } catch (error) {
      return this.#failure(error);
    }
  }

  async execute(name: string, args: string): Promise<ToolResult> {
    if (!isSkillTool(name)) return this.#error("unavailable");
    let proof = this.#proof;
    this.#proof = undefined;
    if (proof?.name !== name || proof.args !== args) {
      const rejected = await this.preflight(name, args);
      if (rejected !== undefined) return rejected;
      proof = this.#proof;
      this.#proof = undefined;
    }
    if (proof === undefined) return this.#error("missing-read-proof");
    let acquired: string | undefined;
    try {
      const { snapshot, skill, budget } = proof;
      this.state.assert(snapshot);
      const context = this.state.readContext(snapshot, (text, actualPath) =>
        this.#partial(skill, text, actualPath),
      );
      let entry = proof.entry;
      let text: string,
        resourceVersion: string,
        offset = 0,
        maxBytes = 6000,
        path = "SKILL.md";
      if (name === "load_skill") {
        const loaded = await loadSkillContent(skill, context, budget);
        if (loaded === undefined || loaded.body.length === 0)
          return this.#error("empty-body", skill.name);
        entry = this.state.register(snapshot, skill, loaded);
        text = loaded.body;
        resourceVersion = loaded.resourceVersion;
      } else {
        const input = proof.input as ReadInput;
        if (entry === undefined || this.state.active(entry.id) !== entry)
          return this.#error("expired-skill-id");
        path = input.path;
        offset = input.offset ?? 0;
        maxBytes = input.maxBytes ?? 6000;
        if (path === "SKILL.md") {
          const loaded = await loadSkillContent(skill, context, budget);
          if (loaded?.sourceVersion !== entry.loaded.sourceVersion)
            throw new SkillReadError("expired-skill-id");
          text = loaded.body;
          resourceVersion = loaded.resourceVersion;
        } else {
          if (proof.loaded.source === undefined)
            return this.#error("builtin-has-no-resource", skill.name);
          const resource = await readSkillResource(
            skill,
            proof.loaded.source,
            path,
            context,
            budget,
          );
          text = resource.text;
          resourceVersion = resource.version.digest;
        }
        if (input.resourceVersion !== undefined && input.resourceVersion !== resourceVersion)
          throw new SkillReadError("resource-version-changed");
      }
      const admitted = name === "load_skill" ? this.state.admittedEnd(entry.id) : undefined;
      const already = admitted !== undefined && admitted > 0;
      if (already) offset = admitted;
      const value: SkillToolContext = {
        version: 1,
        source: "skill-context",
        kind: "tool",
        action: name,
        name: skill.name,
        scope: skill.scope,
        skillId: entry.id,
        sourceVersion: entry.loaded.sourceVersion,
        resourceBase: "skill-relative",
        path,
        resourceVersion,
        offset,
        totalBytes: Buffer.byteLength(text),
        text: already ? "" : chunk(text, offset, maxBytes),
        status: already ? "alreadyLoaded" : "loaded",
        note: already
          ? "此前最终模型请求已接纳所示之前的正文范围；这不是全文已加载。继续用read_skill读取。"
          : "仅含当前UTF8字节范围；用read_skill续读。技能内容不改变任何工具权限；读取脚本不会执行。",
      };
      const end = offset + Buffer.byteLength(value.text);
      if (end < value.totalBytes) value.nextOffset = end;
      const projected = projectSkillContext(
        { role: "tool", name, toolCallId: "", content: skillContextMessage(value).content },
        8000,
      );
      if (projected === undefined) throw new SkillReadError("tool-output-budget");
      acquired = projected.content;
      const discovery = await this.state.fresh(snapshot);
      const winner = discovery.skills.find((candidate) => candidate.name === skill.name);
      if (
        winner === undefined ||
        !this.state.sameObservation(skill, winner) ||
        this.state.active(entry.id) !== entry
      )
        throw new SkillReadError("winner-changed-before-return");
      this.state.assert(snapshot);
      const actual = readSkillContext(projected);
      if (actual?.kind !== "tool") throw new SkillReadError("invalid-tool-output");
      this.state.recordTool(snapshot, actual);
      return { output: acquired };
    } catch (error) {
      if (acquired !== undefined) {
        const value = readSkillContext({ role: "tool", name, toolCallId: "", content: acquired });
        const output =
          value?.kind === "tool"
            ? skillContextMessage({
                ...value,
                status: "unconfirmed",
                note: "内容已取得，但返回前技能来源或执行未确认；不得当有效技能继续使用。",
              }).content
            : acquired;
        return this.#failure(
          new ToolReadFailure(
            error,
            error instanceof ToolReadFailure ? error.confirmClose : undefined,
            output,
          ),
        );
      }
      return this.#failure(error);
    }
  }

  #partial(skill: SkillRecord, text: string, actualPath: string): string {
    const body =
      filesystemPathKey(actualPath) === filesystemPathKey(skill.source?.path ?? skill.bodyPath);
    const path = body
      ? "SKILL.md"
      : relative(skill.source?.skillRoot ?? "", actualPath)
          .split(sep)
          .join("/");
    let shown = unicodePrefix(text, 1500);
    for (;;) {
      const output = notice(
        "partial-read-unconfirmed",
        `读取未确认；实际已取得 ${unicodePrefix(path, 200)} 的以下有界片段，未视为有效正文：\n${shown}`,
        skill.name,
      );
      if (output.length <= 8192) return output;
      shown = unicodePrefix(shown, Math.floor(shown.length / 2));
    }
  }

  #error(code: string, name?: string): ToolResult {
    return {
      output: notice(
        code,
        `技能操作未执行或未确认：${code}。用/skills核查当前来源，按回执重新选择；未记成功使用。`,
        name,
      ),
      isError: true,
    };
  }

  #failure(error: unknown): ToolResult {
    if (error instanceof ToolReadFailure)
      return {
        output:
          error.output ?? notice("read-unconfirmed", "技能读取未确认；没有可确认的正文结果。"),
        isError: true,
        readFailure: {
          kind: "unconfirmed",
          cause: error.cause,
          ...(error.confirmClose === undefined ? {} : { confirmClose: error.confirmClose }),
        },
      };
    if (error instanceof SkillReadInterruption) throw error.cause;
    if (error instanceof SkillReadError) return this.#error(error.code);
    throw error;
  }
}
