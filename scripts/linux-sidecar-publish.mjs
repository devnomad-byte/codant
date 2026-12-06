/** Publish one fully inspected Linux sidecar without deleting the previous directory. */
import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  inspectLinuxNativeArtifact,
  LINUX_NETWORK_NAME,
} from "../packages/core/dist/sandbox/linux-network-artifact.js";

const NOREPLACE = 1;
const EXCHANGE = 2;
const LOCK_EX_NONBLOCK = 2 | 4;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino !== 0n && left.ino === right.ino;
}

function direct(path, directory) {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync.native(path) !== path)
    throw new Error("Linux sidecar path is not canonical: " + path);
  const facts = lstatSync(path, { bigint: true });
  if (facts.isSymbolicLink() || !(directory ? facts.isDirectory() : facts.isFile()))
    throw new Error("Linux sidecar path has the wrong type: " + path);
  if (facts.ino === 0n) throw new Error("Linux sidecar identity is unavailable: " + path);
  return facts;
}

function trustedAncestors(path, owner, rootOnly = false) {
  let current = path;
  let child;
  for (;;) {
    const facts = direct(current, true);
    const stickyParent =
      !rootOnly &&
      facts.uid === 0n &&
      (facts.mode & 0o1000n) !== 0n &&
      child !== undefined &&
      (child.uid === 0n || child.uid === owner);
    if (
      (facts.uid !== 0n && (rootOnly || facts.uid !== owner)) ||
      ((facts.mode & 0o022n) !== 0n && !stickyParent)
    )
      throw new Error("Linux sidecar ancestor is not trusted: " + current);
    child = facts;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function loadedLibc(owner, held) {
  const report = process.report;
  if (!report || typeof report.getReport !== "function")
    throw new Error("Linux libc report unavailable");
  const previous = report.excludeEnv;
  let shared;
  try {
    report.excludeEnv = true;
    shared = report.getReport().sharedObjects;
  } finally {
    report.excludeEnv = previous;
  }
  if (!Array.isArray(shared)) throw new Error("Linux libc list unavailable");
  const candidates = shared.filter(
    (item) => typeof item === "string" && /(^|\/)libc\.so\.6(?: \(deleted\))?$/.test(item),
  );
  if (candidates.some((item) => !isAbsolute(item) || item.endsWith(" (deleted)")))
    throw new Error("Loaded Linux libc has an unsafe path");
  const paths = [...new Set(candidates.map((item) => realpathSync.native(item)))];
  if (paths.length !== 1) throw new Error("Loaded Linux libc is missing or ambiguous");
  const path = paths[0];
  const before = direct(path, false);
  if (before.uid !== 0n || (before.mode & 0o022n) !== 0n)
    throw new Error("Loaded Linux libc is not trusted");
  trustedAncestors(dirname(path), owner, true);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  held.push(fd);
  const opened = fstatSync(fd, { bigint: true });
  if (
    !opened.isFile() ||
    !sameIdentity(before, opened) ||
    opened.uid !== before.uid ||
    opened.mode !== before.mode
  )
    throw new Error("Linux libc identity changed");
  const require = createRequire(new URL("../packages/core/package.json", import.meta.url));
  const koffi = require("koffi");
  const libc = koffi.load(path, { global: false });
  const flock = libc.func("int flock(int fd, int operation)");
  const renameat2 = libc.func(
    "int renameat2(int olddirfd, const char *oldpath, int newdirfd, const char *newpath, unsigned int flags)",
  );
  checkPath(path, opened, false);
  trustedAncestors(dirname(path), owner, true);
  return { flock, renameat2, errno: () => koffi.errno() };
}

function openDirectory(path, held) {
  const expected = direct(path, true);
  const fd = openSync(path, directoryFlags);
  held.push(fd);
  if (!sameIdentity(expected, fstatSync(fd, { bigint: true })))
    throw new Error("Linux sidecar directory identity changed: " + path);
  return { fd, expected };
}

function checkPath(path, expected, directory) {
  const actual = direct(path, directory);
  if (
    !sameIdentity(expected, actual) ||
    actual.uid !== expected.uid ||
    actual.mode !== expected.mode
  )
    throw new Error("Linux sidecar identity changed: " + path);
}

const sidecarFiles = [
  LINUX_NETWORK_NAME,
  "manifest.json",
  "source-provenance.json",
  "LICENSE",
  "NOTICE",
];

function fileIdentities(directory, owner) {
  return sidecarFiles.map((name) => {
    const facts = direct(join(directory, name), false);
    if (facts.uid !== owner || facts.nlink !== 1n || (facts.mode & 0o022n) !== 0n)
      throw new Error("Linux sidecar file identity or permissions are not trusted: " + name);
    return facts;
  });
}

function sameFiles(left, right) {
  return left.every((old, index) => {
    const next = right[index];
    return (
      sameIdentity(old, next) &&
      old.uid === next.uid &&
      old.mode === next.mode &&
      old.size === next.size &&
      old.mtimeNs === next.mtimeNs &&
      old.ctimeNs === next.ctimeNs
    );
  });
}

function inspectCandidate(directory, arch, owner, expected) {
  const before = fileIdentities(directory, owner);
  if (expected !== undefined && !sameFiles(expected, before))
    throw new Error("Linux sidecar files changed before inspection");
  const checked = inspectLinuxNativeArtifact(directory, arch);
  checked.close();
  const after = fileIdentities(directory, owner);
  if (!sameFiles(before, after)) throw new Error("Linux sidecar files changed during inspection");
  return after;
}

/** The caller already inspected the candidate and closed its original artifact FD. */
export function publishLinuxSidecar(root, native, staged, arch) {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(arch))
    throw new Error("Linux sidecar publication requires a supported Linux host");
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Linux sidecar owner is unavailable");
  const owner = BigInt(uid);
  const output = dirname(staged);
  const installed = join(native, "linux-" + arch);
  if (
    native !== join(root, "packages/core/dist/native") ||
    dirname(output) !== join(root, "dist") ||
    staged !== join(output, "sidecar")
  )
    throw new Error("Linux sidecar paths are outside the original build tree");
  const held = [];
  let exchangeState = "not attempted";
  let failure;
  const closeFailures = [];
  let lockFd;
  let hadOriginal = false;
  try {
    trustedAncestors(native, owner);
    trustedAncestors(output, owner);
    const source = openDirectory(output, held);
    const destination = openDirectory(native, held);
    if (source.expected.dev !== destination.expected.dev)
      throw new Error("Linux sidecar directories are on different devices");
    const candidate = openDirectory(staged, held);
    if (candidate.expected.uid !== owner || (candidate.expected.mode & 0o022n) !== 0n)
      throw new Error("Linux sidecar directory owner or permissions are not trusted");
    const lockPath = join(native, ".linux-" + arch + ".build.lock");
    lockFd = openSync(
      lockPath,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
    const lock = fstatSync(lockFd, { bigint: true });
    if (
      !lock.isFile() ||
      lock.nlink !== 1n ||
      lock.uid !== owner ||
      lock.dev !== destination.expected.dev ||
      (lock.mode & 0o022n) !== 0n
    )
      throw new Error("Linux sidecar lock is not a private original file");
    checkPath(lockPath, lock, false);
    const api = loadedLibc(owner, held);
    if (api.flock(lockFd, LOCK_EX_NONBLOCK) !== 0)
      throw new Error("Linux sidecar publication lock failed: errno " + api.errno());
    checkPath(lockPath, lock, false);
    trustedAncestors(native, owner);
    trustedAncestors(output, owner);
    checkPath(native, destination.expected, true);
    checkPath(output, source.expected, true);
    checkPath(staged, candidate.expected, true);
    let original;
    let exists = true;
    try {
      lstatSync(installed, { bigint: true });
    } catch (cause) {
      if (cause?.code !== "ENOENT") throw cause;
      exists = false;
    }
    if (exists) {
      original = openDirectory(installed, held);
      if (
        (original.expected.uid !== owner && original.expected.uid !== 0n) ||
        (original.expected.mode & 0o022n) !== 0n
      )
        throw new Error("Existing Linux sidecar owner or permissions are not trusted");
      checkPath(installed, original.expected, true);
      hadOriginal = true;
    }
    const files = inspectCandidate(staged, arch, owner);
    checkPath(lockPath, lock, false);
    checkPath(staged, candidate.expected, true);
    if (original !== undefined) checkPath(installed, original.expected, true);
    exchangeState = "unconfirmed";
    if (
      api.renameat2(
        source.fd,
        "sidecar",
        destination.fd,
        "linux-" + arch,
        original === undefined ? NOREPLACE : EXCHANGE,
      ) !== 0
    )
      throw new Error("Linux sidecar exchange failed: errno " + api.errno());
    exchangeState = "published";
    checkPath(native, destination.expected, true);
    checkPath(output, source.expected, true);
    checkPath(lockPath, lock, false);
    checkPath(installed, candidate.expected, true);
    if (original !== undefined) checkPath(staged, original.expected, true);
    inspectCandidate(installed, arch, owner, files);
  } catch (cause) {
    failure = cause;
  } finally {
    for (const fd of held.reverse()) {
      try {
        closeSync(fd);
      } catch (cause) {
        closeFailures.push(cause);
      }
    }
    // Keep the acquired lock until all original directory and library handles are closed.
    if (lockFd !== undefined && closeFailures.length === 0) {
      try {
        closeSync(lockFd);
      } catch (cause) {
        closeFailures.push(cause);
      }
    }
  }
  if (failure !== undefined || closeFailures.length !== 0) {
    throw new AggregateError(
      [...(failure === undefined ? [] : [failure]), ...closeFailures],
      (exchangeState === "published"
        ? "Linux sidecar publication completed but confirmation or close is unconfirmed"
        : exchangeState === "unconfirmed"
          ? "Linux sidecar publication result unconfirmed"
          : "Linux sidecar publication not attempted") +
        "; installed: " +
        installed +
        "; retained: " +
        staged,
    );
  }
  return { installed, retained: hadOriginal ? staged : undefined };
}
