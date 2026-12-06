import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { z } from "zod";

import { ToolReadFailure } from "../ant/tool-read.js";
import { BusStorageError } from "../bus/command-draft.js";
import type { ToolResult } from "../ant/tools.js";
import { skillPackageContext } from "../context/skill-package-context.js";
import type { SkillPackageContext } from "../context/skill-package-context.js";
import type { ToolSpec } from "../model/types.js";
import { filesystemPathKey } from "../platform.js";
import {
  makeSkillBundle,
  skillBundleDocument,
  SkillPackageError,
  validSkillName,
} from "./bundle.js";
import type { SkillBundle } from "./bundle.js";
import { readSkillPackage } from "./bundle-read.js";
import type { SkillPackageSnapshot } from "./bundle-read.js";
import { projectSkillsDir, userSkillsDir } from "./model.js";
import { readPublishedSkillPackage } from "./publication-state.js";
import { assertSkillRead, SkillReadInterruption } from "./read.js";
import type { SkillReadContext } from "./read.js";
import type { SkillsRuntimeConfig } from "./index.js";
import { GithubSkillImportInputSchema } from "./github-package.js";

const nameSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const scopeSchema = z.enum(["user", "project"]);
export const skillPackageSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local"), path: z.string().min(1).max(4096) }),
  z.strictObject({ kind: z.literal("installed"), scope: scopeSchema, name: nameSchema }),
  GithubSkillImportInputSchema.pick({ repo: true, ref: true, path: true }).extend({
    kind: z.literal("github"),
  }),
]);
const inspectSchema = z.strictObject({ source: skillPackageSourceSchema });
export const skillPublishInputSchema = z
  .strictObject({
    packageId: z
      .string()
      .regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
    scope: scopeSchema,
    operation: z.enum(["create", "update"]),
    expectedBundleVersion: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .exactOptional(),
  })
  .refine(
    (value) => (value.operation === "update") === (value.expectedBundleVersion !== undefined),
  );
export type SkillPackageSource = z.infer<typeof skillPackageSourceSchema>;
export type SkillPublishInput = z.infer<typeof skillPublishInputSchema>;
export type SkillPackageBaseline = Pick<
  SkillPackageSnapshot,
  "anchor" | "root" | "observations" | "modeObservations"
> & {
  readonly version: string;
};
export interface SkillPackageDraft {
  readonly id: string;
  readonly name: string;
  readonly bundle: SkillBundle;
  readonly origin: NonNullable<SkillPackageContext["origin"]>;
  readonly importStage?: string;
}
interface Scene {
  readonly config: SkillsRuntimeConfig | undefined;
  readonly scene: object;
}
interface PackageToolsDeps {
  readonly workspaceRoot: string;
  readonly projectRoot: string;
  readonly dataDirectory?: string;
  readonly getConfig: () => SkillsRuntimeConfig | undefined;
  readonly getScene: () => object | undefined;
  readonly readContext: SkillReadContext;
}
export interface SkillPackageActions {
  readonly importGithub: (
    source: Extract<SkillPackageSource, { kind: "github" }>,
    context: SkillReadContext,
    adopt: (imported: {
      snapshot: SkillPackageSnapshot;
      commit: string;
      importStage: string;
      actionId: string;
    }) => ToolResult,
  ) => Promise<ToolResult>;
  readonly publish: (
    input: SkillPublishInput,
    draft: SkillPackageDraft,
    baseline: SkillPackageBaseline | undefined,
    context: SkillReadContext,
  ) => Promise<ToolResult>;
}

export function isSkillPackageTool(name: string): boolean {
  return name === "inspect_skill_package" || name === "publish_skill";
}

export function skillPackageToolSpecs(): ToolSpec[] {
  return [
    {
      name: "inspect_skill_package",
      description:
        "检查完整本地、已安装或GitHub技能目录。草稿ID仅本执行场景有效；安装前需publish_skill。已安装检查给出更新基线，包含全部二进制、空目录及版本。",
      parameters: z.toJSONSchema(inspectSchema),
    },
    {
      name: "publish_skill",
      description:
        "将已检查完整草稿创建或更新为user/project技能。update必须先inspect installed并提供其完整版本；保留未覆盖资源。失败不自动重试，不会自动启用技能。",
      parameters: z.toJSONSchema(skillPublishInputSchema, { unrepresentable: "any" }),
    },
  ];
}

/** Drafts are capabilities owned only by this original Worker's configuration and execution. */
export class SkillPackageTools {
  #scene: Scene | undefined;
  readonly #drafts = new Map<string, SkillPackageDraft>();
  readonly #baselines = new Map<string, SkillPackageBaseline>();
  #proof:
    | { name: string; args: string; input: SkillPackageSource | SkillPublishInput; scene: Scene }
    | undefined;
  constructor(private readonly deps: PackageToolsDeps) {}

  specs(): ToolSpec[] {
    return skillPackageToolSpecs();
  }

  /** End of the original scene releases only in-memory drafts, never files or IO owners. */
  finishScene(): void {
    this.#drafts.clear();
    this.#baselines.clear();
    this.#proof = undefined;
    this.#scene = undefined;
  }

  #snapshot(): Scene {
    assertSkillRead(this.deps.readContext);
    const config = this.deps.getConfig(),
      scene = this.deps.getScene();
    if (this.#scene?.config !== config || this.#scene?.scene !== scene) {
      this.finishScene();
    }
    if (scene === undefined) throw new SkillPackageError("no-execution");
    return (this.#scene ??= { config, scene });
  }

  #context(scene: Scene): SkillReadContext {
    return {
      ...this.deps.readContext,
      assertCurrent: () => {
        assertSkillRead(this.deps.readContext);
        if (this.deps.getConfig() !== scene.config || this.deps.getScene() !== scene.scene)
          throw new SkillPackageError("scene-or-config-changed");
      },
    };
  }

  async preflight(name: string, args: string): Promise<ToolResult | undefined> {
    this.#proof = undefined;
    try {
      const scene = this.#snapshot();
      if (args.length > 16_384) throw new SkillPackageError("arguments-limit");
      const raw: unknown = JSON.parse(args);
      const input =
        name === "inspect_skill_package"
          ? inspectSchema.parse(raw).source
          : name === "publish_skill"
            ? skillPublishInputSchema.parse(raw)
            : undefined;
      if (input === undefined) throw new SkillPackageError("unavailable");
      if ("packageId" in input) {
        const draft = this.#drafts.get(input.packageId);
        if (draft === undefined) throw new SkillPackageError("expired-package-id");
        if (
          input.operation === "update" &&
          this.#baselines.get(`${input.scope}:${draft.name}`)?.version !==
            input.expectedBundleVersion
        )
          throw new SkillPackageError("inspect-installed-baseline-required");
      } else if (input.kind === "local") this.#localPath(input.path);
      this.#proof = { name, args, input, scene };
      return undefined;
    } catch (error) {
      return this.#failure(error);
    }
  }

  #localPath(path: string): string {
    if (/[\p{Cc}\p{Cs}]/u.test(path)) throw new SkillPackageError("source-boundary");
    const target = resolve(this.deps.workspaceRoot, path);
    const child = relative(
      filesystemPathKey(resolve(this.deps.workspaceRoot)),
      filesystemPathKey(target),
    );
    if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child))
      throw new SkillPackageError("source-boundary");
    return target;
  }

  async execute(name: string, args: string, actions: SkillPackageActions): Promise<ToolResult> {
    try {
      let proof = this.#proof;
      if (proof?.name !== name || proof.args !== args) {
        const rejected = await this.preflight(name, args);
        if (rejected !== undefined) return rejected;
        proof = this.#proof;
      }
      this.#proof = undefined;
      if (proof === undefined) throw new SkillPackageError("missing-inspection");
      const context = this.#context(proof.scene);
      assertSkillRead(context);
      if ("packageId" in proof.input) {
        const draft = this.#drafts.get(proof.input.packageId);
        if (
          draft === undefined ||
          makeSkillBundle(draft.bundle.entries).version !== draft.bundle.version
        )
          throw new SkillPackageError("expired-or-changed-draft");
        this.#drafts.delete(draft.id);
        return await actions.publish(
          proof.input,
          draft,
          this.#baselines.get(`${proof.input.scope}:${draft.name}`),
          context,
        );
      }
      const source = proof.input;
      if (source.kind !== "installed" && this.#drafts.size >= 2)
        throw new SkillPackageError("draft-limit");
      let snapshot: SkillPackageSnapshot;
      let origin: SkillPackageDraft["origin"];
      let importStage: string | undefined;
      if (source.kind === "github") {
        return await actions.importGithub(source, context, (imported) => {
          assertSkillRead(context);
          return this.#inspected(
            source,
            imported.snapshot,
            { ...source, commit: imported.commit },
            imported.importStage,
            imported.actionId,
          );
        });
      } else {
        const anchor =
          source.kind === "local"
            ? this.deps.workspaceRoot
            : source.scope === "project"
              ? this.deps.projectRoot
              : this.deps.dataDirectory;
        if (anchor === undefined) throw new SkillPackageError("host-data-directory-unavailable");
        const path =
          source.kind === "local"
            ? this.#localPath(source.path)
            : join(
                source.scope === "project" ? projectSkillsDir(anchor) : userSkillsDir(anchor),
                source.name,
              );
        const namespace = dirname(path),
          installedName = basename(path);
        const managed =
          source.kind === "installed" ||
          (validSkillName(installedName) &&
            [projectSkillsDir(anchor), userSkillsDir(anchor)].some(
              (root) => filesystemPathKey(root) === filesystemPathKey(namespace),
            ));
        snapshot = managed
          ? await readPublishedSkillPackage(anchor, namespace, installedName, context)
          : await readSkillPackage(anchor, path, context);
        origin = { kind: source.kind, path: snapshot.root };
      }
      assertSkillRead(context);
      return this.#inspected(source, snapshot, origin, importStage);
    } catch (error) {
      return this.#failure(error);
    }
  }

  #inspected(
    source: SkillPackageSource,
    snapshot: SkillPackageSnapshot,
    origin: SkillPackageDraft["origin"],
    importStage?: string,
    actionId?: string,
  ): ToolResult {
    const document = skillBundleDocument(snapshot.bundle);
    const inspectedName =
      source.kind === "installed" ? source.name : document.ok ? document.value.name : undefined;
    const validDocument = document.ok && document.value.name === inspectedName;
    let packageId: string | undefined;
    if (source.kind === "installed") {
      if (this.#baselines.size >= 8 && !this.#baselines.has(`${source.scope}:${source.name}`))
        throw new SkillPackageError("baseline-limit");
      this.#baselines.set(`${source.scope}:${source.name}`, {
        anchor: snapshot.anchor,
        root: snapshot.root,
        observations: snapshot.observations,
        ...(snapshot.modeObservations === undefined
          ? {}
          : { modeObservations: snapshot.modeObservations }),
        version: snapshot.bundle.version,
      });
    } else if (validDocument && inspectedName !== undefined) {
      packageId = randomUUID();
      this.#drafts.set(packageId, {
        id: packageId,
        name: inspectedName,
        bundle: snapshot.bundle,
        origin,
        ...(importStage === undefined ? {} : { importStage }),
      });
    }
    return {
      output: skillPackageContext({
        status: validDocument ? "inspected" : "invalid",
        note: validDocument
          ? source.kind === "installed"
            ? "完整已安装版本已核；这是更新基线，不是新草稿。"
            : "完整草稿已核；使用本场景packageId发布，未安装或启用。"
          : "技能文档无效；已安装完整版本可作为修复基线。",
        ...(inspectedName === undefined ? {} : { name: inspectedName }),
        ...(packageId === undefined ? {} : { packageId }),
        ...(actionId === undefined ? {} : { actionId, phase: "material-confirmed" }),
        ...(importStage === undefined ? {} : { locations: { importStage } }),
        ...(source.kind === "installed" ? { scope: source.scope } : {}),
        bundleVersion: snapshot.bundle.version,
        entries: snapshot.bundle.entries.length,
        bytes: snapshot.bundle.bytes,
        validDocument,
        origin,
        paths: snapshot.bundle.entries.slice(0, 16).map((entry) => entry.path),
        pathsTruncated: snapshot.bundle.entries.length > 16,
      }),
      isError: !validDocument,
    };
  }

  #failure(error: unknown): ToolResult {
    if (error instanceof BusStorageError) throw error;
    if (error instanceof SkillReadInterruption) throw error.cause;
    if (error instanceof ToolReadFailure)
      return {
        output:
          error.output ??
          skillPackageContext({
            status: "unknown",
            note: "技能包IO关闭未确认；原资源owner保留，请勿重试。",
          }),
        isError: true,
        readFailure: {
          kind: error.confirmClose === undefined ? "unavailable" : "unconfirmed",
          cause: error.cause,
          ...(error.confirmClose === undefined ? {} : { confirmClose: error.confirmClose }),
        },
      };
    return {
      output: skillPackageContext({
        status: "refused",
        note:
          error instanceof SkillPackageError
            ? error.message
            : "技能包参数或读取未确认；请核查输入和原现场，不要盲目重试。",
      }),
      isError: true,
    };
  }
}
