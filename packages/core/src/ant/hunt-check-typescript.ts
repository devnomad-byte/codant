import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Typescript from "typescript";

import type { FrozenHuntCheck } from "./hunt-check-plan.js";
import type { HuntCheckFacts } from "./hunt-check-types.js";
import {
  readHuntAdapterFile,
  huntCompilerText,
  recordHuntAdapterInput,
} from "./hunt-check-adapter-files.js";
import type { HuntAdapterInput } from "./hunt-check-adapter-files.js";
import type { HuntDependencyResolver } from "./hunt-check-dependency-hook.js";

/** Real compiler diagnostics, including every referenced project, with no emit/build-info call. */
export async function checkHuntTypescript(
  check: FrozenHuntCheck,
  root: string,
  resolver: HuntDependencyResolver,
): Promise<HuntCheckFacts> {
  const runtime = check.runtime.library;
  if (check.definition.checker !== "typescript" || runtime?.name !== "typescript")
    throw new Error("TypeScript adapter缺本次固定compiler身份");
  const library = (await import(pathToFileURL(runtime.entry.path).href)) as typeof Typescript;
  const ts = ("default" in library ? library.default : library) as typeof Typescript;
  if (ts.version !== runtime.version) throw new Error("实际compiler版本与冻结计划不匹配");
  const libraryRoot = dirname(runtime.entry.path);
  const allowed = [root, libraryRoot, resolver.descriptor.resolutionRoot];
  const project = (path: string): string => {
    const normalized = resolve(path);
    const libraryPath = relative(libraryRoot, normalized);
    if (
      libraryPath === "" ||
      (!isAbsolute(libraryPath) &&
        libraryPath !== ".." &&
        !libraryPath.startsWith("../") &&
        !libraryPath.startsWith("..\\"))
    )
      return normalized;
    return resolver.namespaceImporter(normalized) ?? normalized;
  };
  const pathAllowed = (path: string): boolean =>
    allowed.some((base) => {
      const rel = relative(base, project(path));
      return (
        rel === "" ||
        (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
      );
    });
  const actualInputs = new Map<string, HuntAdapterInput>();
  const probe = (path: string): string => {
    const normalized = project(path);
    if (!pathAllowed(normalized)) return normalized;
    if (ts.sys.fileExists(normalized) || ts.sys.directoryExists(normalized)) return normalized;
    return resolver.dependencyProbe(normalized) ?? normalized;
  };
  const actual = (path: string): string => {
    const selected = probe(path);
    if (!pathAllowed(selected)) throw new Error("compiler实际读取越出原物理范围");
    const rel = relative(libraryRoot, selected);
    if (
      rel === "" ||
      (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
    )
      return selected;
    if (ts.sys.directoryExists(selected)) {
      const actual = ts.sys.realpath?.(selected) ?? selected;
      if (!pathAllowed(resolve(actual))) throw new Error("compiler实际目录越出原已签范围");
      return actual;
    }
    return resolver.acceptResolved(selected);
  };
  const readFile = (path: string): string | undefined => {
    const normalized = project(path);
    if (!pathAllowed(normalized))
      throw new Error(`compiler读取未获准项目或固定库范围外输入：${normalized}`);
    const selected = probe(normalized);
    if (!ts.sys.fileExists(selected)) return undefined;
    const canonical = actual(selected);
    const read = readHuntAdapterFile(canonical, allowed);
    recordHuntAdapterInput(actualInputs, read.input);
    return huntCompilerText(read.bytes);
  };
  const fileExists = (path: string): boolean =>
    pathAllowed(resolve(path)) && ts.sys.fileExists(probe(path));
  const directoryExists = (path: string): boolean =>
    pathAllowed(resolve(path)) && ts.sys.directoryExists(probe(path));
  const readDirectory: Typescript.System["readDirectory"] = (
    path,
    extensions,
    exclude,
    include,
    depth,
  ) => {
    const physical = project(path);
    if (!pathAllowed(physical)) throw new Error("compiler目录遍历越出原范围");
    const pattern = (value: string): string => (isAbsolute(value) ? project(value) : value);
    const files = ts.sys.readDirectory(
      physical,
      extensions,
      exclude?.map(pattern),
      include?.map(pattern),
      depth,
    );
    if (files.some((file) => !pathAllowed(resolve(file))))
      throw new Error("compiler目录遍历得到原范围外路径");
    return files;
  };
  const parseHost: Typescript.ParseConfigFileHost = {
    ...ts.sys,
    readFile,
    fileExists,
    directoryExists,
    readDirectory,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      diagnostics.push(diagnostic);
    },
  };
  const diagnostics: Typescript.Diagnostic[] = [];
  const projects = new Map<string, Typescript.ParsedCommandLine>();
  const active = new Set<string>();
  const visit = (path: string): void => {
    path = project(path);
    if (active.has(path)) throw new Error("TypeScript project references包含真实循环");
    if (projects.has(path)) return;
    if (!pathAllowed(path)) throw new Error("TypeScript引用配置越出本次获准输入范围");
    active.add(path);
    const parsed = ts.getParsedCommandLineOfConfigFile(path, undefined, parseHost);
    if (parsed === undefined) throw new Error(`无法读取TypeScript引用配置：${path}`);
    parsed.fileNames = parsed.fileNames.map(project);
    if (parsed.projectReferences !== undefined)
      parsed.projectReferences = parsed.projectReferences.map((reference) => ({
        ...reference,
        path: project(reference.path),
      }));
    projects.set(path, parsed);
    diagnostics.push(...parsed.errors);
    for (const reference of parsed.projectReferences ?? [])
      visit(ts.resolveProjectReferencePath(reference));
    active.delete(path);
  };
  for (const path of check.definition.tsconfigs) visit(resolve(root, path));
  const actualFiles = new Set<string>();
  for (const parsed of projects.values()) {
    for (const path of parsed.fileNames) {
      if (!pathAllowed(resolve(path))) throw new Error("compiler源输入范围越界");
      actualFiles.add(resolve(path));
    }
    if (parsed.fileNames.length === 0 && !parsed.projectReferences?.length) continue;
    const options: Typescript.CompilerOptions = {
      ...parsed.options,
      noEmit: true,
      disableSourceOfProjectReferenceRedirect: false,
    };
    if (!parsed.options.composite) options.incremental = false;
    delete options.tsBuildInfoFile;
    // Locked 5.9.3 createProgram consumes this actual source-redirection hook; its public
    // WatchCompilerHost declaration supplies the matching function type. No watch/build/emit occurs.
    const host: Typescript.CompilerHost &
      Pick<
        Typescript.WatchCompilerHost<Typescript.EmitAndSemanticDiagnosticsBuilderProgram>,
        "useSourceOfProjectReferenceRedirect"
      > = ts.createCompilerHost(options);
    host.useSourceOfProjectReferenceRedirect = () => true;
    host.getParsedCommandLine = (path) => projects.get(project(path));
    host.fileExists = fileExists;
    host.directoryExists = directoryExists;
    host.getCurrentDirectory = () => root;
    host.getDirectories = (path) =>
      pathAllowed(resolve(path)) ? ts.sys.getDirectories(probe(path)) : [];
    host.realpath = (path) => {
      if (!pathAllowed(resolve(path))) throw new Error("compiler真实路径越出原范围");
      const selected = probe(path);
      const real = actual(ts.sys.realpath?.(selected) ?? selected);
      if (!pathAllowed(resolve(real))) throw new Error("compiler别名越出原范围");
      return real;
    };
    host.readFile = readFile;
    // Native candidate lookup never probes an excluded dependency before its real importer is known.
    const nativeHost = (view: boolean): Typescript.ModuleResolutionHost => {
      const scope = (path: string): boolean => {
        const normalized = project(path);
        return [root, libraryRoot, ...(view ? [resolver.descriptor.resolutionRoot] : [])].some(
          (base) => {
            const rel = relative(base, normalized);
            return (
              rel === "" ||
              (!isAbsolute(rel) &&
                rel !== ".." &&
                !rel.startsWith("../") &&
                !rel.startsWith("..\\"))
            );
          },
        );
      };
      return {
        fileExists: (path) => scope(path) && ts.sys.fileExists(project(path)),
        directoryExists: (path) => scope(path) && ts.sys.directoryExists(project(path)),
        readFile: (path) => (scope(path) ? readFile(project(path)) : undefined),
        getCurrentDirectory: () => root,
        getDirectories: (path) => (scope(path) ? ts.sys.getDirectories(project(path)) : []),
        useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
        realpath: (path) => {
          const normalized = project(path);
          if (!scope(normalized))
            throw new Error("compiler native resolver越出当前candidate/view固定范围");
          const actual = ts.sys.realpath?.(normalized) ?? normalized;
          if (!scope(actual)) throw new Error("compiler native resolver别名逃出当前闭包");
          return actual;
        },
      };
    };
    const candidateHost = nativeHost(false),
      viewHost = nativeHost(true);
    const isDependency = (path: string): boolean =>
      resolver.descriptor.namespaces.some((namespace) => {
        const rel = relative(namespace.viewRoot, path);
        return (
          rel === "" ||
          (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"))
        );
      });
    host.resolveModuleNameLiterals = (
      literals,
      containingFile,
      redirectedReference,
      compilerOptions,
      containingSourceFile,
    ) =>
      literals.map((literal) => {
        const namespace = resolver.namespaceImporter(containingFile),
          dependency = isDependency(containingFile);
        const parent = dependency ? namespace : containingFile;
        if (parent === undefined)
          throw new Error("compiler dependency importer缺原current namespace");
        const mode = ts.getModeForUsageLocation(containingSourceFile, literal, compilerOptions);
        let result = ts.resolveModuleName(
          literal.text,
          parent,
          compilerOptions,
          dependency ? viewHost : candidateHost,
          undefined,
          redirectedReference,
          mode,
        );
        if (
          result.resolvedModule === undefined &&
          namespace !== undefined &&
          namespace !== containingFile &&
          resolver.allowsFallback(literal.text, containingFile)
        )
          result = ts.resolveModuleName(
            literal.text,
            namespace,
            compilerOptions,
            viewHost,
            undefined,
            redirectedReference,
            mode,
          );
        if (result.resolvedModule === undefined) return result;
        return {
          ...result,
          resolvedModule: {
            ...result.resolvedModule,
            resolvedFileName: actual(result.resolvedModule.resolvedFileName),
          },
        };
      });
    host.resolveTypeReferenceDirectiveReferences = (
      references,
      containingFile,
      redirectedReference,
      compilerOptions,
      containingSourceFile,
    ) =>
      references.map((reference) => {
        const specifier = typeof reference === "string" ? reference : reference.fileName;
        const namespace = resolver.namespaceImporter(containingFile),
          dependency = isDependency(containingFile);
        const parent = dependency ? namespace : containingFile;
        if (parent === undefined) throw new Error("compiler type importer缺原current namespace");
        const mode = ts.getModeForFileReference(reference, containingSourceFile?.impliedNodeFormat);
        let result = ts.resolveTypeReferenceDirective(
          specifier,
          parent,
          compilerOptions,
          dependency ? viewHost : candidateHost,
          redirectedReference,
          undefined,
          mode,
        );
        if (
          result.resolvedTypeReferenceDirective === undefined &&
          namespace !== undefined &&
          namespace !== containingFile &&
          resolver.allowsFallback(specifier, containingFile)
        )
          result = ts.resolveTypeReferenceDirective(
            specifier,
            namespace,
            compilerOptions,
            viewHost,
            redirectedReference,
            undefined,
            mode,
          );
        const resolved = result.resolvedTypeReferenceDirective;
        if (resolved?.resolvedFileName === undefined) return result;
        return {
          ...result,
          resolvedTypeReferenceDirective: {
            ...resolved,
            resolvedFileName: actual(resolved.resolvedFileName),
          },
        };
      });
    host.writeFile = () => {
      throw new Error("固定TypeScript checker禁止emit或tsbuildinfo");
    };
    host.getSourceFile = (fileName, languageVersion) => {
      // The host's source loader closes over its own readFile; supply the guarded actual read here.
      const text = readFile(fileName);
      if (text === undefined) return undefined;
      return ts.createSourceFile(project(fileName), text, languageVersion, true);
    };
    const program = ts.createProgram({
      rootNames: parsed.fileNames,
      options,
      ...(parsed.projectReferences === undefined
        ? {}
        : { projectReferences: parsed.projectReferences }),
      host,
    });
    diagnostics.push(...ts.getPreEmitDiagnostics(program));
  }
  const files = [...actualFiles].sort();
  const missing = check.definition.input_paths.filter((path) => {
    const target = resolve(root, path);
    return (
      !actualInputs.has(target) &&
      !files.includes(target) &&
      ![...actualInputs.keys()].some(
        (file) => file.startsWith(target + "/") || file.startsWith(target + "\\"),
      )
    );
  });
  const failed = diagnostics.filter(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
  ).length;
  const results = diagnostics.map((diagnostic) => ({
    code: diagnostic.code,
    category: diagnostic.category,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    file: diagnostic.file?.fileName ?? null,
    start: diagnostic.start ?? null,
    length: diagnostic.length ?? null,
  }));
  const passed = files.length > 0 && failed === 0 && missing.length === 0;
  for (const input of resolver.inputs) recordHuntAdapterInput(actualInputs, input);
  return {
    checker: "typescript",
    passed,
    actualFiles: files,
    actualInputs: [...actualInputs.values()],
    results,
    counts: {
      total: files.length,
      passed: passed ? files.length : 0,
      failed,
      skipped: 0,
      pending: 0,
    },
    ...(!passed
      ? {
          reason:
            files.length === 0
              ? "没有实际compiler源输入"
              : missing.length > 0
                ? `必要输入未被compiler读取：${missing.join(", ")}`
                : "实际compiler诊断失败",
        }
      : {}),
  };
}
