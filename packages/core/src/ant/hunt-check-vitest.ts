import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as VitestModule from "vitest/node";

import {
  huntAdapterPath,
  readHuntAdapterFile,
  recordHuntAdapterInput,
} from "./hunt-check-adapter-files.js";
import type { FrozenHuntCheck } from "./hunt-check-plan.js";
import type { HuntCheckFacts } from "./hunt-check-types.js";
import type { HuntDependencyResolver } from "./hunt-check-dependency-hook.js";
import type { HuntAdapterInput } from "./hunt-check-adapter-files.js";
import type { HuntVitestInvocation } from "./hunt-check-vitest-setup.js";

/** Actual locked TestModule/TestCase results; project reporters cannot supply acceptance JSON. */
export async function checkHuntVitest(
  check: FrozenHuntCheck,
  root: string,
  resolver: HuntDependencyResolver,
  invocation: HuntVitestInvocation,
): Promise<HuntCheckFacts> {
  if (check.definition.checker !== "vitest" || check.runtime.library?.name !== "vitest")
    throw new Error("Vitest adapter缺本次固定runner身份");
  const module = (await import(
    pathToFileURL(check.runtime.library.entry.path).href
  )) as typeof VitestModule;
  if (module.version !== check.runtime.library.version)
    throw new Error("实际Vitest版本与冻结计划不匹配");
  const files = check.definition.files.map((path) => huntAdapterPath(root, path));
  const actualInputs = files.map((path) => readHuntAdapterFile(path, [root]).input);
  // 5.0.5 node.js exports this real constructor, although node.d.ts omits its named export.
  const exportedInstaller: unknown = Reflect.get(module, "VitestPackageInstaller");
  if (typeof exportedInstaller !== "function")
    throw new Error("固定Vitest缺原package installer构造器");
  const PackageInstaller = exportedInstaller as new () => NonNullable<
    VitestModule.VitestOptions["packageInstaller"]
  >;
  class InstalledOnly extends PackageInstaller {
    override ensureInstalled(dependency: string, project: string): Promise<boolean> {
      if (!this.isPackageExists(dependency, { paths: [project] }))
        throw new Error(`检查缺少已安装依赖 ${dependency}；不会自动安装`);
      return Promise.resolve(true);
    }
  }
  const context = await module.createVitest(
    {
      root,
      run: true,
      watch: false,
      coverage: { enabled: false },
      cache: false,
      fsModuleCache: false,
      changed: false,
      config:
        check.definition.config_file === undefined
          ? false
          : huntAdapterPath(root, check.definition.config_file),
      configLoader: "native",
      reporter: ["agent"],
      reporters: [["agent", {}]],
      update: "none",
      allowOnly: false,
      passWithNoTests: false,
      dangerouslyIgnoreUnhandledErrors: false,
      onUnhandledError: () => true,
      ui: false,
      api: false,
      open: false,
      fileParallelism: false,
      maxWorkers: 1,
      browser: { enabled: false },
      typecheck: { enabled: false },
      retry: 0,
      include: check.definition.files.map((path) => path.replace(/([*?\[\]{}()!+@])/gu, "\\$1")),
    },
    { server: { watch: null }, optimizeDeps: { noDiscovery: true, include: [] } },
    { packageInstaller: new InstalledOnly() },
  );
  const setup = fileURLToPath(new URL("./hunt-check-vitest-setup.js", import.meta.url));
  const inside = (base: string, path: string): boolean => {
    const rel = relative(base, path);
    return (
      rel === "" ||
      (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
    );
  };
  const splitId = (id: string): { path: string; suffix: string } => {
    if (existsSync(id)) return { path: id, suffix: "" };
    const marker = id.search(/[?#]/u);
    return marker < 0
      ? { path: id, suffix: "" }
      : { path: id.slice(0, marker), suffix: id.slice(marker) };
  };
  const installs = new Map<object, unknown>();
  const connectProjects = (): void => {
    context.provide("codantHuntCheckInvocation", {
      path: invocation.path,
      sha256: invocation.sha256,
    });
    for (const project of context.projects) {
      project.provide("codantHuntCheckInvocation", {
        path: invocation.path,
        sha256: invocation.sha256,
      });
      project.config.setupFiles = [
        setup,
        ...project.config.setupFiles.filter((path) => path !== setup),
      ];
      project.config.sequence.setupFiles = "list";
      // Vitest 5 intentionally drops root override plugins for independent project servers.
      // Wrap each actual environment's public resolver once; the original options/this stay intact.
      for (const environment of Object.values(project.vite.environments)) {
        const container = environment.pluginContainer;
        const previous = installs.get(container);
        if (previous !== undefined) {
          if (container.resolveId !== previous) throw new Error("实际Vite环境原固定resolver被替换");
          continue;
        }
        const original = container.resolveId.bind(container);
        const wrapped: typeof container.resolveId = async (source, importer, options) => {
          if (importer === undefined) return original(source, importer, options);
          const parent = splitId(importer).path,
            namespace = resolver.namespaceImporter(parent);
          if (namespace === undefined) return original(source, importer, options);
          const projected = source.startsWith("\0")
            ? source
            : resolver.projectSpecifier(source, namespace);
          const dependency = resolver.descriptor.namespaces.some((entry) =>
            inside(entry.viewRoot, parent),
          );
          let result: Awaited<ReturnType<typeof original>>;
          try {
            result = await original(projected, namespace, options);
          } catch (error) {
            if (
              !resolver.allowsFallback(source, parent) ||
              !(error instanceof Error) ||
              !("code" in error) ||
              !["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(String(error.code)) ||
              namespace === parent
            )
              throw error;
            result = await original(projected, namespace, options);
          }
          if (
            result !== null &&
            (!isAbsolute(splitId(result.id).path) || result.id.startsWith("\0"))
          )
            return result;
          const candidate = result !== null && inside(root, splitId(result.id).path);
          const view =
            result !== null && inside(resolver.descriptor.resolutionRoot, splitId(result.id).path);
          if (
            !dependency &&
            !candidate &&
            !view &&
            namespace !== parent &&
            resolver.allowsFallback(source, parent)
          )
            result = await original(projected, namespace, options);
          if (result === null) return null;
          const parsed = splitId(result.id);
          if (!isAbsolute(parsed.path) || result.id.startsWith("\0")) return result;
          return { ...result, id: resolver.acceptResolved(parsed.path) + parsed.suffix };
        };
        container.resolveId = wrapped;
        installs.set(container, wrapped);
      }
    }
  };
  let failed = false,
    failure: unknown,
    facts: HuntCheckFacts | undefined;
  try {
    connectProjects();
    if (
      context.config.changed ||
      context.config.related?.length ||
      context.config.shard ||
      context.config.runner ||
      context.config.poolRunner ||
      context.projects.some(
        (project) =>
          project.config.runner ||
          project.config.poolRunner ||
          !["threads", "forks", "vmThreads", "vmForks"].includes(project.config.pool),
      )
    )
      throw new Error(
        "固定宿主检查需要原builtin TestCase producer，不能由项目runner/pool或外部筛选替代",
      );
    if (
      context.config.watch ||
      context.config.coverage.enabled ||
      context.config.cache !== false ||
      context.config.fsModuleCache ||
      context.config.snapshotOptions.updateSnapshot !== "none" ||
      context.config.dangerouslyIgnoreUnhandledErrors ||
      context.projects.some(
        (project) =>
          project.config.watch ||
          project.config.coverage.enabled ||
          project.config.fsModuleCache ||
          project.config.snapshotOptions.updateSnapshot !== "none" ||
          project.config.browser.enabled ||
          project.config.typecheck.enabled,
      )
    )
      throw new Error("实际runner输出/后台能力不符合冻结plan，未运行测试");
    const reporter = context.config.reporters[0];
    if (
      context.config.reporters.length !== 1 ||
      !Array.isArray(reporter) ||
      reporter[0] !== "agent" ||
      Object.keys(reporter[1] ?? {}).length !== 0
    )
      throw new Error("实际runner未使用固定官方host reporter及其固定选项");
    await context.standalone();
    connectProjects();
    const specs = await context.globTestSpecifications();
    const selected = specs.filter((spec) => files.includes(resolve(spec.moduleId)));
    if (files.some((path) => !selected.some((spec) => resolve(spec.moduleId) === path)))
      throw new Error("必要测试文件未被真实Vitest发现");
    const result = await context.runTestSpecifications(selected, true);
    const testModules = result.testModules;
    const actualFiles = [...new Set(testModules.map((entry) => resolve(entry.moduleId)))];
    if (actualFiles.length !== files.length || files.some((path) => !actualFiles.includes(path)))
      throw new Error("实际TestModule范围缺失");
    const assertions = testModules.flatMap((entry) =>
      [...entry.children.allTests()].map((test) => ({
        moduleId: entry.moduleId,
        id: test.id,
        name: test.name,
        fullName: test.fullName,
        result: test.result(),
        diagnostic: test.diagnostic(),
      })),
    );
    const counts = { total: assertions.length, passed: 0, failed: 0, skipped: 0, pending: 0 };
    for (const assertion of assertions) counts[assertion.result.state]++;
    const errors = testModules.flatMap((entry) => entry.errors());
    const eachScope = files.every((path) =>
      assertions.some(
        (entry) => resolve(entry.moduleId) === path && entry.result.state === "passed",
      ),
    );
    const passed =
      counts.total > 0 &&
      counts.passed >= check.definition.minimum_tests &&
      counts.failed === 0 &&
      counts.pending === 0 &&
      eachScope &&
      errors.length === 0 &&
      result.unhandledErrors.length === 0 &&
      testModules.every((entry) => entry.state() === "passed");
    const graphInputs = new Map<string, HuntAdapterInput>();
    for (const input of actualInputs) recordHuntAdapterInput(graphInputs, input);
    for (const project of context.projects)
      for (const environment of Object.values(project.vite.environments)) {
        for (const file of environment.moduleGraph.fileToModulesMap.keys()) {
          const path = resolve(file);
          const inScope = inside(root, path) || inside(resolver.descriptor.resolutionRoot, path);
          if (!inScope) {
            if (
              (inside(resolver.descriptor.semanticRoot, path) ||
                inside(resolver.descriptor.candidateRoot, path) ||
                resolver.descriptor.namespaces.some((entry) => inside(entry.sourceRoot, path))) &&
              !check.runtime.adapter.some((input) => input.path === path)
            )
              throw new Error("实际Vite读取旧business而非本次candidate");
            continue;
          }
          const source = resolver.acceptResolved(path);
          const input = readHuntAdapterFile(source, [source]).input;
          recordHuntAdapterInput(graphInputs, input);
        }
      }
    facts = {
      checker: "vitest",
      passed,
      actualFiles,
      actualInputs: [...graphInputs.values()],
      results: [...assertions, ...errors, ...result.unhandledErrors],
      counts,
      ...(!passed
        ? {
            reason:
              "实际测试失败/零测试/必要文件全skip/未完成/未处理异常；保留TestModule/TestCase原结果",
          }
        : {}),
    };
  } catch (error) {
    failed = true;
    failure = error;
  }
  // Keep this first returned Promise; never retry close or treat an API close as OS all-writer proof.
  try {
    const firstClose = context.close();
    await firstClose;
  } catch (error) {
    throw !failed
      ? error
      : new AggregateError([failure, error], "runner结果及原首次close均未确认", { cause: failure });
  }
  if (failed) throw failure;
  if (facts === undefined) throw new Error("实际runner原结果未返回");
  const remainingErrors = context.state.getUnhandledErrors();
  // Locked close() records rejected teardown in stderr and exitCode even when its Promise resolves.
  if (remainingErrors.length !== 0 || (process.exitCode !== undefined && process.exitCode !== 0))
    return {
      ...facts,
      passed: false,
      results: [
        ...facts.results,
        {
          phase: "first-close",
          exitCode: process.exitCode ?? null,
          unhandledErrors: remainingErrors,
        },
      ],
      reason: "原runner关闭阶段仍有真实错误；不采用此前测试成功",
    };
  return facts;
}
