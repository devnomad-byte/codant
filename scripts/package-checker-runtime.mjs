/** Stage a locked, physical checker deployment; never load selected project code. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { huntCheckerManifestSchema } from "../packages/core/dist/ant/hunt-checker-host.js";
import { readPackagingFile, stageLinuxBwrap } from "./package-native-dependencies.mjs";
import { archiveWindowsCheckerSources } from "./windows-checker-source-archive.mjs";
import { retainWindowsCheckerBuildMetadata } from "./windows-checker-deploy-metadata.mjs";

const maximumFile = 256 * 1024 * 1024;
const maximumTree = 2 * 1024 * 1024 * 1024;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
};
const portable = (path) => path.split(sep).join("/");

async function copyFile(source, destination, remaining = maximumFile) {
  const before = await lstat(source);
  const bytes = await readPackagingFile(source, Math.min(maximumFile, remaining), 0);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, bytes, { flag: "wx", mode: before.mode & 0o777 });
  await chmod(destination, before.mode & 0o777);
  if (hash(await readPackagingFile(destination, maximumFile, 0)) !== hash(bytes))
    throw new Error("Checker packaging copy differs from its original: " + source);
  return bytes.length;
}

/** Copy complete native or npm trees, retaining relative internal links and original licenses. */
async function copyTree(source, destination) {
  const original = await realpath(source);
  let count = 0,
    total = 0;
  const visit = async (directory, target) => {
    if (++count > 100_000) throw new Error("Checker source tree has too many entries");
    const facts = await lstat(directory);
    if (facts.isSymbolicLink()) {
      const link = await readlink(directory);
      if (isAbsolute(link) || !inside(original, await realpath(directory)))
        throw new Error("Checker source tree link is not portable and internal");
      await symlink(link, target);
    } else if (facts.isDirectory()) {
      await mkdir(target, { mode: facts.mode & 0o777 });
      for (const name of (await readdir(directory)).sort())
        await visit(join(directory, name), join(target, name));
    } else if (facts.isFile()) {
      total += await copyFile(directory, target, maximumTree - total);
    } else throw new Error("Checker source tree contains a non-file entry");
  };
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await visit(original, destination);
}

/** Retain only the reviewed, unexported Zod test sources outside the Windows payload. */
export async function retainWindowsCheckerZodTests(deployment, temporary) {
  if (
    !isAbsolute(deployment) ||
    !isAbsolute(temporary) ||
    dirname(deployment) !== dirname(temporary) ||
    !deployment.endsWith(`${sep}checker-runtime`) ||
    !temporary.endsWith(`${sep}checker-build-tmp`)
  )
    throw new Error("Zod staging roots differ from the original checker build");
  for (const directory of [deployment, temporary]) {
    const facts = await lstat(directory);
    if (!facts.isDirectory() || facts.isSymbolicLink() || (await realpath(directory)) !== directory)
      throw new Error("Zod staging root is not an original canonical directory");
  }

  const moduleRoot = join(deployment, "node_modules");
  const packageRoot = join(moduleRoot, "zod");
  for (const directory of [moduleRoot, packageRoot]) {
    const facts = await lstat(directory);
    if (!facts.isDirectory() || facts.isSymbolicLink() || (await realpath(directory)) !== directory)
      throw new Error("Zod package root is not an original canonical directory");
  }
  const packageInfo = JSON.parse(
    (await readPackagingFile(join(packageRoot, "package.json"), 1024 * 1024)).toString("utf8"),
  );
  if (packageInfo.name !== "zod" || packageInfo.version !== "4.6.5") return;

  // Bind the entire reviewed package, including exports and all retained source imports.
  const entries = [];
  let total = 0;
  const collect = async (path) => {
    const facts = await lstat(path, { bigint: true });
    if (facts.isDirectory()) {
      if ((await realpath(path)) !== path) throw new Error("Zod directory is not canonical");
      for (const name of (await readdir(path)).sort()) await collect(join(path, name));
    } else if (facts.isFile() && facts.nlink === 1n) {
      if (entries.length >= 2048) throw new Error("Zod package exceeds its entry budget");
      const bytes = await readPackagingFile(path, 16 * 1024 * 1024, 0);
      total += bytes.length;
      if (total > 32 * 1024 * 1024) throw new Error("Zod package exceeds its byte budget");
      entries.push({
        path,
        name: portable(relative(packageRoot, path)),
        facts,
        bytes: bytes.length,
        sha256: hash(bytes),
      });
    } else {
      throw new Error("Zod package contains a linked or non-file entry");
    }
  };
  await collect(packageRoot);
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const digest = createHash("sha256");
  for (const entry of entries) digest.update(`${entry.name}\0${entry.bytes}\0${entry.sha256}\n`);
  if (
    entries.length !== 840 ||
    digest.digest("hex") !== "6bcfc4e4e7e7c4c48f691186e7dd5c26e80d9623983e03be9fc7949892cea84c"
  )
    return;

  const testRoots = [
    "src/v3/tests/",
    "src/v4/classic/tests/",
    "src/v4/core/tests/",
    "src/v4/mini/tests/",
  ];
  const tests = entries.filter(
    (entry) =>
      testRoots.some((root) => entry.name.startsWith(root)) &&
      entry.name !== "src/v3/tests/Mocker.ts",
  );
  if (tests.length !== 197 || tests.reduce((sum, entry) => sum + entry.bytes, 0) !== 1_714_918)
    throw new Error("Reviewed Zod test sources differ from the pinned package");
  const retained = join(temporary, "zod-test-sources");
  await mkdir(retained, { mode: 0o700 });
  for (const entry of tests) {
    const target = join(retained, ...entry.name.split("/"));
    const parent = dirname(target);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if (!inside(retained, parent) || (await realpath(parent)) !== parent)
      throw new Error("Zod retained test directory is not canonical");
    try {
      await lstat(target);
      throw new Error("Zod retained test target already exists");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const before = await lstat(entry.path, { bigint: true });
    if (
      !before.isFile() ||
      (await realpath(dirname(entry.path))) !== dirname(entry.path) ||
      before.nlink !== 1n ||
      before.dev !== entry.facts.dev ||
      before.ino !== entry.facts.ino ||
      before.size !== entry.facts.size ||
      before.mtimeNs !== entry.facts.mtimeNs ||
      before.ctimeNs !== entry.facts.ctimeNs
    )
      throw new Error("Reviewed Zod test source changed before retention");
    await rename(entry.path, target);
    const moved = await lstat(target, { bigint: true });
    if (
      !moved.isFile() ||
      moved.nlink !== 1n ||
      moved.dev !== before.dev ||
      moved.ino !== before.ino ||
      moved.size !== before.size ||
      hash(await readPackagingFile(target, entry.bytes, 0)) !== entry.sha256
    )
      throw new Error("Retained Zod test source differs from the original");
  }
}

function run(executable, args, cwd, env) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(executable, args, {
      cwd,
      env,
      stdio: ["ignore", "inherit", "inherit"],
      windowsHide: true,
      shell: false,
    });
    let failure;
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code, signal) => {
      if (failure !== undefined) reject(failure);
      else if (code !== 0 || signal !== null)
        reject(new Error(`Checker dependency deployment failed (${code}, ${signal})`));
      else resolveRun();
    });
  });
}

/** Called by the Node outer driver, before Bun can replace process.execPath/version. */
export async function stageCheckerRuntime(root, output, distribution, nativeRoot) {
  if (process.versions.bun !== undefined)
    throw new Error("Checker staging must run under the original Node build host");
  if (!/^v(?:22|24)\./u.test(process.version)) throw new Error("Unsupported checker Node host");
  const directory = join(output, "checker-runtime");
  const outputFacts = await lstat(output);
  if (
    !outputFacts.isDirectory() ||
    outputFacts.isSymbolicLink() ||
    (await realpath(output)) !== output
  )
    throw new Error("Checker output is not an original canonical build directory");
  if (typeof nativeRoot !== "string" || !isAbsolute(nativeRoot))
    throw new Error("Checker staging requires the original absolute native root");
  const nativeFacts = await lstat(nativeRoot);
  if (
    !nativeFacts.isDirectory() ||
    nativeFacts.isSymbolicLink() ||
    (await realpath(nativeRoot)) !== nativeRoot ||
    inside(nativeRoot, output) ||
    inside(output, nativeRoot)
  )
    throw new Error("Checker native source must be canonical, non-link and outside its output");
  // pnpm deploy itself removes its target. It receives only this new, absent sibling.
  try {
    await lstat(directory);
    throw new Error("Checker deployment target already exists");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const node = await realpath(process.execPath);
  const nodeBytes = await readPackagingFile(node, maximumFile);
  const nodeRoot = await realpath(distribution);
  const distributionNode = join(nodeRoot, process.platform === "win32" ? "node.exe" : "bin/node");
  if (hash(await readPackagingFile(distributionNode, maximumFile)) !== hash(nodeBytes))
    throw new Error("Node distribution executable differs from the actual build host");
  const license = await readPackagingFile(join(nodeRoot, "LICENSE"), 8 * 1024 * 1024);
  const npm = join(
    nodeRoot,
    process.platform === "win32" ? "node_modules/npm" : "lib/node_modules/npm",
  );
  const npmMetadata = JSON.parse(
    (await readPackagingFile(join(npm, "package.json"), 1024 * 1024)).toString("utf8"),
  );
  if (npmMetadata.name !== "npm" || !/^\d+\.\d+\.\d+$/u.test(npmMetadata.version))
    throw new Error("Node distribution lacks its real npm package");
  const pnpm = process.env.npm_execpath;
  if (!pnpm || !isAbsolute(pnpm)) throw new Error("Run the binary build through pinned pnpm");
  const pnpmMetadata = JSON.parse(
    (await readPackagingFile(join(dirname(dirname(pnpm)), "package.json"), 1024 * 1024)).toString(
      "utf8",
    ),
  );
  if (pnpmMetadata.name !== "pnpm" || pnpmMetadata.version !== "10.34.5")
    throw new Error("Checker deployment requires pnpm@10.34.5");
  const pnpmBytes = await readPackagingFile(pnpm, 32 * 1024 * 1024);
  const lockPath = join(root, "pnpm-lock.yaml");
  const lock = await readPackagingFile(lockPath, 16 * 1024 * 1024);
  const require = createRequire(join(root, "packages/core/package.json"));
  const yaml = require("yaml"); // Locked yaml@2.9.1 public APIs.
  const originalLock = yaml.parse(lock.toString("utf8"));
  const temporary = join(output, "checker-build-tmp");
  await mkdir(temporary, { mode: 0o700 });
  const env = Object.fromEntries(
    Object.entries({ ...process.env, TEMP: temporary, TMP: temporary }).filter(
      ([name]) =>
        !["NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "BUN_BE_BUN"].includes(name.toUpperCase()),
    ),
  );
  await run(
    node,
    [
      pnpm,
      "--filter",
      "@codant/core",
      "deploy",
      "--prod",
      "--offline",
      "--ignore-scripts",
      "--ignore-pnpmfile",
      "--config.inject-workspace-packages=true",
      "--shared-workspace-lockfile=true",
      "--force-legacy-deploy=false",
      "--node-linker=hoisted",
      "--package-import-method=copy",
      directory,
    ],
    root,
    env,
  );
  if (hash(await readPackagingFile(lockPath, 16 * 1024 * 1024)) !== hash(lock))
    throw new Error("Source lockfile changed during checker deployment");
  const deployed = JSON.parse(
    (await readPackagingFile(join(directory, "package.json"), 1024 * 1024)).toString("utf8"),
  );
  if (deployed.name !== "@codant/core") throw new Error("Wrong checker deployment package");
  for (const [name, dependency] of Object.entries(
    originalLock.importers["packages/core"].dependencies,
  )) {
    const selected = JSON.parse(
      (
        await readPackagingFile(join(directory, "node_modules", name, "package.json"), 1024 * 1024)
      ).toString("utf8"),
    );
    if (selected.name !== name || selected.version !== dependency.version.split("(")[0])
      throw new Error("Deployed checker dependency differs from its locked version: " + name);
  }
  if (process.platform === "win32") {
    await retainWindowsCheckerBuildMetadata({
      root,
      deployment: directory,
      temporary,
      originalLock,
      yaml,
    });
  } else {
    const deployedLockPath = join(directory, "pnpm-lock.yaml");
    const deployedLock = yaml.parse(
      (await readPackagingFile(deployedLockPath, 16 * 1024 * 1024)).toString("utf8"),
    );
    if (Object.keys(deployedLock.importers).length !== 1 || !deployedLock.importers["."])
      throw new Error("Checker deployment lacks its derived frozen lockfile");
  }
  const dist = join(directory, "dist"),
    deployedNative = join(dist, "native"),
    nativeStage = join(temporary, "native-stage"),
    retainedNative = join(temporary, "deployed-native");
  let deployedNativeExists = true;
  for (const path of [directory, dist, temporary, deployedNative]) {
    let facts;
    try {
      facts = await lstat(path);
    } catch (error) {
      if (path !== deployedNative || error?.code !== "ENOENT") throw error;
      deployedNativeExists = false;
      continue;
    }
    if (
      !inside(output, path) ||
      !facts.isDirectory() ||
      facts.isSymbolicLink() ||
      (await realpath(path)) !== path
    )
      throw new Error("Checker native staging boundary is not canonical: " + path);
  }
  for (const path of [nativeStage, retainedNative]) {
    if (!inside(temporary, path)) throw new Error("Checker native staging escaped its temp root");
    try {
      await lstat(path);
      throw new Error("Checker native staging target already exists: " + path);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  await copyTree(nativeRoot, nativeStage);
  // Retain this build's stale deploy tree; only the complete authoritative copy enters inventory.
  if (deployedNativeExists) await rename(deployedNative, retainedNative);
  await rename(nativeStage, deployedNative);
  if (process.platform === "linux") await stageLinuxBwrap(root, deployedNative, process.arch);
  const nativeSourceArchive =
    process.platform === "win32"
      ? await archiveWindowsCheckerSources(directory, temporary, env)
      : undefined;
  if (process.platform === "win32") await retainWindowsCheckerZodTests(directory, temporary);
  const runtime = join(directory, "runtime");
  await mkdir(runtime, { mode: 0o700 });
  const nodeDestination = join(runtime, process.platform === "win32" ? "node.exe" : "node");
  await copyFile(node, nodeDestination);
  await writeFile(join(runtime, "LICENSE"), license, { flag: "wx", mode: 0o600 });
  await copyTree(npm, join(runtime, "node_modules/npm"));
  await writeFile(
    join(runtime, "source-provenance.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        source: "original-node-build-host",
        nodeVersion: process.version,
        nodeSHA256: hash(nodeBytes),
        platform: process.platform,
        arch: process.arch,
        nodeLicenseSHA256: hash(license),
        npmVersion: npmMetadata.version,
        packageManager: "pnpm@10.34.5",
        packageManagerSHA256: hash(pnpmBytes),
        lockfileSHA256: hash(lock),
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  const files = [],
    links = [];
  const lockedPackages = new Set(
    Object.keys(originalLock.packages).map((key) => key.split("(")[0]),
  );
  let total = 0;
  const inventory = async (path) => {
    if (files.length + links.length > 100_000)
      throw new Error("Checker deployment entry budget exceeded");
    const facts = await lstat(path);
    if (facts.isSymbolicLink()) {
      const target = await readlink(path);
      if (isAbsolute(target) || !inside(directory, await realpath(path)))
        throw new Error("Checker deployment contains an external or nonportable link: " + path);
      links.push({ path: portable(relative(directory, path)), target: portable(target) });
    } else if (facts.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await inventory(join(path, name));
    } else if (facts.isFile() && facts.nlink === 1) {
      const bytes = await readPackagingFile(path, maximumFile, 0);
      const name = portable(relative(directory, path));
      if (/^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)+package\.json$/u.test(name)) {
        const pkg = JSON.parse(bytes.toString("utf8"));
        if (!lockedPackages.has(`${pkg.name}@${pkg.version}`))
          throw new Error("Deployed package is outside the original lock: " + name);
      }
      total += bytes.length;
      if (total > maximumTree) throw new Error("Checker deployment byte budget exceeded");
      files.push({
        path: name,
        bytes: bytes.length,
        sha256: hash(bytes),
        mode: facts.mode,
      });
    } else throw new Error("Checker deployment contains a shared or non-file entry: " + path);
  };
  await inventory(directory);
  if (
    nativeSourceArchive !== undefined &&
    files.find((file) => file.path === "native-sources.tar.gz")?.sha256 !== nativeSourceArchive
  )
    throw new Error("Windows checker source archive changed before inventory");
  const manifest = huntCheckerManifestSchema.parse({
    schemaVersion: 1,
    source: "codant-checker-runtime",
    packageVersion: deployed.version,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    npmVersion: npmMetadata.version,
    packageManager: "pnpm@10.34.5",
    lockfileSHA256: hash(lock),
    libraries: Object.fromEntries(
      await Promise.all(
        ["typescript", "eslint", "vitest"].map(async (name) => {
          const selected = createRequire(join(directory, "package.json"));
          const entry = await realpath(selected.resolve(name === "vitest" ? "vitest/node" : name));
          const pkg = await realpath(selected.resolve(`${name}/package.json`));
          const entryName = portable(relative(directory, entry)),
            packageName = portable(relative(directory, pkg));
          if (
            !inside(directory, entry) ||
            !inside(directory, pkg) ||
            !files.some((file) => file.path === entryName) ||
            !files.some((file) => file.path === packageName)
          )
            throw new Error("Actual Node checker resolution escaped the deployment: " + name);
          return [name, { entry: entryName, package: packageName }];
        }),
      ),
    ),
    files,
    links,
  });
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  if (bytes.length > 32 * 1024 * 1024)
    throw new Error("Checker manifest exceeds runtime read budget");
  await writeFile(join(directory, "manifest.json"), bytes, { flag: "wx", mode: 0o600 });
  return hash(bytes);
}
