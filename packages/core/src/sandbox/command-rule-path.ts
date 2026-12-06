import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import type { BigIntStats, Stats } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { filesystemPathKey } from "../platform.js";
import { assertDarwinRuntimePrivacy } from "../runtime-privacy-darwin.js";
import {
  assertWindowsInstallationIntegrity,
  assertWindowsRuntimePrivacy,
  isClosedWindowsPrivateRejection,
  isClosedWindowsPrivacyRejection,
} from "../runtime-privacy-win32.js";
import type { CommandRuleScope } from "./command-rule-schema.js";
import { WindowsPrivateDirectory } from "./windows-private-directory.js";
import {
  usesNativeWindowsPrivateStorage,
  WindowsPrivateStoragePins,
} from "./windows-private-storage.js";

const startupRejections = new WeakMap<Error, { path: string; ancestor: string }>();

/** Only the original closed rejection and its original rule store establish this depth. */
export function commandRuleStartupFailureDepth(
  error: unknown,
  expectedPath: string,
): number | undefined {
  if (
    !(error instanceof Error) ||
    (!isClosedWindowsPrivacyRejection(error) && !isClosedWindowsPrivateRejection(error))
  )
    return undefined;
  const origin = startupRejections.get(error);
  if (origin === undefined || filesystemPathKey(origin.path) !== filesystemPathKey(expectedPath))
    return undefined;
  let current = dirname(origin.path);
  for (let depth = 0; depth <= 128; depth += 1) {
    if (filesystemPathKey(current) === filesystemPathKey(origin.ancestor)) return depth;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function visiblePath(path: string): string {
  if (!/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(path)) return path;
  return (
    "JSON 转义 " +
    JSON.stringify(path).replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, (character) =>
      character
        .split("")
        .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
        .join(""),
    )
  );
}

function privateEntry(path: string, directory: boolean): Stats {
  const facts = lstatSync(path);
  if (
    facts.isSymbolicLink() ||
    (directory ? !facts.isDirectory() : !facts.isFile() || facts.nlink !== 1)
  )
    throw new Error("Command rule storage object is not an original ordinary object");
  if (process.platform === "win32") assertWindowsRuntimePrivacy(path, directory);
  else {
    if (facts.uid !== process.getuid?.() || (facts.mode & 0o777) !== (directory ? 0o700 : 0o600))
      throw new Error("Command rule storage is not private to the current user");
    if (process.platform === "darwin") assertDarwinRuntimePrivacy(path);
    else if (process.platform !== "linux")
      throw new Error("Unsupported command rule storage platform");
  }
  return facts;
}

function inspectAncestors(path: string, create: boolean): void {
  const parent = dirname(path);
  if (
    !isAbsolute(path) ||
    path.includes("\0") ||
    (process.platform === "win32" && /^\\\\(?!\?\\[a-z]:\\)/iu.test(path)) ||
    filesystemPathKey(resolve(path)) !== filesystemPathKey(path)
  )
    throw new Error("Command rule storage requires an absolute canonical path");
  const ancestors: string[] = [];
  for (let at = parent; ; at = dirname(at)) {
    ancestors.push(at);
    if (at === dirname(at)) break;
  }
  for (const at of ancestors.reverse()) {
    if (at === parent && !lstatSync(at, { throwIfNoEntry: false })) {
      if (!create) return;
      mkdirSync(at, { mode: 0o700 });
    }
    const facts = lstatSync(at);
    if (!facts.isDirectory() || facts.isSymbolicLink())
      throw new Error("Command rule storage ancestor is not a directory");
    if (process.platform === "win32") {
      try {
        assertWindowsInstallationIntegrity(at, true, true);
      } catch (error) {
        if (error instanceof Error && isClosedWindowsPrivacyRejection(error)) {
          const kind = at === parent ? "存储目录" : "存储目录的上级目录";
          error.message += `；命令规则${kind}：${visiblePath(at)}`;
          startupRejections.set(error, { path, ancestor: at });
        }
        throw error;
      }
    } else if ((facts.mode & 0o022) !== 0 || (facts.uid !== 0 && facts.uid !== process.getuid?.()))
      throw new Error("Command rule storage ancestor allows untrusted replacement");
  }
  if (filesystemPathKey(realpathSync(parent)) !== filesystemPathKey(parent))
    throw new Error("Command rule storage parent is redirected");
}

function assertNoSidecars(path: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"])
    if (lstatSync(path + suffix, { throwIfNoEntry: false }))
      throw new Error("Command rule storage has an unconfirmed sidecar");
}

type RuleIdentity = Readonly<{ dev: bigint; ino: bigint }>;

function verifyRuleReceipt(
  path: string,
  receipt: Readonly<{ dev: string; ino: string }>,
): BigIntStats {
  const facts = lstatSync(path, { bigint: true });
  if (facts.dev !== BigInt(receipt.dev) || facts.ino !== BigInt(receipt.ino))
    throw new Error("Original Windows rule object was replaced");
  return facts;
}

/** Every operation retains the same parent/file objects; no chmod or link repair. */
export class CommandRulePath {
  readonly #parent: string;
  #directory: Stats | undefined;
  #file: Stats | undefined;
  #fd: number | undefined;
  #closeFailure: Error | undefined;
  #fresh: { parent: RuleIdentity; file: RuleIdentity } | undefined;
  readonly #freshPins = new WindowsPrivateStoragePins();

  static async prepareWindows(
    path: string,
    retain: (owner: WindowsPrivateDirectory) => void,
    assertCurrent: () => void,
  ): Promise<CommandRulePath | undefined> {
    if (process.platform !== "win32" || path === ":memory:") return;
    const parent = dirname(path);
    if (basename(path) !== "command-rules.sqlite" || basename(parent) !== "permissions")
      throw new Error("Invalid Windows command rule location");
    if (lstatSync(path, { throwIfNoEntry: false })) return new CommandRulePath(path, false);
    if (!usesNativeWindowsPrivateStorage()) return;

    const root = lstatSync(dirname(parent), { bigint: true });
    inspectAncestors(path, false);
    const inspectedRoot = lstatSync(dirname(parent), { bigint: true });
    if (inspectedRoot.dev !== root.dev || inspectedRoot.ino !== root.ino)
      throw new Error("Original Windows rule data root was replaced");
    const create = async (target: string, originalParent: RuleIdentity): Promise<BigIntStats> => {
      assertCurrent();
      const original = new WindowsPrivateDirectory(target, assertCurrent, originalParent);
      retain(original);
      const receipt = await original.ready;
      original.assertSettled();
      return verifyRuleReceipt(target, receipt);
    };

    const createdParent =
      lstatSync(parent, { throwIfNoEntry: false, bigint: true }) ?? (await create(parent, root));
    const prepared = new CommandRulePath(path, false);
    const currentParent = lstatSync(parent, { bigint: true });
    if (currentParent.dev !== createdParent.dev || currentParent.ino !== createdParent.ino)
      throw new Error("Original Windows rule directory was replaced");
    if (prepared.#file !== undefined) return prepared;
    assertNoSidecars(path);
    const file = await create(path, createdParent);
    prepared.#fresh = { parent: createdParent, file };
    return prepared;
  }

  constructor(
    readonly path: string,
    private readonly create = true,
  ) {
    this.#parent = dirname(path);
    if (path === ":memory:") return;
    inspectAncestors(path, create);
    try {
      this.#directory = privateEntry(this.#parent, true);
    } catch (error) {
      if (process.platform === "win32" && isClosedWindowsPrivateRejection(error)) {
        error.message += `；命令规则存储目录：${visiblePath(this.#parent)}`;
        startupRejections.set(error, { path, ancestor: this.#parent });
      }
      throw error;
    }
    this.check();
  }
  check(): void {
    if (this.path === ":memory:") return;
    const parent = privateEntry(this.#parent, true);
    if (parent.dev !== this.#directory?.dev || parent.ino !== this.#directory.ino)
      throw new Error("Command rule storage parent was replaced");
    assertNoSidecars(this.path);
    if (lstatSync(this.path, { throwIfNoEntry: false })) {
      const file = privateEntry(this.path, false);
      if (this.#file && (file.dev !== this.#file.dev || file.ino !== this.#file.ino))
        throw new Error("Command rule storage file was replaced");
      this.#file = file;
    } else if (this.#file) throw new Error("Command rule storage file disappeared");
  }
  prepare(): boolean {
    if (this.path === ":memory:") return false;
    this.check();
    if (this.#fresh !== undefined) {
      const fresh = this.#fresh;
      this.#fresh = undefined;
      this.#freshPins.pin(this.#parent, fresh.parent, true);
      this.#freshPins.pin(this.path, fresh.file, false);
      this.check();
      return false;
    }
    if (!this.#file) {
      if (!this.create) throw new Error("Original Windows rule database was not created");
      this.#read(
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
        (fd) => {
          this.#file = fstatSync(fd);
        },
      );
      this.check();
      return false;
    }
    const expected = this.#file;
    this.#read(
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      (fd) => {
        const facts = fstatSync(fd),
          header = Buffer.alloc(100);
        if (
          facts.dev !== expected.dev ||
          facts.ino !== expected.ino ||
          facts.size < 100 ||
          readSync(fd, header, 0, 100, 0) !== 100 ||
          header.subarray(0, 16).toString("binary") !== "SQLite format 3\0" ||
          header[18] !== 1 ||
          header[19] !== 1
        )
          throw new Error("Command rule database format is not confirmed");
      },
    );
    return true;
  }
  #read(flags: number, inspect: (fd: number) => void): void {
    if (this.#closeFailure) throw this.#closeFailure;
    if (this.#fd !== undefined) throw new Error("Command rule path still owns an open descriptor");
    this.#fd = openSync(this.path, flags, 0o600);
    const errors: unknown[] = [];
    try {
      inspect(this.#fd);
    } catch (cause) {
      errors.push(cause);
    }
    try {
      this.close();
    } catch (cause) {
      errors.push(cause);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(errors, "Command rule source inspection and close failed", {
        cause: errors[0],
      });
  }
  close(): void {
    if (this.#closeFailure) throw this.#closeFailure;
    this.#freshPins.close();
    if (this.#fd === undefined) return;
    try {
      closeSync(this.#fd);
      this.#fd = undefined;
    } catch (cause) {
      // close may already have released this numeric descriptor. Never retry it after reuse.
      this.#closeFailure = new Error("Command rule source descriptor close is unconfirmed", {
        cause,
      });
      throw this.#closeFailure;
    }
  }
  assertScope(scope: CommandRuleScope): void {
    if (this.path === ":memory:") return;
    for (const root of [scope.workspaceRoot, scope.physicalWorkspaceRoot, scope.cwd]) {
      const distance = relative(filesystemPathKey(root), filesystemPathKey(this.path));
      if (
        !distance ||
        (!distance.startsWith(`..${sep}`) && distance !== ".." && !isAbsolute(distance))
      )
        throw new Error("Command rule storage is inside the command write scope");
    }
  }
}
