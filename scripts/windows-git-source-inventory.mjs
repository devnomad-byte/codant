import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readPackagingFile } from "./package-native-dependencies.mjs";

const sharedSources = ["src/job.rs", "src/proc_thread_attr.rs"];
const provenanceName = "windows-git-wasi/source-provenance.json";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function windowsGitSourcePath(crate, name) {
  if (name.startsWith("windows-git-wasi/"))
    return join(crate, name.slice("windows-git-wasi/".length));
  if (
    name.startsWith("windows-sandbox/") &&
    sharedSources.includes(name.slice("windows-sandbox/".length))
  )
    return join(dirname(crate), name);
  throw new Error("Windows Git source alias is not approved: " + name);
}

/** Capture the exact source bytes used by both the native and standalone builders. */
export async function captureWindowsGitSources(crate) {
  const names = [
    "Cargo.toml",
    "Cargo.lock",
    "build.rs",
    "engine-config.rs",
    "LICENSE",
    "NOTICE",
    "source-provenance.json",
  ];
  async function collect(directory) {
    const info = await lstat(join(crate, directory));
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("Windows Git source link rejected");
    for (const entry of await readdir(join(crate, directory), { withFileTypes: true })) {
      const name = directory + "/" + entry.name;
      if (entry.isSymbolicLink()) throw new Error("Windows Git source link rejected: " + name);
      if (entry.isDirectory()) await collect(name);
      else if (entry.isFile()) names.push(name);
      else throw new Error("Windows Git source is not regular: " + name);
      if (names.length > 1024) throw new Error("Windows Git source inventory exceeds budget");
    }
  }
  for (const name of ["src", "vendor", "guest", "licenses"]) await collect(name);
  const aliases = [
    ...names.map((name) => "windows-git-wasi/" + name),
    ...sharedSources.map((name) => "windows-sandbox/" + name),
  ].sort();
  const sources = [];
  let provenance;
  for (const name of aliases) {
    const bytes = await readPackagingFile(windowsGitSourcePath(crate, name), 16 * 1024 * 1024);
    if (name === provenanceName) provenance = bytes;
    sources.push([name, digest(bytes)]);
  }
  if (provenance === undefined) throw new Error("Windows Git source provenance is missing");
  return { sources, provenance };
}

/** Reject stale pins and incorrect shared-source attribution from the same snapshot. */
export function assertWindowsGitSourceSnapshot(snapshot, sourcePin) {
  const hashes = new Map(snapshot.sources);
  if (
    hashes.size !== snapshot.sources.length ||
    hashes.get(provenanceName) !== digest(snapshot.provenance)
  )
    throw new Error("Windows Git source provenance changed during capture");
  const metadata = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(snapshot.provenance),
  );
  if (
    !Array.isArray(metadata.sharedSource) ||
    metadata.sharedSource.length !== sharedSources.length
  )
    throw new Error("Windows Git shared-source provenance is incomplete");
  for (const source of sharedSources) {
    const name = "windows-sandbox/" + source;
    const entries = metadata.sharedSource.filter((entry) => entry?.product === name);
    if (
      entries.length !== 1 ||
      typeof entries[0].productSha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(entries[0].productSha256) ||
      entries[0].productSha256 !== hashes.get(name)
    )
      throw new Error("Windows Git shared-source provenance does not match: " + name);
  }
  if (!/^[a-f0-9]{64}$/u.test(sourcePin) || digest(JSON.stringify(snapshot.sources)) !== sourcePin)
    throw new Error("Windows Git sources changed; review and freeze source pin before building");
}
