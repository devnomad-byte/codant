/** Host-only frozen Git projections. Native READY proves actual directory capture. */
import { win32 } from "node:path";
import type { GitReadWindowsManifest } from "../ant/git-read-submodules.js";
import type { WorkspaceDiffGitBudget } from "../ant/workspace-diff-git-budget.js";
import type { WindowsGitArtifact } from "./windows-git-artifact.js";
import type { WindowsGitSession } from "./windows-git-session.js";

export type WindowsGitRequest = {
  deadlineUnixMs: number;
  outputLimit: number;
  memoryLimit: number;
  home: string;
  repositories: {
    cwd: string;
    environment: Record<string, string>;
    readRoots: string[];
    aliases: { logical: string; physical: string }[];
    frozen: boolean;
  }[];
  rootRepository: number;
  command: string[];
  input?: string;
};

export function isWindowsGitReadPlatform(): boolean {
  return process.platform === "win32";
}

export type WindowsGitBootstrap = {
  /** Borrowed from the original preparation owner; this scope never closes its FDs. */
  artifact?: WindowsGitArtifact;
  session?: WindowsGitSession;
  repositories: readonly {
    cwd: string;
    environment: Record<string, string>;
    readRoots: readonly string[];
    aliases: readonly { logical: string; physical: string }[];
    frozen: false;
  }[];
  input?: Buffer;
  deadline: number;
  outputLimit: number;
};

function path(value: string): string {
  if (!win32.isAbsolute(value) || value.includes("\0") || Buffer.byteLength(value) > 32768)
    throw new Error("Windows Git读取范围缺规范绝对路径");
  let result = win32.normalize(value).replaceAll("\\", "/");
  if (result.startsWith("//?/UNC/")) result = "//" + result.slice(8);
  else if (result.startsWith("//?/")) result = result.slice(4);
  if (!/^(?:[^/:]+:\/|\/\/[^/]+\/[^/]+\/)/u.test(result))
    throw new Error("Windows Git拒绝设备或整盘读取范围");
  return result.endsWith("/") ? result.slice(0, -1) : result;
}

export class WindowsGitReadScope {
  #prepared = false;
  #closed = false;
  #active = false;
  #usage: number | undefined;
  #allowance = 0;
  readonly #environment: NodeJS.ProcessEnv;

  constructor(
    private readonly options: {
      manifest?: GitReadWindowsManifest;
      bootstrap?: WindowsGitBootstrap;
      /** A frozen query borrows a session without entering the bootstrap read domain. */
      invocationSession?: WindowsGitSession;
      invocationLimits?: { deadline: number; outputLimit: number };
      /** Original Source-owned installation, independent from the preparation session. */
      artifact?: WindowsGitArtifact;
      executable: string;
      environment: NodeJS.ProcessEnv;
      cwd: string;
      guard: () => void;
      budget: WorkspaceDiffGitBudget;
    },
  ) {
    this.#environment = Object.freeze({ ...options.environment });
  }

  get hasActiveWork(): boolean {
    return this.#active;
  }
  get invocationSession(): WindowsGitSession | undefined {
    this.assertCurrent();
    return this.options.invocationSession ?? this.options.bootstrap?.session;
  }
  get preparationSession(): WindowsGitSession | undefined {
    this.assertCurrent();
    return this.options.bootstrap?.session;
  }
  get borrowedArtifact(): WindowsGitArtifact | undefined {
    this.assertCurrent();
    const preparedArtifact = this.options.bootstrap?.artifact;
    if (
      this.options.artifact !== undefined &&
      preparedArtifact !== undefined &&
      this.options.artifact !== preparedArtifact
    )
      throw new Error("Windows Git借用产物不是同原安装能力");
    const artifact = this.options.artifact ?? preparedArtifact;
    if (artifact !== undefined) {
      artifact.assertCurrent();
      if (artifact.binary !== this.options.executable)
        throw new Error("Windows Git借用产物偏离原固定程序");
    }
    return artifact;
  }
  get remainingMs(): number {
    this.assertCurrent();
    // The OS execution owns the whole session; local invocation deadlines must not stop later work.
    const session = this.invocationSession;
    return (
      Math.min(
        this.options.budget.deadline,
        session?.deadline ??
          Math.min(
            this.options.bootstrap?.deadline ?? Infinity,
            this.options.invocationLimits?.deadline ?? Infinity,
          ),
      ) - Date.now()
    );
  }
  get environment(): NodeJS.ProcessEnv {
    this.assertCurrent();
    return this.#environment;
  }
  prepare(): void {
    if (!isWindowsGitReadPlatform() || this.#prepared || this.#closed)
      throw new Error("Windows Git读取范围无法重复准备");
    this.options.guard();
    if (
      this.options.invocationSession !== undefined &&
      (this.options.manifest === undefined ||
        this.options.bootstrap !== undefined ||
        this.options.invocationLimits === undefined)
    )
      throw new Error("冻结Git会话必须有原manifest且不得混用bootstrap");
    if (
      this.options.manifest
        ? this.options.manifest.version !== 1 || this.options.manifest.repositories.length === 0
        : this.options.bootstrap?.repositories.length !== 1
    )
      throw new Error("Windows Git缺完整仓库冻结图");
    this.#prepared = true;
    this.assertCurrent();
  }
  assertCurrent(): void {
    this.options.guard();
    this.options.budget.assertCurrent();
    if (!this.#prepared || this.#closed) throw new Error("Windows Git原范围未准备或已关闭");
  }

  request(command: readonly string[], cwd: string): WindowsGitRequest {
    this.assertCurrent();
    if (
      this.#active ||
      command[0] !== this.options.executable ||
      path(cwd) !== path(this.options.cwd)
    )
      throw new Error("Windows Git命令或工作目录偏离原范围");
    const home = this.#environment.HOME ?? this.#environment.USERPROFILE;
    if (home === undefined) throw new Error("Windows Git缺原宿主HOME身份");
    const inherited: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.#environment))
      if (value !== undefined) inherited[key] = value;
    const repositories = (
      this.options.manifest?.repositories ??
      this.options.bootstrap?.repositories ??
      []
    ).map((repository) => {
      const environment = { ...inherited, ...repository.environment };
      for (const key of [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_CONFIG_GLOBAL",
      ])
        if (environment[key] !== undefined) environment[key] = path(environment[key]);
      environment.HOME = path(home);
      return {
        cwd: path(repository.cwd),
        environment,
        readRoots: repository.readRoots.map(path),
        aliases: repository.aliases.map((alias) => ({
          logical: path(alias.logical),
          physical: path(alias.physical),
        })),
        frozen: this.options.bootstrap === undefined,
      };
    });
    const rootRepository = repositories.findIndex((repository) => repository.cwd === path(cwd));
    const root = repositories[rootRepository];
    if (!root) throw new Error("Windows Git原cwd不在准备表中");
    const empty = root.environment.GIT_CONFIG_GLOBAL;
    const args = command.slice(1).map((argument) => {
      if (argument === "core.attributesFile=NUL") return `core.attributesFile=${empty}`;
      if (argument === "core.hooksPath=NUL") return `core.hooksPath=${empty}`;
      return argument;
    });
    this.#allowance = Math.min(
      this.options.budget.remainingBytes,
      this.options.bootstrap?.outputLimit ?? Infinity,
      this.options.invocationLimits?.outputLimit ?? Infinity,
    );
    this.#usage = undefined;
    this.#active = true;
    return {
      deadlineUnixMs: Math.min(
        this.options.budget.deadline,
        this.options.bootstrap?.deadline ?? Infinity,
        this.options.invocationLimits?.deadline ?? Infinity,
      ),
      outputLimit: this.#allowance,
      memoryLimit: 256 * 1024 * 1024,
      home: path(home),
      repositories,
      rootRepository,
      command: ["git", ...args],
      ...(this.options.bootstrap?.input === undefined
        ? {}
        : { input: this.options.bootstrap.input.toString("base64") }),
    };
  }

  recordUsage(bytes: number): void {
    if (
      !this.#active ||
      this.#usage !== undefined ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > this.#allowance
    )
      throw new Error("Windows Git累计输出回执无效");
    this.#usage = bytes;
  }
  /** Called after the original manager and raw output consumer have settled. */
  accountOutput(delivered: number, chargeExtra?: (bytes: number) => void): void {
    if (!this.#active || this.#usage === undefined || this.#usage < delivered)
      throw new Error("Windows Git缺完整父子输出计量");
    if (chargeExtra) chargeExtra(this.#usage - delivered);
    else this.options.budget.consume(this.#usage - delivered);
    this.#active = false;
  }
  /** Original manager closure must precede releasing this operation's scope. */
  close(): void {
    this.#closed = true;
    this.#active = false;
  }
}
