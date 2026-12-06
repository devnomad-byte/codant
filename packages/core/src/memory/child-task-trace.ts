import { createHash } from "node:crypto";
import { isAbsolute, sep } from "node:path";
import { z } from "zod";

import { TOOL_RESULT_LIMIT } from "../ant/context-budget.js";
import { isMemoryReadTool } from "../ant/memory-tools.js";
import { normalizeToolPathArguments } from "../ant/tool-path-encoding.js";
import { MAX_TOOL_OUTPUT_BYTES } from "../ant/tool-read.js";
import { memoryTaskIdentitySchema } from "../context/memory-task-source-schema.js";
import type { MemoryTaskCapture } from "../context/memory-task-source-schema.js";
import { SCOUT_EXECUTION_GUIDANCE } from "./project-memory-delegation.js";
import { isSharedMemoryScope } from "./session-memory-evidence.js";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const callIdentity = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
const delegation = z.strictObject({
  version: z.literal(1),
  scope: z.string().refine(isSharedMemoryScope),
  parentTaskId: z.uuid(),
  parentAgentId: memoryTaskIdentitySchema.shape.agentId,
  parentGeneration: memoryTaskIdentitySchema.shape.generation,
  parentArtifactId: z.uuid(),
  childTaskId: z.uuid(),
  intentId: z.uuid(),
  callId: callIdentity,
  argumentsSHA256: sha256,
});
const readProof = z.strictObject({
  version: z.literal(1),
  path: z
    .string()
    .min(1)
    .max(4096)
    .refine(
      (path) =>
        !isAbsolute(path) &&
        !/[\\\0]/u.test(path) &&
        path.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."),
    ),
  bytes: z.number().int().min(0).max(MAX_TOOL_OUTPUT_BYTES),
  sha256,
  artifactId: z.uuid(),
  baselineSHA256: sha256,
  argumentsSHA256: sha256,
  outputSHA256: sha256,
});
const fd = z.strictObject({
  dev: z.string().regex(/^\d{1,20}$/u),
  ino: z.string().regex(/^[1-9]\d{0,19}$/u),
  size: z.string().regex(/^\d{1,20}$/u),
  ctimeNs: z.string().regex(/^-?\d{1,20}$/u),
  mtimeNs: z.string().regex(/^-?\d{1,20}$/u),
  bytes: readProof.shape.bytes,
  digest: sha256,
});
const originalCall = z.strictObject({
  callId: callIdentity,
  name: z.string(),
  arguments: z.string().max(MAX_TOOL_OUTPUT_BYTES),
});
const readArguments = z.object({
  path: z.string(),
  offset: z.literal(1).optional(),
  limit: z.number().int().positive().optional(),
});

export type ChildMemoryDelegation = Readonly<z.infer<typeof delegation>>;
export type ChildMemoryRead = Readonly<z.infer<typeof readProof> & { callId: string }>;
/** A consistent child transcript still requires original journal and artifact checks before use. */
export type ChildMemoryTrace = Readonly<{
  delegation: ChildMemoryDelegation;
  reads: readonly ChildMemoryRead[];
  answerSHA256: string;
}>;

type ReadCall = Readonly<{ path: string; limit: number; argumentsSHA256: string }>;
type RecordObject = Record<string, unknown>;
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const disallowed = [
  "executionOrigin",
  "antMailOrigin",
  "nativeSearch",
  "zhipuSearchObservation",
  "contentParts",
  "files",
  "guidance",
  "mcpAudit",
  "desktop",
  "desktopImageAssembly",
  "planFact",
  "sharedMemoryFailure",
];

function parseReadCall(args: string): ReadCall | undefined {
  const normalized = normalizeToolPathArguments("read_file", args);
  if (!normalized.ok) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(normalized.args);
  } catch {
    return undefined;
  }
  const parsed = readArguments.safeParse(value);
  if (!parsed.success) return undefined;
  return {
    path: parsed.data.path.split(sep).join("/"),
    limit: parsed.data.limit ?? Number.MAX_SAFE_INTEGER,
    argumentsSHA256: digest(args),
  };
}

/** read_file prefixes each original line with its position and a tab. Recover the exact UTF-8. */
function completeToolText(output: string, limit: number): string | undefined {
  if (output.length > TOOL_RESULT_LIMIT) return undefined;
  const lines = output.split("\n");
  if (lines.length > limit) return undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const prefix = `${index + 1}\t`;
    const line = lines[index];
    if (line === undefined || !line.startsWith(prefix)) return undefined;
    lines[index] = line.slice(prefix.length);
  }
  return lines.join("\n");
}

/** Optional child proof narrows publication only. Ordinary task-memory extraction keeps its rules. */
export class ChildTaskTrace {
  #valid = true;
  #delegation: ChildMemoryDelegation | undefined;
  #answerSHA256: string | undefined;
  readonly #reads: ChildMemoryRead[] = [];
  readonly #pending = new Map<string, ReadCall>();
  readonly #recordIds = new Set<string>();

  constructor(private readonly capture: MemoryTaskCapture) {}

  reject(): void {
    this.#valid = false;
  }

  accept(
    row: RecordObject,
    envelope: RecordObject,
    message: RecordObject,
    observation: RecordObject | undefined,
    content: string,
    count: number,
  ): void {
    if (!this.#valid) return;
    const role = row.role;
    if (
      count >= 8192 ||
      this.#answerSHA256 !== undefined ||
      typeof row.recordId !== "string" ||
      row.recordId.length === 0 ||
      row.recordId.length > 256 ||
      this.#recordIds.has(row.recordId) ||
      envelope.source !== role ||
      typeof message.content !== "string" ||
      (Object.hasOwn(row, "compacted") && row.compacted !== false) ||
      (Object.hasOwn(row, "searchCalls") &&
        (!Array.isArray(row.searchCalls) || row.searchCalls.length !== 0)) ||
      disallowed.some((field) => Object.hasOwn(row, field) || Object.hasOwn(message, field)) ||
      Object.hasOwn(envelope, "guidance") ||
      (count !== 0 && Object.hasOwn(row, "childProjectMemorySource")) ||
      (role !== "assistant" && Object.hasOwn(row, "sharedMemoryScope")) ||
      (role !== "tool" &&
        observation !== undefined &&
        Object.hasOwn(observation, "projectMemoryRead"))
    ) {
      this.reject();
      return;
    }
    this.#recordIds.add(row.recordId);
    if (count === 0) {
      const source = delegation.safeParse(row.childProjectMemorySource);
      if (
        role === "user" &&
        content === this.capture.title &&
        !Object.hasOwn(row, "observation") &&
        source.success &&
        source.data.parentTaskId === this.capture.rootTaskId &&
        source.data.childTaskId === this.capture.taskId
      )
        this.#delegation = Object.freeze(source.data);
      else this.reject();
    } else if (count === 1) {
      if (
        role !== "system" ||
        content !== SCOUT_EXECUTION_GUIDANCE ||
        observation?.kind !== "scout-execution-guidance" ||
        Object.keys(observation).length !== 1
      )
        this.reject();
    } else if (role === "assistant") {
      this.#assistant(row, observation, content);
    } else if (role === "tool") {
      this.#tool(row, observation, content);
    } else this.reject();
  }

  #assistant(row: RecordObject, observation: RecordObject | undefined, content: string): void {
    const calls = row.toolCalls;
    if (
      this.#pending.size !== 0 ||
      observation?.kind !== "model-result" ||
      Object.hasOwn(observation, "hostedDispatchUnconfirmed") ||
      (calls !== undefined && !Array.isArray(calls))
    ) {
      this.reject();
      return;
    }
    if (
      observation.finishReason === "stop" &&
      !calls?.length &&
      content.trim().length > 0 &&
      row.sharedMemoryScope === this.#delegation?.scope
    ) {
      this.#answerSHA256 = digest(content);
      return;
    }
    if (
      observation.finishReason !== "tool_use" ||
      !calls?.length ||
      Object.hasOwn(row, "sharedMemoryScope")
    ) {
      this.reject();
      return;
    }
    for (const call of calls) {
      const parsed = originalCall.safeParse(call);
      if (
        !parsed.success ||
        (!isMemoryReadTool(parsed.data.name) && parsed.data.name !== "read_file")
      ) {
        this.reject();
        return;
      }
      if (parsed.data.name !== "read_file") continue;
      const source = parseReadCall(parsed.data.arguments);
      if (source === undefined || this.#reads.length + this.#pending.size >= 256) {
        this.reject();
        return;
      }
      this.#pending.set(parsed.data.callId, source);
    }
  }

  #tool(row: RecordObject, observation: RecordObject | undefined, content: string): void {
    if (
      observation?.kind !== "tool-result" ||
      (observation.isError !== undefined && observation.isError !== false) ||
      Object.hasOwn(observation, "readFailure") ||
      Object.hasOwn(observation, "mcp") ||
      Object.hasOwn(observation, "doubt")
    ) {
      this.reject();
      return;
    }
    if (typeof row.name === "string" && isMemoryReadTool(row.name)) {
      if (Object.hasOwn(observation, "projectMemoryRead")) this.reject();
      return;
    }
    const callId = row.toolCallId;
    if (row.name !== "read_file" || typeof callId !== "string") {
      this.reject();
      return;
    }
    const call = this.#pending.get(callId);
    const proof = readProof.safeParse(observation.projectMemoryRead);
    const version = fd.safeParse(observation.version);
    const bytes = call === undefined ? undefined : completeToolText(content, call.limit);
    if (
      call === undefined ||
      !proof.success ||
      !version.success ||
      bytes === undefined ||
      proof.data.path !== call.path ||
      proof.data.argumentsSHA256 !== call.argumentsSHA256 ||
      proof.data.outputSHA256 !== digest(content) ||
      proof.data.bytes !== version.data.bytes ||
      proof.data.bytes !== Buffer.byteLength(bytes) ||
      String(proof.data.bytes) !== version.data.size ||
      proof.data.sha256 !== version.data.digest ||
      proof.data.sha256 !== digest(bytes)
    ) {
      this.reject();
      return;
    }
    this.#pending.delete(callId);
    this.#reads.push(Object.freeze({ ...proof.data, callId }));
  }

  result(): ChildMemoryTrace | undefined {
    if (
      !this.#valid ||
      this.#delegation === undefined ||
      this.#answerSHA256 === undefined ||
      this.#pending.size !== 0
    )
      return undefined;
    return Object.freeze({
      delegation: this.#delegation,
      reads: Object.freeze([...this.#reads]),
      answerSHA256: this.#answerSHA256,
    });
  }
}
