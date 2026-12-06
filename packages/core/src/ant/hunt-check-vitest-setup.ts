import { createHash } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { inject } from "vitest";
import { readHuntAdapterFile } from "./hunt-check-adapter-files.js";
import { installHuntDependencyHooks } from "./hunt-check-dependency-hook.js";
import type { HuntCheckInvocation } from "./hunt-check-bootstrap.js";

export type HuntVitestInvocation = Readonly<{ path: string; sha256: string }>;
declare module "vitest" {
  interface ProvidedContext {
    codantHuntCheckInvocation: HuntVitestInvocation;
  }
}

// This production setup runs before selected user setup/test imports in each actual builtin worker.
const original = inject("codantHuntCheckInvocation");
if (
  original === null ||
  typeof original !== "object" ||
  typeof original.path !== "string" ||
  !isAbsolute(original.path) ||
  typeof original.sha256 !== "string" ||
  !/^[a-f0-9]{64}$/u.test(original.sha256)
)
  throw new Error("实际Vitest worker缺同原host invocation");
const read = readHuntAdapterFile(original.path, [dirname(original.path)]);
if (read.input.sha256 !== original.sha256)
  throw new Error("实际Vitest worker原invocation FD版本不符");
const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes));
if (
  value === null ||
  typeof value !== "object" ||
  !("version" in value) ||
  value.version !== 1 ||
  !("dependencies" in value) ||
  value.dependencies === null ||
  !("plan" in value) ||
  !("candidate" in value) ||
  !("checkId" in value)
)
  throw new Error("实际Vitest worker原完整调用缺依赖/计划");
const invocation = value as HuntCheckInvocation;
const descriptor = invocation.dependencies,
  plan = invocation.plan;
if (
  descriptor === null ||
  descriptor.planSHA256 !== plan.sha256 ||
  descriptor.candidateSHA256 !== invocation.candidate.sha256 ||
  descriptor.candidateRoot !== invocation.candidate.root
)
  throw new Error("实际Vitest worker依赖不是原candidate/plan");
const { sha256, ...body } = plan;
if (createHash("sha256").update(JSON.stringify(body)).digest("hex") !== sha256)
  throw new Error("实际Vitest worker冻结计划指纹变化");
const selected = plan.checks.find((check) => check.definition.id === invocation.checkId);
if (selected?.definition.checker !== "vitest" || selected.runtime.nodeVersion !== process.version)
  throw new Error("实际Vitest worker不是同选定runner/runtime");
installHuntDependencyHooks(descriptor).verify();
