import { createHash, createHmac } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import { readHuntAdapterFile, recordHuntAdapterInput } from "./hunt-check-adapter-files.js";
import type { HuntAdapterInput } from "./hunt-check-adapter-files.js";
import type { FrozenHuntCheckPlan } from "./hunt-check-plan.js";
import type { HuntCheckInput } from "./hunt-check-files.js";
import { checkHuntTypescript } from "./hunt-check-typescript.js";
import { checkHuntEslint } from "./hunt-check-eslint.js";
import { checkHuntVitest } from "./hunt-check-vitest.js";
import { checkHuntArtifact } from "./hunt-check-artifact.js";
import type { HuntCheckFacts } from "./hunt-check-types.js";
import type { HuntDependencyDescriptor } from "./hunt-check-dependencies.js";
import {
  HuntDependencyResolver,
  installHuntDependencyHooks,
} from "./hunt-check-dependency-hook.js";

export type HuntCheckInvocation = Readonly<{
  version: 1;
  plan: FrozenHuntCheckPlan;
  candidate: Readonly<{ sha256: string; root: string }>;
  checkId: string;
  inputs: readonly HuntCheckInput[];
  dependencies: HuntDependencyDescriptor | null;
}>;

// Capture the fixed host encoder and original output pipes before selected project JS is imported.
const encode = JSON.stringify.bind(JSON),
  frameWrite = process.stdout.write.bind(process.stdout),
  errorWrite = process.stderr.write.bind(process.stderr);
const mac = createHmac,
  hash = createHash;
const sha256 = /^[a-f0-9]{64}$/u;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function failureDetail(error: unknown, seen = new Map<Error, number>()): unknown {
  if (!(error instanceof Error)) return { thrownType: typeof error, value: String(error) };
  const original = seen.get(error);
  if (original !== undefined) return { errorRef: original };
  const errorId = seen.size;
  seen.set(error, errorId);
  const detail = {
    errorId,
    name: error.name,
    message: error.message,
    stack: error.stack ?? null,
    ...(typeof Reflect.get(error, "code") === "string"
      ? { code: Reflect.get(error, "code") as string }
      : {}),
    ...(error.cause === undefined ? {} : { cause: failureDetail(error.cause, seen) }),
    ...(error instanceof AggregateError
      ? { errors: Array.from(error.errors as unknown[], (cause) => failureDetail(cause, seen)) }
      : {}),
  };
  return detail;
}

async function main(): Promise<void> {
  const chunks: Buffer[] = [];
  let count = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new Error("检查bootstrap原stdin不是字节流");
    count += chunk.length;
    if (count > 65536) throw new Error("检查bootstrap输入超过原固定预算");
    chunks.push(Buffer.from(chunk));
  }
  const request: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  if (
    !record(request) ||
    Object.keys(request).length !== 5 ||
    typeof request["key"] !== "string" ||
    !sha256.test(request["key"]) ||
    typeof request["nonce"] !== "string" ||
    !sha256.test(request["nonce"]) ||
    typeof request["path"] !== "string" ||
    !isAbsolute(request["path"]) ||
    typeof request["sha256"] !== "string" ||
    !sha256.test(request["sha256"]) ||
    typeof request["checkId"] !== "string"
  )
    throw new Error("检查bootstrap本次原身份输入非法");
  const invocationFile = readHuntAdapterFile(request["path"], [dirname(request["path"])]);
  if (invocationFile.input.sha256 !== request["sha256"])
    throw new Error("检查bootstrap完整原调用文件版本不匹配");
  const value: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(invocationFile.bytes),
  );
  if (
    !record(value) ||
    Object.keys(value).length !== 6 ||
    value["version"] !== 1 ||
    value["checkId"] !== request["checkId"] ||
    !record(value["plan"]) ||
    !record(value["candidate"]) ||
    !Array.isArray(value["inputs"]) ||
    !(value["dependencies"] === null || record(value["dependencies"]))
  )
    throw new Error("检查bootstrap缺真实本次调用绑定");
  const planValue = value["plan"],
    candidate = value["candidate"];
  if (
    planValue["version"] !== 1 ||
    planValue["source"] !== "trusted-user-config" ||
    typeof planValue["sha256"] !== "string" ||
    !sha256.test(planValue["sha256"]) ||
    !Array.isArray(planValue["checks"]) ||
    typeof candidate["sha256"] !== "string" ||
    !sha256.test(candidate["sha256"]) ||
    typeof candidate["root"] !== "string" ||
    !isAbsolute(candidate["root"])
  )
    throw new Error("检查bootstrap缺固定early plan或完整候选版本");
  const { sha256: planSHA256, ...body } = planValue;
  if (hash("sha256").update(encode(body)).digest("hex") !== planSHA256)
    throw new Error("原early检查plan fingerprint失败");
  const invocation = value as unknown as HuntCheckInvocation,
    plan = invocation.plan;
  const check = plan.checks.find((entry) => entry.definition.id === request["checkId"]);
  if (
    check === undefined ||
    plan.checks.filter((entry) => entry.definition.id === request["checkId"]).length !== 1 ||
    check.definition.checker === "command" ||
    check.runtime.nodeVersion !== process.version ||
    realpathSync.native(process.execPath) !== check.runtime.node.path
  )
    throw new Error("实际checker或原Node runtime与冻结计划不符");
  const root = invocation.candidate.root;
  for (const input of invocation.inputs) {
    if (
      !record(input) ||
      typeof input.path !== "string" ||
      !isAbsolute(input.path) ||
      typeof input.sha256 !== "string" ||
      !sha256.test(input.sha256) ||
      !Number.isSafeInteger(input.bytes) ||
      input.bytes < 0 ||
      !(input.version === null || typeof input.version === "string") ||
      !["file", "directory", "symlink", "absent"].includes(input.kind)
    )
      throw new Error("原检查输入事实非法");
    const rel = relative(root, input.path);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\"))
      throw new Error("原检查输入越出本次候选根");
  }
  const expected = check.inputPaths.map((path) => resolve(root, path));
  if (
    new Set(invocation.inputs.map((input) => input.path)).size !== invocation.inputs.length ||
    invocation.inputs.length !== expected.length ||
    expected.some((path) => !invocation.inputs.some((input) => input.path === path))
  )
    throw new Error("冻结必需输入范围与本次原事实不匹配");
  const descriptor = invocation.dependencies;
  if (
    descriptor !== null &&
    (descriptor.planSHA256 !== plan.sha256 ||
      descriptor.candidateSHA256 !== invocation.candidate.sha256 ||
      descriptor.candidateRoot !== root ||
      descriptor.semanticRoot !== plan.semanticRoot)
  )
    throw new Error("原checker依赖描述不是同冻结plan/完整candidate");
  const needsDependencies = ["typescript", "eslint", "vitest", "artifact"].includes(
    check.definition.checker,
  );
  if (needsDependencies !== (descriptor !== null))
    throw new Error("实际checker依赖来源缺失或无用途来源");
  const artifact = check.definition.checker === "artifact";
  if (
    artifact &&
    descriptor !== null &&
    (descriptor.namespaces.length !== 0 ||
      descriptor.inputs.length !== 0 ||
      descriptor.routes.some((route) => route.kind !== "candidate"))
  )
    throw new Error("Artifact检查只允许独立candidate-only镜像");
  const resolver =
    descriptor === null
      ? null
      : artifact
        ? new HuntDependencyResolver(descriptor)
        : installHuntDependencyHooks(descriptor);
  const executionRoot = descriptor?.resolutionRoot ?? root,
    rootStat = lstatSync(executionRoot, { bigint: true });
  if (
    !rootStat.isDirectory() ||
    rootStat.isSymbolicLink() ||
    realpathSync.native(executionRoot) !== executionRoot
  )
    throw new Error("本次检查不是原issuer的完整物理目录");
  let facts: HuntCheckFacts | undefined, cause: string | undefined, failure: unknown;
  try {
    switch (check.definition.checker) {
      case "typescript":
        if (resolver === null) throw new Error("TypeScript缺原依赖resolver");
        facts = await checkHuntTypescript(check, executionRoot, resolver);
        break;
      case "eslint":
        facts = await checkHuntEslint(check, executionRoot);
        break;
      case "vitest":
        if (resolver === null) throw new Error("Vitest缺原依赖resolver");
        facts = await checkHuntVitest(check, executionRoot, resolver, invocationFile.input);
        break;
      case "artifact":
        facts = await checkHuntArtifact(check, executionRoot, root);
        break;
    }
  } catch (error) {
    cause = error instanceof Error ? error.message : String(error);
    failure = failureDetail(error);
  }
  const actualFiles =
    facts === undefined
      ? undefined
      : resolver === null || artifact
        ? facts.actualFiles
        : facts.actualFiles.map((path) => resolver.logicalCandidateFile(path) ?? path);
  resolver?.verify();
  if (facts !== undefined) {
    const inputs = new Map<string, HuntAdapterInput>();
    for (const input of [...facts.actualInputs, ...(resolver?.inputs ?? [])])
      recordHuntAdapterInput(inputs, input);
    facts = {
      ...facts,
      actualFiles: actualFiles ?? facts.actualFiles,
      actualInputs: [...inputs.values()],
    };
  }
  const report = {
    version: 1,
    source: "codant-fixed-checker",
    nonce: request["nonce"],
    planSHA256: plan.sha256,
    checkId: request["checkId"],
    identity: plan.identity,
    artifactId: plan.artifactId,
    candidateSHA256: invocation.candidate.sha256,
    candidateRoot: root,
    dependencySHA256: descriptor?.sha256 ?? null,
    invocation: invocationFile.input,
    inputs: invocation.inputs,
    runtime: check.runtime,
    ...(facts === undefined
      ? { passed: false, cause: cause ?? "checker未返回真实结果", failure }
      : { facts }),
    complete: true,
  };
  const payload = Buffer.from(
    encode(report, (_key: string, value: unknown) =>
      value instanceof Error ? failureDetail(value) : value,
    ),
    "utf8",
  );
  if (payload.length > 32 * 1024 * 1024)
    throw new Error("完整checker结果超过报告预算，未发送截断成功");
  const signature = mac("sha256", Buffer.from(request["key"], "hex")).update(payload).digest("hex");
  // This complete frame separates ordinary stdout; it is not adversarial shared-process attestation.
  const frame = Buffer.concat([
    Buffer.from(`\nCODANT-CHECK-V1 ${payload.length} ${signature}\n`),
    payload,
    Buffer.from("\nCODANT-CHECK-END\n"),
  ]);
  await new Promise<void>((resolve, reject) => {
    frameWrite(frame, (error?: Error | null) => (error ? reject(error) : resolve()));
  });
  if (facts === undefined || !facts.passed) process.exitCode = 1;
}
void main().catch((error: unknown) => {
  errorWrite(
    `${encode({ source: "codant-fixed-checker", complete: false, failure: failureDetail(error) })}\n`,
  );
  process.exitCode = 1;
});
