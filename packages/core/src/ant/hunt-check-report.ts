import { createHmac, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { FrozenHuntCheck, FrozenHuntCheckPlan } from "./hunt-check-plan.js";
import type { HuntCheckInput } from "./hunt-check-files.js";
import type { HuntCheckDependencyView } from "./hunt-check-dependencies.js";
import type { HuntMergeCandidate } from "./hunt-merge-candidate.js";
import type { HuntCheckFacts } from "./hunt-check-types.js";

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const input = z.object({
  path: z.string().min(1),
  version: z.string(),
  bytes: count,
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  firstCloseConfirmed: z.literal(true),
});
const factsSchema = z.object({
  checker: z.enum(["typescript", "eslint", "vitest", "artifact"]),
  passed: z.boolean(),
  actualFiles: z.array(z.string()).max(100000),
  actualInputs: z.array(input).max(100000),
  results: z.array(z.unknown()).max(100000),
  counts: z.object({ total: count, passed: count, failed: count, skipped: count, pending: count }),
  reason: z.string().optional(),
});

/** Complete original stdout bytes only. A frame proves this channel, not hostile same-process semantics. */
export function readHuntCheckReport(
  raw: Buffer,
  key: Buffer,
  expected: {
    nonce: string;
    plan: FrozenHuntCheckPlan;
    candidate: HuntMergeCandidate;
    check: FrozenHuntCheck;
    inputs: readonly HuntCheckInput[];
    invocation: HuntCheckInput;
    dependencies: HuntCheckDependencyView | null;
  },
): HuntCheckFacts {
  const marker = Buffer.from("\nCODANT-CHECK-V1 "),
    tail = Buffer.from("\nCODANT-CHECK-END\n");
  const start = raw.indexOf(marker);
  if (start < 0 || raw.indexOf(marker, start + marker.length) !== -1)
    throw new Error("缺本次唯一完整原checker frame");
  const end = raw.indexOf(10, start + marker.length);
  if (end < 0 || end - start > 256) throw new Error("原checker frame header未完整");
  const header = raw.subarray(start + marker.length, end).toString("ascii");
  const match = /^(0|[1-9][0-9]{0,7}) ([a-f0-9]{64})$/u.exec(header);
  if (match === null || match[1] === undefined || match[2] === undefined)
    throw new Error("原checker frame header非法");
  const size = Number(match[1]),
    from = end + 1,
    to = from + size;
  if (
    size > 32 * 1024 * 1024 - 256 ||
    to + tail.length > raw.length ||
    !raw.subarray(to, to + tail.length).equals(tail)
  )
    throw new Error("原checker完整payload或尾部缺失");
  const payload = raw.subarray(from, to),
    signature = createHmac("sha256", key).update(payload).digest();
  if (!timingSafeEqual(signature, Buffer.from(match[2], "hex")))
    throw new Error("原checker通道签名不匹配");
  const report: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  if (
    report === null ||
    typeof report !== "object" ||
    !("version" in report) ||
    report.version !== 1 ||
    !("source" in report) ||
    report.source !== "codant-fixed-checker" ||
    !("complete" in report) ||
    report.complete !== true ||
    !("nonce" in report) ||
    report.nonce !== expected.nonce ||
    !("planSHA256" in report) ||
    report.planSHA256 !== expected.plan.sha256 ||
    !("checkId" in report) ||
    report.checkId !== expected.check.definition.id ||
    !("candidateSHA256" in report) ||
    report.candidateSHA256 !== expected.candidate.sha256 ||
    !("artifactId" in report) ||
    report.artifactId !== expected.plan.artifactId ||
    !("identity" in report) ||
    JSON.stringify(report.identity) !== JSON.stringify(expected.plan.identity) ||
    !("runtime" in report) ||
    JSON.stringify(report.runtime) !== JSON.stringify(expected.check.runtime) ||
    !("candidateRoot" in report) ||
    report.candidateRoot !== expected.candidate.candidateRoot ||
    !("dependencySHA256" in report) ||
    report.dependencySHA256 !== (expected.dependencies?.descriptor.sha256 ?? null) ||
    !("invocation" in report) ||
    report.invocation === null ||
    typeof report.invocation !== "object" ||
    !("path" in report.invocation) ||
    report.invocation.path !== expected.invocation.path ||
    !("sha256" in report.invocation) ||
    report.invocation.sha256 !== expected.invocation.sha256 ||
    !("version" in report.invocation) ||
    report.invocation.version !== expected.invocation.version ||
    !("bytes" in report.invocation) ||
    report.invocation.bytes !== expected.invocation.bytes ||
    !("firstCloseConfirmed" in report.invocation) ||
    report.invocation.firstCloseConfirmed !== true ||
    !("inputs" in report) ||
    JSON.stringify(report.inputs) !== JSON.stringify(expected.inputs)
  )
    throw new Error("原checker完整plan/candidate/input/runtime身份不符");
  if (!("facts" in report))
    throw new Error("真实checker没有完整API结果", {
      cause: "cause" in report ? report.cause : undefined,
    });
  const facts = factsSchema.parse(report.facts);
  if (facts.checker !== expected.check.definition.checker)
    throw new Error("真实checker类型与计划不符");
  if (
    !facts.passed ||
    facts.counts.total === 0 ||
    facts.counts.failed !== 0 ||
    facts.counts.pending !== 0 ||
    facts.counts.passed === 0
  )
    throw new Error(facts.reason ?? "实际checker失败/零执行/未完成");
  if (
    expected.check.definition.checker === "eslint" ||
    expected.check.definition.checker === "vitest"
  ) {
    const necessary = expected.check.definition.files.map((path) =>
      resolve(expected.candidate.candidateRoot, path),
    );
    if (
      new Set(facts.actualFiles).size !== necessary.length ||
      facts.actualFiles.length !== necessary.length ||
      necessary.some((path) => !facts.actualFiles.includes(path))
    )
      throw new Error("checker必要实际文件范围不完整");
    if (
      expected.check.definition.checker === "vitest" &&
      facts.counts.passed < expected.check.definition.minimum_tests
    )
      throw new Error("实际TestCase计数未达冻结条件");
  }
  if (expected.check.definition.checker === "artifact") {
    const conditions = expected.check.definition.conditions;
    const necessary = new Set(
      conditions.map((condition) => resolve(expected.candidate.candidateRoot, condition.path)),
    );
    if (
      facts.counts.total !== conditions.length ||
      facts.counts.passed !== facts.counts.total ||
      facts.results.length !== conditions.length ||
      facts.actualFiles.length !== necessary.size ||
      new Set(facts.actualFiles).size !== necessary.size ||
      facts.actualFiles.some((path) => !necessary.has(path))
    )
      throw new Error("Artifact实际条件范围缺失");
    conditions.forEach((condition, index) => {
      const result = facts.results[index];
      if (
        result === null ||
        typeof result !== "object" ||
        !("condition" in result) ||
        !isDeepStrictEqual(result.condition, condition) ||
        !("path" in result) ||
        result.path !== resolve(expected.candidate.candidateRoot, condition.path) ||
        !("passed" in result) ||
        result.passed !== true ||
        !("actualType" in result) ||
        typeof result.actualType !== "string" ||
        !["absent", "file", "directory", "symlink", "other"].includes(result.actualType)
      )
        throw new Error("Artifact实际结果不是对应原条件及逻辑路径");
      const matchesKind =
        condition.kind === "absent"
          ? result.actualType === "absent"
          : condition.kind === "exists"
            ? result.actualType !== "absent" &&
              (condition.type === undefined || result.actualType === condition.type)
            : result.actualType === "file";
      if (!matchesKind) throw new Error("Artifact实际类型不满足对应原条件");
    });
  }
  const { reason, ...defined } = facts;
  return { ...defined, ...(reason === undefined ? {} : { reason }) };
}
