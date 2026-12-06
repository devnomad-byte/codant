import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import which from "which";

import { parseUserConfig } from "../model/config.js";
import type { ResolvedConfig } from "../model/config.js";
import type { HuntCheckDefinition } from "../model/hunt-check-config.js";
import type { HuntArtifactIdentity } from "./hunt-artifact.js";
import type { HuntCheckFiles, HuntCheckInput } from "./hunt-check-files.js";
import { HuntCheckerHost } from "./hunt-checker-host.js";

export type HuntCheckerRuntime = Readonly<{
  node: HuntCheckInput;
  nodeVersion: string;
  adapter: readonly HuntCheckInput[];
  executable: HuntCheckInput | null;
  library: Readonly<{
    name: "typescript" | "eslint" | "vitest";
    version: string;
    entry: HuntCheckInput;
    package: HuntCheckInput;
  }> | null;
}>;
export type FrozenHuntCheck = Readonly<{
  definition: Readonly<HuntCheckDefinition>;
  runtime: HuntCheckerRuntime;
  inputPaths: readonly string[];
  command: string | readonly string[];
  script: Readonly<{
    name: string;
    body: string;
    pre: string | null;
    post: string | null;
    npmPackage: HuntCheckInput;
    npmCli: HuntCheckInput;
  }> | null;
  javascriptTrust: readonly string[];
}>;
export type FrozenHuntCheckPlan = Readonly<{
  version: 1;
  source: "trusted-user-config";
  identity: Readonly<HuntArtifactIdentity>;
  artifactId: string;
  semanticRoot: string;
  baselineExecutionRoot: string;
  config: HuntCheckInput;
  checks: readonly FrozenHuntCheck[];
  missingReason: string | null;
  sha256: string;
}>;
const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
  );
};

/** Issued before Worker execution. Business input versions are captured later from the real candidate. */
export class HuntCheckPlan {
  #plan: FrozenHuntCheckPlan | undefined;
  #common:
    | Readonly<{ node: HuntCheckInput; nodeVersion: string; adapter: readonly HuntCheckInput[] }>
    | undefined;
  readonly #require: ReturnType<typeof createRequire>;
  constructor(
    private readonly deps: {
      files: HuntCheckFiles;
      config: ResolvedConfig;
      checkIds: readonly string[];
      identity: Readonly<HuntArtifactIdentity>;
      artifactId: string;
      semanticRoot: string;
      baselineExecutionRoot: string;
      assertCurrent: () => void;
      assertBaseline: () => void;
      checkerHost?: HuntCheckerHost;
    },
  ) {
    if (
      deps.checkIds.length !== 0 &&
      process.versions["bun"] !== undefined &&
      deps.checkerHost === undefined
    )
      throw new Error("Bun宿主未装配固定Node checker host，保留成果且拒绝检查");
    if (deps.checkerHost !== undefined) HuntCheckerHost.assert(deps.checkerHost);
    this.#require = createRequire(deps.checkerHost?.packageAnchor ?? import.meta.url);
  }
  #guard(): void {
    this.deps.assertCurrent();
    this.deps.checkerHost?.assertCurrent();
  }
  async #capture(
    path: string,
    maxBytes?: number,
    retainBytes = true,
  ): Promise<{ fact: HuntCheckInput; bytes?: Buffer }> {
    this.#guard();
    const result = await this.deps.files.capture(path, maxBytes, retainBytes);
    this.#guard();
    return result;
  }
  async #runtime(
    checker: HuntCheckDefinition["checker"],
    executable: HuntCheckInput | null,
  ): Promise<HuntCheckerRuntime> {
    const host = this.deps.checkerHost;
    if (
      host !== undefined &&
      [this.deps.baselineExecutionRoot, this.deps.semanticRoot].some(
        (root) => inside(root, host.root) || inside(host.root, root),
      )
    )
      throw new Error("固定checker部署与业务现场重叠");
    if (this.#common === undefined) {
      this.#guard();
      const nodePath = await realpath(host?.nodePath ?? process.execPath);
      this.#guard();
      const node = (await this.#capture(nodePath, 2 * 1024 * 1024 * 1024, false)).fact;
      if (node.kind !== "file") throw new Error("固定Node原文件未确认");
      host?.assertFile(node);
      const adapter: HuntCheckInput[] = [];
      for (const name of [
        "hunt-check-bootstrap.js",
        "hunt-check-typescript.js",
        "hunt-check-eslint.js",
        "hunt-check-vitest.js",
        "hunt-check-artifact.js",
        "hunt-check-dependency-hook.js",
        "../platform.js",
        "hunt-check-vitest-setup.js",
        "hunt-check-adapter-files.js",
      ]) {
        const path = await realpath(
          host === undefined
            ? fileURLToPath(new URL(name, import.meta.url))
            : join(host.adapterRoot, name),
        );
        this.#guard();
        if (inside(this.deps.baselineExecutionRoot, path))
          throw new Error("固定host adapter来自可写Worker现场");
        const fact = (await this.#capture(path, undefined, false)).fact;
        if (fact.kind !== "file") throw new Error("固定host adapter原内容缺失");
        host?.assertFile(fact);
        adapter.push(fact);
      }
      this.#common = Object.freeze({
        node,
        nodeVersion: host?.nodeVersion ?? process.version,
        adapter: Object.freeze(adapter),
      });
    }
    const common = this.#common;
    if (checker === "artifact" || checker === "command")
      return Object.freeze({ ...common, executable, library: null });
    const entryPath = await realpath(
      host === undefined
        ? this.#require.resolve(checker === "vitest" ? "vitest/node" : checker)
        : host.libraries[checker].entry,
    );
    const packagePath = await realpath(
      host === undefined
        ? this.#require.resolve(`${checker}/package.json`)
        : host.libraries[checker].package,
    );
    this.#guard();
    if ([entryPath, packagePath].some((path) => inside(this.deps.baselineExecutionRoot, path)))
      throw new Error("不能消费Worker可替换checker库");
    const entry = (await this.#capture(entryPath, undefined, false)).fact,
      pkg = await this.#capture(packagePath);
    if (pkg.bytes === undefined || entry.kind !== "file" || pkg.fact.kind !== "file")
      throw new Error("固定checker原库未确认");
    host?.assertFile(entry);
    host?.assertFile(pkg.fact);
    const metadata: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(pkg.bytes),
    );
    const expected = { typescript: "5.9.3", eslint: "9.39.5", vitest: "5.0.5" };
    if (
      metadata === null ||
      typeof metadata !== "object" ||
      !("name" in metadata) ||
      metadata.name !== checker ||
      !("version" in metadata) ||
      metadata.version !== expected[checker]
    )
      throw new Error(`需要已安装 ${checker}@${expected[checker]}`);
    return Object.freeze({
      ...common,
      executable,
      library: Object.freeze({
        name: checker,
        version: expected[checker],
        entry,
        package: pkg.fact,
      }),
    });
  }
  async freeze(): Promise<FrozenHuntCheckPlan> {
    this.#guard();
    this.deps.assertBaseline();
    if (this.#plan !== undefined) throw new Error("原检查计划已冻结，不重选或追加");
    if (
      this.deps.checkIds.length > 32 ||
      new Set(this.deps.checkIds).size !== this.deps.checkIds.length
    )
      throw new Error("检查选择重复或超过32项");
    const configuration = await this.#capture(resolve(this.deps.config.configSource));
    if (
      this.deps.checkIds.length !== 0 &&
      (configuration.bytes === undefined || configuration.fact.kind !== "file")
    )
      throw new Error("显式检查缺可信用户配置原文件");
    const current =
      configuration.fact.kind === "absent"
        ? {}
        : parseUserConfig(
            new TextDecoder("utf-8", { fatal: true }).decode(configuration.bytes),
            configuration.fact.path,
          );
    if (
      JSON.stringify(current.hunt_checks ?? []) !==
      JSON.stringify(this.deps.config.huntChecks ?? [])
    )
      throw new Error("受理后用户检查配置变化");
    const root = await realpath(this.deps.semanticRoot);
    this.#guard();
    const checks: FrozenHuntCheck[] = [];
    for (const id of this.deps.checkIds) {
      this.#guard();
      this.deps.assertBaseline();
      const definition = current.hunt_checks?.find((entry) => entry.id === id);
      if (definition === undefined)
        throw new Error(`可信用户配置无检查 '${id}'；项目建议不能自行授权`);
      let authorized = false;
      for (const declared of definition.project_roots) {
        const project = await realpath(resolve(declared));
        this.#guard();
        if (project === root) authorized = true;
      }
      if (!authorized) throw new Error(`检查 '${id}' 未授权当前项目根`);
      const frozenDefinition = Object.freeze(
        JSON.parse(JSON.stringify(definition)) as HuntCheckDefinition,
      );
      const paths = [...definition.input_paths];
      if (definition.checker === "typescript") paths.push(...definition.tsconfigs);
      if (definition.checker === "eslint" || definition.checker === "vitest") {
        paths.push(...definition.files);
        if (definition.config_file !== undefined) paths.push(definition.config_file);
      }
      if (definition.checker === "artifact")
        paths.push(...definition.conditions.map((entry) => entry.path));
      let command: string | readonly string[],
        executable: HuntCheckInput | null = null,
        script: FrozenHuntCheck["script"] = null;
      if (definition.checker === "command") {
        if (definition.argv !== undefined) {
          const selected = definition.argv[0];
          if (selected === undefined) throw new Error("缺实际命令程序");
          const found = await which(selected, { path: process.env["PATH"] });
          this.#guard();
          const path = await realpath(found);
          this.#guard();
          if (inside(this.deps.baselineExecutionRoot, path))
            throw new Error("检查原命令程序不能来自Worker可替换现场");
          executable = (await this.#capture(path, 2 * 1024 * 1024 * 1024, false)).fact;
          if (executable.kind !== "file") throw new Error("检查命令原可执行文件缺失");
          command = Object.freeze([path, ...definition.argv.slice(1)]);
        } else {
          const path = resolve(this.deps.baselineExecutionRoot, "package.json"),
            capture = await this.#capture(path);
          if (capture.bytes === undefined || capture.fact.kind !== "file")
            throw new Error("脚本缺原package.json");
          const pkg: unknown = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(capture.bytes),
          );
          if (
            pkg === null ||
            typeof pkg !== "object" ||
            !("scripts" in pkg) ||
            pkg.scripts === null ||
            typeof pkg.scripts !== "object" ||
            definition.script === undefined ||
            !(definition.script in pkg.scripts) ||
            typeof Reflect.get(pkg.scripts, definition.script) !== "string"
          )
            throw new Error("选择的项目脚本不存在");
          // npm lifecycle remains real; exact selected/pre/post bodies freeze before Worker.
          const body = Reflect.get(pkg.scripts, definition.script) as string;
          if (body.length === 0 || body.includes("\0")) throw new Error("检查脚本为空或非法");
          const pre = Reflect.get(pkg.scripts, `pre${definition.script}`),
            post = Reflect.get(pkg.scripts, `post${definition.script}`);
          if (
            (pre !== undefined && typeof pre !== "string") ||
            (post !== undefined && typeof post !== "string")
          )
            throw new Error("原npm lifecycle脚本非法");
          const host = this.deps.checkerHost;
          const found = host?.npmCli ?? (await which("npm", { path: process.env["PATH"] }));
          this.#guard();
          const npmPath = await realpath(found);
          this.#guard();
          if (inside(this.deps.baselineExecutionRoot, npmPath))
            throw new Error("npm程序来自可写Worker现场");
          executable = (await this.#capture(npmPath, 2 * 1024 * 1024 * 1024, false)).fact;
          if (executable.kind !== "file") throw new Error("原npm程序缺失");
          host?.assertFile(executable);
          const selectedRoot =
            basename(npmPath) === "npm-cli.js"
              ? dirname(dirname(npmPath))
              : process.platform === "win32" &&
                  ["npm", "npm.cmd", "npm.ps1"].includes(basename(npmPath).toLowerCase())
                ? join(dirname(npmPath), "node_modules", "npm")
                : undefined;
          if (selectedRoot === undefined)
            throw new Error("所选npm布局未知，不能推测其它安装或扩大读取域");
          const npmRoot = await realpath(selectedRoot);
          this.#guard();
          const packagePath = await realpath(join(npmRoot, "package.json"));
          this.#guard();
          const cliPath = await realpath(join(npmRoot, "bin", "npm-cli.js"));
          this.#guard();
          if (
            inside(this.deps.baselineExecutionRoot, npmRoot) ||
            dirname(packagePath) !== npmRoot ||
            !inside(npmRoot, cliPath)
          )
            throw new Error("所选npm原包/CLI越出同安装实体或来自可写Worker现场");
          const npmPackage = await this.#capture(packagePath, 1024 * 1024);
          const npmCli =
            cliPath === npmPath
              ? executable
              : (await this.#capture(cliPath, undefined, false)).fact;
          if (
            npmPackage.bytes === undefined ||
            npmPackage.fact.kind !== "file" ||
            npmCli.kind !== "file"
          )
            throw new Error("所选npm缺原包元数据或实际CLI");
          const npmMetadata: unknown = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(npmPackage.bytes),
          );
          if (
            npmMetadata === null ||
            typeof npmMetadata !== "object" ||
            !("name" in npmMetadata) ||
            npmMetadata.name !== "npm"
          )
            throw new Error("所选npm原包身份不是npm");
          host?.assertFile(npmPackage.fact);
          host?.assertFile(npmCli);
          script = Object.freeze({
            name: definition.script,
            body,
            pre: typeof pre === "string" ? pre : null,
            post: typeof post === "string" ? post : null,
            npmPackage: npmPackage.fact,
            npmCli,
          });
          command = Object.freeze(
            host === undefined
              ? [npmPath, "run", definition.script]
              : [host.nodePath, npmPath, "run", definition.script],
          );
          paths.push("package.json");
        }
      } else command = Object.freeze([]);
      const runtime = await this.#runtime(definition.checker, executable);
      if (definition.checker !== "command") {
        const bootstrap = runtime.adapter[0];
        if (bootstrap === undefined) throw new Error("固定bootstrap缺失");
        command = Object.freeze([runtime.node.path, bootstrap.path]);
      }
      checks.push(
        Object.freeze({
          definition: frozenDefinition,
          runtime,
          inputPaths: Object.freeze([...new Set(paths)]),
          command,
          script,
          javascriptTrust: Object.freeze(
            definition.checker === "eslint" || definition.checker === "vitest"
              ? [
                  "User-selected JavaScript configs, plugins, setup and tests run inside the original sandbox; these results are not adversarial shared-process attestations",
                ]
              : [],
          ),
        }),
      );
    }
    this.deps.assertBaseline();
    this.#guard();
    const body = {
      version: 1 as const,
      source: "trusted-user-config" as const,
      identity: this.deps.identity,
      artifactId: this.deps.artifactId,
      semanticRoot: root,
      baselineExecutionRoot: this.deps.baselineExecutionRoot,
      config: configuration.fact,
      checks: Object.freeze(checks),
      missingReason:
        checks.length === 0
          ? "No trusted checks were selected before Worker; retain workspace output without acceptance"
          : null,
    };
    const plan: FrozenHuntCheckPlan = Object.freeze({ ...body, sha256: digest(body) });
    this.#guard();
    this.#plan = plan;
    return plan;
  }
  assert(plan: FrozenHuntCheckPlan): void {
    this.#guard();
    if (
      plan !== this.#plan ||
      plan.identity !== this.deps.identity ||
      plan.artifactId !== this.deps.artifactId
    )
      throw new Error("检查计划不是同原early-freeze issuer");
    const { sha256, ...body } = plan;
    if (digest(body) !== sha256) throw new Error("原检查计划冻结后修改");
  }
  async verify(plan: FrozenHuntCheckPlan): Promise<void> {
    this.assert(plan);
    for (const fact of new Set([
      plan.config,
      ...plan.checks.flatMap((check) => [
        check.runtime.node,
        ...check.runtime.adapter,
        ...(check.runtime.executable === null ? [] : [check.runtime.executable]),
        ...(check.runtime.library === null
          ? []
          : [check.runtime.library.entry, check.runtime.library.package]),
        ...(check.script === null ? [] : [check.script.npmPackage, check.script.npmCli]),
      ]),
    ])) {
      await this.deps.files.verify(fact);
      this.assert(plan);
    }
  }
}
