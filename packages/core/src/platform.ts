import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { mkdir } from "node:fs/promises";
import { WindowsPrivateDirectory } from "./sandbox/windows-private-directory.js";
import { WindowsCheckerInputLease } from "./sandbox/windows-checker-input.js";
import type { NetworkAccess } from "./sandbox/network-access.js";
import type { SandboxRuntime } from "./sandbox/sandbox-runtime.js";

export {
  assertPrivateRuntimePath,
  assertPrivateSqliteFileWithinPrivateDirectory,
  dataRoot,
  filesystemPathKey,
} from "./runtime-paths.js";

export { prepareWindowsDataRootForWrite } from "./sandbox/windows-data-root.js";
export {
  acquireWindowsDaemonLock,
  WindowsDaemonLockRecoveryRequired,
} from "./sandbox/windows-daemon-lock.js";
export {
  createWindowsInputQueueObject,
  createWindowsRuntimeLogObject,
  usesNativeWindowsPrivateStorage,
  WindowsPrivateStoragePins,
} from "./sandbox/windows-private-storage.js";

/** The caller retains this concrete creation before its first asynchronous IO. */
export class PrivateRuntimeDirectoryCreation {
  readonly ready: Promise<Readonly<{ dev: string; ino: string }> | undefined>;
  readonly #native: WindowsPrivateDirectory | undefined;
  #settled = false;

  constructor(path: string, assertCurrent: () => void) {
    if (process.platform === "win32") {
      this.#native = new WindowsPrivateDirectory(path, assertCurrent);
      this.ready = this.#native.ready;
    } else {
      this.ready = Promise.resolve().then(async () => {
        assertCurrent();
        await mkdir(path, { mode: 0o700 });
        assertCurrent();
        return undefined;
      });
    }
    void this.ready.then(
      () => {
        this.#settled = true;
      },
      () => {
        this.#settled = true;
      },
    );
  }

  async drain(): Promise<void> {
    await Promise.allSettled([this.ready]);
    await this.#native?.drain();
    this.assertSettled();
  }

  assertSettled(): void {
    if (!this.#settled) throw new Error("原私有目录创建仍在执行");
    this.#native?.assertSettled();
  }

  hasClosedInstallationRejection(error: unknown): boolean {
    this.assertSettled();
    return this.#native?.hasClosedInstallationRejection(error) ?? false;
  }
}

/** Exact fresh checker input permissions outlive the final certificate read. */
export class CheckerInputDirectory {
  readonly ready: Promise<Readonly<{ dev: string; ino: string }> | undefined>;
  readonly #native: WindowsCheckerInputLease | undefined;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(
    path: string,
    options: {
      runtime?: SandboxRuntime;
      network?: NetworkAccess;
      signal: AbortSignal;
      assertCurrent: () => void;
      progress: () => void;
    },
  ) {
    if (process.platform === "win32") {
      if (options.runtime === undefined || options.network === undefined)
        throw new Error("checker输入权限缺原沙箱与网络身份");
      this.#native = new WindowsCheckerInputLease({
        path,
        dataDirectory: options.runtime.dataDirectory,
        network: {
          mode: options.network.binding.policy.mode,
          ownerId: options.network.ownerId,
          policyId: options.network.policyId,
        },
        signal: options.signal,
        assertCurrent: () => {
          options.runtime?.assertCurrent();
          options.network?.assertCurrent();
          options.assertCurrent();
        },
        progress: options.progress,
      });
      this.ready = this.#native.ready;
    } else {
      this.ready = Promise.resolve().then(async () => {
        options.assertCurrent();
        options.signal.throwIfAborted();
        await mkdir(path, { mode: 0o700 });
        options.assertCurrent();
        return undefined;
      });
    }
    void this.ready.catch(() => undefined);
  }

  assertCurrent(): void {
    if (this.#closing !== undefined) throw new Error("原checker输入权限已撤准入");
    this.#native?.assertCurrent();
  }

  originalWindowsLease(): WindowsCheckerInputLease | undefined {
    this.assertCurrent();
    return this.#native;
  }

  close(): Promise<void> {
    return (this.#closing ??= Promise.resolve().then(async () => {
      await Promise.allSettled([this.ready]);
      await this.#native?.close();
      this.#closed = true;
    }));
  }

  assertClosed(): void {
    this.#native?.assertClosed();
    if (!this.#closed) throw new Error("原checker输入权限尚未实际收束");
  }
}

export interface RuntimePaths {
  readonly directory: string;
  readonly lock: string;
  readonly endpoint: string;
  readonly unixSocket: boolean;
}

/** Windows ordinary-file modes cannot represent POSIX executable bits. */
export function nativeExecutableBits(): boolean {
  return process.platform !== "win32";
}

/** Exact native chmod/stat permissions; readonly attributes are separate from Windows ACLs. */
export function nativePublicationMode(mode: bigint): number {
  const type = mode & 0o170000n;
  if (mode < 0n || (type !== 0o040000n && type !== 0o100000n && type !== 0o120000n))
    throw new Error("Publication mode lacks its original filesystem type");
  const permissions = Number(mode & 0o7777n);
  if (process.platform === "win32") {
    // Node22 libuv uses 0444/0666 for READONLY; chmod cannot set POSIX execution or ACLs.
    if (type === 0o120000n) throw new Error("Windows link mode is not independently writable");
    if (permissions !== 0o444 && permissions !== 0o666)
      throw new Error("Publication permissions cannot be represented by Windows chmod/stat");
    return permissions;
  }
  if (process.platform !== "linux" && process.platform !== "darwin")
    throw new Error("Publication mode: unsupported native platform");
  return permissions;
}

export function runtimePaths(dataDirectory?: string): RuntimePaths {
  const root = resolve(dataDirectory ?? process.env.CODANT_DATA_DIR ?? join(homedir(), ".codant"));
  const directory = join(root, "run");
  const unixSocket = process.platform !== "win32";
  const identity = createHash("sha256")
    .update(unixSocket ? homedir() : homedir().toLowerCase())
    .update("\0")
    .update(unixSocket ? root : root.toLowerCase())
    .digest("hex")
    .slice(0, 24);
  const endpoint = unixSocket ? join(directory, "daemon.sock") : `\\\\.\\pipe\\codant-${identity}`;
  if (unixSocket && Buffer.byteLength(endpoint) > 103) {
    throw new Error("IPC path is too long; set CODANT_DATA_DIR to a shorter absolute path");
  }
  return { directory, lock: join(directory, "daemon.lock"), endpoint, unixSocket };
}

/** Only the original Win32 logical rejection with confirmed native release is branded. */
export async function isClosedWindowsRuntimePrivacyRejection(error: unknown): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const { isClosedWindowsPrivateRejection } = await import("./runtime-privacy-win32.js");
  return isClosedWindowsPrivateRejection(error);
}

/** Source ownership is independent of the private payload mode/DACL requirement. */
export type GitSourceOwnerRules = Readonly<{
  home: string | undefined;
  windows: "current" | "linked" | false;
}>;

export async function assertGitSourceOwnership(
  path: string,
  facts: BigIntStats,
  rules: GitSourceOwnerRules,
): Promise<void> {
  if (
    !isAbsolute(path) ||
    path.includes("\0") ||
    facts.isSymbolicLink() ||
    (!facts.isFile() && !facts.isDirectory())
  )
    throw new Error("Git source ownership: original object type or path is invalid");
  if (process.platform === "win32") {
    const { assertWindowsSourceOwnership } = await import("./runtime-privacy-win32.js");
    assertWindowsSourceOwnership(path, facts.isDirectory(), rules);
    return;
  }
  const uid = process.geteuid?.();
  if (
    (process.platform !== "linux" && process.platform !== "darwin") ||
    uid === undefined ||
    facts.uid !== BigInt(uid)
  )
    throw new Error("Git source ownership: original object is not owned by the effective user");
}

/** Git descriptor paths use the captured child cwd and its fixed, drive-variable-free env. */
export function gitMetadataPath(base: string, value: string, originalCwd: string): string {
  if (!isAbsolute(base) || !isAbsolute(originalCwd) || !value || value.includes("\0"))
    throw new Error("Git metadata path lacks its original absolute context");
  if (process.platform !== "win32") return value.startsWith("/") ? value : base + "/" + value;
  if (/^[\\/]{2}/u.test(value)) return value;
  const drive = /^(.):/u.exec(value);
  if (drive !== null) {
    const prefix = drive[0],
      rest = value.slice(prefix.length);
    if (/^[\\/]/u.test(rest)) return value;
    const currentDrive = /^(.):/u.exec(originalCwd)?.[0];
    const origin =
      currentDrive?.toLowerCase() === prefix.toLowerCase() ? originalCwd : prefix + "\\";
    return origin + (/[\\/]$/u.test(origin) ? "" : "\\") + rest;
  }
  if (/^[\\/]/u.test(value)) {
    const root = win32.parse(originalCwd).root;
    if (!root) throw new Error("Git root-relative descriptor lacks its captured original volume");
    return root + value.slice(1);
  }
  return base + "\\" + value;
}
