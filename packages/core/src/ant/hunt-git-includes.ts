import { HuntGitConditionSource } from "./hunt-git-condition-source.js";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

import { gitMetadataPath } from "../platform.js";
import type { HuntGitConfigReader } from "./hunt-git-config-reader.js";
import type { GitRepositoryFormat } from "./hunt-git-format.js";
import type { GitSourceLayout } from "./hunt-snapshot-layout.js";
import type {
  CapturedGitMetadata,
  GitRepositoryContext,
  GitExecutionSemantics,
} from "./hunt-git-context.js";
import type { HuntGit } from "./hunt-git.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { HuntGitContextReader } from "./hunt-git-context-reader.js";
import { HuntGitMetadataRoutes } from "./hunt-git-metadata-routes.js";
import { HuntGitRefClosure } from "./hunt-git-ref-closure.js";
import { captureGitWorktreeSource } from "./hunt-git-worktree-source.js";
import { contains } from "./read-boundary.js";
import type { HuntGitConfig } from "./hunt-git-config.js";
import type { GitIgnoreRoots } from "./hunt-git-ignore-inputs.js";
import type { ConfigIncludeRoute } from "./hunt-git.js";
import type {
  GitConfigSource,
  CapturedGitConfig,
  GitConfigParser,
  GitConfigRow,
  GitConfigRoots,
} from "./hunt-git-inputs.js";

export type ConfigRootEntry = {
  common: CapturedGitConfig;
  parser: GitConfigParser;
  sha256: string | null;
  original: Promise<GitConfigRoots>;
  value?: GitConfigRoots;
};
export type RepositoryFormatEntry = {
  source: GitSourceLayout;
  common: CapturedGitConfig;
  parser: GitConfigParser;
  rows: readonly GitConfigRow[];
  original: Promise<GitRepositoryFormat>;
  value?: GitRepositoryFormat;
};

type ConfigIncludeEntry = {
  original: Promise<ConfigIncludeRoute>;
  parser: GitConfigParser;
  route?: ConfigIncludeRoute;
};

/** Original include promises and parsed rows remain borrowed from the same HuntGit owner. */
export class HuntGitIncludes {
  readonly conditions: HuntGitConditionSource;
  #executionSemantics:
    | {
        graph: HuntGitConfig;
        parser: GitConfigParser;
        cap: GitExecutionSemantics;
      }
    | undefined;
  #ignoreRoots:
    | {
        graph: HuntGitConfig;
        context: GitRepositoryContext;
        parser: GitConfigParser;
        original: Promise<GitIgnoreRoots>;
        value?: GitIgnoreRoots;
      }
    | undefined;
  constructor(
    private readonly refs: {
      assertConfigSource: (source: GitConfigSource) => void;
      git: HuntGit;
      snapshot: () => HuntSnapshot;
      contextReader: () => HuntGitContextReader;
      versionParser: () => GitConfigParser | undefined;
      context: () => GitRepositoryContext | undefined;
      format: () => RepositoryFormatEntry | undefined;
      setFormat: (entry: RepositoryFormatEntry) => void;
      setRoutes: (routes: HuntGitMetadataRoutes) => void;
      setClosure: (closure: HuntGitRefClosure) => void;
      setContext: (context: GitRepositoryContext) => void;
      assertRows: () => void;
      guardCPU: () => void;
      booleans: Map<GitConfigRow, Promise<boolean>>;
      excludesPaths: Map<GitConfigRow, Promise<string | null>>;
      rows: Map<CapturedGitConfig, readonly GitConfigRow[]>;
      parsing: Map<CapturedGitConfig, Promise<readonly GitConfigRow[]>>;
      roots: () => ConfigRootEntry | undefined;
      setRoots: (entry: ConfigRootEntry) => void;
      includes: Map<CapturedGitConfig, Map<number, ConfigIncludeEntry>>;
      reader: () => HuntGitConfigReader;
      managedRoot: () => string;
      originalCwd: () => string;
      assertRow: (row: GitConfigRow) => void;
    },
  ) {
    this.conditions = new HuntGitConditionSource({
      row: (source, parent, row) => {
        const context = this.refs.context();
        if (context === undefined || source !== context.layout)
          throw new Error("原条件缺同已完成context source");
        this.refs.git.assertContextCurrent(context);
        const original = this.refs.rows.get(parent)?.[row];
        if (
          parent.source !== source ||
          original === undefined ||
          !Number.isSafeInteger(row) ||
          row < 0
        )
          throw new Error("原条件缺同owner实际解析行");
        this.refs.assertRow(original);
        return original;
      },
      assertContext: (context) => this.refs.git.assertContextCurrent(context),
      guard: () => this.refs.guardCPU(),
      expand: (raw) => {
        const parser = this.refs.versionParser();
        if (parser === undefined) throw new Error("原condition scalar缺实际parser");
        return this.refs.contextReader().expand(raw, parser);
      },
      realHome: async (context) => {
        const parser = this.refs.versionParser();
        if (parser === undefined) throw new Error("原condition HOME缺实际native parser");
        const expanded = await this.refs.contextReader().scalar(Buffer.from("~/"), "path", parser);
        if (expanded === null) return undefined;
        if (
          expanded.includes(0) ||
          expanded.length > 4096 ||
          !Buffer.from(expanded.toString("utf8")).equals(expanded)
        )
          throw new Error("原condition HOME实际native路径不可无损表达");
        const home = expanded.toString("utf8");
        return this.refs.snapshot().captureGitConditionHome(this.refs.git, context.layout, home);
      },
    });
  }
  async prepareContext(
    layout: GitSourceLayout,
    common: CapturedGitConfig,
    roots: GitConfigRoots,
    parser: GitConfigParser,
  ): Promise<GitRepositoryContext> {
    const snapshot = this.refs.snapshot();
    const rows = await this.parseCapturedConfig(layout, common, parser);
    const version = this.refs.git.describeVersion(parser);
    const entry: RepositoryFormatEntry = {
      source: layout,
      common,
      parser,
      rows,
      original: this.refs.reader().format(layout, common, parser, version, rows, () => {
        this.refs.assertConfigSource(layout);
        parser.assert();
        this.refs.assertRows();
        if (
          common.proof.present
            ? createHash("sha256").update(common.bytes).digest("hex") !== common.proof.sha256
            : common.bytes.length !== 0 || common.proof.sha256 !== null
        )
          throw new Error("原format common RAM变化");
      }),
    };
    if (this.refs.format() !== undefined) throw new Error("原format不得重签");
    this.refs.setFormat(entry);
    const format = await entry.original;
    entry.value = format;
    this.refs.git.assertRepositoryFormat(layout, format, rows);
    const refRoots = await snapshot.prepareGitRefRoots(this.refs.git, layout, format, rows);
    const routes = new HuntGitMetadataRoutes(
      {
        guard: () => this.refs.guardCPU(),
        checkName: (raw, onelevel) => this.refs.git.checkCapturedReferenceName(raw, onelevel),
      },
      layout,
      format,
      refRoots,
      this.refs.git.metadataPolicy,
    );
    this.refs.setRoutes(routes);
    const worktree = await captureGitWorktreeSource(
      this.refs.git,
      snapshot,
      this.refs.contextReader(),
      layout,
      format,
      roots,
      parser,
    );
    const privateView = await snapshot.prepareGitPrivateView(
      this.refs.git,
      layout,
      format,
      rows,
      worktree,
    );
    let compatObjectMap: CapturedGitMetadata | null = null;
    if (format.compatObjectFormat !== null) {
      compatObjectMap = await snapshot.captureGitMetadata(this.refs.git, routes.objectMap());
      await privateView.map(compatObjectMap);
    }
    const closure = new HuntGitRefClosure({
      git: this.refs.git,
      snapshot,
      routes: routes,
      view: privateView,
      reader: this.refs.contextReader(),
      guard: () => this.refs.guardCPU(),
    });
    this.refs.setClosure(closure);
    const head = await closure.captureHead();
    const context = Object.freeze({
      layout,
      format,
      version,
      privateView,
      worktree,
      refRoots,
      compatObjectMap,
      ...head,
      refClosureComplete: true as const,
      objectClosureComplete: false as const,
    });
    this.refs.setContext(context);
    this.refs.git.assertContext(context);
    return context;
  }

  prepareIgnoreRoots(
    context: GitRepositoryContext,
    graph: HuntGitConfig,
    parser: GitConfigParser,
  ): Promise<GitIgnoreRoots> {
    graph.assertSource(this.refs.git, context, context.layout, parser);
    const previous = this.#ignoreRoots;
    if (previous !== undefined) {
      if (previous.graph !== graph || previous.context !== context || previous.parser !== parser)
        throw new Error("原ignore roots不得切换effective graph/context/parser");
      return previous.original;
    }
    const entry: {
      graph: HuntGitConfig;
      context: GitRepositoryContext;
      parser: GitConfigParser;
      original: Promise<GitIgnoreRoots>;
      value?: GitIgnoreRoots;
    } = {
      graph,
      context,
      parser,
      original: Promise.resolve().then(async () => {
        let globalPath: string | null | undefined,
          ignoreCase = false,
          precomposeUnicode = false,
          fileMode = true,
          symlinks = true;
        for (const row of graph.rows) {
          this.refs.git.assertContextCurrent(context);
          if (
            row.key !== "core.excludesfile" &&
            row.key !== "core.ignorecase" &&
            row.key !== "core.precomposeunicode" &&
            row.key !== "core.filemode" &&
            row.key !== "core.symlinks"
          )
            continue;
          const parent = await graph.capturedOrigin(row.origin);
          if (row.key === "core.excludesfile")
            globalPath = await this.resolveConfigExcludes(context.layout, parent, row.row, parser);
          else {
            const value = await this.resolveConfigBoolean(
              context,
              parent,
              row.row,
              parser,
              row.key,
            );
            if (row.key === "core.ignorecase") ignoreCase = value;
            else if (row.key === "core.precomposeunicode") precomposeUnicode = value;
            else if (row.key === "core.filemode") fileMode = value;
            else symlinks = value;
          }
        }
        const cap: GitExecutionSemantics = Object.freeze({
          context,
          fileMode,
          symlinks,
          ignoreCase,
          precomposeUnicode,
        });
        this.#executionSemantics = { graph, parser, cap };
        this.assertExecutionSemantics(cap);
        if (globalPath === undefined) {
          const expanded = await this.refs
            .contextReader()
            .scalar(Buffer.from("~/.config/git/ignore"), "path", parser);
          if (expanded === null) globalPath = null;
          else {
            if (
              expanded.includes(0) ||
              expanded.length > 4096 ||
              !Buffer.from(expanded.toString("utf8")).equals(expanded)
            )
              throw new Error("原default global exclude实际native路径不可无损表达");
            globalPath = gitMetadataPath(
              context.layout.originalCwd,
              expanded.toString("utf8"),
              context.layout.originalCwd,
            );
          }
        }
        const routes = this.refs.git.describeMetadataRoutes(context);
        const exclude = routes.exclude(),
          global = globalPath === null ? null : routes.excludes(globalPath);
        const roots: GitIgnoreRoots = Object.freeze({
          context,
          exclude,
          global,
          ignoreCase,
          precomposeUnicode,
          privateExcludesFile: join(
            context.privateView.commonDir,
            "codant-excludes",
            "global-ignore",
          ),
          directory: (repositoryPath: string) => {
            this.assertIgnoreRoots(roots);
            return routes.ignore(context.worktree, repositoryPath);
          },
          assert: () => this.assertIgnoreRoots(roots),
        });
        entry.value = roots;
        this.assertIgnoreRoots(roots);
        return roots;
      }),
    };
    this.#ignoreRoots = entry;
    return entry.original;
  }

  assertIgnoreRoots(roots: GitIgnoreRoots): void {
    const entry = this.#ignoreRoots;
    if (entry === undefined || entry.value !== roots || entry.context !== roots.context)
      throw new Error("原ignore roots并非同Git producer已完成能力");
    this.refs.git.assertContextCurrent(entry.context);
    entry.graph.assertSource(this.refs.git, entry.context, entry.context.layout, entry.parser);
  }

  describeIgnoreRoots(context: GitRepositoryContext): GitIgnoreRoots {
    const roots = this.#ignoreRoots?.value;
    if (roots === undefined || roots.context !== context)
      throw new Error("原ignore bool缺同effective graph roots issuer");
    this.assertIgnoreRoots(roots);
    return roots;
  }

  describeExecutionSemantics(): GitExecutionSemantics {
    const cap = this.#executionSemantics?.cap;
    if (cap === undefined) throw new Error("原execution core语义缺同已完成Graph事实");
    this.assertExecutionSemantics(cap);
    return cap;
  }

  assertExecutionSemantics(cap: GitExecutionSemantics): void {
    const issued = this.#executionSemantics;
    if (issued === undefined || issued.cap !== cap)
      throw new Error("execution semantics不是同Git原Graph签发能力");
    this.refs.git.assertContextCurrent(cap.context);
    issued.graph.assertSource(this.refs.git, cap.context, cap.context.layout, issued.parser);
  }

  finishIgnoreRoots(): Promise<unknown> | undefined {
    return this.#ignoreRoots?.original;
  }

  resolveConfigBoolean(
    context: GitRepositoryContext,
    parent: CapturedGitConfig,
    index: number,
    parser: GitConfigParser,
    key: "core.ignorecase" | "core.precomposeunicode" | "core.filemode" | "core.symlinks",
  ): Promise<boolean> {
    this.refs.git.assertContextCurrent(context);
    if (
      parent.source !== context.layout ||
      parser !== this.refs.versionParser() ||
      !Number.isSafeInteger(index) ||
      index < 0
    )
      throw new Error("原effective boolean缺同context/parser native行");
    const row = this.refs.rows.get(parent)?.[index];
    if (
      row === undefined ||
      row.key !== key ||
      !["core.ignorecase", "core.precomposeunicode", "core.filemode", "core.symlinks"].includes(key)
    )
      throw new Error("原effective boolean缺固定实际core行");
    this.refs.assertRow(row);
    const cached = this.refs.booleans.get(row);
    if (cached !== undefined) return cached;
    const original = Promise.resolve().then(async () => {
      this.refs.git.assertContextCurrent(context);
      this.refs.assertRow(row);
      const result = await this.refs.contextReader().scalar(row.rawValue, "bool", parser);
      this.refs.git.assertContextCurrent(context);
      this.refs.assertRow(row);
      if (
        result === null ||
        (!result.equals(Buffer.from("true")) && !result.equals(Buffer.from("false")))
      )
        throw new Error("原effective boolean实际native结果未知");
      return result.equals(Buffer.from("true"));
    });
    this.refs.booleans.set(row, original);
    return original;
  }

  resolveConfigExcludes(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    index: number,
    parser: GitConfigParser,
    purpose: "core.excludesfile" | "diff.orderfile" | "blame.ignorerevsfile" = "core.excludesfile",
  ): Promise<string | null> {
    const context = this.refs.context();
    if (
      context === undefined ||
      source !== context.layout ||
      parent.source !== source ||
      parser !== this.refs.versionParser() ||
      !Number.isSafeInteger(index) ||
      index < 0
    )
      throw new Error("原excludes路径缺同context/parser实际行身份");
    this.refs.git.assertContextCurrent(context);
    const row = this.refs.rows.get(parent)?.[index];
    if (
      row === undefined ||
      row.key !== purpose ||
      row.rawValue === null ||
      (purpose !== "core.excludesfile" && !this.refs.git.completeConfigRows)
    )
      throw new Error("原core.excludesFile声明缺实际nonnull原值");
    this.refs.assertRow(row);
    const rawValue = row.rawValue;
    const cached = this.refs.excludesPaths.get(row);
    if (cached !== undefined) return cached;
    const original = Promise.resolve().then(async () => {
      this.refs.git.assertContextCurrent(context);
      this.refs.assertRow(row);
      if (rawValue.length === 0) return null;
      const expanded = await this.refs.contextReader().scalar(rawValue, "path", parser);
      if (
        expanded === null ||
        expanded.includes(0) ||
        expanded.length > 4096 ||
        !Buffer.from(expanded.toString("utf8")).equals(expanded)
      )
        throw new Error("原excludesFile插值/UTF8绝对路径未确认");
      this.refs.git.assertContextCurrent(context);
      this.refs.assertRow(row);
      // Both ordinary diff and blame consume these files after Git's worktree-root setup.
      const base =
        purpose === "core.excludesfile" ? context.layout.originalCwd : context.worktree.root;
      if (base === null) throw new Error("普通Git配置文件路径缺实际工作树基准");
      const pathname = gitMetadataPath(base, expanded.toString("utf8"), context.layout.originalCwd);
      if (contains(this.refs.managedRoot(), resolve(pathname), true))
        throw new Error("原excludesFile进入同managed根");
      return pathname;
    });
    this.refs.excludesPaths.set(row, original);
    return original;
  }

  parseCapturedConfig(
    source: GitConfigSource,
    captured: CapturedGitConfig,
    parser: GitConfigParser,
  ): Promise<readonly GitConfigRow[]> {
    this.refs.assertConfigSource(source);
    if (
      captured.source !== source ||
      !isAbsolute(captured.proof.origin) ||
      !Buffer.isBuffer(captured.bytes) ||
      captured.bytes.length !== captured.proof.bytes ||
      captured.bytes.length > 32 * 1024 * 1024 ||
      parser.cwd !== join(this.refs.managedRoot(), "baseline", "config-parser") ||
      parser.ceiling !== join(this.refs.managedRoot(), "baseline")
    )
      throw new Error("原配置/parser并非host固定来源或不得重派");
    const verify = (): void => {
      if (
        captured.proof.present &&
        createHash("sha256").update(captured.bytes).digest("hex") !== captured.proof.sha256
      )
        throw new Error("原RAM配置字节已变化");
      if (
        !captured.proof.present &&
        (captured.bytes.length !== 0 || captured.proof.sha256 !== null)
      )
        throw new Error("原配置缺失事实不一致");
    };
    verify();
    const cached = this.refs.parsing.get(captured);
    if (cached !== undefined) return cached;
    const original = this.refs.reader().rows(source, captured, parser, verify);
    this.refs.parsing.set(captured, original);
    return original;
  }

  prepareConfigRoots(
    source: GitConfigSource,
    common: CapturedGitConfig,
    parser: GitConfigParser,
  ): Promise<GitConfigRoots> {
    this.refs.assertConfigSource(source);
    if (common.source !== source || common.proof.origin !== join(source.commonDir, "config"))
      throw new Error("原config roots缺同源common固定输入");
    const cached = this.refs.roots();
    if (cached !== undefined) {
      if (cached.common !== common || cached.parser !== parser)
        throw new Error("原config roots不得切换捕获或parser");
      return cached.original;
    }
    const verify = (): void => {
      this.refs.assertConfigSource(source);
      parser.assert();
      if (
        common.bytes.length !== common.proof.bytes ||
        (common.proof.present
          ? createHash("sha256").update(common.bytes).digest("hex") !== common.proof.sha256
          : common.bytes.length !== 0 || common.proof.sha256 !== null)
      )
        throw new Error("原common配置RAM字节或缺失证明已变化");
    };
    verify();
    const entry: ConfigRootEntry = {
      common,
      parser,
      sha256: common.proof.sha256,
      original: Promise.resolve().then(async () => {
        const rows = await this.parseCapturedConfig(source, common, parser);
        const counts = { versions: 0, flags: 0 };
        for (const row of rows) {
          if (row.key === "core.repositoryformatversion") counts.versions++;
          if (row.key === "extensions.worktreeconfig") counts.flags++;
        }
        const value = await this.refs.reader().roots(source, common, parser, verify, counts);
        verify();
        entry.value = value;
        return value;
      }),
    };
    this.refs.setRoots(entry);
    return entry.original;
  }

  describeConfigWorktree(source: GitConfigSource, roots: GitConfigRoots): string {
    this.refs.assertConfigSource(source);
    const entry = this.refs.roots();
    if (
      entry === undefined ||
      entry.value !== roots ||
      roots.source !== source ||
      !roots.worktreeConfig ||
      roots.common !== entry.common ||
      (roots.common.proof.present
        ? createHash("sha256").update(roots.common.bytes).digest("hex") !== entry.sha256
        : roots.common.bytes.length !== 0 || entry.sha256 !== null)
    )
      throw new Error("原worktree配置缺已确认同源activation");
    return join(source.gitDir, "config.worktree");
  }

  #includeValue(source: GitConfigSource, parent: CapturedGitConfig, row: number): string {
    this.refs.assertConfigSource(source);
    const declaration = this.refs.rows.get(parent)?.[row];
    if (
      parent.source !== source ||
      !Number.isSafeInteger(row) ||
      row < 0 ||
      declaration === undefined ||
      (declaration.key !== "include.path" &&
        !(
          declaration.rawKey.subarray(0, 10).equals(Buffer.from("includeif.")) &&
          declaration.rawKey.subarray(-5).equals(Buffer.from(".path"))
        )) ||
      declaration.value === null
    )
      throw new Error("Git include 缺同原捕获文件的实际声明");
    this.refs.assertRow(declaration);
    if (
      declaration.rawValue === null ||
      !Buffer.from(declaration.value).equals(declaration.rawValue)
    )
      throw new Error("原include实际raw路径不能无损表达为UTF8文件名");
    if (
      declaration.value.includes("\0") ||
      Buffer.byteLength(declaration.value) > 4096 ||
      Buffer.from(declaration.value).toString("utf8") !== declaration.value
    )
      throw new Error("原Git include声明UTF8或4KiB路径预算未确认");
    return declaration.value;
  }

  route(source: GitConfigSource, parent: CapturedGitConfig, value: string): ConfigIncludeRoute {
    const absolute = gitMetadataPath(dirname(parent.proof.origin), value, this.refs.originalCwd());
    const root = parse(absolute).root;
    const parts = absolute.slice(root.length).split(sep === "/" ? "/" : /[\\/]/);
    let literal = root;
    const directories: string[] = [];
    for (const [index, part] of parts.entries()) {
      if (index > 0 && (part === "." || part === "..")) directories.push(literal);
      literal += (literal.endsWith(sep) ? "" : sep) + part;
    }
    const origin = resolve(absolute);
    if (origin.includes("\0") || Buffer.byteLength(origin) > 4096)
      throw new Error("Git include 原目标路径超预算");
    return Object.freeze({
      origin,
      directories: Object.freeze(directories),
      directoryTarget: value.endsWith(sep) || (sep !== "/" && value.endsWith("/")),
    });
  }

  resolveConfigInclude(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    row: number,
    parser: GitConfigParser,
  ): Promise<ConfigIncludeRoute> {
    const value = this.#includeValue(source, parent, row);
    if (
      parser.cwd !== join(this.refs.managedRoot(), "baseline", "config-parser") ||
      parser.ceiling !== join(this.refs.managedRoot(), "baseline")
    )
      throw new Error("原include parser缺宿主固定来源");
    const cached = this.refs.includes.get(parent)?.get(row);
    if (cached !== undefined) {
      if (cached.parser !== parser) throw new Error("同原include声明不得切换parser能力");
      return cached.original;
    }
    const entry: ConfigIncludeEntry = {
      parser,
      original: this.refs.reader().include(source, parent, value, parser, (route) => {
        entry.route = route;
      }),
    };
    let rows = this.refs.includes.get(parent);
    if (rows === undefined) {
      rows = new Map();
      this.refs.includes.set(parent, rows);
    }
    rows.set(row, entry);
    return entry.original;
  }

  describeConfigInclude(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    row: number,
  ): ConfigIncludeRoute {
    const value = this.#includeValue(source, parent, row);
    if (value.startsWith("~") || value.startsWith("%(prefix)/")) {
      const route = this.refs.includes.get(parent)?.get(row)?.route;
      if (route === undefined) throw new Error("原include路径插值未完成，拒绝按字面路径读取");
      return route;
    }
    return this.route(source, parent, value);
  }
}
