import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const children: {
  child: ChildProcessWithoutNullStreams;
  original: Promise<number>;
  streamCloses: Promise<void>[];
  isClosed(): boolean;
}[] = [];
let retained: Error | undefined;

interface Buffered {
  readonly child: ChildProcessWithoutNullStreams;
  readStdout(): string;
  readStderr(): string;
  waitLine(stream: "stdout" | "stderr", index: number, timeoutMs?: number): Promise<string>;
  exited(timeoutMs?: number): Promise<number>;
}

function buffered(args: readonly string[], env: NodeJS.ProcessEnv): Buffered {
  if (env.CODANT_DATA_DIR === undefined) throw new Error("Private hunt fixture required");
  const root = dirname(env.CODANT_DATA_DIR);
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: root,
    env: {
      ...process.env,
      ...env,
      TEMP: root,
      TMP: root,
      CODANT_CONFIG_FILE: join(root, "config.toml"),
      CODANT_AUTH_FILE: join(root, "auth.toml"),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  let closed = false;
  let failure: unknown;
  const streamCloses = [child.stdin, child.stdout, child.stderr].map(
    (stream) =>
      new Promise<void>((done) => {
        stream.once("close", done);
        stream.on("error", (reason: unknown) => {
          failure = reason;
        });
      }),
  );
  const original = new Promise<number>((done, reject) => {
    child.once("error", (reason: unknown) => {
      failure = reason;
    });
    child.once("close", (code, signal) => {
      closed = true;
      if (failure !== undefined) reject(failure);
      else if (code === null) reject(new Error(`Private CLI closed with signal ${signal}`));
      else done(code);
    });
  });
  void original.catch((reason: unknown) => {
    failure = reason;
  });
  children.push({ child, original, streamCloses, isClosed: () => closed });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(Buffer.from(chunk)));
  const text = (chunks: readonly Buffer[]): string => Buffer.concat([...chunks]).toString("utf8");
  return {
    child,
    readStdout: () => text(stdout),
    readStderr: () => text(stderr),
    waitLine(stream, index, timeoutMs = 20_000): Promise<string> {
      return new Promise((resolve, reject) => {
        const started = Date.now();
        const check = (): void => {
          const lines = text(stream === "stdout" ? stdout : stderr)
            .split("\n")
            .filter((line) => line.length > 0);
          if (lines.length > index) resolve(lines[index] ?? "");
          else if (Date.now() - started > timeoutMs) reject(new Error(`waitLine timeout ${index}`));
          else setTimeout(check, 20);
        };
        check();
      });
    },
    async exited(timeoutMs = 20_000): Promise<number> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          original,
          new Promise<never>((_done, reject) => {
            timer = setTimeout(() => reject(new Error("close timeout")), timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

// DDD04 §12.4（2026-09-29 整改）：模拟围猎退役——daemon 拒绝 mockScenario/缺 real 的提交，
// CLI 在参数层直接拒绝（退役提示+非零退出），不再经 daemon 往返。正式 hunt 只有一条真实路径。
describe("cli hunt --mock 退役（DDD04 §12.4）", () => {
  let root: string;
  let data: string;
  let parent: string;

  beforeEach(async () => {
    if (retained !== undefined) throw retained;
    if (children.length !== 0) throw new Error("Original hunt child still owned");
    parent = await realpath(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir());
    root = await mkdtemp(join(parent, "codant-huntcli-"));
    data = join(root, "data");
  });

  afterEach(async () => {
    if (retained !== undefined) throw retained;
    try {
      if (children.some((child) => !child.isClosed()))
        throw new Error("Original hunt child close is unknown");
      await Promise.all(children.map((child) => child.original));
      await Promise.all(children.flatMap((child) => child.streamCloses));
      if (
        children.some(
          ({ child }) => !child.stdin.closed || !child.stdout.closed || !child.stderr.closed,
        )
      )
        throw new Error("Original hunt stdio close is unknown");
      const target = await realpath(root);
      if (
        target !== resolve(root) ||
        dirname(target) !== parent ||
        !basename(target).startsWith("codant-huntcli-")
      )
        throw new Error("Private hunt cleanup boundary changed");
      await rm(target, { recursive: true, force: false });
      children.length = 0;
    } catch (cause) {
      retained = new Error("Original hunt fixture retained", {
        cause: { cause, root, children: [...children] },
      });
      throw retained;
    }
  });

  it("help lists hunt (B10-style regression)", async () => {
    const proc = buffered(["--help"], { CODANT_DATA_DIR: data });
    const [code] = await Promise.all([proc.exited(), proc.waitLine("stdout", 8)]);
    expect(code).toBe(0);
    const out = proc.readStdout();
    expect(out).toContain('hunt "task"');
    // 退役后 help 不再广告 --mock
    expect(out).not.toContain("--mock");
  });

  it("--mock：CLI 层退役提示+非零退出（无 daemon 往返）", async () => {
    const hunt = buffered(["hunt", "--mock", "fix the readme"], { CODANT_DATA_DIR: data });
    expect(await hunt.exited()).toBe(1);
    const err = hunt.readStderr();
    expect(err).toContain("已退役");
    expect(err).toContain("--mock/--scenario 已退役；请提交真实围猎任务。");
    // 退役在 CLI 参数层生效——不产生任务事件流
    expect(hunt.readStdout()).not.toContain("task/created");
    const evidence = process.env.CODANT_ACCEPTANCE_EVIDENCE;
    if (evidence !== undefined)
      await writeFile(
        join(evidence, "hunt-retired-output.json"),
        JSON.stringify(
          {
            pid: hunt.child.pid,
            exitCode: hunt.child.exitCode,
            stdout: hunt.readStdout(),
            stderr: err,
            stdioClosed: [
              hunt.child.stdin.closed,
              hunt.child.stdout.closed,
              hunt.child.stderr.closed,
            ],
          },
          null,
          2,
        ) + "\n",
        { flag: "wx" },
      );
  });

  it("--scenario：同样在 CLI 层拒绝（不再有 fork 场景路径）", async () => {
    const hunt = buffered(["hunt", "--mock", "--scenario", "fork", "migrate the sdk"], {
      CODANT_DATA_DIR: data,
    });
    expect(await hunt.exited()).toBe(1);
    expect(hunt.readStderr()).toContain("已退役");
  });

  it("--scenario 未知值同样 CLI 层拒绝（不再有 -32014 往返）", async () => {
    const hunt = buffered(["hunt", "--mock", "--scenario", "nonsense", "bad scenario"], {
      CODANT_DATA_DIR: data,
    });
    expect(await hunt.exited()).toBe(1);
    expect(hunt.readStderr()).toContain("已退役");
  });

  it("无 daemon 时 --mock 也在 CLI 层干净拒绝（不 spawn 不连管道）", async () => {
    const hunt = buffered(["hunt", "--mock", "orphan"], { CODANT_DATA_DIR: data });
    expect(await hunt.exited()).toBe(1);
    expect(hunt.readStderr()).toContain("已退役");
  });
});
