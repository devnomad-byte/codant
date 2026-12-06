import { createHash } from "node:crypto";

import { assertGitReadOptions } from "./git-read-error.js";
import { fixedGitEnvironment, gitHostPrefix } from "./git-read.js";
import type { GitConfigParser } from "./hunt-git-inputs.js";
import { runHuntGitProcess } from "./hunt-git-process.js";
import type {
  HuntGitReadExecution,
  HuntGitInvocationOwner,
  ProcessOwner,
} from "./hunt-git-process.js";

export type HuntGitVersion = Readonly<{
  raw: string;
  major: number;
  minor: number;
  patch: number;
  vendor: "upstream" | "windows" | "apple";
  windowsOwner: "current" | "linked" | false;
}>;
type ProbeRefs = {
  readExecution?: () => HuntGitReadExecution | undefined;
  assertSettled: () => void;
  guard: (deadline?: number) => void;
  executable: () => string | undefined;
  signal: () => AbortSignal;
  progress: () => void;
  register: (owner: ProcessOwner) => void;
  registerInvocation?: ((owner: HuntGitInvocationOwner) => void) | undefined;
  remaining: () => number;
  consume: (bytes: number) => void;
  deadline: () => number;
  recordProgressFailure: (error: unknown) => void;
};

/** Nonrepository executable facts borrow the original HuntGit child, IO and budgets. */
export class HuntGitProbeReader {
  constructor(private readonly refs: ProbeRefs) {}

  async version(parser: GitConfigParser): Promise<HuntGitVersion> {
    this.refs.assertSettled();
    const deadline = Math.min(this.refs.deadline(), Date.now() + 30_000);
    const env = fixedGitEnvironment();
    env.GIT_CEILING_DIRECTORIES = parser.ceiling;
    const guard = (): void => {
      this.refs.guard(deadline);
      parser.assert();
    };
    guard();
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("原可信Git程序未取得");
    let remaining = 4096;
    const output = await runHuntGitProcess({
      readExecution: this.refs.readExecution?.(),
      executable,
      root: parser.cwd,
      args: ["--version"],
      prefix: gitHostPrefix(),
      env,
      signal: this.refs.signal(),
      guard,
      progress: () => this.refs.progress(),
      register: (owner) => this.refs.register(owner),
      registerInvocation: this.refs.registerInvocation,
      getRemaining: () => Math.min(remaining, this.refs.remaining()),
      consumeBytes: (bytes) => {
        remaining -= bytes;
        this.refs.consume(bytes);
      },
      getDeadline: () => deadline,
      recordProgressFailure: (error) => this.refs.recordProgressFailure(error),
    });
    guard();
    assertGitReadOptions(output.code, output.stderr);
    if (output.code !== 0 || output.stderr !== "" || !output.stdout.endsWith("\n"))
      throw new Error("同可信Git实际版本读取未完成", {
        cause: {
          code: output.code,
          stdoutBytes: Buffer.byteLength(output.stdout),
          stderrBytes: Buffer.byteLength(output.stderr),
          stderrSHA256: createHash("sha256").update(output.stderr).digest("hex"),
        },
      });
    const raw = output.stdout.slice(0, output.stdout.endsWith("\r\n") ? -2 : -1);
    const matched =
      /^git version ([0-9]{1,5})\.([0-9]{1,5})\.([0-9]{1,5})(\.windows\.[0-9]{1,5}| \(Apple Git-[0-9]{1,5}\))?$/u.exec(
        raw,
      );
    if (matched === null)
      throw new Error("同可信Git实际vendor/version能力未识别", {
        cause: {
          reason: "git-version-semantics-required",
          stdoutSHA256: createHash("sha256").update(raw).digest("hex"),
        },
      });
    const major = Number(matched[1]),
      minor = Number(matched[2]),
      patch = Number(matched[3]);
    const vendor = matched[4]?.startsWith(".windows.")
      ? "windows"
      : matched[4] === undefined
        ? "upstream"
        : "apple";
    // Verified Git owner classes: v2.45–49 current membership; v2.50/2.51.2/2.55 linked.
    const windowsOwner =
      this.refs.readExecution?.()?.windowsOwner ??
      (vendor === "windows" && major === 2 && minor >= 45 && minor <= 55
        ? minor < 50
          ? "current"
          : "linked"
        : false);
    return Object.freeze({ raw, major, minor, patch, vendor, windowsOwner });
  }
}
