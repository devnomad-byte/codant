import type { GitObjectInputs } from "./hunt-git-objects-types.js";
import type { GitWorkingSelection } from "./hunt-git-working-selection.js";
import type { GitObjectsPreparedData } from "./hunt-git-objects.js";

import { HuntGitConfig } from "./hunt-git-config.js";
import type { GitConfigGraphProof } from "./hunt-git-config.js";

import type { HuntArtifact } from "./hunt-artifact.js";
import type { HuntGit } from "./hunt-git.js";
import type { HuntSnapshot } from "./hunt-snapshot.js";
import type { GitSourceLayoutProof } from "./hunt-snapshot-layout.js";
import type { GitMetadataProof } from "./hunt-git-context.js";

export type GitInputPurpose = "head" | "index" | "shared-index";
export type GitConfigSource = Readonly<{
  sourceRoot: string;
  gitDir: string;
  commonDir: string;
}>;
export type GitInputSource = Readonly<{
  sourceRoot: string;
  gitDir: string;
  commonDir: string;
  headPath: string;
  indexPath: string;
  objectFormat: "sha1" | "sha256";
  head: Readonly<{ kind: "commit"; oid: string } | { kind: "unborn"; reference: string }>;
}>;
export type GitInputVersion = Readonly<{
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
  mode: string;
  uid: string;
  nlink: string;
}>;
export type GitInputProof = {
  kind: "git-input-entry";
  purpose: GitInputPurpose;
  path: string;
  present: boolean;
  absentPaths: readonly string[];
  ancestors: readonly { path: string; version: GitInputVersion }[];
  version?: GitInputVersion;
  payload?: { path: string; bytes: number; sha256: string };
  resourcesClosed: true;
};
export type GitConfigProof = {
  kind: "git-config-input";
  origin: string;
  present: boolean;
  bytes: number;
  sha256: string | null;
  version?: GitInputVersion;
  ancestors: readonly { path: string; version: GitInputVersion }[];
  ramOnly: true;
  resourcesClosed: true;
  absentPaths?: readonly string[];
};
export type CapturedGitConfig = {
  source: GitConfigSource;
  proof: GitConfigProof;
  bytes: Buffer;
};
export type GitConfigRoots = Readonly<{
  source: GitConfigSource;
  common: CapturedGitConfig;
  repositoryFormatVersion: number;
  worktreeConfig: boolean;
}>;
export type GitConfigCapture =
  { parent: CapturedGitConfig; row: number } | { worktree: GitConfigRoots };
export type GitConfigParser = {
  cwd: string;
  ceiling: string;
  assert: () => void;
  check: () => Promise<void>;
};
export type GitConfigRow = Readonly<{
  key: string;
  value: string | null;
  rawKey: Buffer;
  rawValue: Buffer | null;
}>;
export type HuntGitInputData =
  | GitObjectsPreparedData
  | GitMetadataProof
  | GitSourceLayoutProof
  | {
      kind: "git-config-roots";
      source: GitConfigSource;
      commonSHA256: string | null;
      version: string;
      repositoryFormatVersion: number;
      worktreeConfig: boolean;
      formatValidated: false;
      inputGraphComplete: false;
      privateViewReady: false;
      baselineComplete: false;
      isolated: false;
    }
  | GitConfigProof
  | GitInputProof
  | {
      kind: "git-inputs-retained";
      source: GitInputSource;
      sharedOID: string | null;
      indexChecksum: "verified" | "omitted" | "absent";
      inputBytes: number;
      metadata: readonly GitMetadataProof[];
      configuration?: GitConfigGraphProof;
      headVersionConfirmed: true;
      inputGraphComplete: true;
      privateViewReady: true;
      baselineComplete: false;
      isolated: false;
    };

/** Retain actual metadata through the original Snapshot; this catalog owns no native handles. */
export class HuntGitInputs {
  #capture: Promise<void> | undefined;
  #finish: Promise<void> | undefined;
  #settled = true;
  #closing = false;
  #retained = false;
  #source: GitInputSource | undefined;
  readonly #proofs: GitInputProof[] = [];
  #sharedOID: string | null = null;
  #checksum: "verified" | "omitted" | "absent" = "absent";
  #configuration: HuntGitConfig | undefined;
  #objects: GitObjectInputs | undefined;
  #selection: GitWorkingSelection | undefined;

  constructor(
    private readonly deps: {
      git: HuntGit;
      snapshot: HuntSnapshot;
      artifact: HuntArtifact;
      signal: AbortSignal;
      assertCurrent: () => void;
    },
  ) {}

  get provenance(): {
    retained: boolean;
    config: GitConfigProof | undefined;
    configRecords: number;
    configuration: GitConfigGraphProof | undefined;
    source: GitInputSource | undefined;
    proofs: readonly GitInputProof[];
    sharedOID: string | null;
    indexChecksum: "verified" | "omitted" | "absent";
    inputBytes: number;
    metadata: readonly GitMetadataProof[];
    headVersionConfirmed: boolean;
    inputGraphComplete: boolean;
    privateViewReady: boolean;
    baselineComplete: false;
    isolated: false;
  } {
    return {
      retained: this.#retained,
      config: this.#configuration?.proofs[0],
      configRecords: this.#configuration?.rows.length ?? 0,
      configuration: this.#configuration?.provenance,
      source: this.#source,
      proofs: [...this.#proofs],
      sharedOID: this.#sharedOID,
      indexChecksum: this.#checksum,
      inputBytes:
        (this.#objects?.index.proof.bytes ?? 0) +
        (this.#objects?.sharedIndex?.proof.bytes ?? 0) +
        (this.#configuration?.provenance.bytes ?? 0),
      metadata:
        this.#objects === undefined
          ? []
          : [
              this.#objects.index.proof,
              ...(this.#objects.sharedIndex === null ? [] : [this.#objects.sharedIndex.proof]),
            ],
      headVersionConfirmed: this.#retained,
      inputGraphComplete: this.#retained,
      privateViewReady: this.#retained,
      baselineComplete: false,
      isolated: false,
    };
  }

  #guard(): void {
    this.deps.signal.throwIfAborted();
    if (this.#closing) throw new Error("原Git输入已封口");
    this.deps.assertCurrent();
    this.deps.git.assertSource();
  }

  capture(): Promise<void> {
    if (this.#capture !== undefined) throw new Error("原Git输入不得重捕获");
    this.#settled = false;
    this.#capture = Promise.resolve()
      .then(async () => {
        this.#guard();
        const context = await this.deps.git.describeContext();
        this.deps.git.beginInputPreparation(this.deps.snapshot);
        const objects = await this.deps.git.prepareObjects(this.deps.snapshot, context);
        this.deps.git.assertObjectInputs(objects);
        this.#objects = objects;
        const source = await this.deps.git.describeInputSource();
        this.#source = source;
        this.#checksum = objects.indexChecksum;
        this.#sharedOID =
          objects.sharedIndex === null
            ? null
            : objects.sharedIndex.descriptor.sourcePath.slice(
                objects.sharedIndex.descriptor.sourcePath.lastIndexOf("sharedindex.") + 12,
              );
        const parser = await this.deps.snapshot.prepareConfigParser();
        const common = await this.deps.snapshot.captureGitConfig(this.deps.git, context.layout);
        const roots = await this.deps.git.prepareConfigRoots(context.layout, common, parser);
        this.#configuration = new HuntGitConfig({
          git: this.deps.git,
          snapshot: this.deps.snapshot,
          source: context.layout,
          parser,
          roots,
          guard: () => {
            this.deps.signal.throwIfAborted();
            if (this.#closing) throw new Error("原配置graph已封口");
            this.deps.assertCurrent();
          },
        });
        await this.#configuration.capture(context);
        this.#selection = await this.deps.git.prepareWorkingSelection(
          context,
          this.#configuration,
          parser,
        );
        this.deps.git.assertWorkingSelection(this.#selection);
        await objects.check();
        await this.#selection.check();
        this.#guard();
        await this.deps.artifact.append("git-inputs-retained", () => this.#guard(), {
          kind: "git-inputs-retained",
          source,
          sharedOID: this.#sharedOID,
          indexChecksum: this.#checksum,
          inputBytes: this.provenance.inputBytes,
          configuration: this.#configuration.provenance,
          metadata: this.provenance.metadata,
          headVersionConfirmed: true,
          inputGraphComplete: true,
          privateViewReady: true,
          baselineComplete: false,
          isolated: false,
        });
        this.#retained = true;
      })
      .finally(() => {
        this.#settled = true;
      });
    return this.#capture;
  }

  finish(): Promise<void> {
    this.#closing = true;
    return (this.#finish ??= Promise.resolve().then(async () => {
      try {
        await this.#capture;
      } catch {
        /* Original business cause remains at its caller. */
      }
      this.assertSettled();
    }));
  }

  assertSettled(): void {
    if (!this.#settled) throw new Error("原Git输入accepted业务尚未确认");
  }
}
