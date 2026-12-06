/** Host-issued roots for the single-process, read-only macOS Git helper. */
import {
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { LinuxNativeCloseError, OriginalNativeFd } from "./linux-network-artifact.js";

const LIBRARIES = [
  "/usr/lib",
  "/System/Library/Frameworks",
  "/System/Library/PrivateFrameworks",
  "/System/Library/dyld",
  "/private/var/db/dyld",
] as const;
const DEVELOPERS = [
  "/Library/Developer/CommandLineTools/usr",
  "/Applications/Xcode.app/Contents/Developer/usr",
] as const;
type Held = { path: string; fd: number; owner: OriginalNativeFd; fact: Stats; directory: boolean };

export function isMacosReadScopePlatform(): boolean {
  return process.platform === "darwin";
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
    throw new Error("macOS Git读取域必须是有界规范绝对路径");
}
function unchanged(before: Stats, after: Stats, directory: boolean): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.uid === after.uid &&
    before.gid === after.gid &&
    (directory ||
      (before.size === after.size &&
        before.mtimeMs === after.mtimeMs &&
        before.ctimeMs === after.ctimeMs))
  );
}

export class MacosReadScope {
  readonly #held = new Map<string, Held>();
  readonly #unconfirmed = new Set<OriginalNativeFd>();
  readonly #roots: readonly string[];
  readonly #environment: NodeJS.ProcessEnv;
  #started = false;
  #prepared = false;
  #closing = false;
  #executable: string | undefined;

  constructor(
    private readonly options: {
      roots: readonly string[];
      executable: string;
      environment: NodeJS.ProcessEnv;
      guard: () => void;
      deadline: number;
    },
  ) {
    this.#roots = Object.freeze([...options.roots]);
    this.#environment = Object.freeze({ ...options.environment, LANG: "C", LC_ALL: "C" });
    this.options = Object.freeze({
      ...options,
      roots: this.#roots,
      environment: this.#environment,
    });
  }
  get hasActiveWork(): boolean {
    return this.#unconfirmed.size !== 0;
  }
  get remainingMs(): number {
    this.#guard();
    return Math.max(0, this.options.deadline - Date.now());
  }
  get environment(): NodeJS.ProcessEnv {
    this.assertCurrent();
    return this.#environment;
  }
  #guard(): void {
    this.options.guard();
    if (
      this.#closing ||
      !Number.isSafeInteger(this.options.deadline) ||
      Date.now() >= this.options.deadline
    )
      throw new Error("原macOS Git读取已关闭或超过时限");
  }
  #capture(path: string, directory: boolean): void {
    this.#guard();
    absolute(path);
    if (this.#held.has(path)) return;
    const before = lstatSync(path);
    if (
      before.isSymbolicLink() ||
      (directory ? !before.isDirectory() : !before.isFile()) ||
      realpathSync.native(path) !== path
    )
      throw new Error("macOS Git读取来源不是规范原目录或文件");
    const fd = openSync(
      path,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        (directory ? constants.O_DIRECTORY : 0),
    );
    const owner = new OriginalNativeFd(fd, before);
    this.#unconfirmed.add(owner);
    const fact = fstatSync(fd);
    if (!unchanged(before, fact, directory) || !unchanged(fact, lstatSync(path), directory))
      throw new Error("macOS Git原读取来源在准备时改变");
    this.#held.set(path, { path, fd, owner, fact, directory });
  }
  #library(path: string): void {
    try {
      lstatSync(path);
    } catch (cause) {
      if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")
        return;
      throw cause;
    }
    // Never turn a library symlink into permission for an arbitrary external prefix.
    if (realpathSync.native(path) !== path) throw new Error("macOS运行库偏离固定读取范围");
    this.#capture(path, true);
  }
  prepare(): void {
    this.#guard();
    if (this.#started || process.platform !== "darwin")
      throw new Error("macOS Git读取准备不可重放或平台不符");
    this.#started = true;
    if (!this.#roots.length || this.#roots.length > 128) throw new Error("macOS Git读取根数量超限");
    const reserved = [
      "/Users",
      "/System",
      "/Library",
      "/Applications",
      "/private",
      "/private/var",
      "/usr",
      "/tmp",
      "/var",
      "/dev",
      "/etc",
      homedir(),
    ];
    for (const root of this.#roots) {
      absolute(root);
      if (reserved.includes(root) || within("/dev", root))
        throw new Error("macOS Git读取根过宽或包含设备");
      this.#capture(root, true);
    }
    let executable = realpathSync.native(this.options.executable);
    if (executable === "/usr/bin/git") {
      const candidates = DEVELOPERS.map((root) => `${root}/bin/git`);
      executable = "";
      for (const candidate of candidates) {
        try {
          executable = realpathSync.native(candidate);
          break;
        } catch (cause) {
          if (!(
            typeof cause === "object" &&
            cause !== null &&
            "code" in cause &&
            cause.code === "ENOENT"
          ))
            throw cause;
        }
      }
      if (!executable)
        throw new Error("请安装Command Line Tools或配置真实Git；不会启动系统安装弹窗");
    }
    this.#capture(executable, false);
    const original = this.#held.get(executable);
    if (!original || (original.fact.mode & 0o111) === 0 || (original.fact.mode & 0o022) !== 0)
      throw new Error("macOS Git程序不是可信可执行文件");
    const header = Buffer.alloc(16);
    if (
      readSync(original.fd, header, 0, header.length, 0) !== header.length ||
      !(
        (header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(12) === 2) ||
        [0xcafebabe, 0xcafebabf].includes(header.readUInt32BE(0))
      )
    )
      throw new Error("macOS只读Git必须是Mach-O程序，不能是shell包装器");
    for (const root of LIBRARIES) this.#library(root);
    for (const developer of DEVELOPERS)
      if (within(developer, executable)) this.#library(`${developer}/lib`);
    this.#executable = executable;
    this.#prepared = true;
    this.assertCurrent();
  }
  assertCurrent(): void {
    this.#guard();
    if (!this.#prepared) throw new Error("原macOS Git读取域未准备");
    for (const held of this.#held.values()) {
      if (
        realpathSync.native(held.path) !== held.path ||
        !unchanged(held.fact, fstatSync(held.fd), held.directory) ||
        !unchanged(held.fact, lstatSync(held.path), held.directory)
      )
        throw new Error("原macOS Git读取路径或实体已改变");
    }
  }
  nativeArgs(executionId: string, command: readonly string[], cwd: string): string[] {
    this.assertCurrent();
    absolute(cwd);
    if (
      command[0] !== this.options.executable ||
      command.length > 256 ||
      command.some((arg) => arg.includes("\0")) ||
      !this.#roots.some((root) => within(root, cwd)) ||
      !this.#executable
    )
      throw new Error("macOS Git命令偏离原读取范围");
    return [
      "--execution",
      executionId,
      "--executable",
      this.#executable,
      ...[...this.#held.values()]
        .filter((held) => held.directory)
        .flatMap((held) => ["--root", held.path]),
      "--",
      ...command.slice(1),
    ];
  }
  close(): void {
    this.#closing = true;
    const failures: unknown[] = [];
    for (const owner of this.#unconfirmed) {
      try {
        owner.close();
        this.#unconfirmed.delete(owner);
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length) throw new LinuxNativeCloseError(failures, () => this.close());
    this.#held.clear();
  }
}
