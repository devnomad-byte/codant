import { createHash } from "node:crypto";

import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import { fixedGitEnvironment, gitHostPrefix } from "./git-read.js";
import type { ConfigIncludeRoute } from "./hunt-git.js";
import { runHuntGitProcess } from "./hunt-git-process.js";
import type {
  HuntGitReadExecution,
  HuntGitInvocationOwner,
  ProcessOwner,
} from "./hunt-git-process.js";
import { gitFormatTypedKeys, validateGitRepositoryFormat } from "./hunt-git-format.js";
import type { GitFormatKey, GitFormatTypedValues, GitRepositoryFormat } from "./hunt-git-format.js";
import type { HuntGitVersion } from "./hunt-git-probe-reader.js";
import type {
  CapturedGitConfig,
  GitConfigParser,
  GitConfigRow,
  GitConfigSource,
  GitConfigRoots,
} from "./hunt-git-inputs.js";

type ConfigReadRefs = {
  readExecution?: () => HuntGitReadExecution | undefined;
  completeConfigRows?: () => boolean;
  workspaceDiffBudget?: () => WorkspaceDiffGitBudget | undefined;
  signal: () => AbortSignal;
  guard: (deadline: number) => void;
  guardCPU: (deadline: number) => void;
  assertConfigSource: (source: GitConfigSource) => void;
  assertSettled: () => void;
  executable: () => string | undefined;
  progress: () => void;
  register: (owner: ProcessOwner) => void;
  registerInvocation?: ((owner: HuntGitInvocationOwner) => void) | undefined;
  recordProgressFailure: (error: unknown) => void;
  saveRows: (captured: CapturedGitConfig, rows: readonly GitConfigRow[]) => void;
  route: (source: GitConfigSource, parent: CapturedGitConfig, value: string) => ConfigIncludeRoute;
  admitRoute: (route: ConfigIncludeRoute) => void;
};

type TypedConfigValues = Readonly<{
  source: GitConfigSource;
  parser: GitConfigParser;
  readExecution: HuntGitReadExecution | undefined;
  executable: string;
  type: "int" | "bool";
  count: number;
  sha256: string;
  values: readonly string[];
}>;

/** Fixed native configuration producers use the original HuntGit state and resource owner. */
export class HuntGitConfigReader {
  readonly #typedValues = new WeakMap<CapturedGitConfig, Map<GitFormatKey, TypedConfigValues>>();

  constructor(private readonly refs: ConfigReadRefs) {}

  #deadline(value: number): number {
    return Math.min(value, this.refs.workspaceDiffBudget?.()?.deadline ?? Infinity);
  }
  #remaining(value: number): number {
    return Math.min(value, this.refs.workspaceDiffBudget?.()?.remainingBytes ?? Infinity);
  }
  #consume(bytes: number): void {
    this.refs.workspaceDiffBudget?.()?.consume(bytes);
  }

  roots(
    source: GitConfigSource,
    common: CapturedGitConfig,
    parser: GitConfigParser,
    verify: () => void,
    counts: { versions: number; flags: number },
  ): Promise<GitConfigRoots> {
    return Promise.resolve().then(async () => {
      const versions = await this.#typed(
        source,
        common,
        parser,
        verify,
        "format-version",
        counts.versions,
      );
      let version = -1;
      for (const value of versions) {
        if (value.length > 11 || !/^-?(?:0|[1-9][0-9]*)$/.test(value))
          throw new Error("原repository format整数或signed32范围未确认");
        const integer = BigInt(value);
        if (integer < -2147483648n || integer > 2147483647n)
          throw new Error("原repository format超Git signed32范围");
        version = Number(integer);
      }
      const flags = await this.#typed(
        source,
        common,
        parser,
        verify,
        "worktree-activation",
        counts.flags,
      );
      let enabled = false;
      for (const value of flags) {
        if (value !== "true" && value !== "false")
          throw new Error("原worktree activation布尔输出未确认");
        enabled = value === "true";
      }
      return Object.freeze({
        source,
        common,
        repositoryFormatVersion: version,
        worktreeConfig: version === -1 ? false : enabled,
      });
    });
  }

  format(
    source: GitConfigSource,
    common: CapturedGitConfig,
    parser: GitConfigParser,
    version: HuntGitVersion,
    rows: readonly GitConfigRow[],
    verify: () => void,
  ): Promise<GitRepositoryFormat> {
    return Promise.resolve().then(async () => {
      this.refs.assertSettled();
      const budget = {
        deadline: Date.now() + 30_000,
        remaining: 32 * 1024 * 1024,
      };
      const guard = (): void => {
        this.refs.guardCPU(budget.deadline);
      };
      guard();
      this.refs.assertConfigSource(source);
      parser.assert();
      verify();
      const keys = gitFormatTypedKeys(version),
        counts = new Map<string, number>();
      for (const row of rows) {
        guard();
        counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
      }
      const values: Partial<Record<GitFormatKey, readonly string[]>> = {};
      for (const key of keys) {
        guard();
        const count = counts.get(key) ?? 0;
        values[key] =
          count === 0
            ? Object.freeze([])
            : await this.#typed(source, common, parser, verify, key, count, budget);
      }
      guard();
      const format = validateGitRepositoryFormat(
        rows,
        Object.freeze(values) as GitFormatTypedValues,
        version,
        guard,
      );
      this.refs.assertConfigSource(source);
      parser.assert();
      verify();
      guard();
      return format;
    });
  }

  async #typed(
    source: GitConfigSource,
    common: CapturedGitConfig,
    parser: GitConfigParser,
    verify: () => void,
    purpose: "format-version" | "worktree-activation" | GitFormatKey,
    count: number,
    budget = { deadline: Date.now() + 30_000, remaining: 32 * 1024 * 1024 },
  ): Promise<readonly string[]> {
    const key: GitFormatKey =
      purpose === "format-version"
        ? "core.repositoryformatversion"
        : purpose === "worktree-activation"
          ? "extensions.worktreeconfig"
          : purpose;
    if (
      ![
        "core.repositoryformatversion",
        "extensions.worktreeconfig",
        "core.bare",
        "extensions.preciousobjects",
        "extensions.relativeworktrees",
        "extensions.submodulepathconfig",
      ].includes(key)
    )
      throw new Error("原格式读取目的未确认");
    this.refs.assertSettled();
    verify();
    const deadline = this.#deadline(budget.deadline);
    const env = fixedGitEnvironment();
    env.GIT_CEILING_DIRECTORIES = parser.ceiling;
    const guard = (): void => {
      this.refs.guard(deadline);
      this.refs.assertConfigSource(source);
      parser.assert();
    };
    guard();
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("原可信Git未取得");
    const readExecution = this.refs.readExecution?.();
    const type = key === "core.repositoryformatversion" ? "int" : "bool";
    const sha256 = createHash("sha256").update(common.bytes).digest("hex");
    const cached = this.#typedValues.get(common)?.get(key);
    if (
      cached !== undefined &&
      cached.source === source &&
      cached.parser === parser &&
      cached.readExecution === readExecution &&
      cached.executable === executable &&
      cached.type === type &&
      cached.count === count
    ) {
      readExecution?.assertExecutable();
      if (readExecution !== undefined && executable !== readExecution.executable)
        throw new Error("普通Git准备程序偏离原固定helper");
      guard();
      verify();
      this.refs.assertSettled();
      if (
        cached.sha256 !== sha256 ||
        createHash("sha256").update(common.bytes).digest("hex") !== cached.sha256
      )
        throw new Error("原已验证typed捕获字节发生变化");
      return cached.values;
    }
    const output = await runHuntGitProcess({
      readExecution,
      executable,
      root: parser.cwd,
      args: [
        "config",
        "--no-includes",
        "--file",
        "-",
        "--null",
        "--type=" + type,
        "--get-all",
        key,
      ],
      prefix: gitHostPrefix(),
      env,
      signal: this.refs.signal(),
      guard,
      progress: () => this.refs.progress(),
      register: (owner) => this.refs.register(owner),
      registerInvocation: this.refs.registerInvocation,
      getRemaining: () => this.#remaining(budget.remaining),
      consumeBytes: (bytes) => {
        budget.remaining -= bytes;
        this.#consume(bytes);
      },
      getDeadline: () => deadline,
      recordProgressFailure: (error) => this.refs.recordProgressFailure(error),
      configInput: { bytes: common.bytes, checkCwd: parser.check },
    });
    guard();
    verify();
    if (
      (output.code !== 0 && output.code !== 1) ||
      output.stderr !== "" ||
      (output.code === 1 && output.stdout !== "")
    )
      throw new Error("原固定格式类型校验未完成", {
        cause: {
          code: output.code,
          stdoutBytes: Buffer.byteLength(output.stdout),
          stderrBytes: Buffer.byteLength(output.stderr),
          stderrSHA256: createHash("sha256").update(output.stderr).digest("hex"),
        },
      });
    if (output.stdout !== "" && !output.stdout.endsWith("\0"))
      throw new Error("原格式输出缺完整NUL记录");
    const values = output.stdout === "" ? [] : output.stdout.slice(0, -1).split("\0");
    if (
      values.length !== count ||
      values.length > 100_000 ||
      (output.code === 0 && values.length === 0)
    )
      throw new Error("原格式全部出现值与实际捕获记录不一致");
    guard();
    verify();
    this.refs.assertSettled();
    if (createHash("sha256").update(common.bytes).digest("hex") !== sha256)
      throw new Error("原typed读取捕获字节发生变化");
    const immutable = Object.freeze(values);
    const entries = this.#typedValues.get(common) ?? new Map<GitFormatKey, TypedConfigValues>();
    entries.set(
      key,
      Object.freeze({
        source,
        parser,
        readExecution,
        executable,
        type,
        count,
        sha256,
        values: immutable,
      }),
    );
    this.#typedValues.set(common, entries);
    return immutable;
  }

  rows(
    source: GitConfigSource,
    captured: CapturedGitConfig,
    parser: GitConfigParser,
    verify: () => void,
  ): Promise<readonly GitConfigRow[]> {
    return Promise.resolve().then(async () => {
      this.refs.assertSettled();
      const deadline = this.#deadline(Date.now() + 30_000),
        env = fixedGitEnvironment();
      env.GIT_CEILING_DIRECTORIES = parser.ceiling;
      const guard = (): void => {
        this.refs.guard(deadline);
        this.refs.assertConfigSource(source);
        parser.assert();
      };
      guard();
      const executable = this.refs.executable();
      if (executable === undefined) throw new Error("原可信Git未取得");
      let remaining = 32 * 1024 * 1024;
      const pattern =
        "^(core\\.(repositoryformatversion|bare|worktree|ignorecase|precomposeunicode|excludesfile|filemode|symlinks)|extensions\\..*|include\\.path|includeif\\..*\\.path|remote\\..*\\.url)$";
      const matcher = new RegExp(pattern);
      const complete = this.refs.completeConfigRows?.() === true;
      const output = await runHuntGitProcess({
        readExecution: this.refs.readExecution?.(),
        executable,
        root: parser.cwd,
        args: [
          "config",
          "--no-includes",
          "--file",
          "-",
          "--null",
          ...(complete ? ["--list"] : ["--get-regexp", pattern]),
        ],
        prefix: gitHostPrefix(),
        env,
        signal: this.refs.signal(),
        guard,
        progress: () => this.refs.progress(),
        register: (owner) => {
          this.refs.register(owner);
        },
        registerInvocation: this.refs.registerInvocation,
        getRemaining: () => this.#remaining(remaining),
        consumeBytes: (bytes) => {
          remaining -= bytes;
          this.#consume(bytes);
        },
        getDeadline: () => deadline,
        recordProgressFailure: (error) => {
          this.refs.recordProgressFailure(error);
        },
        configInput: { bytes: captured.bytes, checkCwd: parser.check },
        rawConfigOutput: true,
      });
      guard();
      verify();
      const raw = output.stdoutBytes;
      if (
        (output.code !== 0 && output.code !== 1) ||
        output.stderrBytes.length !== 0 ||
        (output.code === 1 && raw.length !== 0)
      )
        throw new Error("捕获配置固定解析未完成", {
          cause: {
            code: output.code,
            stderrBytes: output.stderrBytes.length,
            stderrSHA256: createHash("sha256").update(output.stderrBytes).digest("hex"),
          },
        });
      const rows: GitConfigRow[] = [];
      let offset = 0;
      while (offset < raw.length) {
        this.refs.guardCPU(deadline);
        const nul = raw.indexOf(0, offset);
        if (nul < 0 || rows.length >= 100_000)
          throw new Error("原配置解析记录边界或10万记录预算未确认");
        const record = raw.subarray(offset, nul),
          lf = record.indexOf(10);
        const rawKey = Buffer.from(lf < 0 ? record : record.subarray(0, lf));
        const rawValue = lf < 0 ? null : Buffer.from(record.subarray(lf + 1));
        // Projection is for known key classification; predicates and paths consume exact bytes.
        const key = rawKey.toString("utf8"),
          value = rawValue?.toString("utf8") ?? null;
        if (!complete && !matcher.test(key)) throw new Error("原配置解析未保固定读取key边界");
        rows.push({ key, value, rawKey, rawValue });
        offset = nul + 1;
      }
      guard();
      verify();
      const originalRows = Object.freeze(rows.map((row) => Object.freeze(row)));
      this.refs.saveRows(captured, originalRows);
      return originalRows;
    });
  }

  include(
    source: GitConfigSource,
    parent: CapturedGitConfig,
    value: string,
    parser: GitConfigParser,
    saveRoute: (route: ConfigIncludeRoute) => void,
  ): Promise<ConfigIncludeRoute> {
    return Promise.resolve().then(async () => {
      let expanded = value;
      if (value.startsWith("~") || value.startsWith("%(prefix)/")) {
        this.refs.assertSettled();
        const deadline = this.#deadline(Date.now() + 30_000),
          env = fixedGitEnvironment();
        env.GIT_CEILING_DIRECTORIES = parser.ceiling;
        const guard = (): void => {
          this.refs.guard(deadline);
          this.refs.assertConfigSource(source);
          parser.assert();
        };
        guard();
        const executable = this.refs.executable();
        if (executable === undefined) throw new Error("原可信Git未取得");
        // Serialize only one already parsed value; never reinterpret include or optional directives.
        const escaped = value.replace(/[\\"\n\t\b]/g, (character) => {
          switch (character) {
            case "\\":
              return "\\\\";
            case '"':
              return '\\"';
            case "\n":
              return "\\n";
            case "\t":
              return "\\t";
            case "\b":
              return "\\b";
            default:
              throw new Error("原scalar序列化字符未确认");
          }
        });
        const bytes = Buffer.from('[codantcaptured]\npath = "' + escaped + '"\n');
        let remaining = 64 * 1024;
        const output = await runHuntGitProcess({
          readExecution: this.refs.readExecution?.(),
          executable,
          root: parser.cwd,
          args: [
            "config",
            "--no-includes",
            "--file",
            "-",
            "--null",
            "--type=path",
            "--get",
            "codantcaptured.path",
          ],
          prefix: gitHostPrefix(),
          env,
          signal: this.refs.signal(),
          guard,
          progress: () => this.refs.progress(),
          register: (owner) => {
            this.refs.register(owner);
          },
          registerInvocation: this.refs.registerInvocation,
          getRemaining: () => this.#remaining(remaining),
          consumeBytes: (count) => {
            remaining -= count;
            this.#consume(count);
          },
          getDeadline: () => deadline,
          recordProgressFailure: (error) => {
            this.refs.recordProgressFailure(error);
          },
          configInput: { bytes, checkCwd: parser.check },
        });
        guard();
        if (
          output.code !== 0 ||
          output.stderr !== "" ||
          !output.stdout.endsWith("\0") ||
          output.stdout.indexOf("\0") !== output.stdout.length - 1 ||
          Buffer.byteLength(output.stdout) > 4097
        )
          throw new Error("原include固定路径插值未完成", {
            cause: {
              code: output.code,
              stdoutBytes: Buffer.byteLength(output.stdout),
              stderrBytes: Buffer.byteLength(output.stderr),
              stderrSHA256: createHash("sha256").update(output.stderr).digest("hex"),
            },
          });
        expanded = output.stdout.slice(0, -1);
      }
      this.refs.assertConfigSource(source);
      const route = this.refs.route(source, parent, expanded);
      this.refs.admitRoute(route);
      saveRoute(route);
      return route;
    });
  }
}
