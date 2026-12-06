import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { retainWindowsCheckerBuildMetadata } from "../windows-checker-deploy-metadata.mjs";

const requireCore = createRequire(new URL("../../packages/core/package.json", import.meta.url));
const yaml = requireCore("yaml");

async function fixture(change = () => {}) {
  const base = await mkdtemp(join(await realpath(tmpdir()), "checker-metadata-"));
  const root = join(base, "source");
  const deployment = join(base, "checker-runtime");
  const temporary = join(base, "checker-build-tmp");
  const nodeModules = join(deployment, "node_modules");
  const virtualStore = join(nodeModules, ".pnpm");
  const modulesPath = join(nodeModules, ".modules.yaml");
  const deployedPath = join(deployment, "pnpm-lock.yaml");
  const installedPath = join(virtualStore, "lock.yaml");
  const originalLock = { importers: { ".": {}, "packages/core": {}, "packages/api": {} } };
  const source = join(root, "packages", "api");
  const local = `@codant/api@${pathToFileURL(source).href}`;
  const portable = {
    lockfileVersion: "9.0",
    importers: { ".": { dependencies: { example: { specifier: "1.0.0", version: "1.0.0" } } } },
    packages: {
      "example@1.0.0": { resolution: { tarball: "https://registry.example/example.tgz" } },
    },
    snapshots: { "example@1.0.0": {} },
  };
  const lock = structuredClone(portable);
  lock.packages[local] = {
    resolution: { type: "directory", directory: relative(deployment, source) },
  };
  lock.snapshots[local] = { dependencies: { "@codant/core": "link:." } };
  const modules = {
    nodeLinker: "hoisted",
    storeDir: join(base, "build-store"),
    virtualStoreDir: virtualStore,
  };
  change({ lock, local, modules });
  const originalModules = JSON.stringify(modules);
  const originalDeployed = yaml.stringify(lock);
  const originalInstalled = yaml.stringify(portable);
  await mkdir(root);
  await mkdir(temporary);
  await mkdir(virtualStore, { recursive: true });
  await writeFile(modulesPath, originalModules, { flag: "wx" });
  await writeFile(deployedPath, originalDeployed, { flag: "wx" });
  await writeFile(installedPath, originalInstalled, { flag: "wx" });
  return {
    apply: () =>
      retainWindowsCheckerBuildMetadata({ root, deployment, temporary, originalLock, yaml }),
    modulesPath,
    deployedPath,
    installedPath,
    portable,
    originalModules,
    originalDeployed,
    originalInstalled,
    retained: join(temporary, "pnpm-deploy-metadata"),
  };
}

test("keeps the installed checker lock and drops only the orphan workspace records", async () => {
  const run = await fixture();
  await run.apply();
  assert.deepEqual(yaml.parse(await readFile(run.deployedPath, "utf8")), run.portable);
  assert.equal(await readFile(run.installedPath, "utf8"), run.originalInstalled);
  assert.equal(await readFile(join(run.retained, ".modules.yaml"), "utf8"), run.originalModules);
  assert.equal(await readFile(join(run.retained, "pnpm-lock.yaml"), "utf8"), run.originalDeployed);
  await assert.rejects(readFile(run.modulesPath), { code: "ENOENT" });
});

test("rejects an incoming workspace reference before moving original metadata", async () => {
  const run = await fixture(({ lock, local }) => {
    lock.snapshots["example@1.0.0"].optionalDependencies = { "@codant/api": local };
  });
  await assert.rejects(run.apply(), /still has a local dependency reference/u);
  assert.equal(await readFile(run.deployedPath, "utf8"), run.originalDeployed);
  assert.equal(await readFile(run.modulesPath, "utf8"), run.originalModules);
  await assert.rejects(readFile(join(run.retained, "pnpm-lock.yaml")), { code: "ENOENT" });
});

test("rejects a checker store outside its installed tree", async () => {
  const run = await fixture(({ modules }) => {
    modules.virtualStoreDir = modules.storeDir;
  });
  await assert.rejects(run.apply(), /Unexpected Windows checker virtual store/u);
  assert.equal(await readFile(run.modulesPath, "utf8"), run.originalModules);
  assert.equal(await readFile(run.deployedPath, "utf8"), run.originalDeployed);
});
