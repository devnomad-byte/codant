import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  assertPrivateRuntimePath,
  dataRoot,
  filesystemPathKey,
  prepareWindowsDataRootForWrite,
} from "../platform.js";
import { ConfigError } from "./types.js";

export type AuthStorageFailure =
  "missing" | "busy" | "privacy" | "changed" | "readonly" | "unknown";
export class AuthStorageError extends ConfigError {
  constructor(readonly state: AuthStorageFailure) {
    super(
      state === "busy"
        ? "auth.toml 写者仍在处理；请确认原操作状态，不要重复提交"
        : state === "privacy"
          ? "auth.toml 路径或权限未满足私密要求；请显式修复文件和父目录权限"
          : state === "readonly"
            ? "auth.toml 具有只读属性，无法更新凭证引用"
            : state === "changed"
              ? "auth.toml 原像已改变；本次更新未确认，请检查保留原像"
              : state === "missing"
                ? "auth.toml 原对象不存在"
                : "auth.toml IO 状态未确认；原资源仍由本次操作持有",
    );
  }
}

export function sameAuthObject(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.nlink === b.nlink
  );
}
export function sameAuthVersion(a: BigIntStats, b: BigIntStats): boolean {
  return (
    sameAuthObject(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
  );
}

type HeldFile = {
  handle?: FileHandle;
  opening: Promise<FileHandle>;
  closing?: Promise<void>;
  failure?: unknown;
  readonly confirmed: Promise<void>;
  readonly confirm: () => void;
};

/** Real FileHandles and first close promises remain held when physical close is unknown. */
export class AuthFileOwner {
  readonly #held = new Set<HeldFile>();
  #closing = false;

  get hasActiveWork(): boolean {
    return this.#held.size !== 0;
  }

  async open(path: string, flags: number, mode = 0o600): Promise<FileHandle> {
    if (this.#closing || this.#held.size >= 16) throw new AuthStorageError("busy");
    let confirm!: () => void;
    const confirmed = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const state: HeldFile = {
      opening: Promise.resolve().then(() => open(path, flags, mode)),
      confirmed,
      confirm,
    };
    this.#held.add(state);
    try {
      state.handle = await state.opening;
      return state.handle;
    } catch (error) {
      state.failure = error;
      const cause = error as { code?: unknown; syscall?: unknown; path?: unknown };
      if (
        cause?.syscall === "open" &&
        cause.path === path &&
        ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EEXIST", "EMFILE", "ENFILE", "EROFS"].includes(
          String(cause.code),
        )
      ) {
        this.#held.delete(state);
        state.confirm();
        throw new AuthStorageError(
          cause.code === "ENOENT" ? "missing" : cause.code === "EEXIST" ? "busy" : "privacy",
        );
      }
      throw new AuthStorageError("unknown");
    }
  }

  close(handle: FileHandle): Promise<void> {
    const state = [...this.#held].find((item) => item.handle === handle);
    if (state === undefined) throw new AuthStorageError("unknown");
    return this.#close(state);
  }

  #close(state: HeldFile): Promise<void> {
    if (state.closing === undefined)
      state.closing = (async () => {
        try {
          const handle = state.handle ?? (await state.opening);
          await handle.close();
          this.#held.delete(state);
          state.confirm();
        } catch (error) {
          state.failure = error;
          throw new AuthStorageError("unknown");
        }
      })();
    return state.closing;
  }

  async settleExcept(handles: ReadonlySet<FileHandle>): Promise<void> {
    const states = [...this.#held].filter(
      (state) => state.handle === undefined || !handles.has(state.handle),
    );
    await Promise.all(states.map((state) => this.#close(state)));
  }

  async drain(): Promise<void> {
    this.#closing = true;
    const states = [...this.#held];
    for (const state of states) void this.#close(state).catch(() => undefined);
    await Promise.all(states.map((state) => state.confirmed));
  }
}

export async function authParent(path: string, create: boolean): Promise<BigIntStats | undefined> {
  const parent = dirname(resolve(path));
  if (create) await prepareWindowsDataRootForWrite(dataRoot(), parent);
  let facts: BigIntStats;
  try {
    facts = await lstat(parent, { bigint: true });
  } catch (error) {
    if ((error as { code?: unknown })?.code !== "ENOENT") throw new AuthStorageError("privacy");
    if (!create) return undefined;
    try {
      await mkdir(parent, { mode: 0o700 });
      facts = await lstat(parent, { bigint: true });
    } catch {
      throw new AuthStorageError("privacy");
    }
  }
  if (!facts.isDirectory() || facts.isSymbolicLink()) throw new AuthStorageError("privacy");
  try {
    if (filesystemPathKey(await realpath(parent)) !== filesystemPathKey(parent))
      throw new AuthStorageError("privacy");
    if (process.platform === "win32") await assertPrivateRuntimePath(parent, facts);
    else {
      const uid = process.getuid?.();
      if (uid === undefined || facts.uid !== BigInt(uid) || (facts.mode & 0o022n) !== 0n)
        throw new AuthStorageError("privacy");
      if (process.platform === "darwin") {
        const { assertDarwinRuntimePrivacy } = await import("../runtime-privacy-darwin.js");
        assertDarwinRuntimePrivacy(parent);
      } else if (process.platform !== "linux") throw new AuthStorageError("privacy");
    }
    if (!sameAuthVersion(facts, await lstat(parent, { bigint: true })))
      throw new AuthStorageError("changed");
    return facts;
  } catch (error) {
    throw error instanceof AuthStorageError ? error : new AuthStorageError("privacy");
  }
}

export async function authFileIdentity(path: string, handle: FileHandle): Promise<BigIntStats> {
  try {
    const before = await lstat(path, { bigint: true });
    const actual = await handle.stat({ bigint: true });
    if (!sameAuthVersion(before, actual) || !before.isFile() || before.isSymbolicLink())
      throw new AuthStorageError("changed");
    await assertPrivateRuntimePath(path, actual, handle.fd);
    if (!sameAuthVersion(actual, await lstat(path, { bigint: true })))
      throw new AuthStorageError("changed");
    return actual;
  } catch (error) {
    throw error instanceof AuthStorageError ? error : new AuthStorageError("privacy");
  }
}

export async function readAuthBytes(handle: FileHandle): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const buffer = Buffer.alloc(Math.min(16_384, 1_048_577 - length));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > 1_048_576) throw new AuthStorageError("privacy");
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, length);
  } catch (error) {
    throw error instanceof AuthStorageError ? error : new AuthStorageError("unknown");
  } finally {
    for (const buffer of chunks) buffer.fill(0);
  }
}

export const AUTH_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
export const AUTH_CREATE_FLAGS =
  constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
