import { HistorySource } from "../ant/history-source.js";
import { ModelViewFiles } from "../ant/model-view.js";
import { createHash } from "node:crypto";
import { basename, isAbsolute, resolve } from "node:path";
import { SessionMemoryEvidence } from "./session-memory-evidence.js";
import { MemoryEvidencePairing } from "./evidence-pairing.js";
import { nativeSearchSchema } from "../context/native-search-schema.js";
import { zhipuSearchObservationSchema } from "../model/zhipu-search-observation.js";

export interface MemoryToolCall {
  readonly name: string;
  pair?: object;
}

export interface MemorySessionRecord {
  readonly role: string;
  readonly content?: string;
  readonly name?: string;
  readonly toolCalls?: MemoryToolCall[];
  readonly toolCallsTruncated?: boolean;
  readonly contentTruncated?: boolean;
  resultPair?: object;
  readonly searchCalls?: readonly Record<string, unknown>[];
  /** Internal eligibility fact only; provider payload is not forwarded for extraction. */
  readonly externalSource?: true;
  /** An optional legacy marker; compact-summary qualification validates it before trusting it. */
  readonly compacted?: unknown;
}

export interface MemorySessionSource {
  readonly records: readonly MemorySessionRecord[];
  readonly roots: readonly string[];
  readonly unowned: boolean;
  readonly sharedMemoryScope?: string;
  readonly watermark: string;
}

/** The source generation changed before further memory effects could be accepted. */
export class MemorySourceChangedError extends Error {
  constructor() {
    super("记忆来源内容代次已变化，未继续新的记忆操作");
    this.name = "MemorySourceChangedError";
  }
}

/** Parse the actual source once; host records never become extraction text. */
export async function readMemorySession(
  path: string,
  signal?: AbortSignal,
  files = new ModelViewFiles(),
): Promise<MemorySessionSource> {
  signal?.throwIfAborted();
  const source = await HistorySource.open(path, files, signal);
  try {
    const roots = new Set<string>();
    const records: MemorySessionRecord[] = [];
    const pairing = new MemoryEvidencePairing();
    const memoryEvidence = new SessionMemoryEvidence(basename(path, ".jsonl"));
    let unowned = false;
    const hash = createHash("sha256");
    let chars = 0;
    let first: MemorySessionRecord | undefined,
      firstUser: MemorySessionRecord | undefined,
      external: MemorySessionRecord | undefined,
      nativeExternal: MemorySessionRecord | undefined,
      invalid: MemorySessionRecord | undefined;
    for await (const piece of source.lines(signal)) {
      const line = piece.raw;
      hash.update(line);
      if (line.trim().length === 0) continue;
      const value: unknown = JSON.parse(line);
      if (typeof value !== "object" || value === null)
        throw new Error("会话记录格式无效，未登记已处理");
      const record = value as Record<string, unknown>;
      if (record.role === "system" && record.name === "codant_session_context") {
        pairing.boundary();
        if (
          record.version !== 1 ||
          typeof record.workspaceRoot !== "string" ||
          !isAbsolute(record.workspaceRoot) ||
          record.workspaceRoot.includes("\0")
        )
          throw new Error("会话宿主目录记录无效或版本不支持，未登记已处理");
        roots.add(resolve(record.workspaceRoot));
        continue;
      }
      if (
        typeof record.role !== "string" ||
        !["system", "user", "assistant", "tool"].includes(record.role) ||
        (record.content !== undefined && typeof record.content !== "string") ||
        (record.toolCalls !== undefined &&
          (!Array.isArray(record.toolCalls) ||
            record.toolCalls.some(
              (call: unknown) =>
                typeof call !== "object" ||
                call === null ||
                !("name" in call) ||
                typeof call.name !== "string",
            ))) ||
        (record.searchCalls !== undefined &&
          (!Array.isArray(record.searchCalls) ||
            record.searchCalls.some(
              (call: unknown) => typeof call !== "object" || call === null || Array.isArray(call),
            )))
      )
        throw new Error("会话记录格式无效，未登记已处理");
      memoryEvidence.accept(record);
      const hasNativeSource = record.role === "assistant" && Object.hasOwn(record, "nativeSearch");
      if (hasNativeSource) {
        let valid: boolean;
        try {
          valid = nativeSearchSchema.safeParse(record.nativeSearch).success;
        } catch {
          // Untrusted nested payloads may exceed the parser stack; never expose their contents.
          throw new Error("会话原生来源记录无效，未登记已处理");
        }
        if (!valid) throw new Error("会话原生来源记录无效，未登记已处理");
      }
      const hasZhipuSource =
        (record.role === "assistant" || record.role === "system") &&
        Object.hasOwn(record, "zhipuSearchObservation");
      if (hasZhipuSource) {
        let valid: boolean;
        try {
          valid = zhipuSearchObservationSchema.safeParse(record.zhipuSearchObservation).success;
        } catch {
          throw new Error("会话搜索来源记录无效，未登记已处理");
        }
        if (!valid) throw new Error("会话搜索来源记录无效，未登记已处理");
      }
      if (record.role === "system") {
        if (hasZhipuSource) nativeExternal ??= { role: "system", externalSource: true };
        pairing.boundary();
        continue;
      }
      if (roots.size === 0) unowned = true;
      const original = record as unknown as MemorySessionRecord & {
        toolCallId?: unknown;
        toolCalls?: { name: string; callId?: unknown }[];
      };
      const isExternal = (name: string | undefined): boolean =>
        name === "web_fetch" || name === "web_search" || name?.startsWith("mcp__") === true;
      const calls =
        original.toolCalls === undefined
          ? undefined
          : [
              ...new Set([
                ...original.toolCalls.filter((call) => isExternal(call.name)).slice(0, 1),
                ...original.toolCalls.filter((call) => !call.name.trim()).slice(0, 1),
                ...original.toolCalls.slice(0, 30),
              ]),
            ].slice(0, 32);
      const selectedCalls = calls?.map((call) => ({
        original: call,
        preview: { name: call.name.slice(0, 256) },
      }));
      const projectedCalls = selectedCalls?.map(({ preview }) => preview);
      const projected: MemorySessionRecord = {
        role: original.role,
        ...(original.content === undefined ? {} : { content: original.content.slice(0, 2000) }),
        ...(original.content !== undefined && original.content.length > 2000
          ? { contentTruncated: true }
          : {}),
        ...(original.name === undefined ? {} : { name: original.name.slice(0, 256) }),
        ...(projectedCalls === undefined
          ? {}
          : {
              toolCalls: projectedCalls,
              ...(original.toolCalls !== undefined &&
              original.toolCalls.length > projectedCalls.length
                ? { toolCallsTruncated: true }
                : {}),
            }),
        ...(original.searchCalls?.length ? { searchCalls: original.searchCalls.slice(0, 1) } : {}),
        ...(hasNativeSource || hasZhipuSource ? { externalSource: true as const } : {}),
        ...(original.compacted === undefined
          ? {}
          : {
              compacted: typeof original.compacted === "boolean" ? original.compacted : "invalid",
            }),
      };
      if (original.role === "assistant") {
        pairing.assistant(original.toolCalls ?? [], selectedCalls ?? []);
      } else if (original.role === "tool") {
        pairing.tool(original.toolCallId, original.name, projected);
      } else {
        pairing.boundary();
      }
      first ??= projected;
      if (original.role === "user") firstUser ??= projected;
      if (hasNativeSource || hasZhipuSource) nativeExternal ??= projected;
      if (
        isExternal(original.name) ||
        original.toolCalls?.some((call) => isExternal(call.name)) ||
        (original.searchCalls?.length ?? 0) > 0
      )
        external ??= projected;
      if (
        (original.compacted !== undefined && typeof original.compacted !== "boolean") ||
        (original.role === "tool" && !original.name?.trim()) ||
        original.toolCalls?.some((call) => !call.name.trim())
      )
        invalid ??= projected;
      records.push(projected);
      chars += projected.content?.length ?? 0;
      while ((chars > 10000 || records.length > 128) && records.length > 1)
        chars -= records.shift()?.content?.length ?? 0;
    }
    pairing.boundary();
    for (const evidence of [invalid, nativeExternal, external, firstUser])
      if (evidence !== undefined && evidence !== first && !records.includes(evidence))
        records.unshift(evidence);
    if (first !== undefined && records[0] !== first) {
      const firstIndex = records.indexOf(first);
      if (firstIndex !== -1) records.splice(firstIndex, 1);
      records.unshift(first);
    }
    const sharedMemoryScope = !unowned && roots.size === 1 ? memoryEvidence.scope : undefined;
    return {
      records,
      roots: [...roots],
      unowned,
      ...(sharedMemoryScope === undefined ? {} : { sharedMemoryScope }),
      watermark: `sha256-v1:${hash.digest("hex")}`,
    };
  } finally {
    await source.close();
  }
}

/** Each caller must validate its owner even when sharing another caller's work. */
export function memorySessionWorkspace(source: MemorySessionSource, owner?: string): string {
  if (owner !== undefined && (!isAbsolute(owner) || owner.includes("\0")))
    throw new Error("记忆抽取需要实际会话owner提供绝对项目目录");
  if (source.roots.length > 1)
    throw new Error("会话包含不同项目的宿主记录，未跨项目抽取或登记已处理");
  const recorded = source.roots[0];
  if (owner !== undefined) {
    const root = resolve(owner);
    if (recorded !== undefined && recorded !== root)
      throw new Error("会话宿主目录与当前owner不一致，未登记已处理");
    return root;
  }
  if (recorded === undefined || source.unowned)
    throw new Error("会话缺少完整可信宿主目录，保留原文且未登记已处理");
  return recorded;
}

/** An arc must prove its original ownership and metadata before any memory effects. */
export function memoryArcWorkspace(source: MemorySessionSource, owner?: string): string {
  memorySessionWorkspace(source);
  const workspaceRoot = memorySessionWorkspace(source, owner);
  const named = (name: unknown): boolean => typeof name === "string" && name.trim().length > 0;
  if (
    source.records[0]?.compacted === true ||
    source.records.some(
      (record) =>
        (record.compacted !== undefined && typeof record.compacted !== "boolean") ||
        (record.role === "tool" && !named(record.name)) ||
        (record.role === "assistant" && record.toolCalls?.some((call) => !named(call.name))),
    )
  )
    throw new Error("压缩来源包含未知模型视图或工具元数据，未抽取记忆");
  return workspaceRoot;
}
