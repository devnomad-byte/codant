import { createHash } from "node:crypto";
import { isAbsolute, join, sep } from "node:path";

import { filesystemPathKey } from "../platform.js";
import { fixedGitEnvironment, gitHostPrefix } from "./git-read.js";
import type { GitPrivateView } from "./hunt-git-context.js";
import type { GitConfigParser } from "./hunt-git-inputs.js";
import { runHuntGitProcess } from "./hunt-git-process.js";
import type {
  HuntGitReadExecution,
  HuntGitInvocationOwner,
  ProcessOwner,
} from "./hunt-git-process.js";

type ContextReadRefs = {
  readExecution?: () => HuntGitReadExecution | undefined;
  executable: () => string | undefined;
  signal: () => AbortSignal;
  guard: () => void;
  guardCPU: () => void;
  deadline: () => number;
  remaining: () => number;
  consume: (bytes: number) => void;
  settled: () => void;
  verifySource: () => Promise<void>;
  progress: () => void;
  register: (owner: ProcessOwner) => void;
  registerInvocation?: ((owner: HuntGitInvocationOwner) => void) | undefined;
  recordProgressFailure: (error: unknown) => void;
};
export type GitContextReadPurpose =
  "storage" | "backend" | "worktree" | "prefix" | "symbolic-one" | "symbolic-final" | "oid";
export type GitContextReadOutput = Readonly<{ code: number; bytes: Buffer }>;

/** All producers register the same child/pipe/stdin obligations in the original HuntGit owner. */
export class HuntGitContextReader {
  constructor(private readonly refs: ContextReadRefs) {}

  async checkReference(raw: Buffer, onelevel: boolean, parser: GitConfigParser): Promise<boolean> {
    this.refs.guard();
    this.refs.settled();
    parser.assert();
    if (
      !Buffer.isBuffer(raw) ||
      raw.length === 0 ||
      raw.length > 4096 ||
      raw.includes(0) ||
      raw.readUInt8(0) === 45 ||
      !Buffer.from(raw.toString("utf8")).equals(raw)
    )
      return false;
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("原refname producer缺可信Git");
    const env = fixedGitEnvironment();
    env.GIT_CEILING_DIRECTORIES = parser.ceiling;
    const output = await runHuntGitProcess({
      readExecution: this.refs.readExecution?.(),
      executable,
      root: parser.cwd,
      args: ["check-ref-format", ...(onelevel ? ["--allow-onelevel"] : []), raw.toString("utf8")],
      prefix: gitHostPrefix(),
      env,
      signal: this.refs.signal(),
      guard: () => {
        this.refs.guard();
        parser.assert();
      },
      progress: () => this.refs.progress(),
      register: (owner) => this.refs.register(owner),
      registerInvocation: this.refs.registerInvocation,
      getRemaining: () => this.refs.remaining(),
      consumeBytes: (bytes) => this.refs.consume(bytes),
      getDeadline: () => this.refs.deadline(),
      recordProgressFailure: (error) => this.refs.recordProgressFailure(error),
      configInput: { bytes: Buffer.alloc(0), checkCwd: parser.check },
      rawConfigOutput: true,
    });
    this.refs.guard();
    parser.assert();
    if (
      (output.code !== 0 && output.code !== 1) ||
      output.stdoutBytes.length !== 0 ||
      output.stderrBytes.length !== 0
    )
      throw new Error("原refname语法producer未知结果", {
        cause: {
          code: output.code,
          stdoutBytes: output.stdoutBytes.length,
          stderrBytes: output.stderrBytes.length,
          stderrSHA256: createHash("sha256").update(output.stderrBytes).digest("hex"),
        },
      });
    return output.code === 0;
  }

  async scalar(
    raw: Buffer | null,
    purpose: "path" | "bool",
    parser: GitConfigParser,
  ): Promise<Buffer | null> {
    this.refs.guard();
    this.refs.settled();
    parser.assert();
    if (raw !== null && (raw.length > 32 * 1024 * 1024 || raw.includes(0)))
      throw new Error("原scalar字节预算或NUL无效");
    const prefix = Buffer.from("[codantcaptured]\nvalue"),
      suffix = Buffer.from("\n");
    const escapes = (byte: number): boolean =>
      byte === 10 || byte === 9 || byte === 8 || byte === 92 || byte === 34;
    let length = prefix.length + suffix.length + (raw === null ? 0 : 5);
    if (raw !== null)
      for (let i = 0; i < raw.length; i++) {
        if ((i & 65535) === 0) this.refs.guardCPU();
        length += escapes(raw.readUInt8(i)) ? 2 : 1;
        if (length > 32 * 1024 * 1024) throw new Error("原scalar序列化32MiB预算耗尽，未截断");
      }
    const input = Buffer.alloc(length);
    let offset = prefix.copy(input);
    if (raw !== null) {
      offset += Buffer.from(' = "').copy(input, offset);
      for (let i = 0; i < raw.length; i++) {
        if ((i & 65535) === 0) this.refs.guardCPU();
        const byte = raw.readUInt8(i);
        if (escapes(byte)) {
          input[offset++] = 92;
          input[offset++] = byte === 10 ? 110 : byte === 9 ? 116 : byte === 8 ? 98 : byte;
        } else input[offset++] = byte;
      }
      input[offset++] = 34;
    }
    suffix.copy(input, offset);
    await this.refs.verifySource();
    parser.assert();
    const env = fixedGitEnvironment();
    env.GIT_CEILING_DIRECTORIES = parser.ceiling;
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("原scalar缺可信Git");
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
        "--type=" + purpose,
        "--get",
        "codantcaptured.value",
      ],
      prefix: gitHostPrefix(),
      env,
      signal: this.refs.signal(),
      guard: () => {
        this.refs.guard();
        parser.assert();
      },
      progress: () => this.refs.progress(),
      register: (owner) => this.refs.register(owner),
      registerInvocation: this.refs.registerInvocation,
      getRemaining: () => this.refs.remaining(),
      consumeBytes: (bytes) => this.refs.consume(bytes),
      getDeadline: () => this.refs.deadline(),
      recordProgressFailure: (error) => this.refs.recordProgressFailure(error),
      configInput: { bytes: input, checkCwd: parser.check },
      rawConfigOutput: true,
    });
    this.refs.guard();
    parser.assert();
    await this.refs.verifySource();
    const interpolationFailure = Buffer.from("fatal: failed to expand user dir in: '");
    // Only this exact interpolation failure is a Git condition literal fallback; all unknown native errors remain failures.
    if (
      purpose === "path" &&
      output.code === 128 &&
      output.stdoutBytes.length === 0 &&
      output.stderrBytes.subarray(0, interpolationFailure.length).equals(interpolationFailure)
    )
      return null;
    if (
      output.code !== 0 ||
      output.stderrBytes.length !== 0 ||
      output.stdoutBytes.length === 0 ||
      output.stdoutBytes[output.stdoutBytes.length - 1] !== 0 ||
      output.stdoutBytes.subarray(0, -1).includes(0)
    )
      throw new Error("原scalar producer未知结果", {
        cause: {
          purpose,
          code: output.code,
          stdoutBytes: output.stdoutBytes.length,
          stderrBytes: output.stderrBytes.length,
          stderrSHA256: createHash("sha256").update(output.stderrBytes).digest("hex"),
        },
      });
    return Buffer.from(output.stdoutBytes.subarray(0, -1));
  }

  expand(raw: Buffer, parser: GitConfigParser): Promise<Buffer | null> {
    return this.scalar(raw, "path", parser);
  }

  async recognizeNested(view: GitPrivateView, path: string): Promise<boolean> {
    this.refs.guard();
    view.assertCurrent();
    if (
      !isAbsolute(path) ||
      !path.startsWith(view.worktree + sep) ||
      !path.endsWith(sep + ".git") ||
      path.includes("\0") ||
      Buffer.byteLength(path) > 4096
    )
      throw new Error("原nested native参数缺同固定private marker");
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("原nested native缺可信Git");
    const env = fixedGitEnvironment();
    env.GIT_DIR = view.gitDir;
    env.GIT_WORK_TREE = view.worktree;
    env.GIT_CEILING_DIRECTORIES = view.worktree;
    env.LC_ALL = "C";
    await this.refs.verifySource();
    await view.checkCurrent();
    // The interactive ignore producer can be live; this exact child retains its own original close proof.
    const output = await runHuntGitProcess({
      readExecution: this.refs.readExecution?.(),
      executable,
      root: view.worktree,
      args: ["rev-parse", "--resolve-git-dir", path],
      prefix: gitHostPrefix(),
      env,
      signal: this.refs.signal(),
      guard: () => {
        this.refs.guard();
        view.assertCurrent();
      },
      progress: () => this.refs.progress(),
      register: (owner) => this.refs.register(owner),
      registerInvocation: this.refs.registerInvocation,
      getRemaining: () => this.refs.remaining(),
      consumeBytes: (bytes) => this.refs.consume(bytes),
      getDeadline: () => this.refs.deadline(),
      recordProgressFailure: (error) => this.refs.recordProgressFailure(error),
      configInput: { bytes: Buffer.alloc(0), checkCwd: view.checkCwd },
      rawConfigOutput: true,
    });
    await this.refs.verifySource();
    await view.checkCurrent();
    this.refs.guard();
    if (
      output.code === 128 &&
      output.stdoutBytes.length === 0 &&
      output.stderrBytes.equals(Buffer.from("fatal: not a gitdir '" + path + "'\n"))
    )
      return false;
    const text = output.stdoutBytes.toString("utf8"),
      body = text.endsWith("\r\n")
        ? text.slice(0, -2)
        : text.endsWith("\n")
          ? text.slice(0, -1)
          : null;
    if (
      output.code !== 0 ||
      output.stderrBytes.length !== 0 ||
      body === null ||
      !Buffer.from(text).equals(output.stdoutBytes) ||
      filesystemPathKey(body) !== filesystemPathKey(path)
    )
      throw new Error("原nested native recognition结果未确认");
    return true;
  }

  async read(
    view: GitPrivateView,
    purpose: GitContextReadPurpose,
    name = "HEAD",
  ): Promise<GitContextReadOutput> {
    this.refs.guard();
    this.refs.settled();
    view.assert();
    const argumentsByPurpose: Record<GitContextReadPurpose, string[]> = {
      storage: ["rev-parse", "--show-object-format=storage"],
      backend: ["rev-parse", "--show-ref-format"],
      worktree: ["rev-parse", "--show-toplevel"],
      prefix: ["rev-parse", "--show-prefix"],
      "symbolic-one": ["symbolic-ref", "--quiet", "--no-recurse", name],
      "symbolic-final": ["symbolic-ref", "--quiet", "HEAD"],
      oid: ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD"],
    };
    if (
      !Object.hasOwn(argumentsByPurpose, purpose) ||
      name === "" ||
      name.length > 4096 ||
      name.includes("\0") ||
      name.startsWith("-")
    )
      throw new Error("私有metadata固定purpose/name未确认");
    const env = fixedGitEnvironment();
    env.GIT_DIR = view.gitDir;
    env.GIT_COMMON_DIR = view.commonDir;
    env.GIT_WORK_TREE = view.worktree;
    env.GIT_INDEX_FILE = join(view.gitDir, "index");
    env.GIT_OBJECT_DIRECTORY = join(view.commonDir, "objects");
    env.GIT_CEILING_DIRECTORIES = view.worktree;
    const check = async (): Promise<void> => {
      this.refs.guard();
      await this.refs.verifySource();
      await view.check();
      this.refs.guard();
      view.assert();
    };
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("原私有metadata producer缺可信Git");
    const output = await runHuntGitProcess({
      readExecution: this.refs.readExecution?.(),
      executable,
      root: view.cwd,
      args: argumentsByPurpose[purpose],
      prefix: gitHostPrefix(),
      env,
      signal: this.refs.signal(),
      guard: () => {
        this.refs.guard();
        view.assert();
      },
      progress: () => this.refs.progress(),
      register: (owner) => this.refs.register(owner),
      registerInvocation: this.refs.registerInvocation,
      getRemaining: () => this.refs.remaining(),
      consumeBytes: (bytes) => this.refs.consume(bytes),
      getDeadline: () => this.refs.deadline(),
      recordProgressFailure: (error) => this.refs.recordProgressFailure(error),
      configInput: { bytes: Buffer.alloc(0), checkCwd: check },
      rawConfigOutput: true,
    });
    await check();
    if (
      (output.code !== 0 && output.code !== 1) ||
      output.stderrBytes.length !== 0 ||
      (output.code === 1 && output.stdoutBytes.length !== 0)
    )
      throw new Error("私有metadata读取未知结果", {
        cause: {
          purpose,
          code: output.code,
          stdoutBytes: output.stdoutBytes.length,
          stderrBytes: output.stderrBytes.length,
          stderrSHA256: createHash("sha256").update(output.stderrBytes).digest("hex"),
        },
      });
    return Object.freeze({ code: output.code, bytes: output.stdoutBytes });
  }
}
