import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, readdirSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { isBuiltin, registerHooks } from "node:module";
import type { ModuleHooks, ResolveHookSync, LoadHookSync } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { filesystemPathKey } from "../platform.js";
import { readHuntAdapterFile, recordHuntAdapterInput } from "./hunt-check-adapter-files.js";
import type { HuntAdapterInput } from "./hunt-check-adapter-files.js";
import type { HuntCheckInput } from "./hunt-check-files.js";
import type { HuntDependencyDescriptor } from "./hunt-check-dependencies.js";

const inside = (root: string, path: string): boolean => {
  const value = relative(root, path);
  return value === "" || (!isAbsolute(value) && value !== ".." && !value.startsWith(".." + sep));
};
const version = (s: BigIntStats): string =>
  JSON.stringify(
    [s.dev, s.ino, s.uid, s.gid, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].map(String),
  );
const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The fixed child reuses native Node/Vite/TS resolution against one actual host-created readonly namespace. */
export class HuntDependencyResolver {
  static #installedJob: HuntDependencyResolver | undefined;
  static installJob(descriptor: HuntDependencyDescriptor): HuntDependencyResolver {
    const saved = this.#installedJob;
    if (saved !== undefined) {
      const { sha256, ...body } = descriptor;
      if (
        sha256 !== saved.descriptor.sha256 ||
        descriptor.planSHA256 !== saved.descriptor.planSHA256 ||
        descriptor.candidateSHA256 !== saved.descriptor.candidateSHA256 ||
        createHash("sha256").update(JSON.stringify(body)).digest("hex") !== sha256
      )
        throw new Error("固定child依赖hook不能切换原job/namespace");
      saved.verify();
      return saved;
    }
    const original = new HuntDependencyResolver(descriptor).install();
    this.#installedJob = original;
    return original;
  }
  readonly descriptor: HuntDependencyDescriptor;
  readonly #files = new Map<string, HuntCheckInput>();
  readonly #mirrors = new Map<string, HuntCheckInput>();
  readonly #routes = new Map<string, HuntDependencyDescriptor["routes"][number]>();
  readonly #used = new Map<string, HuntAdapterInput>();
  #hooks: ModuleHooks | undefined;
  constructor(original: HuntDependencyDescriptor) {
    const { sha256, ...body } = original;
    if (
      original.version !== 1 ||
      original.source !== "fixed-host-hunt-dependencies" ||
      createHash("sha256").update(JSON.stringify(body)).digest("hex") !== sha256
    )
      throw new Error("固定依赖hook缺本次host完整descriptor");
    const copied: HuntDependencyDescriptor = JSON.parse(JSON.stringify(original));
    for (const name of ["semanticRoot", "candidateRoot", "resolutionRoot"] as const)
      if (!isAbsolute(copied[name]) || resolve(copied[name]) !== copied[name])
        throw new Error("依赖hook根并非原绝对namespace");
    if (
      inside(copied.candidateRoot, copied.resolutionRoot) ||
      inside(copied.resolutionRoot, copied.candidateRoot)
    )
      throw new Error("依赖hook把可写业务和owned行政view混用");
    for (const array of [copied.inputs, copied.candidateInputs, copied.mirror]) {
      for (const input of array) {
        if (
          !isAbsolute(input.path) ||
          resolve(input.path) !== input.path ||
          !["file", "directory", "symlink", "absent"].includes(input.kind) ||
          !Number.isSafeInteger(input.bytes) ||
          input.bytes < 0 ||
          !/^[a-f0-9]{64}$/u.test(input.sha256)
        )
          throw new Error("依赖hook原输入fact非法");
        Object.freeze(input);
      }
      Object.freeze(array);
    }
    for (const namespace of copied.namespaces) {
      if (
        !inside(copied.semanticRoot, namespace.sourceRoot) ||
        !inside(copied.candidateRoot, namespace.candidatePath) ||
        !inside(copied.resolutionRoot, namespace.viewRoot) ||
        namespace.candidateAbsence.path !== namespace.candidatePath ||
        namespace.candidateAbsence.kind !== "absent"
      )
        throw new Error("依赖hook缺原exact namespace/candidate缺失事实");
      Object.freeze(namespace.candidateAbsence);
      Object.freeze(namespace);
    }
    Object.freeze(copied.namespaces);
    for (const route of copied.routes) {
      if (
        !inside(copied.resolutionRoot, route.viewPath) ||
        !isAbsolute(route.sourcePath) ||
        !(route.kind === "candidate"
          ? inside(copied.candidateRoot, route.sourcePath)
          : copied.namespaces.some((namespace) => inside(namespace.sourceRoot, route.sourcePath)))
      )
        throw new Error("依赖hook路由不是同当前candidate或捕获原namespace");
      const key = filesystemPathKey(route.viewPath);
      if (this.#routes.has(key)) throw new Error("依赖hook路由重复");
      this.#routes.set(key, Object.freeze(route));
    }
    Object.freeze(copied.routes);
    this.descriptor = Object.freeze(copied);
    for (const input of [...copied.inputs, ...copied.candidateInputs])
      if (input.kind === "file") {
        const key = filesystemPathKey(input.path);
        if (this.#files.has(key)) throw new Error("实际依赖文件fact冲突");
        this.#files.set(key, input);
      }
    for (const input of copied.mirror) {
      const key = filesystemPathKey(input.path);
      if (this.#mirrors.has(key)) throw new Error("owned依赖mirror事实冲突");
      this.#mirrors.set(key, input);
    }
    const candidates = new Set<string>();
    for (const route of copied.routes) {
      const mirror = this.#mirrors.get(filesystemPathKey(route.viewPath));
      if (mirror?.kind !== route.type) throw new Error("owned mirror路由缺同原实体fact");
      if (route.kind === "candidate") {
        const key = filesystemPathKey(route.sourcePath);
        if (candidates.has(key)) throw new Error("owned candidate逻辑路由歧义");
        candidates.add(key);
      }
      if (route.type !== "file") continue;
      const source = this.#files.get(filesystemPathKey(route.sourcePath));
      if (source === undefined || source.bytes !== mirror.bytes || source.sha256 !== mirror.sha256)
        throw new Error("owned mirror完整file与原来源字节/hash不符");
    }
    this.verify();
  }
  get inputs(): readonly HuntAdapterInput[] {
    return Object.freeze([...this.#used.values()]);
  }
  allowsFallback(specifier: string, importerPath: string): boolean {
    if (!isAbsolute(importerPath) || specifier.includes("\0") || isBuiltin(specifier)) return false;
    const bare =
      specifier.startsWith("#") ||
      (!specifier.startsWith(".") && !isAbsolute(specifier) && !specifier.includes(":"));
    if (!bare) return false;
    const view = this.descriptor;
    let candidate: string;
    if (inside(view.candidateRoot, importerPath)) candidate = importerPath;
    else if (inside(view.resolutionRoot, importerPath))
      candidate = resolve(view.candidateRoot, relative(view.resolutionRoot, importerPath));
    else {
      const namespace = view.namespaces.find((root) => inside(root.sourceRoot, importerPath));
      if (namespace === undefined) return false;
      candidate = resolve(namespace.candidatePath, relative(namespace.sourceRoot, importerPath));
    }
    return view.namespaces.some((namespace) => inside(dirname(namespace.candidatePath), candidate));
  }
  dependencyProbe(path: string): string | undefined {
    if (!isAbsolute(path)) return;
    const match = this.descriptor.namespaces
      .filter((namespace) => inside(namespace.candidatePath, path))
      .sort((a, b) => b.candidatePath.length - a.candidatePath.length)[0];
    if (match === undefined) return;
    return resolve(match.viewRoot, relative(match.candidatePath, path));
  }
  namespaceImporter(path: string): string | undefined {
    if (!isAbsolute(path)) return;
    const view = this.descriptor;
    if (inside(view.resolutionRoot, path)) return path;
    if (inside(view.candidateRoot, path)) {
      return resolve(view.resolutionRoot, relative(view.candidateRoot, path));
    }
    const match = view.namespaces
      .filter((namespace) => inside(namespace.sourceRoot, path))
      .sort((a, b) => b.sourceRoot.length - a.sourceRoot.length)[0];
    if (match !== undefined) return resolve(match.viewRoot, relative(match.sourceRoot, path));
    return;
  }
  projectSpecifier(specifier: string, importer: string): string {
    if (isBuiltin(specifier)) return specifier;
    const parent = this.namespaceImporter(importer);
    if (parent === undefined) throw new Error("project importer未落同原owned namespace");
    if (specifier.startsWith("file:")) {
      const url = new URL(specifier),
        mapped = this.namespaceImporter(fileURLToPath(url));
      if (mapped === undefined) throw new Error("project绝对file URL越出原namespace");
      const projected = pathToFileURL(mapped);
      projected.search = url.search;
      projected.hash = url.hash;
      return projected.href;
    }
    if (isAbsolute(specifier)) {
      const mapped = this.namespaceImporter(specifier);
      if (mapped === undefined) throw new Error("project绝对路径越出原namespace");
      return mapped;
    }
    if (specifier.startsWith(".")) {
      const target = fileURLToPath(new URL(specifier, pathToFileURL(parent)));
      if (!inside(this.descriptor.resolutionRoot, target))
        throw new Error("project相对解析越出原owned namespace");
    } else if (specifier.includes(":") || specifier.includes("\0"))
      throw new Error("project解析不是获准包名或file协议");
    return specifier;
  }
  logicalCandidateFile(path: string): string | undefined {
    if (!inside(this.descriptor.resolutionRoot, path))
      throw new Error("实际文件报告不是原owned mirror路径");
    this.acceptResolved(path);
    const route = this.#routes.get(filesystemPathKey(path));
    return route?.kind === "candidate" && route.type === "file" ? route.sourcePath : undefined;
  }
  #metadata(input: HuntCheckInput): void {
    let before: BigIntStats | undefined;
    try {
      before = lstatSync(input.path, { bigint: true });
    } catch (error) {
      if (
        input.kind !== "absent" ||
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "ENOENT" ||
        !("syscall" in error) ||
        error.syscall !== "lstat" ||
        !("path" in error) ||
        error.path !== input.path
      )
        throw error;
      return;
    }
    if (
      input.kind === "absent" ||
      version(before) !== input.version ||
      (input.kind === "file"
        ? !before.isFile() || before.isSymbolicLink()
        : input.kind === "directory"
          ? !before.isDirectory() || before.isSymbolicLink()
          : !before.isSymbolicLink())
    )
      throw new Error("依赖hook原实体/version变化");
    let bytes: Buffer | undefined;
    if (input.kind === "symlink") bytes = readlinkSync(input.path, { encoding: "buffer" });
    if (input.kind === "directory") {
      const raw = readdirSync(input.path, { encoding: "buffer" }),
        names = raw.map((name) => {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(name);
          if (!Buffer.from(text).equals(name)) throw new Error("依赖hook目录不完整UTF8");
          return text;
        });
      if (new Set(names).size !== names.length) throw new Error("依赖hook目录名字歧义");
      bytes = Buffer.from(JSON.stringify(names.sort()));
    }
    if (bytes !== undefined && (bytes.length !== input.bytes || sha(bytes) !== input.sha256))
      throw new Error("依赖hook完整names/link bytes变化");
    if (version(lstatSync(input.path, { bigint: true })) !== input.version)
      throw new Error("依赖hook检查期间实体变化");
  }
  #read(input: HuntCheckInput, reread = false): void {
    this.#metadata(input);
    const cached = this.#used.get(input.path);
    if (cached !== undefined) {
      if (
        cached.version !== input.version ||
        cached.sha256 !== input.sha256 ||
        cached.bytes !== input.bytes
      )
        throw new Error("原依赖hook已读filefact变化");
      if (!reread) return;
    }
    const actual = readHuntAdapterFile(input.path, [input.path]);
    if (
      actual.input.version !== input.version ||
      actual.input.bytes !== input.bytes ||
      actual.input.sha256 !== input.sha256
    )
      throw new Error("依赖hook实际原FD完整file/hash不符");
    recordHuntAdapterInput(this.#used, actual.input);
  }
  acceptResolved(path: string): string {
    if (!isAbsolute(path)) throw new Error("实际resolver返回非file依赖路径");
    const view = this.descriptor;
    const projected = this.namespaceImporter(path);
    if (projected === undefined)
      throw new Error("实际resolver落旧business/外store/别项目，未映回猜成功");
    {
      path = projected;
      const mirror = this.#mirrors.get(filesystemPathKey(path));
      if (mirror === undefined) throw new Error("实际resolver返回未签新mirror实体");
      this.#metadata(mirror);
      const canonical = realpathSync.native(path);
      if (!inside(view.resolutionRoot, canonical))
        throw new Error("实际mirror解析离开已闭合行政view");
      const target = this.#mirrors.get(filesystemPathKey(canonical)),
        route = this.#routes.get(filesystemPathKey(canonical));
      if (
        target === undefined ||
        target.kind !== "file" ||
        route === undefined ||
        route.type !== "file"
      )
        throw new Error("resolver返回无来源的owned行政file");
      this.#metadata(target);
      this.#read(target);
      return target.path;
    }
  }
  verify(): void {
    for (const input of this.descriptor.mirror) this.#metadata(input);
    for (const input of this.#mirrors.values())
      if (
        input.kind === "file" &&
        (input.path.endsWith(sep + "package.json") || this.#used.has(input.path))
      ) {
        this.#read(input, true);
      }
  }
  #resolved(url: string): string {
    if (isBuiltin(url)) return url;
    const target = new URL(url);
    if (target.protocol !== "file:") throw new Error("获准project resolver返回未签file协议");
    const path = this.acceptResolved(fileURLToPath(target)),
      result = pathToFileURL(path);
    result.search = target.search;
    result.hash = target.hash;
    return result.href;
  }
  install(): this {
    if (this.#hooks !== undefined) return this;
    if (typeof registerHooks !== "function")
      throw new Error("冻结Node不支持原同步registerHooks，未降权限或换loader");
    const resolveHook: ResolveHookSync = (specifier, context, nextResolve) => {
      const parent = context.parentURL;
      if (parent === undefined || !parent.startsWith("file:") || isBuiltin(specifier))
        return nextResolve(specifier, context);
      const parentPath = fileURLToPath(parent),
        namespace = this.namespaceImporter(parentPath);
      if (namespace === undefined) return nextResolve(specifier, context);
      const actual = nextResolve(this.projectSpecifier(specifier, namespace), {
        ...context,
        parentURL: pathToFileURL(namespace).href,
      });
      return { ...actual, url: this.#resolved(actual.url) };
    };
    const loadHook: LoadHookSync = (url, context, nextLoad) => {
      if (url.startsWith("file:")) {
        const path = fileURLToPath(url);
        if (
          inside(this.descriptor.candidateRoot, path) ||
          inside(this.descriptor.resolutionRoot, path) ||
          this.descriptor.namespaces.some((namespace) => inside(namespace.sourceRoot, path))
        ) {
          const projected = new URL(this.#resolved(url));
          return nextLoad(projected.href, context);
        }
      }
      return nextLoad(url, context);
    };
    this.#hooks = registerHooks({ resolve: resolveHook, load: loadHook });
    return this;
  }
}
export function installHuntDependencyHooks(
  descriptor: HuntDependencyDescriptor,
): HuntDependencyResolver {
  return HuntDependencyResolver.installJob(descriptor);
}
