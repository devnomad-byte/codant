import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const workspace = createRequire(new URL("../../../package.json", import.meta.url));
const core = createRequire(new URL("../../../packages/core/package.json", import.meta.url));
const dependencyRoots = new Map();

export const compilerEntry = workspace.resolve("typescript");

export function fixtureDependencyRoot(name) {
  const cached = dependencyRoots.get(name);
  if (cached !== undefined) return new URL(cached);
  const entry = name === "typescript" ? compilerEntry : core.resolve(name);
  let directory = dirname(entry);
  while (directory !== dirname(directory)) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
      if (manifest.name === name) {
        const root = pathToFileURL(directory + sep).href;
        dependencyRoots.set(name, root);
        return new URL(root);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    directory = dirname(directory);
  }
  throw new Error("Could not find the installed package root for " + name);
}

export function fixtureDependencyPath(name, relative) {
  return fileURLToPath(new URL(relative, fixtureDependencyRoot(name)));
}

export function fixtureEvidencePath(variable, relative) {
  const value = process.env[variable];
  if (value === undefined || !isAbsolute(value)) {
    throw new Error("Set " + variable + " to the absolute fixture path.");
  }
  return relative === undefined ? value : join(value, relative);
}

export function fixtureEvidenceDirectory(variable) {
  return pathToFileURL(join(fixtureEvidencePath(variable), ".") + sep);
}

export function fixtureEvidenceUrl(variable) {
  return pathToFileURL(fixtureEvidencePath(variable)).href;
}
