import { relative, resolve, sep } from "node:path";

import {
  WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE,
  workspaceDiffConversionHintsSchema,
} from "../context/workspace-diff-schema.js";
import { nativeExecutableBits } from "../platform.js";
import { GitMetadataReadDenied } from "../sandbox/git-metadata-policy.js";
import type { GitStageInput } from "./hunt-git-objects-types.js";
import { contains } from "./read-boundary.js";
import { GitReadError } from "./git-read.js";
import { compareWorkspaceDiffPayloads } from "./workspace-diff-compare.js";
import type { WorkspaceDiffCapture } from "./workspace-diff-capture.js";
import type {
  WorkspaceDiffPayload,
  WorkspaceDiffSourceEntry,
} from "./workspace-diff-capture-types.js";
import type { WorkspaceDiffGitBudget } from "./workspace-diff-git-budget.js";
import type { WorkspaceDiffStageFlags } from "./workspace-diff-index-flags.js";
import {
  readWorkspaceDiffBlob,
  workspaceDiffPath,
  workspaceDiffRecords,
  workspaceDiffTreeRecord,
} from "./workspace-diff-records.js";
import type { WorkspaceDiffTreeRecord } from "./workspace-diff-records.js";
import type { WorkspaceDiffSource } from "./workspace-diff-source.js";
import type {
  WorkspaceDiffFile,
  WorkspaceDiffManifest,
  WorkspaceDiffReason,
  WorkspaceDiffSide,
  WorkspaceDiffView,
} from "./workspace-diff-types.js";

import { WorkspaceDiffConversionHintsCapture } from "./workspace-diff-conversion-hints.js";
import { partialWorkspaceDiffManifest } from "./workspace-diff-partial.js";
import { ToolReadFailure } from "./tool-read.js";

type PathInput = {
  path: string;
  repositoryPath: string;
  head?: WorkspaceDiffTreeRecord;
  stages: WorkspaceDiffStageFlags[];
  other: boolean;
  opaque: boolean;
  excluded: boolean;
};
type PreparedSide = { description: WorkspaceDiffSide; payload?: WorkspaceDiffPayload | undefined };
type PreparedFile = {
  record: WorkspaceDiffFile;
  left?: WorkspaceDiffPayload;
  right?: WorkspaceDiffPayload;
};
const noFlags = Object.freeze({
  skipWorktree: false,
  assumeUnchanged: false,
  intentToAdd: false,
  sparseInherited: false,
});
const absent = Object.freeze({ kind: "absent" as const });

/** Actual same-query Source/FD capture runs inventory, complete bytes, then private no-index pairs. */
export class WorkspaceDiffEngine {
  readonly #paths = new Map<string, PathInput>();
  readonly #blobs = new Map<string, Promise<PreparedSide>>();
  readonly #workingPaths = new Map<string, string>();
  readonly #reasons = new Set<WorkspaceDiffReason>();
  readonly #prepared: PreparedFile[] = [];
  #empty: WorkspaceDiffPayload | undefined;
  #building: Promise<WorkspaceDiffManifest> | undefined;
  #inventoryComplete = true;
  #headInventoryComplete = true;
  #repositoryRoot: string | undefined;
  #workspaceRoot: string | undefined;
  #head: WorkspaceDiffManifest["head"] | undefined;
  #stageGraphSHA256: string | undefined;
  constructor(
    private readonly source: WorkspaceDiffSource,
    private readonly capture: WorkspaceDiffCapture,
    private readonly budget: WorkspaceDiffGitBudget,
  ) {}

  #relative(repositoryPath: string, opaque = false): string | undefined {
    const root = this.#repositoryRoot,
      workspace = this.#workspaceRoot;
    if (root === undefined || workspace === undefined)
      throw new Error("原三面查询没有已确认工作树。");
    const absolute = resolve(root, ...repositoryPath.split("/"));
    if (!contains(workspace, absolute, false)) return undefined;
    const path = relative(workspace, absolute).split(sep).join("/");
    workspaceDiffPath(Buffer.from(path));
    const requested = this.source.requestedPath;
    return requested === undefined ||
      requested === path ||
      (opaque && requested.startsWith(path + "/"))
      ? path
      : undefined;
  }
  #path(repositoryPath: string, opaque = false): PathInput | undefined {
    const path = this.#relative(repositoryPath, opaque);
    if (path === undefined) return undefined;
    let value = this.#paths.get(path);
    if (value === undefined) {
      if (this.#paths.size >= 100_000)
        throw new RangeError("已知差异清单超过原完整图上界，未截断结果。");
      value = {
        path,
        repositoryPath,
        stages: [],
        other: false,
        opaque,
        excluded: this.source.excludedPath(path),
      };
      this.#paths.set(path, value);
    } else if (value.repositoryPath !== repositoryPath) throw new Error("原三面清单路径名字冲突。");
    value.opaque ||= opaque;
    return value;
  }
  #reason(cause: unknown): WorkspaceDiffReason {
    if (
      this.budget.remainingBytes === 0 ||
      Date.now() >= this.budget.deadline ||
      (cause instanceof GitReadError && (cause.code === "timeout" || cause.code === "overflow"))
    )
      return "git-budget";
    if (cause instanceof RangeError) return "capture-budget";
    return "source-unavailable";
  }
  async #inventory(): Promise<void> {
    const objects = this.source.objects,
      reader = this.source.reader(),
      context = this.source.context,
      selection = this.source.selection;
    const selected = selection.entries;
    this.#repositoryRoot = context.worktree.root ?? undefined;
    this.#workspaceRoot = context.layout.sourceRoot;
    this.#stageGraphSHA256 = objects.stageGraphSHA256;
    this.#head = Object.freeze(
      objects.head.kind === "commit"
        ? { kind: "commit", oid: objects.head.oid }
        : { kind: "unborn" },
    );
    for (const flags of this.source.flags.stages)
      this.#path(flags.stage.path, flags.stage.mode === "160000")?.stages.push(flags);
    for (const path of selection.opaquePaths) this.#path(path, true);
    for (const entry of selected) {
      const binding = await this.source.selectionPath(entry);
      if (binding.entry !== entry) throw new Error("原三面名字绑定缺同已签selection entry。");
      if (entry.repositoryPath === "") continue;
      const path = relative(context.layout.sourceRoot, entry.path).split(sep).join("/");
      workspaceDiffPath(Buffer.from(path));
      this.#workingPaths.set(binding.repositoryPath, path);
      if (!binding.tracked && entry.kind !== "directory") this.#path(binding.repositoryPath);
    }

    try {
      if (objects.head.kind === "commit") {
        const output = await reader.readBytes({ kind: "tree", oid: objects.head.oid });
        if (output.exitCode !== 0 || output.stderr.length !== 0)
          throw new Error("原HEAD原始tree清单未完整确认。");
        for (const raw of workspaceDiffRecords(output.stdout)) {
          const record = workspaceDiffTreeRecord(raw, context.format.objectFormat);
          const value = this.#path(record.path, record.mode === "160000");
          if (value === undefined) continue;
          if (value.head !== undefined) throw new Error("原HEAD完整tree重复名字。");
          value.head = record;
        }
      }
    } catch (cause) {
      this.#inventoryComplete = false;
      this.#headInventoryComplete = false;
      this.#reasons.add("inventory");
      this.#reasons.add(this.#reason(cause));
    }
    let carry = Buffer.alloc(0);
    try {
      await this.source.inventory("others", async (raw) => {
        let start = 0;
        while (start < raw.length) {
          const end = raw.indexOf(0, start),
            finish = end < 0 ? raw.length : end;
          if (carry.length + finish - start > 4097) throw new Error("同原other完整名字超4KiB。");
          const row = Buffer.concat([carry, raw.subarray(start, finish)]);
          carry = Buffer.alloc(0);
          if (end < 0) {
            carry = row;
            break;
          }
          const directory = row[row.length - 1] === 47;
          const path = workspaceDiffPath(directory ? row.subarray(0, -1) : row);
          const value = this.#path(path, directory);
          if (value !== undefined) value.other = true;
          start = end + 1;
        }
      });
      if (carry.length !== 0) throw new Error("原other清单缺最后NUL，未签完整。");
    } catch (cause) {
      this.#inventoryComplete = false;
      this.#reasons.add("inventory");
      this.#reasons.add(this.#reason(cause));
    }
    if (this.source.requestedPath !== undefined && this.#paths.size === 0) {
      const root = this.#repositoryRoot,
        workspace = this.#workspaceRoot;
      if (root === undefined || workspace === undefined)
        throw new Error("原单文件query缺同真实root。");
      const repositoryPath = relative(
        root,
        resolve(workspace, ...this.source.requestedPath.split("/")),
      )
        .split(sep)
        .join("/");
      this.#path(repositoryPath);
    }
  }
  #metadata(entry: WorkspaceDiffTreeRecord | GitStageInput | undefined): WorkspaceDiffSide {
    return entry === undefined
      ? absent
      : Object.freeze({
          kind: entry.mode === "160000" ? "gitlink" : "blob",
          mode: entry.mode,
          oid: entry.oid,
        });
  }
  async #blob(entry: WorkspaceDiffTreeRecord | GitStageInput | undefined): Promise<PreparedSide> {
    if (entry === undefined) return { description: absent, payload: this.#empty };
    if (entry.mode === "160000") return { description: this.#metadata(entry) };
    let original = this.#blobs.get(entry.oid);
    if (original === undefined) {
      original = Promise.resolve().then(async () => {
        this.budget.assertCurrent();
        const value = await readWorkspaceDiffBlob(
          this.source.reader(),
          entry.oid,
          this.source.context.format.objectFormat,
          Math.max(
            0,
            Math.min(32 * 1024 * 1024 - this.capture.capturedBytes, this.budget.remainingBytes),
          ),
        );
        const payload = await this.capture.bytes(value.bytes);
        return {
          description: Object.freeze({
            kind: "blob" as const,
            oid: value.oid,
            bytes: payload.bytes,
            sha256: payload.sha256,
          }),
          payload,
        };
      });
      this.#blobs.set(entry.oid, original);
    }
    const side = await original;
    return { ...side, description: Object.freeze({ ...side.description, mode: entry.mode }) };
  }
  async #working(path: string, indexed: GitStageInput | undefined): Promise<PreparedSide> {
    const entry: WorkspaceDiffSourceEntry = await this.capture.sourceEntry(path);
    if (entry.kind === "absent") return { description: absent, payload: this.#empty };
    const version = Object.freeze(
      Object.fromEntries(
        Object.entries(entry.version).map(([name, value]) => [name, String(value)]),
      ),
    );
    if (entry.kind === "unsupported")
      return { description: Object.freeze({ kind: "unsupported", version }) };
    if (entry.kind === "symlink") {
      const payload =
        entry.payload ?? (await this.capture.bytes(Buffer.from(entry.targetBase64, "base64")));
      return {
        description: Object.freeze({
          kind: "symlink",
          mode: "120000",
          bytes: payload.bytes,
          sha256: payload.sha256,
          version,
          linkOutside: entry.outside,
        }),
        payload,
      };
    }
    const mode = nativeExecutableBits()
      ? (Number.parseInt(entry.mode, 8) & 0o111) !== 0
        ? "100755"
        : "100644"
      : indexed?.mode === "100755"
        ? "100755"
        : "100644";
    return {
      description: Object.freeze({
        kind: "file",
        mode,
        bytes: entry.payload.bytes,
        sha256: entry.payload.sha256,
        version,
      }),
      payload: entry.payload,
    };
  }
  #record(
    input: PathInput,
    view: WorkspaceDiffView,
    flags: WorkspaceDiffStageFlags | undefined,
    from: WorkspaceDiffSide,
    to: WorkspaceDiffSide,
    complete = false,
    reason?: WorkspaceDiffReason,
  ): WorkspaceDiffFile {
    return Object.freeze({
      path: input.path,
      repositoryPath: input.repositoryPath,
      view,
      stage: flags?.stage.stage ?? 0,
      conflicted: input.stages.some((item) => item.stage.stage !== 0),
      flags:
        flags === undefined
          ? noFlags
          : Object.freeze({
              skipWorktree: flags.skipWorktree,
              assumeUnchanged: flags.assumeUnchanged,
              intentToAdd: flags.intentToAdd,
              sparseInherited: flags.sparseInherited,
            }),
      from,
      to,
      complete,
      status: reason === "opaque-repository" ? "opaque" : "partial",
      ...(reason === undefined ? {} : { reason }),
    });
  }
  #preparePair(
    input: PathInput,
    view: WorkspaceDiffView,
    flags: WorkspaceDiffStageFlags | undefined,
    left: PreparedSide,
    right: PreparedSide,
  ): void {
    if (
      view === "staged" &&
      (left.description.kind === "gitlink" || right.description.kind === "gitlink")
    ) {
      const record = this.#record(input, view, flags, left.description, right.description, true);
      const status =
        left.description.kind === "absent"
          ? "added"
          : right.description.kind === "absent"
            ? "deleted"
            : left.description.oid === right.description.oid &&
                left.description.mode === right.description.mode
              ? "equal"
              : "changed";
      this.#prepared.push({
        record: Object.freeze({
          ...record,
          status,
          metadataOnly: true,
          ...(status === "equal" ? { equalityProof: "original-oid" as const } : {}),
        }),
      });
      return;
    }
    const opaque =
      left.description.kind === "gitlink" ||
      right.description.kind === "gitlink" ||
      left.payload === undefined ||
      right.payload === undefined;
    this.#prepared.push({
      record: this.#record(
        input,
        view,
        flags,
        left.description,
        right.description,
        false,
        opaque
          ? input.opaque || left.description.kind === "gitlink"
            ? "opaque-repository"
            : "unsupported"
          : undefined,
      ),
      ...(left.payload === undefined ? {} : { left: left.payload }),
      ...(right.payload === undefined ? {} : { right: right.payload }),
    });
  }
  async #capturePath(input: PathInput): Promise<void> {
    const stages: readonly (WorkspaceDiffStageFlags | undefined)[] =
      input.stages.length === 0 ? [undefined] : input.stages;
    let unavailable: WorkspaceDiffReason | undefined;
    try {
      if (!input.excluded) this.capture.reservePath(input.path);
    } catch (cause) {
      unavailable = this.#reason(cause);
    }
    if (
      input.excluded ||
      unavailable !== undefined ||
      this.budget.remainingBytes === 0 ||
      Date.now() >= this.budget.deadline
    ) {
      const reason = input.excluded ? "source-excluded" : (unavailable ?? "git-budget");
      this.#reasons.add(reason);
      for (const flags of stages) {
        if (input.head !== undefined || flags !== undefined)
          this.#prepared.push({
            record: this.#record(
              input,
              "staged",
              flags,
              this.#metadata(input.head),
              this.#metadata(flags?.stage),
              false,
              reason,
            ),
          });
        this.#prepared.push({
          record: this.#record(
            input,
            flags === undefined ? "untracked" : "worktree",
            flags,
            this.#metadata(flags?.stage),
            Object.freeze({ kind: "unsupported" }),
            false,
            reason,
          ),
        });
      }
      return;
    }
    let working: PreparedSide | undefined;
    const stage0 = input.stages.find((item) => item.stage.stage === 0);
    for (const flags of stages) {
      const stage = flags?.stage;
      if (input.head !== undefined || stage !== undefined) {
        try {
          if (!this.#headInventoryComplete) {
            this.#prepared.push({
              record: this.#record(
                input,
                "staged",
                flags,
                input.head === undefined
                  ? Object.freeze({ kind: "unsupported" })
                  : this.#metadata(input.head),
                this.#metadata(stage),
                false,
                "inventory",
              ),
            });
          } else if (
            input.head?.oid === stage?.oid &&
            input.head?.mode === stage?.mode &&
            flags?.intentToAdd !== true
          ) {
            const record = this.#record(
              input,
              "staged",
              flags,
              this.#metadata(input.head),
              this.#metadata(stage),
              true,
            );
            this.#prepared.push({
              record: Object.freeze({
                ...record,
                status: record.conflicted ? "conflict" : "equal",
                equalityProof: "original-oid",
                ...(stage?.mode === "160000" ? { metadataOnly: true } : {}),
              }),
            });
          } else
            this.#preparePair(
              input,
              "staged",
              flags,
              await this.#blob(input.head),
              await this.#blob(stage),
            );
        } catch (cause) {
          const reason = this.#reason(cause);
          this.#reasons.add(reason);
          this.#prepared.push({
            record: this.#record(
              input,
              "staged",
              flags,
              this.#metadata(input.head),
              this.#metadata(stage),
              false,
              reason,
            ),
          });
        }
      }
      if (stage === undefined && !input.other && input.head !== undefined) continue;
      const view = stage === undefined ? "untracked" : "worktree";
      try {
        working ??= input.opaque
          ? { description: Object.freeze({ kind: "unsupported" as const }) }
          : await this.#working(
              this.#workingPaths.get(input.repositoryPath) ?? input.path,
              stage0?.stage ?? stage,
            );
        if (working.description.kind === "absent" && flags?.skipWorktree === true) {
          const record = this.#record(input, view, flags, this.#metadata(stage), absent, true);
          this.#prepared.push({ record: Object.freeze({ ...record, status: "sparse-absent" }) });
        } else if (stage !== undefined || input.other || input.head === undefined)
          this.#preparePair(input, view, flags, await this.#blob(stage), working);
      } catch (cause) {
        const reason = this.#reason(cause);
        this.#reasons.add(reason);
        this.#prepared.push({
          record: this.#record(
            input,
            view,
            flags,
            this.#metadata(stage),
            Object.freeze({ kind: "unsupported" }),
            false,
            reason,
          ),
        });
      }
    }
  }
  #completed(
    record: WorkspaceDiffFile,
    comparison: WorkspaceDiffFile["comparison"],
  ): WorkspaceDiffFile {
    if (comparison === undefined) return record;
    const status = record.conflicted
      ? "conflict"
      : record.flags.intentToAdd
        ? "intent-to-add"
        : record.from.kind === "absent" && record.to.kind !== "absent"
          ? "added"
          : record.to.kind === "absent" && record.from.kind !== "absent"
            ? "deleted"
            : !comparison.equal
              ? "changed"
              : record.from.mode !== record.to.mode
                ? "mode-changed"
                : "equal";
    return Object.freeze({ ...record, complete: true, status, comparison });
  }
  build(): Promise<WorkspaceDiffManifest> {
    return (this.#building ??= Promise.resolve().then(async () => {
      let conversionHints: WorkspaceDiffManifest["conversionHints"];
      try {
        await this.source.prepare();
        await this.#inventory();
        conversionHints = await new WorkspaceDiffConversionHintsCapture(
          this.source,
          this.capture,
          this.budget,
        ).collect(
          [...this.#paths.values()].filter((input) => !input.excluded).map((input) => input.path),
        );
      } catch (cause) {
        const known = this.source.knownIndex;
        if (known === undefined) throw cause;
        const reason = this.#reason(cause);
        const partial = partialWorkspaceDiffManifest(known, this.capture.sourceRecords, reason);
        const original: unknown = cause instanceof ToolReadFailure ? cause.cause : cause;
        if (
          reason !== "source-unavailable" ||
          !(original instanceof GitMetadataReadDenied) ||
          original.purpose !== "excludes"
        )
          return partial;
        // The original denial prevented selecting a worktree and collecting conversion sources.
        return Object.freeze({
          ...partial,
          conversionHints: workspaceDiffConversionHintsSchema.parse({
            kind: "not-compared",
            conversionExecuted: false,
            matchingEvaluated: false,
            complete: false,
            sources: [],
            unresolved: [WORKSPACE_DIFF_EXTERNAL_IGNORE_NOTICE],
          }),
        });
      }
      this.#empty = await this.capture.bytes(Buffer.alloc(0));
      for (const input of this.#paths.values()) await this.#capturePath(input);
      let versionFailure: WorkspaceDiffReason | undefined;
      try {
        await this.source.check();
        await this.capture.verifySources();
      } catch (cause) {
        versionFailure = this.#reason(cause);
        this.#reasons.add(versionFailure);
      }
      const files: WorkspaceDiffFile[] = [];
      for (const entry of this.#prepared) {
        if (versionFailure !== undefined) {
          files.push(
            Object.freeze({
              ...entry.record,
              complete: false,
              status: "partial",
              reason: versionFailure,
            }),
          );
          continue;
        }
        if (
          entry.left === undefined ||
          entry.right === undefined ||
          entry.record.reason !== undefined
        ) {
          files.push(entry.record);
          if (!entry.record.complete) this.#reasons.add(entry.record.reason ?? "not-compared");
          continue;
        }
        if (entry.left.bytes === entry.right.bytes && entry.left.sha256 === entry.right.sha256) {
          const record = entry.record;
          const status = record.conflicted
            ? "conflict"
            : record.flags.intentToAdd
              ? "intent-to-add"
              : record.from.kind === "absent" && record.to.kind !== "absent"
                ? "added"
                : record.to.kind === "absent" && record.from.kind !== "absent"
                  ? "deleted"
                  : record.from.mode !== record.to.mode
                    ? "mode-changed"
                    : "equal";
          files.push(
            Object.freeze({ ...record, complete: true, status, equalityProof: "captured-sha256" }),
          );
          continue;
        }
        try {
          files.push(
            this.#completed(
              entry.record,
              await compareWorkspaceDiffPayloads(
                this.source.reader(),
                this.capture,
                entry.left,
                entry.right,
              ),
            ),
          );
        } catch (cause) {
          const reason = this.#reason(cause);
          this.#reasons.add(reason);
          files.push(
            Object.freeze({ ...entry.record, complete: false, status: "partial", reason }),
          );
        }
      }
      try {
        await this.source.check();
        await this.capture.verifySources();
      } catch (cause) {
        const reason = this.#reason(cause);
        versionFailure ??= reason;
        this.#reasons.add(reason);
        for (let index = 0; index < files.length; index++) {
          const file = files[index];
          if (file !== undefined)
            files[index] = Object.freeze({
              ...file,
              complete: false,
              status: "partial",
              reason: versionFailure,
            });
        }
      }
      const head = this.#head,
        stageGraphSHA256 = this.#stageGraphSHA256,
        records = this.capture.sourceRecords;
      if (head === undefined || stageGraphSHA256 === undefined)
        throw new Error("原三面清单缺完整捕获来源头。");
      const partial = files.filter((file) => !file.complete).length;
      return Object.freeze({
        kind: "raw-bytes",
        conversionHints,
        complete: this.#inventoryComplete && versionFailure === undefined && partial === 0,
        inventoryComplete: this.#inventoryComplete,
        sourceVersionsConfirmed: versionFailure === undefined,
        head,
        files: Object.freeze(files),
        reasons: Object.freeze([...this.#reasons]),
        counts: Object.freeze({
          paths: this.#paths.size,
          records: files.length,
          compared: files.filter((file) => file.comparison !== undefined).length,
          equal: files.filter((file) => file.complete && file.status === "equal").length,
          changed: files.filter(
            (file) => file.complete && !["equal", "sparse-absent"].includes(file.status),
          ).length,
          partial,
        }),
        provenance: Object.freeze({
          stageGraphSHA256,
          sourceRecordCount: records.count,
          sourceRecordSHA256: records.sha256,
        }),
      });
    }));
  }
}
