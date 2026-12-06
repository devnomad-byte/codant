/** Host-issued Linux read mounts; each inherited descriptor remains with this original owner. */
import { constants, fstatSync, lstatSync, openSync, realpathSync, type Stats } from "node:fs";
import { posix } from "node:path";

import { LinuxNativeCloseError, OriginalNativeFd } from "./linux-network-artifact.js";

const LIBRARY_ROOTS = ["/lib", "/lib64", "/usr/lib", "/usr/lib64"] as const;
const LOADER_CACHE = "/etc/ld.so.cache";
const MAX_MOUNTS = 144;

type Mount = {
  readonly path: string;
  readonly fd: number;
  readonly owner: OriginalNativeFd;
  readonly directory: boolean;
  identity?: Stats;
};

export function isLinuxReadScopePlatform(): boolean {
  return process.platform === "linux";
}

function within(root: string, path: string): boolean {
  return path === root || path.startsWith(root + "/");
}

function absolute(path: string): void {
  if (
    path.includes("\0") ||
    Buffer.byteLength(path) > 4096 ||
    !posix.isAbsolute(path) ||
    posix.normalize(path) !== path ||
    path === "/"
  )
    throw new Error("Linux Git read scope requires a bounded canonical absolute path");
}

function reserved(path: string): boolean {
  return (
    ["/proc", "/dev", "/sys"].some((root) => within(root, path)) ||
    ["/tmp", "/home", "/usr", "/etc", "/run", "/bin", "/sbin"].includes(path)
  );
}

function sameIdentity(before: Stats, after: Stats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.uid === after.uid &&
    before.gid === after.gid &&
    before.isDirectory() === after.isDirectory() &&
    before.isFile() === after.isFile()
  );
}

export class LinuxReadScope {
  readonly #roots: readonly string[];
  readonly #environment: NodeJS.ProcessEnv;
  readonly #held = new Set<Mount>();
  readonly #mounts = new Map<string, Mount>();
  readonly #aliases = new Map<string, string>();
  #executable: string | undefined;
  #started = false;
  #prepared = false;
  #closing = false;

  constructor(
    private readonly options: {
      roots: readonly string[];
      executable: string;
      environment: NodeJS.ProcessEnv;
      guard: () => void;
      deadline: number;
    },
  ) {
    // No IO: the caller can register this owner before prepare acquires its first FD.
    this.#roots = Object.freeze([...options.roots]);
    this.#environment = Object.freeze({ ...options.environment, LANG: "C", LC_ALL: "C" });
    this.options = Object.freeze({
      ...options,
      roots: this.#roots,
      environment: this.#environment,
    });
  }

  get hasActiveWork(): boolean {
    return this.#held.size !== 0;
  }

  get remainingMs(): number {
    this.#guard();
    return Math.max(0, this.options.deadline - Date.now());
  }

  get environment(): NodeJS.ProcessEnv {
    this.assertCurrent();
    return this.#environment;
  }

  /** Array order is the exact child stdio mapping: descriptor i is inherited as FD6+i. */
  get fileDescriptors(): readonly number[] {
    this.assertCurrent();
    return Object.freeze([...this.#mounts.values()].map((mount) => mount.fd));
  }

  #guard(): void {
    this.options.guard();
    if (this.#closing) throw new Error("Original Linux Git read scope is closing");
    if (!Number.isSafeInteger(this.options.deadline) || Date.now() >= this.options.deadline)
      throw new Error("Original Git read deadline expired");
  }

  #capture(path: string, directory: boolean): void {
    this.#guard();
    absolute(path);
    if (reserved(path)) throw new Error("Linux Git mount would replace a reserved namespace");
    const known = this.#mounts.get(path);
    if (known !== undefined) {
      if (known.directory !== directory) throw new Error("Conflicting original Git mount type");
      return;
    }
    if (this.#held.size >= MAX_MOUNTS) throw new Error("Linux Git read mount count exceeded");
    const before = lstatSync(path);
    if (
      before.isSymbolicLink() ||
      (directory ? !before.isDirectory() : !before.isFile()) ||
      realpathSync.native(path) !== path
    )
      throw new Error("Linux Git mount source is not an original canonical file or directory");
    const fd = openSync(
      path,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        (directory ? constants.O_DIRECTORY : 0),
    );
    const mount: Mount = { path, fd, owner: new OriginalNativeFd(fd), directory };
    this.#held.add(mount);
    // Registration precedes fstat and all later checks, including partial prepare failure.
    const descriptor = fstatSync(fd);
    mount.identity = descriptor;
    const named = lstatSync(path);
    if (
      !sameIdentity(before, descriptor) ||
      !sameIdentity(descriptor, named) ||
      named.isSymbolicLink() ||
      realpathSync.native(path) !== path
    )
      throw new Error("Original Linux Git mount identity changed during acquisition");
    this.#guard();
    this.#mounts.set(path, mount);
  }

  #platform(path: string, directory: boolean): void {
    this.#guard();
    let canonical: string;
    try {
      lstatSync(path);
      canonical = realpathSync.native(path);
    } catch (cause) {
      if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")
        return;
      throw cause;
    }
    if (
      directory
        ? !LIBRARY_ROOTS.some((root) => within(root, canonical))
        : canonical !== LOADER_CACHE
    )
      throw new Error("Linux platform mount resolves outside the fixed library allowance");
    this.#capture(canonical, directory);
    if (canonical !== path) this.#aliases.set(path, canonical);
  }

  prepare(): void {
    this.#guard();
    if (this.#started) throw new Error("Original Linux Git read preparation cannot be replayed");
    this.#started = true;
    if (!isLinuxReadScopePlatform()) throw new Error("Linux read scope is unavailable here");
    if (this.#roots.length === 0 || this.#roots.length > 128)
      throw new Error("Linux Git read roots are missing or exceed their bound");
    for (const root of this.#roots) {
      absolute(root);
      if (reserved(root)) throw new Error("Linux Git caller root overlaps a reserved namespace");
    }
    for (const root of LIBRARY_ROOTS) this.#platform(root, true);
    this.#platform(LOADER_CACHE, false);
    for (const root of this.#roots) this.#capture(root, true);
    absolute(this.options.executable);
    const executable = realpathSync.native(this.options.executable);
    this.#capture(executable, false);
    const entry = this.#mounts.get(executable);
    if (entry?.identity === undefined || (entry.identity.mode & 0o111) === 0)
      throw new Error("Original Linux Git executable is not executable");
    this.#executable = executable;
    this.#prepared = true;
    this.assertCurrent();
  }

  assertCurrent(): void {
    this.#guard();
    if (!this.#prepared) throw new Error("Original Linux Git read scope is not prepared");
    for (const mount of this.#mounts.values()) {
      if (mount.identity === undefined || !sameIdentity(mount.identity, fstatSync(mount.fd)))
        throw new Error("Original Linux Git read descriptor identity changed");
    }
    // Worktree directory mtime may change legitimately; this owner pins identity, not contents.
    this.#guard();
  }

  bwrapArgs(command: readonly string[], cwd: string): string[] {
    this.assertCurrent();
    absolute(cwd);
    if (
      command.length === 0 ||
      command[0] !== this.options.executable ||
      command.some((argument) => argument.includes("\0")) ||
      !this.#roots.some((root) => within(root, cwd)) ||
      this.#executable === undefined
    )
      throw new Error("Linux Git command or cwd differs from the original read scope");
    const args = [
      "--new-session",
      "--die-with-parent",
      "--unshare-user",
      "--unshare-pid",
      "--as-pid-1",
      "--unshare-ipc",
      "--unshare-net",
      "--dev",
      "/dev",
      "--tmpfs",
      "/dev/shm",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
    ];
    let slot = 6;
    for (const mount of this.#mounts.values())
      args.push("--ro-bind-fd", String(slot++), mount.path);
    for (const [alias, canonical] of this.#aliases) args.push("--symlink", canonical, alias);
    args.push("--chdir", cwd, "--cap-drop", "ALL", "--", this.#executable, ...command.slice(1));
    return args;
  }

  /** Caller invokes only after its original namespace and IO owners have settled. */
  close(): void {
    this.#closing = true;
    const failures: unknown[] = [];
    for (const mount of this.#held) {
      try {
        mount.owner.close();
        this.#held.delete(mount);
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length !== 0) throw new LinuxNativeCloseError(failures, () => this.close());
    this.#mounts.clear();
    this.#aliases.clear();
  }
}
