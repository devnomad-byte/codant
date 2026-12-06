import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, readlink, realpath, rename, symlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { assertPrivateRuntimePath, filesystemPathKey, nativePublicationMode } from "../platform.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { SnapshotEntry } from "./hunt-snapshot-verification.js";
import type { HuntMergeCandidate } from "./hunt-merge-candidate.js";
import type {
  HuntPublicationData,
  HuntPublicationOperation,
  HuntPublicationPlan,
} from "./hunt-publication-plan.js";
type Facts = SnapshotEntry["facts"];
export type HuntPublicationParentChange = Readonly<{
  plan: HuntPublicationPlan;
  path: string;
  beforeVersion: Readonly<Record<string, string>>;
  afterVersion: Readonly<Record<string, string>>;
  beforeNamesSHA256: string;
  afterNamesSHA256: string;
  addedName: string;
}>;
export type HuntPublicationInstallation = Readonly<{
  plan: HuntPublicationPlan;
  guard: () => void;
  checkInputs: () => Promise<void>;
  acceptBackupParent: (change: HuntPublicationParentChange) => Promise<void>;
  record: (
    data: Pick<
      HuntPublicationData,
      "phase" | "ordinal" | "operation" | "resourcesClosed" | "outcome"
    >,
  ) => Promise<void>;
}>;
type PublicationRefs = {
  physical: HuntSnapshotIO;
  root: string;
  entries: Map<string, SnapshotEntry>;
  originalEntries: ReadonlyMap<string, SnapshotEntry>;
  guard: () => void;
  io: <T>(operation: () => Promise<T>) => Promise<T>;
  facts: (value: BigIntStats) => Facts;
  same: (a: Facts, b: Facts) => boolean;
  path: (raw: string) => string;
  names: (path: string) => Promise<Set<string>>;
  current: (path: string) => Promise<void>;
  ancestors: (path: string) => Promise<void>;
  refreshParent: (path: string, remove: boolean) => Promise<void>;
};
/** Only the original Installer lends this complete target map and its physical owner. */
export class HuntCandidatePublication {
  #original: Promise<void> | undefined;
  #pending = false;
  #candidate: HuntMergeCandidate | undefined;
  #publication: HuntPublicationInstallation | undefined;
  readonly #owned = new Set<string>();
  readonly #stages = new Map<number, Facts>();
  readonly #parentChanges = new WeakSet<HuntPublicationParentChange>();
  #guard(): void {
    this.refs.guard();
    this.#publication?.guard();
  }
  constructor(private readonly refs: PublicationRefs) {}
  #io<T>(operation: () => Promise<T>): Promise<T> {
    this.#guard();
    return this.refs.io(() => {
      this.#guard();
      return operation();
    });
  }
  #namesSHA(names: ReadonlySet<string>): string {
    return createHash("sha256")
      .update(JSON.stringify([...names].sort()))
      .digest("hex");
  }
  async #ancestors(path: string): Promise<void> {
    const plan = this.#publication?.plan;
    if (plan === undefined) throw new Error("发布路径缺本次精确计划");
    const rel = relative(plan.backupRoot, path);
    if (path !== plan.backupRoot && (!rel || rel === ".." || rel.startsWith(".." + sep))) {
      await this.refs.ancestors(path);
      return;
    }
    const parent = dirname(plan.backupRoot);
    if (
      filesystemPathKey(await this.#io(() => realpath(parent))) !== filesystemPathKey(parent) ||
      filesystemPathKey(await this.#io(() => realpath(plan.backupRoot))) !==
        filesystemPathKey(plan.backupRoot)
    )
      throw new Error("本次精确备份祖先canonical边界变化");
    await this.refs.current(parent);
    for (
      let ancestor = path === plan.backupRoot ? parent : dirname(path);
      ancestor !== parent;
      ancestor = dirname(ancestor)
    ) {
      const entry = this.refs.entries.get(ancestor);
      if (entry?.names === undefined) throw new Error("本次精确备份祖先缺实际目录事实");
      await this.refs.current(ancestor);
      if (ancestor === dirname(ancestor)) throw new Error("备份祖先越过本次批准的父目录");
    }
  }
  async #captureParent(plan: HuntPublicationPlan): Promise<{ version: Facts; names: Set<string> }> {
    const parent = dirname(plan.backupRoot),
      approved = plan.backupParent;
    if (approved.path !== parent || parent !== dirname(this.refs.root))
      throw new Error("备份父目录不在本次完整审批计划");
    const before = await this.#io(() => lstat(parent, { bigint: true }));
    if (
      !before.isDirectory() ||
      before.isSymbolicLink() ||
      filesystemPathKey(await this.#io(() => realpath(parent))) !== filesystemPathKey(parent)
    )
      throw new Error("批准备份父目录真实无链接边界未确认");
    const version = this.refs.facts(before),
      names = await this.refs.names(parent);
    if (
      !this.refs.same(version, await this.#io(() => lstat(parent, { bigint: true }))) ||
      Object.entries(this.#versions(version)).some(
        ([key, value]) => approved.version[key] !== value,
      ) ||
      this.#namesSHA(names) !== approved.namesSHA256
    )
      throw new Error("审批后的备份父目录完整8facts/names已变化");
    const existing = this.refs.entries.get(parent);
    if (
      existing !== undefined &&
      (!this.refs.same(existing.facts, before) ||
        (existing.names !== undefined &&
          (existing.names.size !== names.size ||
            [...names].some((name) => !existing.names?.has(name)))))
    )
      throw new Error("备份父目录与原captured来源事实不相符，未刷新旧基线");
    this.refs.entries.set(parent, { facts: version, names: new Set(names) });
    return { version, names };
  }
  async #acceptParent(
    plan: HuntPublicationPlan,
    before: { version: Facts; names: Set<string> },
  ): Promise<void> {
    const parent = dirname(plan.backupRoot),
      after = this.refs.entries.get(parent),
      publication = this.#publication;
    if (publication === undefined || after?.names === undefined)
      throw new Error("备份父目录合法更新缺同actual注册");
    const name = basename(plan.backupRoot),
      expected = new Set(before.names);
    expected.add(name);
    if (
      before.names.has(name) ||
      after.names.size !== expected.size ||
      [...after.names].some((item) => !expected.has(item))
    )
      throw new Error("备份父目录不是本次唯一名字增量");
    await this.refs.current(parent);
    const change: HuntPublicationParentChange = Object.freeze({
      plan,
      path: parent,
      beforeVersion: this.#versions(before.version),
      afterVersion: this.#versions(after.facts),
      beforeNamesSHA256: this.#namesSHA(before.names),
      afterNamesSHA256: this.#namesSHA(after.names),
      addedName: name,
    });
    this.#parentChanges.add(change);
    await publication.acceptBackupParent(change);
  }
  assertParentChange(change: HuntPublicationParentChange): void {
    this.#guard();
    if (
      !this.#parentChanges.has(change) ||
      change.plan !== this.#publication?.plan ||
      change.path !== dirname(change.plan.backupRoot) ||
      change.addedName !== basename(change.plan.backupRoot)
    )
      throw new Error("发布父目录增量不是同actual installer弱注册原对象");
  }
  async #absent(path: string): Promise<void> {
    const actual = await this.#io(() =>
      lstat(path, { bigint: true }).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
      }),
    );
    if (actual !== undefined) throw new Error("发布精确新空位已有实体，未覆盖");
  }
  async #register(path: string, directory = false): Promise<Facts> {
    const stat = await this.#io(() => lstat(path, { bigint: true }));
    const target = stat.isSymbolicLink()
      ? await this.#io(() => readlink(path, { encoding: "buffer" }))
      : undefined;
    if (directory && (!stat.isDirectory() || stat.isSymbolicLink()))
      throw new Error("发布新目录type变化");
    const facts = this.refs.facts(stat);
    this.refs.entries.set(path, {
      facts,
      ...(directory ? { names: new Set<string>() } : {}),
      ...(target ? { target } : {}),
    });
    this.#owned.add(path);
    await this.refs.refreshParent(path, false);
    return facts;
  }
  async #hashFile(
    path: string,
    expected: Facts,
    bytes: number,
    sha256: string | null,
  ): Promise<void> {
    this.#guard();
    const held = await this.refs.physical.acquire(() => {
      this.#guard();
      return open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    });
    let failed = false,
      failure: unknown;
    try {
      const file = held.handle as FileHandle,
        before = await this.#io(() => file.stat({ bigint: true }));
      if (!before.isFile() || !this.refs.same(expected, before) || Number(before.size) !== bytes)
        throw new Error("发布文件原FD/name/bytes不相符");
      const hash = createHash("sha256"),
        block = Buffer.alloc(65536);
      let offset = 0;
      while (offset < bytes) {
        const count = Math.min(block.length, bytes - offset),
          read = await this.#io(() => file.read(block, 0, count, offset));
        if (read.bytesRead < 1 || read.bytesRead > count)
          throw new Error("发布原文件有界回读未确认");
        hash.update(block.subarray(0, read.bytesRead));
        offset += read.bytesRead;
      }
      if (
        hash.digest("hex") !== sha256 ||
        !this.refs.same(expected, await this.#io(() => file.stat({ bigint: true }))) ||
        !this.refs.same(expected, await this.#io(() => lstat(path, { bigint: true })))
      )
        throw new Error("发布文件完整SHA或原版本变化");
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failed ? [failure] : []), error],
          "发布原读取与首次close未确认",
          { cause: failure },
        );
      }
    }
  }
  async #mode(path: string, mode: string): Promise<void> {
    const before = this.refs.entries.get(path);
    if (before?.names === undefined) throw new Error("发布目录模式缺同原names事实");
    await this.refs.current(path);
    const permissions = nativePublicationMode(BigInt(mode));
    this.#guard();
    const held = await this.refs.physical.acquire(() => {
      this.#guard();
      return open(path, "r");
    });
    let failed = false,
      failure: unknown;
    try {
      const file = held.handle as FileHandle,
        opened = await this.#io(() => file.stat({ bigint: true }));
      if (!this.refs.same(before.facts, opened) || !opened.isDirectory())
        throw new Error("发布目录模式原FD不相符");
      await this.#io(() => file.chmod(permissions));
      const after = await this.#io(() => file.stat({ bigint: true })),
        named = await this.#io(() => lstat(path, { bigint: true }));
      if (
        after.dev !== opened.dev ||
        after.ino !== opened.ino ||
        after.uid !== opened.uid ||
        nativePublicationMode(after.mode) !== permissions ||
        !this.refs.same(after, named)
      )
        throw new Error("发布目录模式/原实体未确认");
      this.refs.entries.set(path, { ...before, facts: this.refs.facts(after) });
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failed ? [failure] : []), error],
          "发布目录模式与首次close未确认",
          { cause: failure },
        );
      }
    }
  }
  async #stage(operation: HuntPublicationOperation, candidate: HuntMergeCandidate): Promise<void> {
    const node = operation.next,
      path = operation.stagingPath;
    if (node?.type !== "file" || path === null) throw new Error("发布暂存缺同实际文件计划");
    await this.#absent(path);
    await this.#ancestors(path);
    this.#guard();
    const held = await this.refs.physical.acquire(() => {
      this.#guard();
      return open(path, "wx+", 0o600);
    });
    let failed = false,
      failure: unknown;
    try {
      const file = held.handle as FileHandle,
        opened = await this.#io(() => file.stat({ bigint: true }));
      await assertPrivateRuntimePath(path, opened, file.fd);
      if (!opened.isFile() || opened.nlink !== 1n) throw new Error("发布新暂存FD或单链接未确认");
      await this.#register(path);
      let offset = 0;
      const hash = createHash("sha256");
      await candidate.pump(node, async (raw) => {
        if (!Buffer.isBuffer(raw) || raw.length < 1 || raw.length > 65536)
          throw new Error("发布暂存不属于原有界候选pump");
        await this.#ancestors(path);
        const before = await this.#io(() => file.stat({ bigint: true }));
        if (
          before.dev !== opened.dev ||
          before.ino !== opened.ino ||
          before.uid !== opened.uid ||
          before.nlink !== 1n
        )
          throw new Error("发布暂存写期间原FD身份变化");
        let at = 0;
        while (at < raw.length) {
          const result = await this.#io(() => file.write(raw, at, raw.length - at, offset + at));
          if (result.bytesWritten < 1 || result.bytesWritten > raw.length - at)
            throw new Error("发布暂存部分write未确认");
          at += result.bytesWritten;
        }
        offset += raw.length;
        hash.update(raw);
      });
      if (offset !== node.bytes || hash.digest("hex") !== node.sha256)
        throw new Error("发布暂存完整bytes/SHA不相符");
      const permissions = nativePublicationMode(BigInt(node.mode));
      await this.#io(() => file.chmod(permissions));
      await this.#io(() => file.sync());
      const final = await this.#io(() => file.stat({ bigint: true })),
        named = await this.#io(() => lstat(path, { bigint: true }));
      if (
        final.dev !== opened.dev ||
        final.ino !== opened.ino ||
        final.nlink !== 1n ||
        nativePublicationMode(final.mode) !== permissions ||
        !this.refs.same(final, named)
      )
        throw new Error("发布暂存原FD/name最终事实不相符");
      this.refs.entries.set(path, { facts: this.refs.facts(final) });
      this.#stages.set(operation.ordinal, this.refs.facts(final));
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failed ? [failure] : []), error],
          "发布暂存与原首次close未确认",
          { cause: failure },
        );
      }
    }
    const facts = this.#stages.get(operation.ordinal);
    if (facts === undefined) throw new Error("发布暂存尚未真实签发");
    await this.#hashFile(path, facts, node.bytes, node.sha256);
  }
  #versions(facts: Facts): Readonly<Record<string, string>> {
    return Object.freeze(
      Object.fromEntries(Object.entries(facts).map(([key, value]) => [key, String(value)])),
    );
  }
  #stable(before: Facts, after: BigIntStats): boolean {
    return (
      before.dev === after.dev &&
      before.ino === after.ino &&
      before.size === after.size &&
      before.mtimeNs === after.mtimeNs &&
      before.mode === after.mode &&
      before.uid === after.uid &&
      before.nlink === after.nlink
    );
  }
  #originalVersion(
    operation: HuntPublicationOperation,
  ): Readonly<{ originalVersion?: Readonly<Record<string, string>> }> {
    if (operation.original === null) return {};
    const facts = this.refs.originalEntries.get(this.refs.path(operation.path))?.facts;
    if (facts === undefined) throw new Error("发布原operation缺同审批完整八事实");
    return { originalVersion: this.#versions(facts) };
  }
  async #confirm(operation: HuntPublicationOperation): Promise<void> {
    const publication = this.#publication;
    if (publication === undefined) throw new Error("发布operation缺原owner");
    const final = this.refs.entries.get(this.refs.path(operation.path));
    await publication.checkInputs();
    this.#guard();
    await publication.record({
      phase: "operation-confirmed",
      ordinal: operation.ordinal,
      operation: {
        kind: operation.kind,
        path: operation.path,
        ...(operation.backupPath === null ? {} : { backupPath: operation.backupPath }),
        ...this.#originalVersion(operation),
        ...(final === undefined ? {} : { finalVersion: this.#versions(final.facts) }),
      },
      resourcesClosed: true,
      outcome: "succeeded",
    });
  }
  async #retainOld(
    operation: HuntPublicationOperation,
    candidate: HuntMergeCandidate,
  ): Promise<void> {
    const path = this.refs.path(operation.path),
      backup = operation.backupPath;
    if (operation.original === null || backup === null || path === this.refs.root)
      throw new Error("发布保留旧实体缺实际原计划");
    await this.#ancestors(path);
    await this.refs.current(path);
    await this.#absent(backup);
    await this.#ancestors(backup);
    const captured = new Map(
      [...this.refs.entries].filter(([stored]) => stored === path || stored.startsWith(path + sep)),
    );
    if (!captured.has(path)) throw new Error("发布保留旧实体缺同完整source map");
    await this.#io(() => rename(path, backup));
    await this.refs.refreshParent(path, true);
    for (const stored of captured.keys()) this.refs.entries.delete(stored);
    for (const [stored, original] of captured) {
      const destination = stored === path ? backup : join(backup, relative(path, stored));
      const stat = await this.#io(() => lstat(destination, { bigint: true }));
      if (
        stored === path
          ? !this.#stable(original.facts, stat)
          : !this.refs.same(original.facts, stat)
      )
        throw new Error("发布rename非CAS：备份实体与原保留事实不符，停止且全留");
      this.refs.entries.set(destination, { ...original, facts: this.refs.facts(stat) });
      this.#owned.add(destination);
      await this.refs.current(destination);
      const raw = relative(this.refs.root, stored).split(sep).join("/") || ".",
        entry = candidate.ours.entries.find((item) => item.path === raw);
      if (entry?.type === "file")
        await this.#hashFile(destination, this.refs.facts(stat), entry.bytes, entry.sha256);
      if (
        entry?.type === "symlink" &&
        (entry.targetBytes === null ||
          !Buffer.from(entry.targetBytes, "base64").equals(
            await this.#io(() => readlink(destination, { encoding: "buffer" })),
          ))
      )
        throw new Error("发布备份原link目标变化");
    }
    await this.refs.refreshParent(backup, false);
    await this.#absent(path);
  }
  async #newNode(operation: HuntPublicationOperation): Promise<void> {
    const node = operation.next;
    if (node === null) return;
    const path = this.refs.path(node.path);
    await this.#ancestors(path);
    await this.#absent(path);
    if (node.type === "directory") {
      await this.#io(() => mkdir(path, { mode: 0o700 }));
      await this.#register(path, true);
      this.#owned.delete(path);
      return;
    }
    if (node.type === "symlink") {
      if (node.targetBytes === null || node.materializedLinkType === undefined)
        throw new Error("发布link缺真实semantic目标/type");
      const text = Buffer.from(node.targetBytes, "base64");
      if (text.toString("base64") !== node.targetBytes || text.includes(0) || text.length > 4096)
        throw new Error("发布link原字节无效");
      await this.#io(() => symlink(text, path, node.materializedLinkType));
      await this.#register(path);
      this.#owned.delete(path);
      const fact = this.refs.entries.get(path);
      if (
        fact?.target === undefined ||
        !fact.target.equals(text) ||
        (fact.facts.mode & 0o170000n) !== 0o120000n
      )
        throw new Error("发布原semantic链接字节或type未确认");
      return;
    }
    const stage = operation.stagingPath,
      original = this.#stages.get(operation.ordinal);
    if (stage === null || original === undefined) throw new Error("发布file缺同已完整暂存原FD签发");
    await this.refs.current(stage);
    await this.#io(() => link(stage, path));
    const current = await this.#io(() => lstat(stage, { bigint: true })),
      named = await this.#io(() => lstat(path, { bigint: true }));
    if (
      !current.isFile() ||
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.uid !== original.uid ||
      current.size !== original.size ||
      current.mode !== original.mode ||
      current.mtimeNs !== original.mtimeNs ||
      current.nlink !== 2n ||
      !this.refs.same(current, named)
    )
      throw new Error("发布排他link后同暂存/target实体未确认");
    this.refs.entries.set(stage, { facts: this.refs.facts(current) });
    this.refs.entries.set(path, { facts: this.refs.facts(named) });
    await this.refs.refreshParent(path, false);
    await this.#hashFile(path, this.refs.facts(named), node.bytes, node.sha256);
  }
  async #preflight(
    candidate: HuntMergeCandidate,
    publication: HuntPublicationInstallation,
  ): Promise<void> {
    const plan = publication.plan;
    if (
      dirname(this.refs.root) === this.refs.root ||
      plan.candidate !== candidate ||
      !candidate.complete ||
      candidate.status !== "clean" ||
      filesystemPathKey(candidate.ours.sourceRoot) !== filesystemPathKey(this.refs.root) ||
      filesystemPathKey(plan.semanticRoot) !== filesystemPathKey(this.refs.root) ||
      dirname(plan.backupRoot) !== dirname(this.refs.root) ||
      basename(plan.backupRoot) !== ".codant-publication-" + plan.publicationId ||
      !/^[a-f0-9]{64}$/u.test(plan.fingerprint)
    )
      throw new Error("发布缺原完整candidate/approved plan/精确用户root");
    const root = this.refs.entries.get(this.refs.root);
    if (root?.names === undefined) throw new Error("发布缺原完整root/names");
    const ours = new Set(candidate.ours.entries),
      nodes = new Set(candidate.nodes),
      seen = new Set<string>();
    for (const [ordinal, operation] of plan.operations.entries()) {
      this.#guard();
      if (
        operation.ordinal !== ordinal ||
        seen.has(operation.path) ||
        (operation.original !== null && !ours.has(operation.original)) ||
        (operation.next !== null && !nodes.has(operation.next)) ||
        (operation.original?.path ?? operation.next?.path) !== operation.path ||
        (operation.original === null && operation.next === null)
      )
        throw new Error("发布operation缺同原行/ordinal/完整图身份");
      seen.add(operation.path);
      const path = this.refs.path(operation.path);
      if (
        path === this.refs.root &&
        (operation.original?.type !== "directory" || operation.next?.type !== "directory")
      )
        throw new Error("发布禁止替换用户root实体");
      if (
        operation.backupPath !== null &&
        operation.backupPath !== join(plan.backupRoot, String(ordinal) + ".entity")
      )
        throw new Error("发布旧实体备份并非本计划唯一空位");
      if (
        operation.stagingPath !== null &&
        (operation.next?.type !== "file" ||
          operation.stagingPath !== join(plan.backupRoot, String(ordinal) + ".stage"))
      )
        throw new Error("发布暂存并非同原文件计划精确空位");
      for (let ancestor = path === this.refs.root ? path : dirname(path); ;) {
        const entry = this.refs.entries.get(ancestor);
        if (
          entry !== undefined &&
          (entry.names === undefined || entry.facts.dev !== root.facts.dev)
        )
          throw new Error("发布目标跨设备/祖先type能力不足，未移动旧实体");
        if (ancestor === this.refs.root) break;
        const next = dirname(ancestor);
        if (ancestor === next) throw new Error("发布路径越过原用户root");
        ancestor = next;
      }
    }
    await candidate.check();
    await publication.checkInputs();
    const parentBefore = await this.#captureParent(plan);
    for (const path of this.refs.entries.keys()) await this.refs.current(path);
    await this.#absent(plan.backupRoot);
    await this.#io(() => mkdir(plan.backupRoot, { mode: 0o700 }));
    const backup = await this.#io(() => lstat(plan.backupRoot, { bigint: true }));
    await assertPrivateRuntimePath(plan.backupRoot, backup);
    if (
      backup.dev !== root.facts.dev ||
      filesystemPathKey(await this.#io(() => realpath(plan.backupRoot))) !==
        filesystemPathKey(plan.backupRoot)
    )
      throw new Error("发布新备份same-device/canonical/private能力未确认");
    await this.#register(plan.backupRoot, true);
    await this.#acceptParent(plan, parentBefore);
    const probe = join(plan.backupRoot, "capability.file"),
      alias = join(plan.backupRoot, "capability.link");
    this.#guard();
    const held = await this.refs.physical.acquire(() => {
      this.#guard();
      return open(probe, "wx+", 0o600);
    });
    let failed = false,
      failure: unknown;
    try {
      const file = held.handle as FileHandle;
      await this.#io(() => file.sync());
      const facts = await this.#io(() => file.stat({ bigint: true }));
      await assertPrivateRuntimePath(probe, facts, file.fd);
      await this.#register(probe);
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failed ? [failure] : []), error],
          "发布能力probe与首次close未确认",
          { cause: failure },
        );
      }
    }
    await this.#absent(alias);
    await this.#io(() => link(probe, alias));
    const linked = await this.#io(() => lstat(probe, { bigint: true })),
      other = await this.#io(() => lstat(alias, { bigint: true }));
    if (!linked.isFile() || linked.nlink !== 2n || !this.refs.same(linked, other))
      throw new Error("发布真实排他hardlink能力未确认");
    this.refs.entries.set(probe, { facts: this.refs.facts(linked) });
    await this.#register(alias);
    for (const operation of plan.operations) {
      if (operation.next?.type === "file") await this.#stage(operation, candidate);
      if (operation.next?.type === "directory") {
        const path = join(plan.backupRoot, "capability.directory." + operation.ordinal);
        await this.#io(() => mkdir(path, { mode: 0o700 }));
        await this.#register(path, true);
        await this.#mode(path, operation.next.mode);
        await this.refs.current(path);
      }
      if (operation.next?.type === "symlink") {
        const node = operation.next,
          targetBytes = node.targetBytes,
          path = join(plan.backupRoot, "capability.symlink." + operation.ordinal);
        if (targetBytes === null || node.materializedLinkType === undefined)
          throw new Error("发布原link缺类型能力事实");
        await this.#io(() =>
          symlink(Buffer.from(targetBytes, "base64"), path, node.materializedLinkType),
        );
        await this.#register(path);
        await this.refs.current(path);
      }
    }
    await publication.checkInputs();
    for (const path of this.refs.entries.keys()) await this.refs.current(path);
  }
  async #verifyFinal(candidate: HuntMergeCandidate): Promise<void> {
    const nodes = new Map(candidate.nodes.map((node) => [this.refs.path(node.path), node]));
    for (const [path, node] of nodes) {
      await this.refs.current(path);
      const entry = this.refs.entries.get(path);
      if (entry === undefined) throw new Error("发布完整图节点缺实际target实体");
      const type = entry.facts.mode & 0o170000n;
      if (
        node.type === "directory"
          ? entry.names === undefined || type !== 0o040000n
          : node.type === "file"
            ? type !== 0o100000n
            : type !== 0o120000n
      )
        throw new Error("发布完整target type偏离候选图");
      if (
        node.type !== "symlink" &&
        nativePublicationMode(entry.facts.mode) !== nativePublicationMode(BigInt(node.mode))
      )
        throw new Error("发布完整target mode偏离候选图");
      if (node.type === "file") await this.#hashFile(path, entry.facts, node.bytes, node.sha256);
      if (
        node.type === "symlink" &&
        (node.targetBytes === null ||
          !entry.target?.equals(Buffer.from(node.targetBytes, "base64")))
      )
        throw new Error("发布完整target semantic link偏离候选图");
    }
    for (const entry of candidate.ours.entries) {
      const path = this.refs.path(entry.path);
      if (!nodes.has(path) && this.refs.entries.has(path))
        throw new Error("发布已删除业务实体仍在target图");
    }
    // Every administrative exception is an actual created/moved entity, never a prefix exclusion.
    for (const path of this.refs.entries.keys()) await this.refs.current(path);
    for (const path of this.#owned)
      if (!this.refs.entries.has(path)) throw new Error("发布精确行政实体登记丢失");
    await this.#publication?.checkInputs();
    this.#guard();
  }
  install(candidate: HuntMergeCandidate, publication: HuntPublicationInstallation): Promise<void> {
    this.refs.guard();
    publication.guard();
    if (this.#original !== undefined) {
      if (candidate !== this.#candidate || publication !== this.#publication)
        throw new Error("发布原Promise不能替换candidate/approved action");
      return this.#original;
    }
    this.#candidate = candidate;
    this.#publication = publication;
    this.#pending = true;
    const original = this.#install(candidate, publication);
    this.#original = original;
    void original.then(
      () => {
        this.#pending = false;
      },
      () => {
        this.#pending = false;
      },
    );
    return original;
  }
  async #install(
    candidate: HuntMergeCandidate,
    publication: HuntPublicationInstallation,
  ): Promise<void> {
    await this.#preflight(candidate, publication);
    const directories: HuntPublicationOperation[] = [];
    for (const operation of publication.plan.operations) {
      await publication.checkInputs();
      this.#guard();
      await publication.record({
        phase: "operation-started",
        ordinal: operation.ordinal,
        operation: {
          kind: operation.kind,
          path: operation.path,
          ...(operation.backupPath === null ? {} : { backupPath: operation.backupPath }),
          ...this.#originalVersion(operation),
        },
        resourcesClosed: false,
        outcome: "unknown",
      });
      if (
        operation.original !== null &&
        !(operation.original.type === "directory" && operation.next?.type === "directory")
      )
        await this.#retainOld(operation, candidate);
      if (
        operation.next !== null &&
        !(operation.original?.type === "directory" && operation.next.type === "directory")
      )
        await this.#newNode(operation);
      if (operation.next?.type === "directory") directories.push(operation);
      else await this.#confirm(operation);
    }
    for (const operation of directories.sort(
      (a, b) => b.path.split("/").length - a.path.split("/").length,
    )) {
      await publication.checkInputs();
      if (operation.next === null) throw new Error("发布目录计划已换");
      await this.#mode(this.refs.path(operation.path), operation.next.mode);
      await this.#confirm(operation);
    }
    await this.#verifyFinal(candidate);
  }
  assertSettled(): void {
    if (this.#pending) throw new Error("原publication业务Promise尚未返回");
  }
  finish(): Promise<void> {
    return (
      this.#original?.then(
        () => undefined,
        () => undefined,
      ) ?? Promise.resolve()
    );
  }
}
