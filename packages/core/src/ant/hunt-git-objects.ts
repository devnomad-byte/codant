import { createHash } from "node:crypto";
import { basename, join } from "node:path";

import { fixedGitEnvironment, gitHostPrefix } from "./git-read.js";
import type { CapturedGitMetadata, GitRepositoryContext } from "./hunt-git-context.js";
import {
  parseCapturedGitIndex,
  parseCapturedGitStageRecords,
  gitStagePathText,
} from "./hunt-git-index.js";
import type {
  GitCapturedBlob,
  GitObjectInputs,
  GitSparseOrigin,
  GitSparseTreeTuple,
  GitStageInput,
  GitStageMode,
} from "./hunt-git-objects-types.js";
import { runHuntGitProcess } from "./hunt-git-process.js";
import type {
  HuntGitReadExecution,
  HuntGitInvocationOwner,
  ProcessOwner,
} from "./hunt-git-process.js";
import type { HuntGit } from "./hunt-git.js";
import type { GitObjectStoreCapture } from "./hunt-snapshot-objects.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";

export type GitObjectsPreparedData = Readonly<{
  kind: "git-stage-object-inputs";
  indexChecksum: GitObjectInputs["indexChecksum"];
  indexSHA256: string | null;
  sharedSHA256: string | null;
  stageGraphSHA256: string;
  stages: number;
  sparseOrigins: number;
  sparseTreeTuples: number;
  head: GitObjectInputs["head"];
  indexVersionConfirmed: true;
  stageGraphComplete: true;
  sourceObjectStorePreserved: true;
  baselineComplete: false;
  isolated: false;
}>;
export type GitObjectReadRefs = {
  readExecution?: (() => HuntGitReadExecution | undefined) | undefined;
  executable: () => string | undefined;
  signal: () => AbortSignal;
  guard: () => void;
  guardCPU: () => void;
  deadline: () => number;
  remaining: () => number;
  consume: (bytes: number) => void;
  verifySource: () => Promise<void>;
  assertContext: (context: GitRepositoryContext) => void;
  progress: () => void;
  register: (owner: ProcessOwner) => void;
  registerInvocation?: ((owner: HuntGitInvocationOwner) => void) | undefined;
  recordProgressFailure: (error: unknown) => void;
  record: (data: GitObjectsPreparedData) => Promise<void>;
};
const hash = (raw: Buffer): string => createHash("sha256").update(raw).digest("hex");
const recordHash = (records: readonly Buffer[]): string => {
  const digest = createHash("sha256");
  for (const raw of records) digest.update(raw);
  return digest.digest("hex");
};
const oidPattern = (context: GitRepositoryContext): RegExp =>
  new RegExp("^[0-9a-f]{" + (context.format.objectFormat === "sha1" ? 40 : 64) + "}$", "u");

const tupleKey = (
  input: Pick<
    ReturnType<typeof parseCapturedGitStageRecords>[number],
    "rawPath" | "mode" | "oid" | "stage" | "skipWorktree"
  >,
): string =>
  input.rawPath.toString("hex") +
  ":" +
  input.mode +
  ":" +
  input.oid +
  ":" +
  input.stage +
  ":" +
  Number(input.skipWorktree);

/** One original Git owner issues the complete private index/object capability; no caller-supplied boolean grants it. */
export class HuntGitObjects {
  #prepare: Promise<GitObjectInputs> | undefined;
  #context: GitRepositoryContext | undefined;
  #snapshot: HuntSnapshot | undefined;
  #git: HuntGit | undefined;
  #store: GitObjectStoreCapture | undefined;
  #index: CapturedGitMetadata | undefined;
  #shared: CapturedGitMetadata | null = null;
  #issued: GitObjectInputs | undefined;
  #completed = false;
  #closing = false;
  #finish: Promise<void> | undefined;
  #graphHash: string | undefined;
  #graphIdentity = "";
  readonly #stages = new Set<GitStageInput>();
  readonly #blobs = new Map<GitStageInput, Promise<GitCapturedBlob>>();
  readonly #issuedBlobs = new Set<GitCapturedBlob>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #types = new Map<string, { type: string; bytes: number }>();
  constructor(private readonly refs: GitObjectReadRefs) {}

  #current(): GitRepositoryContext {
    this.refs.guard();
    this.refs.signal().throwIfAborted();
    const context = this.#context;
    if (context === undefined) throw new Error("原Git objects context未绑定");
    this.refs.assertContext(context);
    context.privateView.assertCurrent();
    return context;
  }
  #assert(): void {
    this.#current();
    this.#index?.assert();
    this.#shared?.assert();
    this.#store?.assert();
    const issued = this.#issued;
    if (
      issued !== undefined &&
      (issued.store !== this.#store ||
        issued.store.context !== issued.context ||
        recordHash(issued.stageRecords) !== this.#graphHash ||
        this.#identity(issued) !== this.#graphIdentity)
    )
      throw new Error("原签发stage/tree图RAM事实变化");
  }
  #identity(issued: GitObjectInputs): string {
    const digest = createHash("sha256");
    const row = (values: readonly (string | number | boolean | null)[]): void => {
      this.refs.guardCPU();
      for (const value of values) digest.update(String(value)).update("\0");
      digest.update("\n");
    };
    for (const stage of issued.stages)
      row([
        stage.path,
        stage.rawPath.toString("base64"),
        stage.mode,
        stage.oid,
        stage.stage,
        stage.skipWorktree,
        stage.objectType,
        stage.sparseOrigin?.path ?? null,
      ]);
    for (const origin of issued.sparseOrigins)
      row([origin.path, origin.rawPath.toString("base64"), origin.oid]);
    for (const tree of issued.sparseTrees)
      row([
        tree.origin.path,
        tree.path,
        tree.rawPath.toString("base64"),
        tree.mode,
        tree.oid,
        tree.objectType,
      ]);
    row(
      issued.head.kind === "commit"
        ? ["commit", issued.head.oid, issued.head.originalReferenceOID]
        : ["unborn", issued.head.reference],
    );
    return digest.digest("hex");
  }
  #track<T>(original: Promise<T>): Promise<T> {
    this.#pending.add(original);
    void original.then(
      () => this.#pending.delete(original),
      () => this.#pending.delete(original),
    );
    return original;
  }
  async #boundary(full: boolean): Promise<void> {
    const context = this.#current();
    await this.refs.verifySource();
    if (full) {
      this.#assert();
      await this.#store?.check();
      await context.privateView.check();
    } else await context.privateView.checkCurrent();
    this.#current();
  }
  async #run(
    purpose: "sparse-stage" | "full-stage" | "tree" | "types" | "head" | "blob",
    oid?: string,
    input = Buffer.alloc(0),
  ): Promise<Buffer> {
    const context = this.#current(),
      view = context.privateView;
    if (
      (purpose === "tree" || purpose === "blob") &&
      (oid === undefined || !oidPattern(context).test(oid))
    )
      throw new Error("原object selector未由OID输入签发");
    let args: string[];
    if (purpose === "tree" || purpose === "blob") {
      if (oid === undefined) throw new Error("原object selector未由OID输入签发");
      args =
        purpose === "blob"
          ? ["cat-file", "blob", oid]
          : [
              "ls-tree",
              "-r",
              "-t",
              "-z",
              "--full-tree",
              "--abbrev=" + (context.format.objectFormat === "sha1" ? 40 : 64),
              oid,
            ];
    } else {
      const argumentsByPurpose = {
        "sparse-stage": ["ls-files", "--sparse", "--stage", "-t", "-z", "--full-name"],
        "full-stage": ["ls-files", "--stage", "-t", "-z", "--full-name"],
        types: ["cat-file", "--batch-check"],
        head: ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"],
      };
      args = argumentsByPurpose[purpose];
    }
    const executable = this.refs.executable();
    if (executable === undefined) throw new Error("原objects producer缺可信Git");
    const env = fixedGitEnvironment();
    env.GIT_DIR = view.gitDir;
    env.GIT_COMMON_DIR = view.commonDir;
    env.GIT_WORK_TREE = view.worktree;
    env.GIT_INDEX_FILE = join(view.gitDir, "index");
    env.GIT_OBJECT_DIRECTORY = join(view.commonDir, "objects");
    env.GIT_CEILING_DIRECTORIES = view.worktree;
    env.GIT_NO_LAZY_FETCH = "1";
    env.GIT_NO_REPLACE_OBJECTS = "1";
    const accepted: Buffer[] = [];
    let bytes = 0;
    await this.#boundary(false);
    const output = await runHuntGitProcess({
      readExecution: this.refs.readExecution?.(),
      executable,
      root: view.worktree,
      args,
      prefix: [...gitHostPrefix(), "--no-replace-objects"],
      env,
      signal: this.refs.signal(),
      guard: () => this.#current(),
      progress: () => this.refs.progress(),
      register: (owner) => this.refs.register(owner),
      registerInvocation: this.refs.registerInvocation,
      getRemaining: () => this.refs.remaining(),
      consumeBytes: (used) => this.refs.consume(used),
      getDeadline: () => this.refs.deadline(),
      recordProgressFailure: (error) => this.refs.recordProgressFailure(error),
      configInput: { bytes: input, checkCwd: () => this.#boundary(false) },
      rawConfigOutput: true,
      accept: async (raw) => {
        this.#current();
        if (raw.length > this.refs.remaining() || bytes + raw.length > 32 * 1024 * 1024)
          throw new RangeError("原object native输出超32MiB累计预算");
        this.refs.consume(raw.length);
        bytes += raw.length;
        accepted.push(Buffer.from(raw));
      },
    });
    // Native shared-index freshening alone gets a full hash/identity proof; original sources stay strict.
    if (this.#shared !== null && (purpose === "sparse-stage" || purpose === "full-stage"))
      await view.refreshSharedIndex(this.#shared);
    await this.#boundary(false);
    if (output.code !== 0 || output.stderrBytes.length !== 0)
      throw new Error("原私有object producer失败或不完整", {
        cause: {
          purpose,
          code: output.code,
          stdoutBytes: bytes,
          stderrBytes: output.stderrBytes.length,
          stderrSHA256: hash(output.stderrBytes),
        },
      });
    return Buffer.concat(accepted, bytes);
  }
  async #verifyTypes(required: ReadonlyMap<string, "blob" | "tree" | "commit">): Promise<void> {
    const context = this.#context;
    if (context === undefined) throw new Error("原Git objects context未绑定");
    const missing = [...required].filter(([oid]) => !this.#types.has(oid));
    if (missing.length !== 0) {
      let length = 0;
      for (const [oid] of missing) {
        this.refs.guardCPU();
        if (!oidPattern(context).test(oid)) throw new Error("原类型查询OID无效");
        length += oid.length + 1;
      }
      if (length > 32 * 1024 * 1024) throw new RangeError("原有界batch类型stdin超预算");
      const input = Buffer.alloc(length);
      let at = 0;
      for (const [oid] of missing) {
        at += input.write(oid + "\n", at, "ascii");
      }
      // One same-owner child consumes a bounded bulk input; missing is a failure even with exit zero.
      const raw = await this.#run("types", undefined, input),
        lines = raw.toString("latin1").split("\n");
      if (lines.pop() !== "" || lines.length !== missing.length)
        throw new Error("原batch type回包缺序号对应/完整LF");
      for (let index = 0; index < missing.length; index++) {
        this.refs.guardCPU();
        const line = lines[index],
          expected = missing[index];
        if (line === undefined || expected === undefined)
          throw new Error("原batch type回包缺序号对应/完整LF");
        const match = /^([0-9a-f]+) (blob|tree|commit|tag) ([0-9]+)$/u.exec(line);
        if (
          match === null ||
          match[1] !== expected[0] ||
          !Number.isSafeInteger(Number(match[3])) ||
          Number(match[3]) < 0
        )
          throw new Error("原真实OID对象缺失、类型/长度或回包次序无效");
        const actualOID = match[1],
          actualType = match[2];
        if (actualOID === undefined || actualType === undefined)
          throw new Error("原真实OID对象缺失、类型/长度或回包次序无效");
        this.#types.set(actualOID, {
          type: actualType,
          bytes: Number(match[3]),
        });
      }
    }
    for (const [oid, expected] of required) {
      this.refs.guardCPU();
      if (this.#types.get(oid)?.type !== expected)
        throw new Error("原stage/tree真实对象类型不匹配");
    }
  }
  async #trees(origins: readonly GitSparseOrigin[]): Promise<GitSparseTreeTuple[]> {
    const context = this.#context;
    if (context === undefined) throw new Error("原Git objects context未绑定");
    const result: GitSparseTreeTuple[] = [];
    const required = new Map<string, "tree" | "blob">();
    for (const origin of origins) required.set(origin.oid, "tree");
    await this.#verifyTypes(required);
    required.clear();
    for (const origin of origins) {
      const raw = await this.#run("tree", origin.oid);
      const names = new Map<string, GitSparseTreeTuple>();
      for (let offset = 0; offset < raw.length;) {
        this.refs.guardCPU();
        const end = raw.indexOf(0, offset);
        if (end < 0 || end - offset > 4192) throw new Error("原recursive tree记录未完整或超预算");
        const row = raw.subarray(offset, end),
          tab = row.indexOf(9),
          match = /^(040000|100644|100755|120000|160000) (tree|blob|commit) ([0-9a-f]+)$/u.exec(
            row.subarray(0, tab).toString("latin1"),
          );
        if (
          tab < 0 ||
          match === null ||
          match[3] === undefined ||
          !oidPattern(context).test(match[3])
        )
          throw new Error("原recursive tree mode/type/OID无效");
        const mode = match[1] as GitSparseTreeTuple["mode"],
          type = mode === "040000" ? "tree" : mode === "160000" ? "gitlink" : "blob";
        if (match[2] !== (type === "gitlink" ? "commit" : type))
          throw new Error("原tree mode/type语义不匹配");
        const relativeRaw = row.subarray(tab + 1);
        gitStagePathText(relativeRaw, false);
        const rawPath = Buffer.concat([origin.rawPath, relativeRaw]),
          path = gitStagePathText(rawPath, false),
          key = rawPath.toString("hex");
        if (names.has(key) || result.length >= 100000)
          throw new RangeError("原recursive tree重复或超10万条预算");
        const tuple = Object.freeze({
          origin,
          path,
          rawPath,
          mode,
          oid: match[3],
          objectType: type,
        });
        names.set(key, tuple);
        result.push(tuple);
        if (type !== "gitlink") required.set(tuple.oid, type);
        offset = end + 1;
      }
      // -r -t emits every ancestor tree. Missing ancestry or a gitlink descendant is a corrupt graph.
      for (const tuple of names.values()) {
        const remainder = tuple.path.slice(origin.path.length),
          parts = remainder.split("/");
        for (let count = 1; count < parts.length; count++) {
          const ancestor = names.get(
            Buffer.from(origin.path + parts.slice(0, count).join("/")).toString("hex"),
          );
          if (ancestor?.objectType !== "tree") throw new Error("原recursive tree祖先未真实展开");
        }
      }
    }
    await this.#verifyTypes(required);
    return result;
  }
  prepare(
    git: HuntGit,
    snapshot: HuntSnapshot,
    context: GitRepositoryContext,
  ): Promise<GitObjectInputs> {
    if (this.#prepare !== undefined) {
      if (context !== this.#context || snapshot !== this.#snapshot)
        throw new Error("原objects owner/context不得替换");
      return this.#prepare;
    }
    if (this.#closing) throw new Error("原objects业务已封口");
    this.refs.assertContext(context);
    this.#context = context;
    this.#snapshot = snapshot;
    this.#git = git;
    this.#prepare = this.#track(
      Promise.resolve().then(async () => {
        this.#current();
        const routes = git.describeMetadataRoutes(context);
        const index = await snapshot.captureGitMetadata(git, routes.index());
        this.#index = index;
        // Preserve captured bytes even when the original index cannot be parsed.
        await context.privateView.map(index);
        if (index.proof.state !== "file" && index.proof.state !== "absent")
          throw new Error("原index输入不是文件或确证缺失");
        const parsed =
          index.proof.state === "file"
            ? parseCapturedGitIndex(index.bytes, context.format.objectFormat)
            : null;
        let shared: CapturedGitMetadata | null = null;
        if (parsed?.sharedOID !== null && parsed?.sharedOID !== undefined) {
          shared = await snapshot.captureGitMetadata(git, routes.sharedIndex(parsed.sharedOID));
          this.#shared = shared;
          await context.privateView.map(shared);
          const width = context.format.objectFormat === "sha1" ? 20 : 32;
          if (
            shared.proof.state !== "file" ||
            shared.bytes.length < 12 + width ||
            shared.bytes.subarray(-width).toString("hex") !== parsed.sharedOID
          )
            throw new Error("原shared-index真实尾OID与主index link不匹配");
          const sharedParsed = parseCapturedGitIndex(shared.bytes, context.format.objectFormat);
          if (sharedParsed.checksum !== "verified" || sharedParsed.sharedOID !== null)
            throw new Error("原shared-index checksum或嵌套link无效");
        }
        const store = await snapshot.captureGitObjects(git, context);
        this.#store = store;
        await context.privateView.mapObjectStore(store);
        await this.#boundary(true);
        const initialRaw = await this.#run("sparse-stage"),
          initial = parseCapturedGitStageRecords(initialRaw, context, true);
        const origins: GitSparseOrigin[] = initial
          .filter((row) => row.mode === "040000")
          .map((row) =>
            Object.freeze({
              path: row.path,
              rawPath: Buffer.from(row.rawPath),
              oid: row.oid,
              mode: "040000",
              stage: 0,
              skipWorktree: true,
            }),
          );
        // --sparse is retained before expansion; its genuine records are bound to captured DIRC/link/checksums.
        if (shared === null && parsed !== null) {
          if (
            origins.length !== parsed.sparseEntries.length ||
            origins.some(
              (origin) =>
                !parsed.sparseEntries.some(
                  (entry) =>
                    entry.rawPath.equals(origin.rawPath) &&
                    entry.oid === origin.oid &&
                    entry.stage === 0 &&
                    entry.skipWorktree,
                ),
            )
          )
            throw new Error("原040000来源未由未展开index真实记录闭合");
        }
        const sparseTrees = await this.#trees(origins),
          raw = await this.#run("full-stage"),
          full = parseCapturedGitStageRecords(raw, context, false);
        const expected = new Map<string, { origin: GitSparseOrigin | null }>();
        for (const row of initial)
          if (row.mode !== "040000") expected.set(tupleKey(row), { origin: null });
        for (const tree of sparseTrees)
          if (tree.objectType !== "tree") {
            const key = tupleKey({
              rawPath: tree.rawPath,
              mode: tree.mode as GitStageMode,
              oid: tree.oid,
              stage: 0,
              skipWorktree: true,
            });
            if (expected.has(key)) throw new Error("原sparse/nonsparse stage图重复");
            expected.set(key, { origin: tree.origin });
          }
        const stages: GitStageInput[] = [],
          required = new Map<string, "blob">();
        for (const row of full) {
          this.refs.guardCPU();
          const key = tupleKey(row),
            proof = expected.get(key);
          if (proof === undefined) throw new Error("原完整stage含未证明的额外/偏差元组");
          expected.delete(key);
          const objectType = row.mode === "160000" ? "gitlink" : "blob";
          if (objectType === "blob") required.set(row.oid, "blob");
          stages.push(
            Object.freeze({
              path: row.path,
              rawPath: Buffer.from(row.rawPath),
              mode: row.mode as GitStageMode,
              oid: row.oid,
              stage: row.stage,
              skipWorktree: row.skipWorktree,
              objectType,
              sparseOrigin: proof.origin,
            }),
          );
        }
        if (expected.size !== 0) throw new Error("原完整stage遗漏已证明sparse/nonsparse元组");
        await this.#verifyTypes(required);
        let head: GitObjectInputs["head"];
        if (context.head.kind === "unborn")
          head = Object.freeze({
            kind: "unborn",
            reference: context.head.reference,
          });
        else {
          const rawOID = await this.#run("head"),
            text = rawOID.toString("latin1");
          if (!text.endsWith("\n") || !oidPattern(context).test(text.slice(0, -1)))
            throw new Error("原HEAD commit producer未真实完整返回OID");
          const oid = text.slice(0, -1);
          await this.#verifyTypes(new Map([[oid, "commit"]]));
          head = Object.freeze({
            kind: "commit",
            oid,
            originalReferenceOID: context.head.oid,
          });
        }
        const records = Object.freeze(full.map((row) => Buffer.from(row.raw)));
        this.#graphHash = recordHash(records);
        const captured: GitObjectInputs = Object.freeze({
          context,
          store,
          index,
          sharedIndex: shared,
          indexChecksum: parsed?.checksum ?? "absent",
          sourceObjectStorePreserved: true,
          indexVersionConfirmed: true,
          stageGraphComplete: true,
          head,
          stages: Object.freeze(stages),
          stageRecords: records,
          sparseOrigins: Object.freeze(origins),
          sparseTrees: Object.freeze(sparseTrees),
          stageGraphSHA256: this.#graphHash,
          assertCurrent: () => this.#current(),
          assert: () => this.#assert(),
          check: () => this.check(captured),
          blob: (stage) => this.blob(captured, stage),
          assertBlob: (blob) => this.assertBlob(blob),
        });
        this.#issued = captured;
        this.#graphIdentity = this.#identity(captured);
        for (const stage of stages) this.#stages.add(stage);
        await this.#boundary(true);
        await this.refs.record({
          kind: "git-stage-object-inputs",
          indexChecksum: captured.indexChecksum,
          indexSHA256: index.proof.sha256,
          sharedSHA256: shared?.proof.sha256 ?? null,
          stageGraphSHA256: captured.stageGraphSHA256,
          stages: stages.length,
          sparseOrigins: origins.length,
          sparseTreeTuples: sparseTrees.length,
          head,
          indexVersionConfirmed: true,
          stageGraphComplete: true,
          sourceObjectStorePreserved: true,
          baselineComplete: false,
          isolated: false,
        });
        this.#completed = true;
        return captured;
      }),
    );
    return this.#prepare;
  }
  assertIssued(captured: GitObjectInputs): void {
    if (!this.#completed || captured !== this.#issued)
      throw new Error("原HuntGit未签发已完成object inputs");
    this.#assert();
  }
  describe(): GitObjectInputs {
    if (this.#issued === undefined) throw new Error("原object inputs未完成");
    this.assertIssued(this.#issued);
    return this.#issued;
  }
  check(captured: GitObjectInputs): Promise<void> {
    this.assertIssued(captured);
    return this.#track(this.#boundary(true));
  }
  blob(objects: GitObjectInputs, stage: GitStageInput): Promise<GitCapturedBlob> {
    if (this.#closing) throw new Error("原objects业务已封口");
    this.assertIssued(objects);
    const git = this.#git;
    if (git === undefined) throw new Error("原objects Git owner未绑定");
    if (
      !this.#stages.has(stage) ||
      stage.stage !== 0 ||
      !stage.skipWorktree ||
      stage.objectType !== "blob" ||
      !git.matchesIgnoreIndexPath(objects.context, basename(stage.path), ".gitignore")
    )
      throw new Error("原blob fallback缺同owner stage0/skip/.gitignore/type来源");
    const cached = this.#blobs.get(stage);
    if (cached !== undefined) return cached;
    const original = this.#track(
      Promise.resolve().then(async () => {
        // Concurrent ignore pump is still live and registered; only this child's own settlement is required.
        const expected = this.#types.get(stage.oid);
        if (expected?.type !== "blob" || expected.bytes > 32 * 1024 * 1024)
          throw new RangeError("原skip .gitignore blob类型或RAM预算无效");
        const bytes = await this.#run("blob", stage.oid);
        if (
          bytes.length !== expected.bytes ||
          createHash(objects.context.format.objectFormat)
            .update(Buffer.from("blob " + bytes.length + "\0"))
            .update(bytes)
            .digest("hex") !== stage.oid
        )
          throw new Error("原blob实际内容、长度或OID不匹配");
        const sha256 = hash(bytes),
          captured: GitCapturedBlob = Object.freeze({
            objects,
            stage,
            oid: stage.oid,
            objectType: "blob",
            bytes,
            sha256,
            assertCurrent: () => this.#current(),
            assert: () => {
              this.assertIssued(objects);
              if (hash(bytes) !== sha256) throw new Error("原issued blob RAM被改写");
            },
          });
        this.#issuedBlobs.add(captured);
        captured.assert();
        return captured;
      }),
    );
    this.#blobs.set(stage, original);
    return original;
  }
  assertBlob(captured: GitCapturedBlob): void {
    if (!this.#issuedBlobs.has(captured)) throw new Error("原HuntGit未签发captured blob");
    captured.assert();
  }
  finish(): Promise<void> {
    this.#closing = true;
    return (this.#finish ??= Promise.resolve().then(async () => {
      await Promise.allSettled([
        ...(this.#prepare === undefined ? [] : [this.#prepare]),
        ...this.#pending,
      ]);
      this.assertSettled();
    }));
  }
  assertSettled(): void {
    if (this.#pending.size !== 0) throw new Error("原object accepted业务Promise未关闭");
  }
}
