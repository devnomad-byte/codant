import { lstat, mkdir, rename } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import { filesystemPathKey } from "../platform.js";
import {
  assertSkillPackageSnapshot,
  readSkillPackage,
  readSkillPackageFile,
  skillPackagePath,
} from "../skills/bundle-read.js";
import type { SkillPackageObservation, SkillPackageSnapshot } from "../skills/bundle-read.js";
import { skillBundleFileModes, skillBundleModesSchema } from "../skills/bundle-modes.js";
import {
  ensureSkillPackageParents,
  writeSkillPackageDirectoryNew,
  writeSkillPackageFileNew,
} from "../skills/bundle-write.js";
import type { SkillPackageDirectory } from "../skills/bundle-write.js";
import { skillAssetDigest, SkillPackageError } from "../skills/bundle.js";
import type { SkillBundle } from "../skills/bundle.js";
import {
  skillPublicationCompleteSchema,
  skillPublicationPointerSchema,
} from "../skills/publication-state.js";
import type { SkillPublicationObserver } from "../skills/publication-state.js";
import { assertSkillRead } from "../skills/read.js";
import type { SkillReadContext } from "../skills/read.js";
import { sameFileMetadata } from "./file-version.js";

export interface SkillPublishPaths {
  readonly anchor: string;
  readonly namespace: string;
  readonly target: string;
  readonly operations: string;
  readonly action: string;
  readonly stage: string;
  readonly history: string;
  readonly state: string;
  readonly pointer: string;
  readonly pointerTemporary: string;
}

/** A name/actionId are already strict host-owned values; no directory field comes from the model. */
export function skillPublishPaths(
  anchor: string,
  namespace: string,
  name: string,
  actionId: string,
): SkillPublishPaths {
  const operations = join(dirname(namespace), "skill-operations");
  const action = join(operations, actionId),
    state = join(namespace, ".publish-state");
  return Object.freeze({
    anchor,
    namespace,
    target: join(namespace, name),
    operations,
    action,
    stage: join(action, "stage"),
    history: join(action, "history"),
    state,
    pointer: join(state, name + ".json"),
    pointerTemporary: join(action, "pending-pointer.json"),
  });
}

/** This writer owns its original parent identities across phases; journals only use new wx files. */
export class SkillPublicationTransaction {
  readonly #known = new Map<string, SkillPackageDirectory>();
  #pending: Awaited<ReturnType<typeof readSkillPackageFile>> | undefined;
  #modeManifest: SkillPackageObservation | undefined;
  #manifestDigest: string | undefined;
  phase = "action-prepared";
  complete = false;
  historyMoved = false;
  constructor(
    readonly paths: SkillPublishPaths,
    readonly actionId: string,
    readonly name: string,
    private readonly context: SkillReadContext,
    private readonly observer: SkillPublicationObserver,
  ) {}

  #remember(items: readonly SkillPackageDirectory[]): void {
    for (const item of items) {
      const key = filesystemPathKey(item.path),
        old = this.#known.get(key);
      if (old !== undefined && (old.dev !== item.dev || old.ino !== item.ino))
        throw new SkillPackageError("publication-directory-changed");
      this.#known.set(key, item);
    }
  }
  async guard(): Promise<void> {
    assertSkillRead(this.context);
    for (const item of this.#known.values()) {
      const actual = await skillPackagePath(this.paths.anchor, item.path, this.context);
      assertSkillRead(this.context);
      const info = await lstat(actual, { bigint: true });
      assertSkillRead(this.context);
      if (
        filesystemPathKey(actual) !== filesystemPathKey(item.path) ||
        !info.isDirectory() ||
        info.dev !== item.dev ||
        info.ino !== item.ino
      )
        throw new SkillPackageError("publication-directory-changed");
    }
    if (this.#modeManifest !== undefined)
      await assertSkillPackageSnapshot(
        {
          anchor: this.paths.anchor,
          root: this.paths.action,
          observations: [this.#modeManifest],
        },
        this.context,
      );
  }
  async #parents(path: string): Promise<void> {
    await this.guard();
    this.#remember(await ensureSkillPackageParents(this.paths.anchor, path, this.context));
    await this.guard();
  }
  async #file(path: string, bytes: Buffer): Promise<void> {
    await this.guard();
    await writeSkillPackageFileNew(this.paths.anchor, path, bytes, false, this.context, [
      ...this.#known.values(),
    ]);
    await this.guard();
  }
  async #journal(sequence: string): Promise<void> {
    const bytes = Buffer.from(
      JSON.stringify({ version: 1, actionId: this.actionId, name: this.name, phase: this.phase }) +
        "\n",
    );
    if (bytes.length > 1024) throw new SkillPackageError("publication-journal-limit");
    await this.#file(join(this.paths.action, sequence + ".json"), bytes);
  }
  async prepare(bundle: SkillBundle, intent: Buffer): Promise<SkillPackageSnapshot> {
    if (intent.length > 8192) throw new SkillPackageError("publication-intent-limit");
    this.phase = "managed-parents-started";
    await this.#parents(this.paths.namespace);
    await this.#parents(this.paths.state);
    await this.#parents(this.paths.operations);
    await this.guard();
    this.phase = "operation-directory-started";
    await mkdir(this.paths.action, { mode: 0o700 });
    assertSkillRead(this.context);
    await this.#parents(this.paths.action);
    this.phase = "operation-directory-created";
    await this.#file(join(this.paths.action, "intent.json"), intent);
    const modes = skillBundleFileModes(bundle);
    const manifest = Buffer.from(
      JSON.stringify(
        skillBundleModesSchema.parse({
          version: 1,
          bundleVersion: bundle.version,
          files: modes,
        }),
      ) + "\n",
    );
    if (manifest.length > 512 * 1024) throw new SkillPackageError("publication-manifest-limit");
    const manifestPath = join(this.paths.action, "bundle-manifest.json");
    await this.#file(manifestPath, manifest);
    const confirmed = await readSkillPackageFile(
      this.paths.anchor,
      manifestPath,
      this.context,
      { remainingBytes: 512 * 1024 },
      512 * 1024,
    );
    if (!confirmed.content.equals(manifest))
      throw new SkillPackageError("publication-manifest-changed");
    this.#modeManifest = { path: confirmed.path, info: confirmed.info };
    this.#manifestDigest = skillAssetDigest(confirmed.content);
    await this.#journal("01-operation-created");
    this.phase = "stage-write-started";
    const created = await writeSkillPackageDirectoryNew(
      this.paths.anchor,
      this.paths.stage,
      bundle,
      this.context,
    );
    this.#remember([created]);
    await this.guard();
    const stage = await readSkillPackage(
      this.paths.anchor,
      this.paths.stage,
      this.context,
      undefined,
      modes,
    );
    if (stage.bundle.version !== bundle.version)
      throw new SkillPackageError("publication-stage-version");
    this.phase = "stage-verified";
    await this.#journal("02-stage-verified");
    return stage;
  }
  async #absent(path: string): Promise<void> {
    await this.guard();
    try {
      await lstat(path, { bigint: true });
      assertSkillRead(this.context);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
      assertSkillRead(this.context);
      return;
    }
    throw new SkillPackageError("publication-target-exists");
  }
  async #assertPending(): Promise<void> {
    await this.guard();
    const expected = this.#pending;
    if (expected === undefined) throw new SkillPackageError("publication-pending-required");
    const actual = await readSkillPackageFile(
      this.paths.anchor,
      this.paths.pointer,
      this.context,
      { remainingBytes: 1024 },
      1024,
    );
    if (!sameFileMetadata(expected.info, actual.info) || !expected.content.equals(actual.content))
      throw new SkillPackageError("publication-pointer-changed");
  }
  async pending(): Promise<void> {
    await this.guard();
    let previous: Awaited<ReturnType<typeof readSkillPackageFile>> | undefined;
    try {
      previous = await readSkillPackageFile(
        this.paths.anchor,
        this.paths.pointer,
        this.context,
        { remainingBytes: 1024 },
        1024,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
    }
    if (previous !== undefined)
      await this.#file(join(this.paths.action, "previous-pointer.json"), previous.content);
    const next = skillPublicationPointerSchema.parse({
      version: 1,
      name: this.name,
      actionId: this.actionId,
    });
    const bytes = Buffer.from(JSON.stringify(next) + "\n");
    await this.#file(this.paths.pointerTemporary, bytes);
    await this.guard();
    if (previous === undefined) await this.#absent(this.paths.pointer);
    else {
      const current = await readSkillPackageFile(
        this.paths.anchor,
        this.paths.pointer,
        this.context,
        { remainingBytes: 1024 },
        1024,
      );
      if (
        !sameFileMetadata(previous.info, current.info) ||
        !previous.content.equals(current.content)
      )
        throw new SkillPackageError("publication-pointer-changed");
    }
    this.phase = "pending-pointer-replace-started";
    this.observer.changed();
    assertSkillRead(this.context);
    let failure: unknown;
    try {
      await rename(this.paths.pointerTemporary, this.paths.pointer);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        this.observer.changed();
      } catch (observer) {
        if (failure !== undefined)
          throw new AggregateError(
            [failure, observer],
            "Publication pointer and observer unconfirmed",
            { cause: failure },
          );
        throw observer;
      }
    }
    this.phase = "pending-pointer-written";
    await this.guard();
    const confirmed = await readSkillPackageFile(
      this.paths.anchor,
      this.paths.pointer,
      this.context,
      { remainingBytes: 1024 },
      1024,
    );
    if (!confirmed.content.equals(bytes))
      throw new SkillPackageError("publication-pointer-changed");
    this.#pending = confirmed;
    await this.#journal("03-pending-confirmed");
  }
  async commit(
    bundle: SkillBundle,
    old: SkillPackageSnapshot | undefined,
  ): Promise<SkillPackageSnapshot> {
    await this.#assertPending();
    if (this.#manifestDigest === undefined)
      throw new SkillPackageError("publication-manifest-required");
    if (old !== undefined) {
      await assertSkillPackageSnapshot(old, this.context);
      await this.#absent(this.paths.history);
      this.phase = "history-move-started";
      assertSkillRead(this.context);
      await rename(this.paths.target, this.paths.history);
      this.historyMoved = true;
      this.phase = "history-moved";
      await this.guard();
      const history = await readSkillPackage(
        this.paths.anchor,
        this.paths.history,
        this.context,
        undefined,
        skillBundleFileModes(old.bundle),
      );
      if (
        history.bundle.version !== old.bundle.version ||
        history.observations.length !== old.observations.length
      )
        throw new SkillPackageError("publication-history-version");
      for (const observed of old.observations) {
        const path = relative(old.root, observed.path);
        const current = history.observations.find(
          (entry) => relative(history.root, entry.path) === path,
        );
        if (
          current === undefined ||
          (path === ""
            ? observed.info.dev !== current.info.dev ||
              observed.info.ino !== current.info.ino ||
              observed.info.size !== current.info.size ||
              observed.info.mtimeNs !== current.info.mtimeNs
            : !sameFileMetadata(observed.info, current.info))
        )
          throw new SkillPackageError("publication-history-identity");
      }
      await this.#journal("04-history-verified");
    }
    await this.#assertPending();
    await this.#absent(this.paths.target);
    this.phase = "target-write-started";
    const created = await writeSkillPackageDirectoryNew(
      this.paths.anchor,
      this.paths.target,
      bundle,
      this.context,
    );
    this.#remember([created]);
    await this.guard();
    const target = await readSkillPackage(
      this.paths.anchor,
      this.paths.target,
      this.context,
      undefined,
      skillBundleFileModes(bundle),
    );
    if (
      target.bundle.version !== bundle.version ||
      filesystemPathKey(target.root) !== filesystemPathKey(created.path)
    )
      throw new SkillPackageError("publication-target-version");
    this.phase = "target-verified";
    await this.#journal("05-target-verified");
    const bytes = Buffer.from(
      JSON.stringify(
        skillPublicationCompleteSchema.parse({
          version: 1,
          name: this.name,
          actionId: this.actionId,
          phase: "complete",
          bundleVersion: bundle.version,
          manifestDigest: this.#manifestDigest,
        }),
      ) + "\n",
    );
    if (bytes.length > 1024) throw new SkillPackageError("publication-complete-limit");
    await assertSkillPackageSnapshot(target, this.context);
    await this.#assertPending();
    this.phase = "complete-write-started";
    this.observer.changed();
    assertSkillRead(this.context);
    let failure: unknown;
    try {
      await this.#file(join(this.paths.action, "complete.json"), bytes);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        this.observer.changed();
      } catch (observer) {
        if (failure !== undefined)
          throw new AggregateError(
            [failure, observer],
            "Publication completion and observer unconfirmed",
            { cause: failure },
          );
        throw observer;
      }
    }
    this.complete = true;
    this.phase = "complete-confirmed";
    await this.guard();
    return target;
  }
}
