#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const windows = process.platform === "win32";
const target = process.platform + "-" + process.arch;
const hex = /^[a-f0-9]{64}$/u;
const releaseVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const signalCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const signals = Object.keys(signalCodes);
let interrupted;
const preparationHandlers = signals.map((signal) => () => {
  interrupted ??= signal;
});
signals.forEach((signal, index) => process.on(signal, preparationHandlers[index]));

function finishPreparation() {
  signals.forEach((signal, index) => process.off(signal, preparationHandlers[index]));
}

function checkInterrupted() {
  if (interrupted) throw new Error("Codant installation interrupted.");
}

async function inspect(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function comparable(path) {
  return windows ? path.toLowerCase() : path;
}

async function directory(path, create = false) {
  if (create) {
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const facts = await lstat(path);
  if (
    !facts.isDirectory() ||
    facts.isSymbolicLink() ||
    comparable(await realpath(path)) !== comparable(path) ||
    (!windows && (facts.uid !== process.getuid() || (facts.mode & 0o022) !== 0))
  )
    throw new Error("Untrusted Codant directory " + path);
  return path;
}

async function safeText(path, limit) {
  const facts = await inspect(path);
  if (!facts) return undefined;
  if (
    !facts.isFile() ||
    facts.isSymbolicLink() ||
    facts.size > limit ||
    (!windows && (facts.uid !== process.getuid() || (facts.mode & 0o022) !== 0))
  )
    throw new Error("Untrusted Codant installation record " + path);
  return readFile(path, "utf8");
}

function run(executable, args, { stdio, env, forward = false, onStderr }) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, stdio, env, windowsHide: !forward });
    const handlers = signals.map((signal) => () => {
      // Windows broadcasts console events. Node kill() forcibly terminates a Windows child.
      if (!windows && !(signal === "SIGINT" && process.stdin.isTTY)) child.kill(signal);
    });
    if (forward) signals.forEach((signal, index) => process.on(signal, handlers[index]));
    function close() {
      if (forward) signals.forEach((signal, index) => process.off(signal, handlers[index]));
    }
    child.once("error", (error) => {
      close();
      reject(error);
    });
    child.once("close", (code, signal) => {
      close();
      resolve({ code, signal });
    });
    if (onStderr) child.stderr?.setEncoding("utf8").on("data", onStderr);
  });
}

function installationSpaceError(root, cause) {
  return new Error(
    "Insufficient disk space or quota for Codant at " +
      JSON.stringify(root) +
      ". Free space or increase the quota, then retry.",
    { cause },
  );
}

async function unpackArchive(tar, archive, bundle, root, env) {
  let outOfSpace = false;
  let tail = "";
  const result = await run(tar, ["-xzf", archive, "-C", bundle], {
    stdio: ["ignore", "ignore", "pipe"],
    env,
    onStderr(chunk) {
      if (outOfSpace) return;
      const diagnostic = tail + chunk;
      outOfSpace = /no space left on device|disk quota exceeded/iu.test(diagnostic);
      // A diagnostic can be split across reads. Discard the rest of the tool's output.
      tail = diagnostic.slice(-24);
    },
  });
  if (result.code === 0) return;
  if (outOfSpace) throw installationSpaceError(root);
  throw new Error(
    "Could not unpack the verified Codant archive in " +
      JSON.stringify(root) +
      ". Check that the directory is writable and retry. Reinstall Codant if the error persists.",
  );
}

function cleanEnvironment() {
  const blocked = new Set([
    "NODE_OPTIONS",
    "NODE_PATH",
    "BUN_OPTIONS",
    "BUN_BE_BUN",
    "TAR_OPTIONS",
    "TAR_READER_OPTIONS",
    "GZIP",
    "GZIP_OPT",
    "BZIP",
    "BZIP2",
    "XZ_OPT",
    "XZ_DEFAULTS",
    "POSIXLY_CORRECT",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
  ]);
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !blocked.has(name.toUpperCase())),
  );
}

async function packageArchive(release, name) {
  const siblings = dirname(packageRoot);
  for (const root of [join(packageRoot, "node_modules"), siblings]) {
    const candidate = join(root, name);
    const directoryEntry = await inspect(candidate);
    if (!directoryEntry) continue;
    const physical = await realpath(candidate);
    if (comparable(physical) !== comparable(candidate)) {
      // pnpm may hash its entry names. Check store membership here and the exact version below.
      const selectorEntry = dirname(siblings);
      const store = dirname(selectorEntry);
      const dependencyEntry = dirname(dirname(physical));
      if (
        root !== siblings ||
        !directoryEntry.isSymbolicLink() ||
        basename(store) !== ".pnpm" ||
        basename(siblings) !== "node_modules" ||
        !basename(selectorEntry).startsWith("codant@") ||
        !basename(dependencyEntry).startsWith(name + "@") ||
        comparable(await realpath(packageRoot)) !== comparable(join(siblings, "codant")) ||
        comparable(dirname(dependencyEntry)) !== comparable(store) ||
        comparable(physical) !== comparable(join(dependencyEntry, "node_modules", name))
      )
        throw new Error("Unexpected linked Codant platform package");
    }
    const manifest = join(physical, "package.json");
    const info = await lstat(manifest);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16384)
      throw new Error("Invalid npm platform package manifest");
    const { name: found, version, os, cpu } = JSON.parse(await readFile(manifest, "utf8"));
    if (
      found !== name ||
      version !== release.version ||
      !Array.isArray(os) ||
      os.length !== 1 ||
      os[0] !== process.platform ||
      !Array.isArray(cpu) ||
      cpu.length !== 1 ||
      cpu[0] !== process.arch
    )
      throw new Error(
        "Incorrect Codant npm platform package; reinstall with optional dependencies.",
      );
    return join(physical, "payload.tar.gz");
  }
  throw new Error(
    "Codant platform package is missing; reinstall with optional dependencies enabled.",
  );
}

async function snapshot(archive, destination, release) {
  const initial = await lstat(archive);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.size !== release.bytes)
    throw new Error("Invalid Codant archive; reinstall the npm package.");
  const file = await open(archive, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.ino !== initial.ino || opened.dev !== initial.dev)
      throw new Error("Codant archive changed before opening");
    const hash = createHash("sha256");
    let bytes = 0;
    await pipeline(
      file.createReadStream({ autoClose: false, start: 0, end: release.bytes - 1 }),
      async function* (chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk);
          bytes += chunk.length;
          yield chunk;
        }
      },
      createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    );
    if (bytes !== release.bytes || hash.digest("hex") !== release.sha256)
      throw new Error("Codant archive checksum differs; reinstall the npm package.");
  } finally {
    await file.close();
  }
}

async function checkedFile(path, digest) {
  const info = await lstat(path);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    (info.mode & 0o022) !== 0 ||
    info.uid !== process.getuid()
  )
    throw new Error("Untrusted installed file " + path);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    if (hash.digest("hex") !== digest) throw new Error("Installed file checksum differs " + path);
  } finally {
    await file.close();
  }
}

async function tryInstallationLock(lock, pipe, root) {
  if (pipe) {
    // The OS releases the listening instance even when the preparation process is killed.
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.destroy();
    });
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        // Node reads this libuv setting synchronously when binding the pipe.
        const pendingInstances = process.env.NODE_PENDING_PIPE_INSTANCES;
        delete process.env.NODE_PENDING_PIPE_INSTANCES;
        try {
          server.listen({ path: pipe, exclusive: true }, resolve);
        } finally {
          if (pendingInstances !== undefined)
            process.env.NODE_PENDING_PIPE_INSTANCES = pendingInstances;
        }
      });
    } catch (error) {
      if (error.code === "EADDRINUSE") return undefined;
      throw new Error("Cannot coordinate Codant installation at " + JSON.stringify(root), {
        cause: error,
      });
    }
    return () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
  }

  // Shared Windows homes and Unix still coordinate through their shared file system.
  try {
    await mkdir(lock, { mode: 0o700 });
    return () => rmdir(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (await inspect(lock))
      await directory(lock).catch((cause) => {
        if (cause.code !== "ENOENT") throw cause;
      });
    return undefined;
  }
}

async function windowsInstallationPipe(root, manifest) {
  if (!/^[a-z]:\\/iu.test(root)) return undefined;
  const identity = await lstat(root, { bigint: true });
  if (!identity.isDirectory() || identity.isSymbolicLink())
    throw new Error("Untrusted Codant installation root " + JSON.stringify(root));
  if (identity.ino === 0n) return undefined;
  // Include the file-system identity so a public profile path alone does not name the pipe.
  const key = createHash("sha256")
    .update(
      JSON.stringify([comparable(root), String(identity.dev), String(identity.ino), manifest]),
    )
    .digest("hex");
  return "\\\\.\\pipe\\codant-npm-install-" + key;
}

async function main() {
  const release = JSON.parse(await readFile(join(packageRoot, "release.json"), "utf8")).targets[
    target
  ];
  if (!release) throw new Error("This Codant release does not support " + target);
  if (
    typeof release.version !== "string" ||
    !releaseVersion.test(release.version) ||
    !hex.test(release.sha256) ||
    !Number.isSafeInteger(release.bytes) ||
    release.bytes < 1
  )
    throw new Error("Invalid Codant npm release manifest");
  const archive = await packageArchive(release, "codant-" + target);
  const requestedHome = windows ? homedir() : process.env.HOME;
  if (!requestedHome || !isAbsolute(requestedHome))
    throw new Error("Codant needs an absolute user home.");
  const home = await directory(await realpath(requestedHome));
  let root;
  let getCommand;
  let prepare;
  let lockKey = release.sha256;
  const env = cleanEnvironment();

  if (windows) {
    const {
      directory: windowsDirectory,
      install,
      verifyNpmInstallation,
    } = require("./install-windows.cjs");
    if (!hex.test(release.manifest)) throw new Error("Invalid Windows installation digest");
    // Native module paths must fit within Windows loader limits, including the user profile.
    root = await windowsDirectory(join(home, ".codant-programs", "npm"), true);
    lockKey = "windows-x64-" + release.manifest.slice(0, 16);
    const receipt = join(root, "ready-" + release.manifest);
    getCommand = async () => {
      const name = (await safeText(receipt, 128))?.trim();
      if (!name) return undefined;
      const expected = lockKey;
      if (
        name !== expected &&
        !Array.from({ length: 8 }, (_, i) => expected + "-recovery-" + (i + 1)).includes(name)
      )
        throw new Error("Invalid Windows npm installation receipt");
      const installed = join(root, name);
      if (!(await verifyNpmInstallation(installed, release.manifest))) return undefined;
      return [process.execPath, join(installed, "msi-launcher.cjs")];
    };
    prepare = async (bundle) => {
      const { target: installed } = await install(bundle, root, {
        manifestSha256: release.manifest,
        output: process.stderr,
      });
      if (!(await verifyNpmInstallation(installed, release.manifest)))
        throw new Error("Codant program verification failed");
      const pending = join(dirname(bundle), "ready");
      await writeFile(pending, basename(installed) + "\n", { flag: "wx" });
      try {
        await rename(pending, receipt);
      } catch (error) {
        // An older launcher can be preparing a separate candidate under its directory lock.
        if (!["EEXIST", "EACCES", "EPERM"].includes(error.code) || !(await getCommand()))
          throw error;
      }
    };
  } else {
    if (!hex.test(release.executable) || !hex.test(release.launcher))
      throw new Error("Invalid Unix installation digests");
    root = await directory(join(home, ".codant-npm"), true);
    const parents = [".local", "share", "codant", "versions", release.sha256.slice(0, 32)];
    getCommand = async () => {
      let installed = home;
      for (const part of parents) {
        installed = join(installed, part);
        if (!(await inspect(installed))) return undefined;
        await directory(installed);
      }
      if ((await safeText(join(installed, ".npm-release-sha256"), 128)) !== release.sha256 + "\n")
        throw new Error("Invalid Unix npm installation receipt at " + installed);
      const launcher = join(installed, "launcher.sh");
      await checkedFile(launcher, release.launcher);
      await checkedFile(join(installed, "codant"), release.executable);
      return ["/bin/sh", launcher];
    };
    prepare = async (bundle) => {
      const runtime = join(bundle, "checker-runtime", "runtime", "node");
      const result = await run(
        runtime,
        [join(packageRoot, "bin", "install-unix.mjs"), bundle, release.sha256],
        { stdio: ["ignore", process.stderr, "inherit"], env },
      );
      if (result.code !== 0) throw new Error("Codant Unix installation failed");
    };
  }

  let command = await getCommand();
  checkInterrupted();
  if (!command) {
    const lock = join(root, lockKey + (windows ? ".lock" : ".lock-v2"));
    const pipe = windows ? await windowsInstallationPipe(root, release.manifest) : undefined;
    const tryUnixLock = windows
      ? undefined
      : (await import("./install-lock.mjs")).tryUnixInstallationLock;
    const deadline = Date.now() + 300000;
    let releaseLock;
    let waiting = false;
    while (!releaseLock && !command) {
      checkInterrupted();
      releaseLock = tryUnixLock
        ? (await tryUnixLock(lock))?.close
        : await tryInstallationLock(lock, pipe, root);
      if (releaseLock) break;
      if (Date.now() >= deadline) {
        if (pipe || tryUnixLock)
          throw new Error(
            "Codant installation is still busy at " +
              JSON.stringify(root) +
              ". Retry after the other installation finishes.",
          );
        throw new Error("Codant installation did not finish. Installation lock " + lock);
      }
      if ((pipe || tryUnixLock) && !waiting) {
        waiting = true;
        process.stderr.write(
          "Another Codant installation is running. Waiting for it to finish...\n",
        );
      }
      await delay(500);
      command = await getCommand();
    }
    if (releaseLock) {
      let stage;
      let stageInfo;
      try {
        command = await getCommand();
        if (!command) {
          process.stderr.write("Preparing Codant for this user...\n");
          stage = await mkdtemp(join(root, "extract-"));
          stageInfo = await lstat(stage);
          const copy = join(stage, "payload.tar.gz");
          await snapshot(archive, copy, release);
          checkInterrupted();
          const bundle = await directory(join(stage, "bundle"), true);
          const systemRoot = process.env.SystemRoot;
          if (windows && (!systemRoot || !isAbsolute(systemRoot)))
            throw new Error("Cannot locate Windows tar.");
          const tar = windows ? join(systemRoot, "System32", "tar.exe") : "/usr/bin/tar";
          if (comparable(await realpath(tar)) !== comparable(tar))
            throw new Error("The system archive tool is redirected.");
          await unpackArchive(tar, copy, bundle, root, env);
          checkInterrupted();
          await prepare(bundle);
          command = await getCommand();
          if (!command) throw new Error("Codant installation did not publish a usable version");
        }
      } catch (error) {
        if (error.code === "ENOSPC" || error.code === "EDQUOT")
          throw installationSpaceError(root, error);
        throw error;
      } finally {
        try {
          if (stage) {
            await directory(stage);
            const current = await lstat(stage);
            if (!stageInfo || current.dev !== stageInfo.dev || current.ino !== stageInfo.ino)
              throw new Error("Codant extraction directory changed.");
            await rm(stage, { recursive: true });
          }
        } finally {
          await releaseLock();
        }
      }
    }
  }
  checkInterrupted();
  finishPreparation();
  const [program, ...args] = command;
  const result = await run(program, [...args, ...process.argv.slice(2)], {
    stdio: "inherit",
    env,
    forward: true,
  });
  if (result.signal && !windows) process.kill(process.pid, result.signal);
  process.exitCode = result.code ?? 1;
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    interrupted
      ? "Codant installation interrupted.\n"
      : "Codant could not start. " + error.message + "\n",
  );
  process.exitCode = signalCodes[interrupted] ?? 1;
} finally {
  finishPreparation();
}
