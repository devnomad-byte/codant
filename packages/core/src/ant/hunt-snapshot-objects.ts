import { createHash } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import type { BigIntStats, Dir } from "node:fs";
import { lstat, opendir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { filesystemPathKey } from "../platform.js";
import { samePathRouteMetadata } from "./file-version.js";
import type {
  CapturedGitMetadata,
  GitPrivateRead,
  GitRepositoryContext,
} from "./hunt-git-context.js";
import type { ExecutionLease } from "./execution-lease.js";
import type { HuntExecutionRoot } from "./hunt-execution-types.js";
import type { GitInputVersion } from "./hunt-git-inputs.js";
import type { GitObjectStreamInput } from "./hunt-snapshot-files.js";
import type { HuntSnapshotIO } from "./hunt-snapshot-io.js";
import type { SnapshotSource } from "./hunt-snapshot-source.js";

type Version = Pick<
  BigIntStats,
  "dev" | "ino" | "size" | "mtimeNs" | "ctimeNs" | "mode" | "uid" | "nlink"
>;
type Entity = { path: string; facts?: Version; link?: Buffer };
type DirectoryInput = {
  path: string;
  names: readonly Buffer[];
  sha256: string;
};
export type GitObjectFileCapture = Readonly<{
  context: GitRepositoryContext;
  sourcePath: string;
  privatePath: string;
  payload: Readonly<{ path: string; bytes: number; sha256: string }>;
  version: GitInputVersion;
  assertCurrent: () => void;
  assert: () => void;
}>;
export type GitObjectRootCapture = Readonly<{
  sourcePath: string;
  privatePath: string;
  alternates: readonly string[];
  alternatesPresent: boolean;
}>;
export type GitObjectStoreCapture = Readonly<{
  context: GitRepositoryContext;
  files: readonly GitObjectFileCapture[];
  roots: readonly GitObjectRootCapture[];
  compatObjectMap: CapturedGitMetadata | null;
  sourceObjectStorePreserved: true;
  assertCurrent: () => void;
  assert: () => void;
  check: () => Promise<void>;
}>;
/** Shape is descriptive only; the original Objects issuer's registry grants the read. */
export type HuntGitObjectRead = Readonly<{ kind: "hunt-parent-git-objects" }>;
type ObjectReadBinding = Readonly<{
  store: GitObjectStoreCapture;
  read: GitPrivateRead;
  parent: HuntExecutionRoot;
  child: ExecutionLease;
  assertCurrent: () => void;
  roots: readonly string[];
}>;
const objectReads = new WeakMap<HuntGitObjectRead, ObjectReadBinding>();
export type GitObjectsData = Readonly<{
  kind: "git-object-store-retained";
  roots: readonly GitObjectRootCapture[];
  files: readonly {
    path: string;
    privatePath: string;
    version: GitInputVersion;
    bytes: number;
    sha256: string;
  }[];
  directories: readonly { path: string; entries: number; sha256: string }[];
  entities: readonly {
    path: string;
    present: boolean;
    version?: GitInputVersion;
    linkSHA256?: string;
  }[];
  ramInputs: readonly { path: string; bytes: number; sha256: string }[];
  resourcesClosed: true;
  sourceObjectStorePreserved: true;
  baselineComplete: false;
  isolated: false;
}>;
export type SnapshotObjectRefs = {
  source: () => SnapshotSource;
  physical: HuntSnapshotIO;
  initialize: () => Promise<void>;
  guard: () => void;
  ownership: (path: string, facts: BigIntStats) => Promise<void>;
  assertContext: (context: GitRepositoryContext) => void;
  metadata: (bytes: number) => void;
  reserveRAM: (bytes: number) => void;
  streamFile: (
    path: string,
    facts: BigIntStats,
    input: GitObjectStreamInput,
  ) => Promise<{ path: string; bytes: number; sha256: string }>;
  readRAM: (
    path: string,
    facts: BigIntStats,
    bytes: Buffer,
    boundary: () => Promise<void>,
  ) => Promise<{ bytes: number; sha256: string }>;
  checkPrivate: () => Promise<void>;
  record: (data: GitObjectsData) => Promise<void>;
  beginRetain: () => void;
  holdRetain: <T>(promise: Promise<T>) => Promise<T>;
};

const fields = ["dev", "ino", "size", "mtimeNs", "ctimeNs", "mode", "uid", "nlink"] as const;
const digest = (raw: Buffer): string => createHash("sha256").update(raw).digest("hex");
const same = (a: Version, b: Version): boolean => fields.every((field) => a[field] === b[field]);
const version = (facts: Version): GitInputVersion =>
  Object.freeze(
    Object.fromEntries(fields.map((field) => [field, facts[field].toString()])) as GitInputVersion,
  );
const facts = (input: Version): Version =>
  Object.freeze(Object.fromEntries(fields.map((field) => [field, input[field]])) as Version);
const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
};
const utf8 = (raw: Buffer): string => {
  const value = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(raw);
  if (!Buffer.from(value).equals(raw) || raw.includes(0) || raw.length > 4096)
    throw new Error("原对象路径字节无法无损保全");
  return value;
};

// Git odb.c parse_alternates: LF separators, first-byte comments and C quoted paths.
function alternatePaths(raw: Buffer): string[] {
  if (raw.includes(0)) throw new Error("原alternates含NUL，未猜测被截断内容");
  const result: string[] = [];
  for (let start = 0; start < raw.length;) {
    let end = raw.indexOf(10, start);
    if (end === -1) end = raw.length;
    let value = raw.subarray(start, end),
      next = Math.min(end + 1, raw.length);
    if (raw[start] === 35) {
      start = next;
      continue;
    }
    if (raw[start] === 34) {
      const bytes: number[] = [];
      let at = start + 1,
        valid = false;
      while (at < raw.length) {
        if (bytes.length > 4096) throw new RangeError("原alternates quoted路径超4KiB预算");
        const byte = raw.readUInt8(at++);
        if (byte === 34) {
          valid = true;
          break;
        }
        if (byte !== 92) {
          bytes.push(byte);
          continue;
        }
        const escape = raw[at++],
          escapes: Record<number, number> = {
            97: 7,
            98: 8,
            116: 9,
            110: 10,
            118: 11,
            102: 12,
            114: 13,
            92: 92,
            34: 34,
          };
        const escaped = escape === undefined ? undefined : escapes[escape];
        const second = raw[at],
          third = raw[at + 1];
        if (escaped !== undefined) bytes.push(escaped);
        else if (
          escape !== undefined &&
          escape >= 48 &&
          escape <= 51 &&
          second !== undefined &&
          third !== undefined &&
          second >= 48 &&
          second <= 55 &&
          third >= 48 &&
          third <= 55
        ) {
          bytes.push((escape - 48) * 64 + (second - 48) * 8 + third - 48);
          at += 2;
        } else break;
        if (bytes.length > 4096) throw new RangeError("原alternates路径超预算");
      }
      if (valid) {
        value = Buffer.from(bytes);
        next = Math.min(at + (at < raw.length ? 1 : 0), raw.length);
      }
    }
    if (value.length !== 0) result.push(utf8(value));
    if (result.length > 100000) throw new RangeError("原alternates条目超预算");
    start = next;
  }
  return result;
}

/** Full local object-store inputs share Snapshot's original FD owner, stream bytes and retained promises. */
export class HuntSnapshotObjects {
  #capture: Promise<GitObjectStoreCapture> | undefined;
  #context: GitRepositoryContext | undefined;
  readonly #entities = new Map<string, Entity>();
  readonly #directories: DirectoryInput[] = [];
  readonly #enumeratedDirectories = new Set<string>();
  readonly #ram = new Map<string, { bytes: Buffer; sha256: string }>();
  readonly #files = new Set<GitObjectFileCapture>();
  #issued: GitObjectStoreCapture | undefined;
  #entries = 0;
  #nextPayload = 0;
  constructor(private readonly refs: SnapshotObjectRefs) {}

  #guard(): GitRepositoryContext {
    this.refs.guard();
    const context = this.#context;
    if (context === undefined) throw new Error("原object context未绑定");
    this.refs.assertContext(context);
    return context;
  }
  #borrowed(context: GitRepositoryContext): ObjectReadBinding | undefined {
    const source = this.refs.source();
    if (source.readOnly) return;
    const own = source.hunt(),
      token = own.parentGitObjects;
    if (token === undefined) return;
    const binding = objectReads.get(token),
      identity = own.artifact.identity;
    if (
      binding === undefined ||
      own.execution !== binding.child ||
      identity.taskId !== binding.child.taskId ||
      identity.generation !== binding.child.generation ||
      identity.parentTaskId !== binding.parent.identity.taskId ||
      identity.rootTaskId !== binding.parent.identity.rootTaskId ||
      context.layout.sourceRoot !== binding.parent.executionRoot ||
      binding.store.context.privateView !== binding.read.view
    )
      throw new Error("父Git对象借读不是此原子任务/租约/来源根的已签能力");
    binding.assertCurrent();
    binding.child.assertCurrent();
    binding.store.assertCurrent();
    return binding;
  }
  #roots(context: GitRepositoryContext): readonly string[] {
    const layout = context.layout;
    // Per-component admission is current/identity only; original route facts and final checks remain.
    return [
      layout.sourceRoot,
      layout.gitDir,
      layout.commonDir,
      ...(this.#borrowed(context)?.roots ?? []),
    ];
  }
  #authorize(path: string): string {
    this.refs.source().assertReadablePath(path);
    const context = this.#guard();
    const root = this.#roots(context)
      .filter((item) => inside(item, path))
      .sort((a, b) => b.length - a.length)[0];
    if (root === undefined)
      throw new Error("原对象实际依赖超既有授权范围；接口主责DDD16/28，未扩大权限");
    return root;
  }
  #charge(path: string, extra = 0): void {
    this.#guard();
    if (++this.#entries > 100000 || Buffer.byteLength(path) > 4096)
      throw new RangeError("原对象行政输入超10万条/4Ki路径预算");
    this.refs.metadata(Buffer.byteLength(path) + 256 + extra);
  }
  async #entity(path: string): Promise<BigIntStats | undefined> {
    this.#authorize(path);
    // Expected ENOENT is converted within the original observed operation, never after it poisons IO.
    const original = await this.refs.physical.io(async () => {
      try {
        return await lstat(path, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    });
    const previous = this.#entities.get(path);
    if (previous !== undefined) {
      if (
        original === undefined
          ? previous.facts !== undefined
          : previous.facts === undefined || !this.#sameEntity(path, previous.facts, original)
      )
        throw new Error("原object名称实体或负事实变化");
    } else {
      this.#charge(path);
      this.#entities.set(path, {
        path,
        ...(original === undefined ? {} : { facts: facts(original) }),
      });
    }
    if (original !== undefined && !original.isSymbolicLink())
      await this.refs.physical.io(() => this.refs.ownership(path, original));
    return original;
  }
  async #canonical(
    path: string,
    depth = 0,
  ): Promise<{ path: string; original: BigIntStats | undefined }> {
    const root = this.#authorize(path);
    if (depth > 40) throw new Error("原object符号路由成环或超预算");
    let current = root,
      original = await this.#entity(root);
    const names = relative(root, path).split(sep).filter(Boolean);
    for (const name of names) {
      if (original === undefined) return { path, original: undefined };
      if (!original.isDirectory()) throw new Error("原object路由被非目录阻断");
      const component = join(current, name);
      original = await this.#entity(component);
      if (original?.isSymbolicLink()) {
        const raw = await this.refs.physical.io(() => readlink(component, { encoding: "buffer" }));
        const entity = this.#entities.get(component);
        if (entity === undefined) throw new Error("原object路由缺已捕实际实体");
        this.refs.metadata(raw.length);
        entity.link = Buffer.from(raw);
        const target = resolve(current, utf8(raw));
        this.#authorize(target);
        const routed = await this.#canonical(target, depth + 1);
        current = routed.path;
        original = routed.original;
      } else current = component;
    }
    if (original !== undefined) {
      const physical = await this.refs.physical.io(() => realpath(current));
      this.#authorize(physical);
      if (filesystemPathKey(physical) !== filesystemPathKey(current))
        throw new Error("原object实际路由与已捕组件不一致");
    }
    return { path: current, original };
  }
  #sameEntity(path: string, before: Version, after: BigIntStats): boolean {
    return this.#enumeratedDirectories.has(path)
      ? same(before, after)
      : samePathRouteMetadata(before, after);
  }

  #assertSources(): void {
    const context = this.#guard();
    context.layout.assert();
    for (const entry of this.#entities.values()) {
      let current: BigIntStats | undefined;
      try {
        current = lstatSync(entry.path, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || entry.facts !== undefined)
          throw error;
      }
      if (
        entry.facts === undefined
          ? current !== undefined
          : current === undefined || !this.#sameEntity(entry.path, entry.facts, current)
      )
        throw new Error("原object源版本或负事实变化");
      if (
        entry.link !== undefined &&
        !readlinkSync(entry.path, { encoding: "buffer" }).equals(entry.link)
      )
        throw new Error("原object符号路由字节变化");
    }
    for (const input of this.#ram.values())
      if (digest(input.bytes) !== input.sha256) throw new Error("原object行政RAM字节变化");
    context.compatObjectMap?.assert();
    this.#borrowed(context)?.read.assert();
  }
  #assertRoute(path: string): void {
    const root = this.#authorize(path);
    let current = root;
    for (const name of ["", ...relative(root, path).split(sep).filter(Boolean)]) {
      if (name !== "") current = join(current, name);
      const expected = this.#entities.get(current),
        actual = lstatSync(current, { bigint: true });
      if (
        expected?.facts === undefined ||
        !this.#sameEntity(current, expected.facts, actual) ||
        actual.isSymbolicLink()
      )
        throw new Error("原object流路由实体/版本变化");
    }
  }
  async #names(path: string, original: BigIntStats, charge: boolean): Promise<Buffer[]> {
    this.#enumeratedDirectories.add(path);
    this.#assertRoute(path);
    const held = await this.refs.physical.acquire(
      () => opendir(path, { encoding: "buffer" as BufferEncoding, bufferSize: 1 }),
      { path, phase: "opendir" },
    );
    const handle = held.handle as Dir;
    const names: Buffer[] = [];
    let failure: unknown;
    try {
      for (;;) {
        this.#guard();
        const item = await this.refs.physical.io(() => handle.read());
        if (item === null) break;
        const name = this.refs.physical.directoryNameBytes(item);
        if (
          name === undefined ||
          name.length === 0 ||
          name.includes(0) ||
          name.includes(47) ||
          name.includes(92)
        )
          throw new Error("原object目录名不是有界原字节");
        if (charge) this.refs.metadata(name.length + 1);
        if (names.length >= 100000) throw new RangeError("原object目录条目超预算");
        names.push(Buffer.from(name));
      }
      const end = await this.refs.physical.io(() => lstat(path, { bigint: true }));
      if (!end.isDirectory() || end.isSymbolicLink() || !same(original, end))
        throw new Error("原object目录读取期间版本变化");
      names.sort(Buffer.compare);
      return names;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await this.refs.physical.close(held);
      } catch (error) {
        throw new AggregateError(
          [...(failure === undefined ? [] : [failure]), error],
          "原object目录首次关闭未确认",
        );
      }
    }
  }
  async #ramFile(path: string, original: BigIntStats): Promise<Buffer> {
    if (original.size < 0n || original.size > 32n * 1024n * 1024n)
      throw new RangeError("原alternates行政RAM超预算");
    this.refs.reserveRAM(Number(original.size));
    const bytes = Buffer.alloc(Number(original.size));
    const result = await this.refs.readRAM(path, original, bytes, async () =>
      this.#assertRoute(path),
    );
    this.#ram.set(path, { bytes, sha256: result.sha256 });
    return bytes;
  }
  async #walk(
    path: string,
    privatePath: string,
    active: Set<string>,
    files: GitObjectFileCapture[],
  ): Promise<void> {
    const entity = await this.#canonical(path),
      original = entity.original;
    const context = this.#context;
    if (context === undefined) throw new Error("原object context未绑定");
    if (original === undefined) throw new Error("原object已枚举名称消失");
    if (original.isDirectory()) {
      const key = filesystemPathKey(entity.path);
      if (active.has(key)) throw new Error("原object目录路由成环");
      active.add(key);
      try {
        const names = await this.#names(entity.path, original, true);
        this.#directories.push({
          path: entity.path,
          names: Object.freeze(names),
          sha256: digest(
            Buffer.concat(names.map((name) => Buffer.concat([name, Buffer.from([0])]))),
          ),
        });
        for (const name of names) {
          const part = utf8(name),
            relativePrivate = privatePath + "/" + part;
          // Raw source alternates never enter the private filesystem. Only closed graph derivation does.
          if (
            relativePrivate.endsWith("/info/alternates") ||
            relativePrivate.endsWith("/info/http-alternates")
          ) {
            const input = await this.#canonical(join(entity.path, part));
            if (!input.original?.isFile()) throw new Error("原alternates不是实际普通文件");
            await this.#ramFile(input.path, input.original);
            continue;
          }
          const compat = context.compatObjectMap;
          if (relativePrivate === "common/objects/loose-object-idx" && compat !== null) {
            compat.assert();
            const mapRoute = await this.#canonical(compat.descriptor.sourcePath);
            const itemRoute = await this.#canonical(join(entity.path, part));
            const itemOriginal = itemRoute.original;
            if (
              filesystemPathKey(mapRoute.path) !== filesystemPathKey(itemRoute.path) ||
              compat.proof.state !== "file" ||
              itemOriginal === undefined ||
              fields.some(
                (field) => compat.proof.version?.[field] !== itemOriginal[field].toString(),
              )
            )
              throw new Error("原compat-map来源/捕获与object目录成员不一致");
            continue;
          }
          await this.#walk(join(entity.path, part), relativePrivate, active, files);
        }
      } finally {
        active.delete(key);
      }
    } else if (original.isFile()) {
      const payload = await this.refs.streamFile(entity.path, original, {
        kind: "object-stream",
        payloadName: "object-input-" + ++this.#nextPayload + ".blob",
        boundary: async () => this.#assertRoute(entity.path),
      });
      const captured: GitObjectFileCapture = Object.freeze({
        context,
        sourcePath: entity.path,
        privatePath,
        payload: Object.freeze(payload),
        version: version(original),
        assertCurrent: () => this.#guard(),
        assert: () => this.#assertSources(),
      });
      this.#files.add(captured);
      files.push(captured);
    } else throw new Error("原object非文件/目录，未读取特殊IO");
  }
  capture(context: GitRepositoryContext): Promise<GitObjectStoreCapture> {
    if (this.#capture !== undefined) {
      if (context !== this.#context) throw new Error("原object context不得替换");
      return this.#capture;
    }
    this.refs.assertContext(context);
    this.#context = context;
    this.refs.beginRetain();
    const original = Promise.resolve().then(async () => {
      await this.refs.initialize();
      this.#guard();
      const roots: {
        sourcePath: string;
        privatePath: string;
        alternates: string[];
        alternatesPresent: boolean;
      }[] = [];
      const files: GitObjectFileCapture[] = [],
        bySource = new Map<string, (typeof roots)[number]>();
      const add = async (path: string, depth: number): Promise<(typeof roots)[number]> => {
        const physical = await this.#canonical(path),
          key = filesystemPathKey(physical.path),
          old = bySource.get(key);
        if (old !== undefined) return old;
        if (depth > 5) throw new Error("原alternate图超Git递归深度，未静默丢依赖");
        const root = {
          sourcePath: physical.path,
          privatePath: roots.length === 0 ? "common/objects" : "object-alternates/" + roots.length,
          alternates: [] as string[],
          alternatesPresent: false,
        };
        bySource.set(key, root);
        roots.push(root);
        if (physical.original === undefined) {
          if (depth !== 0) throw new Error("原alternate目录缺失，未假称闭合");
          return root;
        }
        if (!physical.original.isDirectory()) throw new Error("原object root不是实际目录");
        await this.#walk(physical.path, root.privatePath, new Set(), files);
        const alternateRoute = await this.#canonical(join(physical.path, "info", "alternates"));
        const alternate = this.#ram.get(alternateRoute.path);
        root.alternatesPresent = alternate !== undefined;
        if (alternate !== undefined)
          for (const name of alternatePaths(alternate.bytes)) {
            this.#guard();
            const child = await add(
              isAbsolute(name) ? name : resolve(physical.path, name),
              depth + 1,
            );
            if (child !== root && !root.alternates.includes(child.privatePath))
              root.alternates.push(child.privatePath);
          }
        return root;
      };
      await add(join(context.layout.commonDir, "objects"), 0);
      const captured: GitObjectStoreCapture = Object.freeze({
        context,
        files: Object.freeze(files),
        roots: Object.freeze(
          roots.map((root) =>
            Object.freeze({
              ...root,
              alternates: Object.freeze(root.alternates),
            }),
          ),
        ),
        compatObjectMap: context.compatObjectMap,
        sourceObjectStorePreserved: true,
        assertCurrent: () => this.#guard(),
        assert: () => this.#assertSources(),
        check: () => this.check(captured),
      });
      this.#issued = captured;
      await captured.check();
      await this.refs.record({
        kind: "git-object-store-retained",
        roots: captured.roots,
        files: files.map((file) => ({
          path: file.sourcePath,
          privatePath: file.privatePath,
          version: file.version,
          bytes: file.payload.bytes,
          sha256: file.payload.sha256,
        })),
        directories: this.#directories.map((dir) => ({
          path: dir.path,
          entries: dir.names.length,
          sha256: dir.sha256,
        })),
        entities: [...this.#entities.values()].map((entry) => ({
          path: entry.path,
          present: entry.facts !== undefined,
          ...(entry.facts === undefined ? {} : { version: version(entry.facts) }),
          ...(entry.link === undefined ? {} : { linkSHA256: digest(entry.link) }),
        })),
        ramInputs: [...this.#ram].map(([path, input]) => ({
          path,
          bytes: input.bytes.length,
          sha256: input.sha256,
        })),
        resourcesClosed: true,
        sourceObjectStorePreserved: true,
        baselineComplete: false,
        isolated: false,
      });
      return captured;
    });
    this.#capture = this.refs.holdRetain(original);
    return this.#capture;
  }
  assertFileCurrent(captured: GitObjectFileCapture): void {
    if (!this.#files.has(captured)) throw new Error("原Snapshot未签发object file");
    captured.assertCurrent();
  }
  assertStoreCurrent(captured: GitObjectStoreCapture): void {
    if (captured !== this.#issued) throw new Error("原Snapshot未签发object store");
    captured.assertCurrent();
  }
  assertFile(captured: GitObjectFileCapture): void {
    if (!this.#files.has(captured)) throw new Error("原Snapshot未签发object file");
    captured.assert();
  }
  assertStore(captured: GitObjectStoreCapture): void {
    if (captured !== this.#issued) throw new Error("原Snapshot未签发object store");
    captured.assert();
  }
  borrowGitObjects(
    store: GitObjectStoreCapture,
    read: GitPrivateRead,
    parent: HuntExecutionRoot,
    child: ExecutionLease,
    assertCurrent: () => void,
  ): HuntGitObjectRead {
    assertCurrent();
    child.assertCurrent();
    this.assertStoreCurrent(store);
    read.assert();
    if (parent.git?.objects.context !== store.context || read.view !== store.context.privateView)
      throw new Error("父Git对象借读缺原store/context/封存privateView");
    const viewRoot = dirname(read.view.commonDir);
    const roots = Object.freeze(
      store.roots.map((root, index) => {
        if (root.privatePath !== (index === 0 ? "common/objects" : "object-alternates/" + index))
          throw new Error("父Git对象借读映射不属原Objects发行路径");
        return join(viewRoot, root.privatePath);
      }),
    );
    const token: HuntGitObjectRead = Object.freeze({ kind: "hunt-parent-git-objects" });
    objectReads.set(token, Object.freeze({ store, read, parent, child, assertCurrent, roots }));
    return token;
  }
  check(captured: GitObjectStoreCapture): Promise<void> {
    this.assertStore(captured);
    this.refs.beginRetain();
    return this.refs.holdRetain(
      Promise.resolve().then(async () => {
        for (const directory of this.#directories) {
          this.#guard();
          const current = await this.#entity(directory.path);
          if (!current?.isDirectory()) throw new Error("原object目录版本变化");
          const names = await this.#names(directory.path, current, false);
          if (
            names.length !== directory.names.length ||
            names.some((name, index) => {
              const original = directory.names[index];
              return original === undefined || !name.equals(original);
            })
          )
            throw new Error("原object目录成员变化");
        }
        await this.refs.checkPrivate();
        this.#assertSources();
      }),
    );
  }
}
