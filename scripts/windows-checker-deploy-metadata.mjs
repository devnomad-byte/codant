import { lstat, mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { readPackagingFile } from "./package-native-dependencies.mjs";

const lockLimit = 16 * 1024 * 1024;
const localReference = /\b(?:file|link|workspace):|\b[a-z]:[\\/]|"(?:\/|\\\\)/iu;

/** Finalize pnpm metadata for a shipped Windows checker with an already installed tree. */
export async function retainWindowsCheckerBuildMetadata({
  root,
  deployment,
  temporary,
  originalLock,
  yaml,
}) {
  if (
    dirname(deployment) !== dirname(temporary) ||
    !deployment.endsWith(`${sep}checker-runtime`) ||
    !temporary.endsWith(`${sep}checker-build-tmp`)
  )
    throw new Error("Invalid Windows checker metadata staging roots");
  const nodeModules = join(deployment, "node_modules");
  const virtualStore = join(nodeModules, ".pnpm");
  for (const directory of [root, deployment, temporary, nodeModules, virtualStore]) {
    const facts = await lstat(directory);
    if (!facts.isDirectory() || facts.isSymbolicLink() || (await realpath(directory)) !== directory)
      throw new Error("Checker metadata root is not an original canonical directory");
  }

  const modulesPath = join(nodeModules, ".modules.yaml");
  const deployedPath = join(deployment, "pnpm-lock.yaml");
  const installedPath = join(virtualStore, "lock.yaml");
  for (const path of [modulesPath, deployedPath, installedPath]) {
    const facts = await lstat(path);
    if (!facts.isFile() || facts.nlink !== 1 || facts.isSymbolicLink())
      throw new Error("Checker metadata is not a private regular build file");
  }
  const moduleBytes = await readPackagingFile(modulesPath, lockLimit);
  const modules = yaml.parse(moduleBytes.toString("utf8"));
  if (modules?.nodeLinker !== "hoisted" || modules.virtualStoreDir !== virtualStore)
    throw new Error("Unexpected Windows checker virtual store");

  const installedBytes = await readPackagingFile(installedPath, lockLimit);
  const installed = yaml.parse(installedBytes.toString("utf8"));
  if (installed?.lockfileVersion !== "9.0" || localReference.test(JSON.stringify(installed)))
    throw new Error("Windows checker installed lock is not portable");
  const deployedBytes = await readPackagingFile(deployedPath, lockLimit);
  const deployed = yaml.parse(deployedBytes.toString("utf8"));
  if (
    deployed?.lockfileVersion !== "9.0" ||
    Object.keys(deployed.importers ?? {}).length !== 1 ||
    !deployed.importers["."]
  )
    throw new Error("Checker deployment lacks its derived frozen lockfile");

  const workspaceDirs = new Set(
    Object.keys(originalLock.importers)
      .filter((importer) => importer !== "packages/core")
      .map((importer) => resolve(root, importer)),
  );
  const workspaceEntries = new Set();
  for (const [id, pkg] of Object.entries(deployed.packages)) {
    const directory = pkg?.resolution?.directory;
    if (pkg?.resolution?.type !== "directory") continue;
    if (typeof directory !== "string")
      throw new Error("Unexpected directory dependency in the Windows checker lock");
    const source = resolve(deployment, directory);
    const fromRoot = relative(root, source);
    if (
      !workspaceDirs.has(source) ||
      isAbsolute(fromRoot) ||
      fromRoot === ".." ||
      fromRoot.startsWith(`..${sep}`) ||
      !id.endsWith(`@${pathToFileURL(source).href}`) ||
      !Object.hasOwn(deployed.snapshots, id)
    )
      throw new Error("Unexpected directory dependency in the Windows checker lock");
    workspaceEntries.add(id);
  }
  const portableLock = {
    ...deployed,
    packages: Object.fromEntries(
      Object.entries(deployed.packages).filter(([id]) => !workspaceEntries.has(id)),
    ),
    snapshots: Object.fromEntries(
      Object.entries(deployed.snapshots).filter(([id]) => !workspaceEntries.has(id)),
    ),
  };
  // Neither the importer nor any retained package (including peer keys) can point at a removed entry.
  if (localReference.test(JSON.stringify(portableLock)))
    throw new Error("Windows checker lock still has a local dependency reference");
  const portable = yaml.stringify(portableLock);
  if (!isDeepStrictEqual(yaml.parse(portable), portableLock))
    throw new Error("Windows checker lock changed meaning during serialization");

  const retained = join(temporary, "pnpm-deploy-metadata");
  await mkdir(retained, { mode: 0o700 });
  const retainedModules = join(retained, ".modules.yaml");
  const retainedLock = join(retained, "pnpm-lock.yaml");
  await rename(modulesPath, retainedModules);
  await rename(deployedPath, retainedLock);
  if (
    !moduleBytes.equals(await readPackagingFile(retainedModules, lockLimit)) ||
    !deployedBytes.equals(await readPackagingFile(retainedLock, lockLimit))
  )
    throw new Error("Retained checker deployment metadata changed");
  await writeFile(deployedPath, portable, { flag: "wx", mode: 0o600 });
}
