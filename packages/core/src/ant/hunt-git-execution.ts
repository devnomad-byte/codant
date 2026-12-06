import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { filesystemPathKey } from "../platform.js";

import { fixedGitEnvironment, gitHostPrefix } from "./git-read.js";
import { runHuntGitProcess } from "./hunt-git-process.js";
import type { HuntGitStdinProducer, ProcessOwner } from "./hunt-git-process.js";
import type { GitExecutionSemantics } from "./hunt-git-context.js";
import type { GitObjectInputs, GitStageInput } from "./hunt-git-objects-types.js";
import type {
  ExecutionFileInput,
  GitPreparedExecution,
  HuntExecutionBackend,
} from "./hunt-execution-types.js";
import type { HuntPreparationAction } from "./hunt-preparation-action.js";

type ExecutionGitRefs = {
  executable: () => string | undefined;
  signal: AbortSignal;
  guard: () => void;
  runtimeGuard: () => void;
  progress: () => void;
  register: (owner: ProcessOwner) => void;
  recordProgressFailure: (error: unknown) => void;
  assertBackend: (backend: HuntExecutionBackend) => void;
  assertInput: (input: ExecutionFileInput) => void;
  assertObjects: (objects: GitObjectInputs) => void;
  assertSemantics: (semantics: GitExecutionSemantics) => void;
  resourcesConfirmed: () => boolean;
};

/** One original HuntGit registry owns all fixed private snapshot requests and their input callbacks. */
export class HuntGitExecution {
  readonly #preparing = new Map<HuntExecutionBackend, Promise<GitPreparedExecution>>();
  readonly #issued = new Set<GitPreparedExecution>();
  readonly #closures = new Map<GitPreparedExecution, string>();
  #remaining = 32 * 1024 * 1024;
  #deadline: number | undefined;
  #finish: Promise<void> | undefined;
  constructor(private readonly refs: ExecutionGitRefs) {}

  #guard(backend: HuntExecutionBackend, action: HuntPreparationAction): void {
    this.refs.guard();
    action.assertCurrent();
    this.refs.assertBackend(backend);
    backend.assertCurrent();
  }

  async #run(
    backend: HuntExecutionBackend,
    action: HuntPreparationAction,
    args: string[],
    index: string,
    pump?: (write: (bytes: Buffer) => Promise<void>) => Promise<void>,
  ): Promise<Buffer> {
    this.#guard(backend, action);
    await backend.check();
    this.#guard(backend, action);
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("真实隔离Git缺原可信可执行文件");
    let aborted: unknown;
    const producer: HuntGitStdinProducer | undefined =
      pump === undefined
        ? undefined
        : {
            pump: (write) =>
              pump(async (bytes) => {
                if (aborted !== undefined) throw aborted;
                this.#guard(backend, action);
                await write(bytes);
              }),
            checkCwd: async () => {
              this.#guard(backend, action);
            },
            abort: (error) => {
              aborted ??= error;
            },
          };
    const environment = fixedGitEnvironment();
    Object.assign(environment, {
      GIT_DIR: backend.commonDir,
      GIT_COMMON_DIR: backend.commonDir,
      GIT_WORK_TREE: backend.worktreeRoot,
      GIT_INDEX_FILE: index,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_AUTHOR_NAME: "Codant snapshot",
      GIT_COMMITTER_NAME: "Codant snapshot",
      GIT_AUTHOR_EMAIL: "snapshot@codant.invalid",
      GIT_COMMITTER_EMAIL: "snapshot@codant.invalid",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00+00:00",
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00+00:00",
    });
    const deadline = this.#deadline;
    if (deadline === undefined) throw new Error("原隔离Git准备阶段未准入");
    const stdout: Buffer[] = [];
    const result = await runHuntGitProcess({
      executable,
      root: backend.commonDir,
      args,
      prefix: [
        ...gitHostPrefix(),
        "--no-replace-objects",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
      ],
      env: environment,
      signal: this.refs.signal,
      guard: () => {
        if (Date.now() >= deadline) throw new Error("原隔离Git请求30秒预算耗尽");
        this.#guard(backend, action);
      },
      progress: this.refs.progress,
      register: this.refs.register,
      getRemaining: () => this.#remaining,
      consumeBytes: (bytes) => {
        this.#remaining -= bytes;
      },
      getDeadline: () => deadline,
      recordProgressFailure: this.refs.recordProgressFailure,
      rawConfigOutput: true,
      accept: async (raw) => {
        this.#guard(backend, action);
        if (raw.length > this.#remaining) throw new Error("原隔离Git完整输出累计32MiB预算耗尽");
        this.#remaining -= raw.length;
        stdout.push(Buffer.from(raw));
      },
      ...(producer === undefined ? {} : { stdinProducer: producer }),
    });
    this.#guard(backend, action);
    await backend.check();
    this.#guard(backend, action);
    if (result.code !== 0)
      throw new Error("固定私有Git请求失败；原输入与部分工件保留", {
        cause: {
          code: result.code,
          stderrSHA256: createHash("sha256").update(result.stderrBytes).digest("hex"),
          stderrBytes: result.stderrBytes.length,
        },
      });
    return Buffer.concat(stdout);
  }

  #oid(backend: HuntExecutionBackend, raw: Buffer): string {
    const length = backend.format.objectFormat === "sha256" ? 64 : 40;
    const text = raw.toString("latin1");
    if (
      raw.length !== length + 1 ||
      raw[raw.length - 1] !== 10 ||
      !new RegExp("^[a-f0-9]{" + length + "}\\n$", "u").test(text)
    )
      throw new Error("原native内部对象OID完整字节或算法不一致");
    return text.slice(0, -1);
  }

  #path(backend: HuntExecutionBackend, path: string): boolean {
    return backend.prefix === "" || path.startsWith(backend.prefix);
  }

  #record(mode: string, oid: string, path: Buffer, stage?: number): Buffer {
    if (path.length === 0 || path.length > 4096 || path.includes(0))
      throw new Error("原索引输入路径字节无效");
    return Buffer.concat([
      Buffer.from(mode + " " + oid + (stage === undefined ? "" : " " + stage) + "\t"),
      path,
      Buffer.from([0]),
    ]);
  }

  #pump(records: readonly Buffer[]): (write: (bytes: Buffer) => Promise<void>) => Promise<void> {
    return async (write) => {
      for (const record of records) {
        if (record.length > 64 * 1024) throw new Error("固定索引记录超过stdin块预算");
        await write(Buffer.from(record));
      }
    };
  }

  async #objectType(
    backend: HuntExecutionBackend,
    action: HuntPreparationAction,
    oid: string,
    expected: "blob" | "tree" | "commit",
  ): Promise<void> {
    const output = await this.#run(backend, action, ["cat-file", "-t", oid], backend.snapshotIndex);
    if (!output.equals(Buffer.from(expected + "\n")))
      throw new Error("原内部对象实际native type未确认");
  }

  prepare(
    backend: HuntExecutionBackend,
    action: HuntPreparationAction,
    objects: GitObjectInputs,
    semantics: GitExecutionSemantics,
    inputs: readonly ExecutionFileInput[],
  ): Promise<GitPreparedExecution> {
    this.#guard(backend, action);
    this.refs.assertObjects(objects);
    this.refs.assertSemantics(semantics);
    if (
      semantics.context !== objects.context ||
      backend.baseline.sourceRoot !== objects.context.layout.sourceRoot
    )
      throw new Error("原内部snapshot缺同context/working来源");
    const cached = this.#preparing.get(backend);
    if (cached !== undefined) return cached;
    this.#deadline ??= Date.now() + 30_000;
    const original = Promise.resolve().then(async () => {
      await objects.check();
      this.#guard(backend, action);
      const initial =
        objects.head.kind === "commit" ? ["read-tree", objects.head.oid] : ["read-tree", "--empty"];
      await this.#run(backend, action, initial, backend.snapshotIndex);
      const missing = new Set<string>(),
        skipped = new Set<string>(),
        gitlinks = new Set<string>(),
        unmerged = new Set<string>();
      const existing = new Map<string, GitStageInput[]>();
      for (const stage of objects.stages) {
        objects.assertCurrent();
        let group = existing.get(stage.path);
        if (group === undefined) {
          group = [];
          existing.set(stage.path, group);
        }
        group.push(stage);
        if (stage.stage !== 0) unmerged.add(stage.path);
        if (stage.skipWorktree) skipped.add(stage.path);
        if (stage.mode === "160000") gitlinks.add(stage.path);
      }
      const removed = new Map<string, Buffer>();
      if (objects.head.kind === "commit") {
        const names = await this.#run(
          backend,
          action,
          ["ls-tree", "-r", "--full-tree", "--name-only", "-z", objects.head.oid],
          backend.snapshotIndex,
        );
        let start = 0;
        for (let offset = 0; offset < names.length; offset++)
          if (names[offset] === 0) {
            const raw = names.subarray(start, offset),
              text = new TextDecoder("utf-8", {
                fatal: true,
                ignoreBOM: true,
              }).decode(raw);
            if (!Buffer.from(text).equals(raw) || raw.length === 0 || raw.length > 4096)
              throw new Error("真实HEAD树路径无法保全");
            if (this.#path(backend, text)) removed.set(text, Buffer.from(raw));
            start = offset + 1;
          }
        if (start !== names.length) throw new Error("原HEAD完整树输出缺末NUL");
      }
      for (const stage of objects.stages)
        if (this.#path(backend, stage.path)) removed.set(stage.path, stage.rawPath);
      const zero = "0".repeat(backend.format.objectFormat === "sha256" ? 64 : 40);
      const updates = [...removed.values()].map((path) => this.#record("0", zero, path));
      const seen = new Set<string>();
      for (const input of inputs) {
        this.refs.assertInput(input);
        if (input.backend !== backend || seen.has(input.repositoryPath))
          throw new Error("原WIP输入重复或并非同backend");
        seen.add(input.repositoryPath);
        const oid = this.#oid(
          backend,
          await this.#run(
            backend,
            action,
            ["hash-object", "-w", "--stdin", "--no-filters"],
            backend.snapshotIndex,
            input.pump,
          ),
        );
        await this.#objectType(backend, action, oid, "blob");
        updates.push(this.#record(input.mode, oid, Buffer.from(input.repositoryPath)));
      }
      for (const [path, stages] of existing)
        if (this.#path(backend, path) && !seen.has(path)) {
          const stage0 = stages.find((stage) => stage.stage === 0);
          if (stage0?.skipWorktree || stage0?.mode === "160000")
            updates.push(this.#record(stage0.mode, stage0.oid, stage0.rawPath));
          else missing.add(path);
        }
      for (const path of removed.keys())
        if (!seen.has(path) && !existing.has(path)) missing.add(path);
      await this.#run(
        backend,
        action,
        ["update-index", "-z", "--index-info"],
        backend.snapshotIndex,
        this.#pump(updates),
      );
      const snapshotTree = this.#oid(
        backend,
        await this.#run(backend, action, ["write-tree"], backend.snapshotIndex),
      );
      await this.#objectType(backend, action, snapshotTree, "tree");
      const args = [
        "commit-tree",
        snapshotTree,
        ...(objects.head.kind === "commit" ? ["-p", objects.head.oid] : []),
      ];
      const snapshotCommit = this.#oid(
        backend,
        await this.#run(
          backend,
          action,
          args,
          backend.snapshotIndex,
          this.#pump([
            Buffer.from("Codant retained working baseline " + backend.artifactId + "\n"),
          ]),
        ),
      );
      await this.#objectType(backend, action, snapshotCommit, "commit");
      await this.#run(backend, action, ["read-tree", "--empty"], backend.index);
      const stageRecords = objects.stages.map((stage) =>
        this.#record(stage.mode, stage.oid, stage.rawPath, stage.stage),
      );
      await this.#run(
        backend,
        action,
        ["update-index", "-z", "--index-info"],
        backend.index,
        this.#pump(stageRecords),
      );
      if (skipped.size !== 0)
        await this.#run(
          backend,
          action,
          ["update-index", "-z", "--skip-worktree", "--stdin"],
          backend.index,
          this.#pump([...skipped].map((path) => Buffer.from(path + "\0"))),
        );
      await objects.check();
      this.#guard(backend, action);
      if (!this.refs.resourcesConfirmed())
        throw new Error("原snapshot native资源未全部确认，未签发execution能力");
      const cap: GitPreparedExecution = Object.freeze({
        backend,
        objects,
        snapshotTree,
        snapshotCommit,
        unmergedPaths: Object.freeze([...unmerged]),
        missingPaths: Object.freeze([...missing]),
        skippedPaths: Object.freeze([...skipped]),
        gitlinkPaths: Object.freeze([...gitlinks]),
        assertCurrent: () => {
          this.refs.runtimeGuard();
          this.assertPrepared(cap);
        },
      });
      this.#issued.add(cap);
      this.#closures.set(cap, this.#fingerprint(cap));
      return cap;
    });
    this.#preparing.set(backend, original);
    return original;
  }

  #fingerprint(cap: GitPreparedExecution): string {
    return createHash("sha256")
      .update(
        JSON.stringify([
          cap.snapshotTree,
          cap.snapshotCommit,
          cap.unmergedPaths,
          cap.missingPaths,
          cap.skippedPaths,
          cap.gitlinkPaths,
        ]),
      )
      .digest("hex");
  }

  assertPrepared(cap: GitPreparedExecution): void {
    if (!this.#issued.has(cap) || this.#closures.get(cap) !== this.#fingerprint(cap))
      throw new Error("内部Git snapshot并非原HuntGitExecution实际完成能力");
  }

  async verifyLinked(
    backend: HuntExecutionBackend,
    action: HuntPreparationAction,
    prepared: GitPreparedExecution,
  ): Promise<void> {
    this.assertPrepared(prepared);
    this.#guard(backend, action);
    if (prepared.backend !== backend) throw new Error("linked execution缺同prepared backend");
    // Exact native setup reads the host-created linked files; it never registers/removes a worktree.
    const raw = await this.#run(
      backend,
      action,
      ["--git-dir=" + backend.gitDir, "rev-parse", "--verify", "HEAD"],
      backend.index,
    );
    if (this.#oid(backend, raw) !== prepared.snapshotCommit)
      throw new Error("真实linked HEAD与已验证内部snapshot不同");
    const index = await this.#run(
      backend,
      action,
      ["--git-dir=" + backend.gitDir, "ls-files", "--stage", "-t", "-z", "--full-name"],
      backend.index,
    );
    // The complete index producer rechecks every raw tuple against the original issued graph.
    const records = Buffer.concat(prepared.objects.stageRecords);
    if (!index.equals(records))
      throw new Error("真实execution index完整stage/skip事实与原图不一致");
    for (const [selector, expected] of [
      ["--show-toplevel", backend.worktreeRoot],
      ["--absolute-git-dir", backend.gitDir],
      ["--git-common-dir", backend.commonDir],
    ] as const) {
      const actual = await this.#run(
        backend,
        action,
        ["--git-dir=" + backend.gitDir, "rev-parse", "--path-format=absolute", selector],
        backend.index,
      );
      if (actual.length === 0 || actual[actual.length - 1] !== 10)
        throw new Error("真实linked根完整native字节未确认");
      const bytes = actual.subarray(0, -1),
        path = bytes.toString("utf8");
      if (
        !Buffer.from(path).equals(bytes) ||
        !isAbsolute(path) ||
        filesystemPathKey(path) !== filesystemPathKey(expected)
      )
        throw new Error("真实linked native根/Git目录与原受控实体不同");
    }
    this.#guard(backend, action);
  }

  finish(): Promise<void> {
    return (this.#finish ??= Promise.resolve().then(async () => {
      await Promise.allSettled(this.#preparing.values());
      if (!this.refs.resourcesConfirmed())
        throw new Error("原隔离Git资源未收束，保留原process/callback能力");
    }));
  }
}
