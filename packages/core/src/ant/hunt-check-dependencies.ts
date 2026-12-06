import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { filesystemPathKey } from "../platform.js";
import type { HuntCheckFiles, HuntCheckInput } from "./hunt-check-files.js";
import type { FrozenHuntCheck, FrozenHuntCheckPlan } from "./hunt-check-plan.js";
import type { HuntMergeCandidate } from "./hunt-merge-candidate.js";

export type HuntDependencyRoute = Readonly<{
  viewPath: string;
  sourcePath: string;
  kind: "candidate" | "dependency";
  type: "file" | "directory" | "symlink";
}>;
export type HuntDependencyDescriptor = Readonly<{
  version: 1;
  source: "fixed-host-hunt-dependencies";
  planSHA256: string;
  candidateSHA256: string;
  semanticRoot: string;
  candidateRoot: string;
  resolutionRoot: string;
  namespaces: readonly Readonly<{
    sourceRoot: string;
    viewRoot: string;
    candidatePath: string;
    candidateAbsence: HuntCheckInput;
  }>[];
  routes: readonly HuntDependencyRoute[];
  inputs: readonly HuntCheckInput[];
  candidateInputs: readonly HuntCheckInput[];
  mirror: readonly HuntCheckInput[];
  sha256: string;
}>;
export type HuntCheckDependencyView = Readonly<{
  descriptor: HuntDependencyDescriptor;
  assertCurrent: () => void;
  check: () => Promise<void>;
}>;
type RecordInput = Readonly<{ fact: HuntCheckInput; link?: string; names?: readonly string[] }>;
const inside = (root: string, path: string): boolean => {
  const part = relative(root, path);
  return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep));
};
const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** One plan-owned FD/Dir closure and private resolution namespace; no candidate mutation or exports emulation. */
export class HuntCheckDependencies {
  #original: Promise<HuntCheckDependencyView> | undefined;
  #issued: HuntCheckDependencyView | undefined;
  #candidate: HuntMergeCandidate | undefined;
  #plan: FrozenHuntCheckPlan | undefined;
  #directory: string | undefined;
  #sourceBytes = 0;
  #copyBytes = 0;
  #metadataBytes = 0;
  readonly #source = new Map<string, RecordInput>();
  readonly #mirror = new Map<string, HuntCheckInput>();
  readonly #candidateInputs = new Map<string, HuntCheckInput>();
  readonly #directories = new Set<string>();
  readonly #routes = new Map<string, HuntDependencyRoute>();
  readonly #excludedPaths = new Set<string>();
  readonly #candidateNodes = new Map<string, HuntMergeCandidate["nodes"][number]>();
  constructor(
    private readonly deps: {
      files: HuntCheckFiles;
      administrativeRoot: string;
      assertCurrent: () => void;
      assertPlan: (plan: FrozenHuntCheckPlan) => void;
      assertCandidate: (candidate: HuntMergeCandidate) => void;
      createInputDirectory: (path: string) => Promise<void>;
    },
    private readonly purpose: "dependencies" | "candidate-only" = "dependencies",
  ) {}
  #guard(): void {
    this.deps.assertCurrent();
    if (this.#plan !== undefined) this.deps.assertPlan(this.#plan);
    if (this.#candidate !== undefined) this.deps.assertCandidate(this.#candidate);
  }
  #budget(bytes: number, metadata = 0): void {
    this.#guard();
    this.#sourceBytes += bytes;
    this.#metadataBytes += metadata;
    if (
      this.#sourceBytes > 2 * 1024 ** 3 ||
      this.#metadataBytes > 32 * 1024 * 1024 ||
      this.#source.size + this.#candidateNodes.size > 100000
    )
      throw new Error("原依赖闭包累计预算耗尽，未截断或改用别项目");
  }
  async #capture(path: string): Promise<RecordInput> {
    this.#guard();
    const saved = this.#source.get(path);
    if (saved !== undefined) return saved;
    const read = await this.deps.files.capture(path, 32 * 1024 * 1024, false);
    this.#guard();
    let link: string | undefined, names: readonly string[] | undefined;
    if (read.fact.kind === "directory") {
      if (read.bytes === undefined) throw new Error("原依赖目录缺完整names");
      const value: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(read.bytes),
      );
      if (
        !Array.isArray(value) ||
        value.some(
          (name: unknown) =>
            typeof name !== "string" ||
            name === "" ||
            name === "." ||
            name === ".." ||
            name.includes("\0") ||
            name.includes(sep),
        ) ||
        new Set(value).size !== value.length
      )
        throw new Error("原依赖目录名字无完整一对一事实");
      names = Object.freeze(value as string[]);
    } else if (read.fact.kind === "symlink") {
      if (read.bytes === undefined || read.bytes.length > 4096 || read.bytes.includes(0))
        throw new Error("原依赖链接缺完整有界文本");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
      if (!Buffer.from(text).equals(read.bytes)) throw new Error("原依赖链接非完整UTF8");
      link = text;
    }
    const input = Object.freeze({
      fact: read.fact,
      ...(link === undefined ? {} : { link }),
      ...(names === undefined ? {} : { names }),
    });
    this.#source.set(path, input);
    this.#budget(
      read.fact.kind === "file" ? read.fact.bytes : 0,
      Buffer.byteLength(path) +
        (read.fact.kind === "directory"
          ? read.fact.bytes
          : read.fact.kind === "symlink"
            ? read.fact.bytes
            : 0),
    );
    return input;
  }
  async #walk(root: string, path: string): Promise<void> {
    this.#guard();
    if (!inside(root, path)) throw new Error("原依赖输入越过已选namespace");
    const input = await this.#capture(path);
    if (input.fact.kind === "absent") throw new Error("原依赖names对应实体缺失");
    if (input.fact.kind === "directory") {
      if (input.names === undefined) throw new Error("依赖Dir未闭合");
      for (const name of input.names) await this.#walk(root, join(path, name));
      await this.deps.files.verify(input.fact);
      this.#guard();
    }
  }
  #businessPath(path: string): string | undefined {
    const cap = this.#candidate;
    if (cap === undefined) throw new Error("依赖缺原候选");
    if (!inside(cap.candidateRoot, path)) return;
    const key = relative(cap.candidateRoot, path).split(sep).join("/") || ".";
    return this.#candidateNodes.has(filesystemPathKey(path)) ? key : undefined;
  }
  async #makeDirectory(path: string): Promise<void> {
    this.#guard();
    const root = this.#directory;
    if (root === undefined || !inside(root, path)) throw new Error("依赖镜像越出新hostroot");
    if (this.#directories.has(path)) return;
    if (path !== root) await this.#makeDirectory(dirname(path));
    const absent = (await this.deps.files.capture(path)).fact;
    if (absent.kind !== "absent") throw new Error("依赖镜像目标并非新wx实体");
    if (path === root) await this.deps.createInputDirectory(path);
    else await this.deps.files.createDirectory(path);
    this.#guard();
    this.#directories.add(path);
  }
  async #copy(path: string, source: HuntCheckInput): Promise<void> {
    this.#guard();
    const root = this.#directory;
    if (root === undefined || !inside(root, path) || path === root || source.kind !== "file")
      throw new Error("依赖镜像wxcopy缺同原file/新hostroot");
    const registered =
      this.#candidateInputs.get(source.path) ?? this.#source.get(source.path)?.fact;
    if (registered !== source) throw new Error("依赖镜像copy未从同owner真实源签发");
    this.#copyBytes += source.bytes;
    if (this.#copyBytes > 2 * 1024 ** 3)
      throw new Error("owned完整依赖镜像累计2GiB耗尽，未部分签view");
    await this.#makeDirectory(dirname(path));
    const output = await this.deps.files.copyReadonlyFile(source, path);
    this.#guard();
    if (output.kind !== "file" || output.bytes !== source.bytes || output.sha256 !== source.sha256)
      throw new Error("依赖wxcopy实际完整bytes/hash不一致");
  }
  async #link(path: string, target: string, type: "file" | "dir"): Promise<void> {
    this.#guard();
    const root = this.#directory;
    if (root === undefined || !inside(root, path) || path === root)
      throw new Error("依赖镜像link越界");
    await this.#makeDirectory(dirname(path));
    await this.deps.files.createReadonlyLink(path, target, type);
    this.#guard();
  }
  #sourceView(sourcePath: string): string {
    const plan = this.#plan,
      root = this.#directory;
    if (plan === undefined || root === undefined || !inside(plan.semanticRoot, sourcePath))
      throw new Error("原依赖并非同授权项目输入");
    return resolve(root, relative(plan.semanticRoot, sourcePath));
  }
  #candidateView(sourcePath: string): string {
    const candidate = this.#candidate,
      root = this.#directory;
    if (
      candidate === undefined ||
      root === undefined ||
      !inside(candidate.candidateRoot, sourcePath)
    )
      throw new Error("镜像业务不是同真实候选");
    return resolve(root, relative(candidate.candidateRoot, sourcePath));
  }
  #route(
    viewPath: string,
    sourcePath: string,
    kind: HuntDependencyRoute["kind"],
    type: HuntDependencyRoute["type"],
  ): void {
    const route = Object.freeze({ viewPath, sourcePath, kind, type });
    const previous = this.#routes.get(viewPath);
    if (
      previous !== undefined &&
      (previous.sourcePath !== sourcePath || previous.kind !== kind || previous.type !== type)
    )
      throw new Error("当前candidate/原依赖实际namespace冲突");
    this.#routes.set(viewPath, route);
  }
  #resolveTarget(
    source: string,
    roots: readonly string[],
    seen: Set<string>,
  ): { target: string; type: "file" | "dir" } {
    this.#guard();
    const plan = this.#plan,
      candidate = this.#candidate;
    if (plan === undefined || candidate === undefined || !inside(plan.semanticRoot, source))
      throw new Error("原依赖target越出同授权项目，未跟随外store");
    const namespace = roots
      .filter((root) => inside(root, source))
      .sort((a, b) => b.length - a.length)[0];
    const root = namespace ?? plan.semanticRoot,
      parts = relative(root, source).split(sep).filter(Boolean);
    let current = root;
    for (let at = 0; ; at++) {
      this.#guard();
      const candidatePath = resolve(candidate.candidateRoot, relative(plan.semanticRoot, current));
      const original = namespace === undefined ? undefined : this.#source.get(current),
        node =
          namespace === undefined
            ? this.#candidateNodes.get(filesystemPathKey(candidatePath))
            : undefined;
      const kind = original?.fact.kind ?? node?.type;
      if (kind === undefined || kind === "absent")
        throw new Error(
          "原link target缺已捕同namespace/当前candidate实体，未读取旧business或未知别名",
        );
      if (kind === "symlink") {
        const rest = parts.slice(at),
          state = current + "\0" + rest.join(sep);
        if (seen.has(state) || seen.size >= 128)
          throw new Error("依赖link图循环或超过有界完整解析能力");
        seen.add(state);
        let target: string;
        if (original !== undefined) {
          if (original.link === undefined) throw new Error("原link缺完整captured bytes");
          target = resolve(dirname(current), original.link);
        } else {
          const raw = node?.materializedTargetBytes;
          if (raw === undefined) throw new Error("当前workspace link缺同candidate已封口字节");
          const bytes = Buffer.from(raw, "base64"),
            text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          if (
            bytes.toString("base64") !== raw ||
            !Buffer.from(text).equals(bytes) ||
            bytes.includes(0)
          )
            throw new Error("当前workspace link字节并非原完整UTF8");
          const actual = resolve(dirname(candidatePath), text);
          if (!inside(candidate.candidateRoot, actual))
            throw new Error("当前workspace link逃出同candidate");
          target = resolve(plan.semanticRoot, relative(candidate.candidateRoot, actual));
        }
        return this.#resolveTarget(resolve(target, ...rest), roots, seen);
      }
      if (kind !== "file" && kind !== "directory")
        throw new Error("原依赖link最终不是已证file/dir");
      if (at === parts.length)
        return {
          target:
            namespace === undefined
              ? this.#candidateView(candidatePath)
              : this.#sourceView(current),
          type: kind === "directory" ? "dir" : "file",
        };
      const name = parts[at];
      if (
        name === undefined ||
        kind !== "directory" ||
        (original !== undefined && (original.names === undefined || !original.names.includes(name)))
      )
        throw new Error("原依赖link component无完整Dir/name事实");
      current = join(current, name);
    }
  }
  #resolveLink(path: string, roots: readonly string[]): { target: string; type: "file" | "dir" } {
    this.#guard();
    const input = this.#source.get(path);
    if (input?.link === undefined) throw new Error("原依赖link缺同捕获事实");
    return this.#resolveTarget(resolve(dirname(path), input.link), roots, new Set<string>());
  }
  #selectedRoots(plan: FrozenHuntCheckPlan, candidate: HuntMergeCandidate): readonly string[] {
    if (this.purpose === "candidate-only") return Object.freeze([]);
    const roots = new Set<string>();
    const add = (path: string): void => {
      let current = path;
      if (!inside(plan.semanticRoot, current)) throw new Error("检查原依赖选择越出授权项目");
      for (;;) {
        roots.add(join(current, "node_modules"));
        if (current === plan.semanticRoot) break;
        current = dirname(current);
      }
    };
    if (
      !plan.checks.some((check) =>
        ["typescript", "eslint", "vitest"].includes(check.definition.checker),
      )
    )
      return Object.freeze([]);
    for (const node of candidate.nodes) {
      if (node.type !== "directory") continue;
      add(node.path === "." ? plan.semanticRoot : join(plan.semanticRoot, ...node.path.split("/")));
    }
    add(plan.semanticRoot);
    return Object.freeze([...roots].sort((a, b) => a.length - b.length));
  }
  #excluded(path: string, semanticRoot: string): boolean {
    return this.#excludedPaths.has(relative(semanticRoot, path).split(sep).join("/"));
  }
  prepare(
    plan: FrozenHuntCheckPlan,
    check: FrozenHuntCheck,
    candidate: HuntMergeCandidate,
    directory: string,
  ): Promise<HuntCheckDependencyView> {
    this.deps.assertCurrent();
    this.deps.assertPlan(plan);
    this.deps.assertCandidate(candidate);
    if ((this.purpose === "candidate-only") !== (check.definition.checker === "artifact"))
      throw new Error("原镜像用途与实际checker不匹配");
    if (
      !plan.checks.includes(check) ||
      candidate.identity !== plan.identity ||
      candidate.artifactId !== plan.artifactId ||
      !candidate.complete ||
      candidate.status !== "clean"
    )
      throw new Error("依赖view缺原check/同实际完整candidate");
    if (
      !isAbsolute(directory) ||
      resolve(directory) !== directory ||
      !inside(this.deps.administrativeRoot, directory) ||
      directory === this.deps.administrativeRoot ||
      inside(candidate.candidateRoot, directory) ||
      inside(directory, candidate.candidateRoot)
    )
      throw new Error("依赖view不是独立新host行政路径");
    if (this.#original !== undefined) {
      if (plan !== this.#plan || candidate !== this.#candidate || directory !== this.#directory)
        throw new Error("同原依赖Promise不可换plan/candidate/root");
      return this.#original;
    }
    this.#plan = plan;
    this.#candidate = candidate;
    this.#directory = directory;
    return (this.#original = this.#prepare(plan, candidate, directory));
  }
  async #prepare(
    plan: FrozenHuntCheckPlan,
    candidate: HuntMergeCandidate,
    directory: string,
  ): Promise<HuntCheckDependencyView> {
    await candidate.check();
    this.#guard();
    const sourcePrefix =
      candidate.base.entries.find((entry) => entry.path === ".")?.repositoryPath ?? "";
    for (const exclusion of candidate.base.exclusions) this.#excludedPaths.add(exclusion.path);
    for (const exclusion of candidate.exclusions)
      if (sourcePrefix === "" || exclusion.path.startsWith(sourcePrefix))
        this.#excludedPaths.add(
          sourcePrefix === "" ? exclusion.path : exclusion.path.slice(sourcePrefix.length),
        );
    for (const node of candidate.nodes) {
      const source =
        node.path === "."
          ? candidate.candidateRoot
          : join(candidate.candidateRoot, ...node.path.split("/"));
      const key = filesystemPathKey(source);
      if (this.#candidateNodes.has(key)) throw new Error("实际候选依赖mirror名字歧义");
      this.#candidateNodes.set(key, node);
    }
    const namespaces: Readonly<{
        sourceRoot: string;
        viewRoot: string;
        candidatePath: string;
        candidateAbsence: HuntCheckInput;
      }>[] = [],
      roots: string[] = [];
    for (const sourceRoot of this.#selectedRoots(plan, candidate)) {
      this.#guard();
      const candidatePath = resolve(
        candidate.candidateRoot,
        relative(plan.semanticRoot, sourceRoot),
      );
      if (
        this.#businessPath(candidatePath) !== undefined ||
        !this.#excluded(sourceRoot, plan.semanticRoot)
      )
        continue;
      const absence = (await this.deps.files.capture(candidatePath)).fact;
      if (absence.kind !== "absent") throw new Error("candidate namespace未证明缺失");
      if (roots.some((root) => inside(root, sourceRoot))) continue;
      const source = await this.#capture(sourceRoot);
      if (source.fact.kind === "absent") continue;
      roots.push(sourceRoot);
      await this.#walk(sourceRoot, sourceRoot);
      namespaces.push(
        Object.freeze({
          sourceRoot,
          viewRoot: this.#sourceView(sourceRoot),
          candidatePath,
          candidateAbsence: absence,
        }),
      );
    }
    this.#budget(0);
    await this.#makeDirectory(directory);
    const ordered = [...candidate.nodes].sort(
      (a, b) => a.path.split("/").length - b.path.split("/").length,
    );
    for (const node of ordered) {
      this.#guard();
      const source =
          node.path === "."
            ? candidate.candidateRoot
            : join(candidate.candidateRoot, ...node.path.split("/")),
        view = this.#candidateView(source);
      this.#route(view, source, "candidate", node.type);
      const current = (await this.deps.files.capture(source, 32 * 1024 * 1024, false)).fact;
      this.#guard();
      if (
        current.kind !== node.type ||
        (node.type === "file" &&
          (current.bytes !== node.bytes || current.sha256 !== node.sha256)) ||
        (node.type === "symlink" &&
          current.sha256 !==
            createHash("sha256")
              .update(Buffer.from(node.materializedTargetBytes ?? "", "base64"))
              .digest("hex"))
      )
        throw new Error("candidate依赖源非同完整node/actualFD事实");
      this.#candidateInputs.set(source, current);
      this.#metadataBytes += Buffer.byteLength(source);
      this.#budget(0);
      if (node.type === "directory") await this.#makeDirectory(view);
    }
    for (const [source, input] of this.#source) {
      if (input.fact.kind === "absent") continue;
      const view = this.#sourceView(source);
      this.#route(view, source, "dependency", input.fact.kind);
      if (input.fact.kind === "directory") await this.#makeDirectory(view);
    }
    for (const node of ordered) {
      if (node.type === "directory") continue;
      this.#guard();
      const source = join(candidate.candidateRoot, ...node.path.split("/")),
        view = this.#candidateView(source);
      if (node.type === "file") {
        const input = this.#candidateInputs.get(source);
        if (input === undefined) throw new Error("candidatecopy缺原实际FDinput");
        await this.#copy(view, input);
      } else {
        const raw = node.materializedTargetBytes;
        if (raw === undefined) throw new Error("候选link mirror缺actual已封口bytes");
        const bytes = Buffer.from(raw, "base64"),
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (
          bytes.toString("base64") !== raw ||
          !Buffer.from(text).equals(bytes) ||
          bytes.includes(0)
        )
          throw new Error("当前candidate link文本变化");
        const target = resolve(dirname(source), text);
        if (!inside(candidate.candidateRoot, target))
          throw new Error("candidate镜像link越出原完整root");
        await this.#link(view, this.#candidateView(target), node.materializedLinkType ?? "file");
      }
    }
    for (const [source, input] of this.#source) {
      this.#guard();
      const view = this.#sourceView(source);
      if (input.fact.kind === "file") await this.#copy(view, input.fact);
      else if (input.fact.kind === "symlink") {
        const target = this.#resolveLink(source, roots);
        await this.#link(view, target.target, target.type);
      }
    }
    for (const route of this.#routes.values()) {
      const fact = (await this.deps.files.capture(route.viewPath)).fact;
      if (fact.kind !== route.type) throw new Error("新owned依赖mirror真实kind未闭合");
      this.#mirror.set(route.viewPath, fact);
    }
    for (const path of this.#directories) {
      if (!this.#mirror.has(path))
        this.#mirror.set(path, (await this.deps.files.capture(path)).fact);
    }
    const inputs = Object.freeze([...this.#source.values()].map((input) => input.fact));
    for (const input of inputs) await this.deps.files.verify(input);
    for (const namespace of namespaces) await this.deps.files.verify(namespace.candidateAbsence);
    await candidate.check();
    this.#guard();
    const body = {
      version: 1 as const,
      source: "fixed-host-hunt-dependencies" as const,
      planSHA256: plan.sha256,
      candidateSHA256: candidate.sha256,
      semanticRoot: plan.semanticRoot,
      candidateRoot: candidate.candidateRoot,
      resolutionRoot: directory,
      namespaces: Object.freeze(namespaces),
      routes: Object.freeze([...this.#routes.values()]),
      inputs,
      candidateInputs: Object.freeze([...this.#candidateInputs.values()]),
      mirror: Object.freeze([...this.#mirror.values()]),
    };
    if (Buffer.byteLength(JSON.stringify(body)) > 32 * 1024 * 1024)
      throw new Error("完整依赖描述超过32MiB，未发截断view");
    const descriptor = Object.freeze({ ...body, sha256: hash(body) });
    const view: HuntCheckDependencyView = Object.freeze({
      descriptor,
      assertCurrent: () => this.assert(view, candidate),
      check: () => this.verify(view, candidate),
    });
    this.#issued = view;
    return view;
  }
  assert(view: HuntCheckDependencyView, candidate: HuntMergeCandidate): void {
    this.#guard();
    if (
      view !== this.#issued ||
      candidate !== this.#candidate ||
      view.descriptor.candidateSHA256 !== candidate.sha256
    )
      throw new Error("依赖view缺同原actualissuer/candidate");
    const { sha256, ...body } = view.descriptor;
    if (hash(body) !== sha256) throw new Error("依赖原完整描述变化");
  }
  async verify(view: HuntCheckDependencyView, candidate: HuntMergeCandidate): Promise<void> {
    this.assert(view, candidate);
    await candidate.check();
    for (const input of [
      ...view.descriptor.inputs,
      ...view.descriptor.candidateInputs,
      ...view.descriptor.mirror,
      ...view.descriptor.namespaces.map((namespace) => namespace.candidateAbsence),
    ]) {
      await this.deps.files.verify(input);
      this.#guard();
    }
    await candidate.check();
    this.assert(view, candidate);
  }
}
