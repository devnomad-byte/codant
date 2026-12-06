import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

import { nativeExecutableBits } from "../platform.js";
export type ProcessOwner = {
  closed: Promise<void>;
  settled: boolean;
  cause?: unknown;
  stop: () => void;
};

/** A WASI invocation boundary, never proof that its original OS Job has closed. */
export type HuntGitInvocationOwner = {
  completion: Promise<void>;
  /** Original InvocationDone and this invocation's accepted IO callbacks completed. */
  completed: boolean;
  /** Interrupted invocation: only confirmed original OS/Job/pipe/IO closure permits this. */
  aborted: boolean;
  cause?: unknown;
  stop: () => void;
};

export type HuntGitProcessOutput = {
  code: number | null;
  stdout: string;
  stderr: string;
  stdoutBytes: Buffer;
  stderrBytes: Buffer;
};

/** The ordinary-read path borrows its original sandbox manager and fixed helper. */
export interface HuntGitReadExecution {
  readonly executable: string;
  readonly windowsOwner: "current" | "linked" | false;
  /** Source IO checks the original owner/budget, not the separate installed helper inventory. */
  assertCurrent(): void;
  /** Actual helper use and result delivery require its complete original integrity check. */
  assertExecutable(): void;
  run(request: HuntGitReadRequest): Promise<HuntGitProcessOutput>;
}

export type HuntGitReadRequest = {
  executable: string;
  root: string;
  args: string[];
  prefix: string[];
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  guard: () => void;
  progress: () => void;
  register: (owner: ProcessOwner) => void;
  registerInvocation?: ((owner: HuntGitInvocationOwner) => void) | undefined;
  getRemaining: () => number;
  consumeBytes: (bytes: number) => void;
  getDeadline: () => number;
  recordProgressFailure: (error: unknown) => void;
  configInput?: { bytes: Buffer; checkCwd: () => Promise<void> };
  rawConfigOutput?: true;
  /** Original bounded stdout consumer; its Promise is part of invocation settlement. */
  accept?: ((raw: Buffer) => Promise<void>) | undefined;
};

export type HuntGitStdinProducer = {
  purpose?: "candidate-patch";
  pump: (write: (bytes: Buffer) => Promise<void>) => Promise<void>;
  checkCwd: () => Promise<void>;
  abort: (error: unknown) => void;
};

/** Fixed callers retain the original process, pipes and accepted output obligations. */
export async function runHuntGitProcess(
  deps: HuntGitReadRequest & {
    readExecution?: HuntGitReadExecution | undefined;
    stdinProducer?: HuntGitStdinProducer;
  },
): Promise<HuntGitProcessOutput> {
  if (deps.readExecution !== undefined) {
    if (deps.stdinProducer !== undefined)
      throw new Error("普通Git只读准备端口不接收交互或写执行producer");
    deps.readExecution.assertExecutable();
    if (deps.executable !== deps.readExecution.executable)
      throw new Error("普通Git准备程序偏离原固定helper");
    return deps.readExecution.run(deps);
  }
  const { executable, root, args, prefix, env } = deps;
  const configInput = deps.configInput,
    stdinProducer = deps.stdinProducer;
  if (configInput !== undefined && stdinProducer !== undefined)
    throw new Error("原stdin不允许同时配置captured config和交互producer");
  if (stdinProducer !== undefined && deps.accept === undefined)
    throw new Error("原交互producer缺同owner已受理stdout回包");
  const checkInputCwd = configInput?.checkCwd ?? stdinProducer?.checkCwd;
  if (checkInputCwd !== undefined) await checkInputCwd();
  deps.guard();
  let environment = env;
  const gitDir = env.GIT_DIR;
  if (!nativeExecutableBits() && isAbsolute(root) && gitDir !== undefined && isAbsolute(gitDir)) {
    try {
      const cwdFacts = lstatSync(root),
        gitFacts = lstatSync(gitDir);
      if (
        cwdFacts.isDirectory() &&
        !cwdFacts.isSymbolicLink() &&
        gitFacts.isDirectory() &&
        !gitFacts.isSymbolicLink() &&
        realpathSync.native(root) === root &&
        realpathSync.native(gitDir) === gitDir
      ) {
        // Git for Windows rejects a long GIT_DIR before reading repository configuration.
        const compact = relative(root, gitDir).split(sep).join("/") || ".";
        if (!isAbsolute(compact) && Buffer.byteLength(compact) < Buffer.byteLength(gitDir))
          environment = { ...env, GIT_DIR: compact };
      }
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        (error.code !== "ENOENT" && error.code !== "ENOTDIR")
      )
        throw error;
    }
    deps.guard();
  }
  const child = spawn(executable, [...prefix, ...args], {
    cwd: root,
    env: environment,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let resolveClosed!: () => void, resolveFailure!: () => void;
  const closed = new Promise<void>((done) => {
    resolveClosed = done;
  });
  const failureFact = new Promise<void>((done) => {
    resolveFailure = done;
  });
  let processClosed = false,
    stdinClosed = false,
    stdoutClosed = false,
    stderrClosed = false;
  let callbacks = 0,
    stopped = false,
    failed = false,
    cause: unknown,
    code: number | null = null,
    reading = false,
    outputEnded = false;
  const secondary: unknown[] = [],
    stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  let configDiagnostics = 64 * 1024;
  let inputPumpComplete = stdinProducer === undefined;
  const owner: ProcessOwner = {
    closed,
    settled: false,
    stop: () => fail(new Error("原Git准备收束请求")),
  };
  deps.register(owner);
  const fail = (error: unknown): void => {
    if (!failed) {
      failed = true;
      cause = error;
      owner.cause = error;
      resolveFailure();
      if (stdinProducer !== undefined) {
        try {
          stdinProducer.abort(error);
        } catch (abortError) {
          if (secondary.length < 16) secondary.push(abortError);
        }
      }
    } else if (error !== cause && secondary.length < 16) secondary.push(error);
    clearTimeout(timer);
    if (!stopped && !processClosed) {
      stopped = true;
      try {
        child.kill();
      } catch (error) {
        secondary.push(error);
      }
    }
  };
  const checkClosed = (): void => {
    if (
      !owner.settled &&
      processClosed &&
      stdinClosed &&
      stdoutClosed &&
      stderrClosed &&
      callbacks === 0
    ) {
      if (deps.accept !== undefined && !outputEnded && !failed)
        fail(new Error("原Git清单stdout未正常END，不把close当完整输出"));
      owner.settled = true;
      clearTimeout(timer);
      deps.signal.removeEventListener("abort", abort);
      child.removeListener("error", fail);
      for (const pipe of [child.stdin, child.stdout, child.stderr])
        pipe.removeListener("error", fail);
      resolveClosed();
      try {
        deps.progress();
      } catch (error) {
        deps.recordProgressFailure(error);
      }
    }
  };
  const data = (target: Buffer[], bytes: Buffer): void => {
    if (failed) return;
    if (!Buffer.isBuffer(bytes) || bytes.length > deps.getRemaining()) {
      fail(
        new Error(
          configInput === undefined
            ? "原Git元数据累计超过4MiB或非原字节，未截断"
            : "原捕获配置解析输出预算超限或非原字节，未截断",
        ),
      );
      return;
    }
    if (configInput !== undefined && target === stderr) {
      if (bytes.length > configDiagnostics) {
        fail(new Error("原配置解析诊断超过64KiB预算"));
        return;
      }
      configDiagnostics -= bytes.length;
    }
    deps.consumeBytes(bytes.length);
    target.push(Buffer.from(bytes));
  };
  const abort = (): void => fail(deps.signal.reason);
  const read = async (): Promise<void> => {
    const accept = deps.accept;
    if (reading || failed || outputEnded || owner.settled || accept === undefined) return;
    reading = true;
    callbacks++;
    try {
      for (;;) {
        if (failed || outputEnded) break;
        deps.guard();
        const bytes: unknown = child.stdout.read(Math.min(64 * 1024, child.stdout.readableLength));
        if (bytes === null) break;
        if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 64 * 1024)
          throw new Error("原Git清单逐读不是有界原字节");
        const original = accept(bytes);
        await original;
      }
    } catch (error) {
      fail(error);
    } finally {
      callbacks--;
      reading = false;
      checkClosed();
    }
  };
  child.on("error", fail);
  child.once("close", (exitCode) => {
    processClosed = true;
    code = exitCode;
    if (stdinProducer !== undefined && !inputPumpComplete && !failed)
      fail(
        new Error("原交互Git提前child CLOSE，拒绝尚待回包的pump", {
          cause: { code: exitCode },
        }),
      );
    checkClosed();
  });
  child.stdin.on("error", fail);
  child.stdout.on("error", fail);
  child.stderr.on("error", fail);
  child.stdin.once("close", () => {
    stdinClosed = true;
    checkClosed();
  });
  child.stdout.once("close", () => {
    stdoutClosed = true;
    if (stdinProducer !== undefined && !outputEnded && !failed)
      fail(new Error("原交互Git stdout CLOSE缺正常END，拒绝尚待回包的pump"));
    checkClosed();
  });
  child.stderr.once("close", () => {
    stderrClosed = true;
    checkClosed();
  });
  if (deps.accept === undefined) child.stdout.on("data", (bytes: Buffer) => data(stdout, bytes));
  else {
    child.stdout.on("readable", () => {
      void read();
    });
    child.stdout.once("end", () => {
      outputEnded = true;
      if (stdinProducer !== undefined && !inputPumpComplete && !failed)
        fail(new Error("原交互Git stdout提前END，拒绝尚待回包的pump"));
      checkClosed();
    });
  }
  child.stderr.on("data", (bytes: Buffer) => data(stderr, bytes));
  deps.signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => fail(new Error("原Git准备超过30秒预算")),
    Math.max(1, deps.getDeadline() - Date.now()),
  );
  // Empty input needs only the already-completed pre-spawn cwd check. A second
  // asynchronous check would race commands that finish without consuming stdin.
  if (
    (configInput === undefined || configInput.bytes.length === 0) &&
    stdinProducer === undefined
  ) {
    try {
      deps.guard(); // All original entities are owned before stdin admission.
      callbacks++;
      child.stdin.end((error?: Error | null) => {
        callbacks--;
        if (error !== undefined && error !== null) fail(error);
        checkClosed();
      });
    } catch (error) {
      fail(error);
    }
  } else {
    callbacks++; // Original accepted whole pump is distinct from each write/end callback.
    let acceptingInput = true,
      writing = false,
      inputBytes = 0;
    const write = async (raw: Buffer): Promise<void> => {
      if (!acceptingInput || writing || failed) throw cause ?? new Error("原stdin写入已结束或重入");
      if (
        !Buffer.isBuffer(raw) ||
        raw.length < 1 ||
        raw.length > 64 * 1024 ||
        inputBytes + raw.length >
          (stdinProducer?.purpose === "candidate-patch" ? 128 * 1024 * 1024 : 32 * 1024 * 1024)
      )
        throw new Error("原stdin不是64KiB有界字节或累计超过原用途预算（patch128MiB，其它32MiB）");
      inputBytes += raw.length;
      const bytes = Buffer.from(raw);
      writing = true;
      callbacks++; // Accepted write operation also owns its cwd await; late completion cannot dispatch.
      try {
        if (checkInputCwd === undefined) throw new Error("原stdin缺私有cwd边界");
        await checkInputCwd();
        if (failed) throw cause;
        if (processClosed || stdinClosed || owner.settled)
          throw new Error("原stdin实体已关闭，拒绝派发新write/end");
        deps.guard();
        await new Promise<void>((done, reject) => {
          callbacks++;
          try {
            child.stdin.write(bytes, (error?: Error | null) => {
              callbacks--;
              if (error !== undefined && error !== null) {
                fail(error);
                reject(error);
              } else done();
              checkClosed();
            });
          } catch (error) {
            fail(error);
            reject(error); // No unconfirmed native callback is fabricated.
          }
        });
      } finally {
        writing = false;
        callbacks--;
        checkClosed();
      }
    };
    void (async () => {
      try {
        if (stdinProducer !== undefined) await stdinProducer.pump(write);
        else if (configInput !== undefined) {
          for (let offset = 0; offset < configInput.bytes.length; offset += 64 * 1024)
            await write(configInput.bytes.subarray(offset, offset + 64 * 1024));
        }
        acceptingInput = false;
        if (writing) throw new Error("原producer返回时仍有未收束的write，拒绝stdin.end");
        if (failed) throw cause;
        inputPumpComplete = true; // Only a successful protocol pump admits ordinary EOF.
        if (checkInputCwd === undefined) throw new Error("原stdin缺私有cwd边界");
        await checkInputCwd();
        if (failed) throw cause;
        if (processClosed || stdinClosed || owner.settled)
          throw new Error("原stdin实体已关闭，拒绝派发新write/end");
        deps.guard();
        await new Promise<void>((done, reject) => {
          callbacks++;
          try {
            child.stdin.end((error?: Error | null) => {
              callbacks--;
              if (error !== undefined && error !== null) {
                fail(error);
                reject(error);
              } else done();
              checkClosed();
            });
          } catch (error) {
            fail(error);
            reject(error); // Preserve independently unconfirmed accepted callback.
          }
        });
      } catch (error) {
        fail(error);
      } finally {
        acceptingInput = false;
        callbacks--;
        checkClosed();
      }
    })();
  }
  await Promise.race([closed, failureFact]);
  if (failed) {
    await new Promise<void>((done, reject) => {
      const wait = setTimeout(() => {
        clearTimeout(wait);
        reject(new Error("原Git child/三pipe/stdin callback关闭仍未确认", { cause }));
      }, 2000);
      void closed.then(() => {
        clearTimeout(wait);
        done();
      });
    });
    throw secondary.length === 0
      ? cause
      : new AggregateError([cause, ...secondary], "原Git失败及停止未确认", {
          cause,
        });
  }
  deps.guard();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const stdoutBytes = Buffer.concat(stdout),
    stderrBytes = Buffer.concat(stderr);
  return {
    code,
    stdout: deps.rawConfigOutput ? stdoutBytes.toString("latin1") : decoder.decode(stdoutBytes),
    stderr: deps.rawConfigOutput ? stderrBytes.toString("latin1") : decoder.decode(stderrBytes),
    stdoutBytes,
    stderrBytes,
  };
}
