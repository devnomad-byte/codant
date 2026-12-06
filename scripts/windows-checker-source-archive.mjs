import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath, rename } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { readPackagingFile } from "./package-native-dependencies.mjs";

const sourceLimit = 256 * 1024 * 1024;
const fingerprint = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sameObject = (left, right) => left.dev === right.dev && left.ino === right.ino;

/** Keep deployed compiler sources and notices together as one Windows Installer file. */
export async function archiveWindowsCheckerSources(deployment, temporary, env) {
  const systemRoot = Object.entries(env).find(([name]) => name.toUpperCase() === "SYSTEMROOT")?.[1];
  assert.ok(isAbsolute(systemRoot ?? ""), "Windows system directory is unavailable");
  const tar = join(systemRoot, "System32", "tar.exe");
  const tarIdentity = await lstat(tar, { bigint: true });
  assert.ok(
    tarIdentity.isFile() && (await realpath(tar)).toLowerCase() === tar.toLowerCase(),
    "Windows tar is not a direct system executable",
  );
  const sources = join(deployment, "native");
  const sourceIdentity = await lstat(sources, { bigint: true });
  assert.ok(sourceIdentity.isDirectory(), "Checker native sources must be a directory");
  const archive = join(deployment, "native-sources.tar.gz");
  const entries = new Map();
  let total = 0;

  async function collect(path, name) {
    const facts = await lstat(path);
    if (facts.isDirectory()) {
      assert.equal(await realpath(path), path, "Native source directory is not canonical");
      entries.set(name, null);
      for (const child of (await readdir(path)).sort()) {
        await collect(join(path, child), `${name}/${child}`);
      }
    } else {
      assert.ok(facts.isFile() && facts.nlink === 1, `Native source is not a private file: ${name}`);
      const bytes = await readPackagingFile(path, sourceLimit - total, 0);
      total += bytes.length;
      entries.set(name, { length: bytes.length, digest: fingerprint(bytes) });
    }
  }
  await collect(sources, "native");
  assert.ok(total > 0, "Checker deployment is missing its bundled native sources");

  const ignoredOptions = new Set([
    "TAR_OPTIONS",
    "GZIP",
    "GZIP_OPT",
    "BZIP",
    "BZIP2",
    "XZ_OPT",
    "XZ_DEFAULTS",
    "POSIXLY_CORRECT",
  ]);
  const tarEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => !ignoredOptions.has(name.toUpperCase())),
  );
  const options = { cwd: deployment, env: tarEnv, shell: false, timeout: 300_000 };
  const output = await open(archive, "wx", 0o600);
  let archiveIdentity;
  try {
    archiveIdentity = await output.stat({ bigint: true });
    execFileSync(tar, ["-czf", "-", "--no-xattrs", "--no-acls", "native"], {
      ...options,
      stdio: ["ignore", output.fd, "pipe"],
    });
  } finally {
    await output.close();
  }

  assert.ok(sameObject(archiveIdentity, await lstat(archive, { bigint: true })), "Archive was replaced");
  const archiveBytes = await readPackagingFile(archive, sourceLimit);
  const readOptions = { ...options, input: archiveBytes };
  const members = execFileSync(tar, ["-tzf", "-"], { ...readOptions, encoding: "utf8" })
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((entry) => entry.replace(/\/$/u, ""));
  assert.deepEqual(
    [...members].sort(),
    [...entries.keys()].sort(),
    "Native source archive paths differ",
  );
  const types = execFileSync(tar, ["-tvzf", "-"], { ...readOptions, encoding: "utf8" })
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => line[0]);
  assert.deepEqual(
    types,
    members.map((member) => (entries.get(member) === null ? "d" : "-")),
    "Native source archive contains an unexpected member type",
  );
  const content = execFileSync(tar, ["-xOzf", "-"], { ...readOptions, maxBuffer: total + 1 });
  assert.equal(content.length, total, "Native source archive size differs");
  let offset = 0;
  for (const member of members) {
    const entry = entries.get(member);
    if (entry === null) continue;
    const end = offset + entry.length;
    assert.equal(
      fingerprint(content.subarray(offset, end)),
      entry.digest,
      `Source differs: ${member}`,
    );
    offset = end;
  }

  const tarAfter = await lstat(tar, { bigint: true });
  assert.ok(
    sameObject(tarIdentity, tarAfter) && tarIdentity.size === tarAfter.size &&
      tarIdentity.mtimeNs === tarAfter.mtimeNs && tarIdentity.ctimeNs === tarAfter.ctimeNs,
    "Windows tar changed during packaging",
  );
  assert.ok(sameObject(sourceIdentity, await lstat(sources, { bigint: true })), "Native sources were replaced");
  // The verified archive enters the fixed checker inventory. Keep the source tree in this build's scratch area.
  const retained = join(temporary, "deployed-native-sources");
  await rename(sources, retained);
  assert.ok(sameObject(sourceIdentity, await lstat(retained, { bigint: true })), "Retained sources differ");
  return fingerprint(archiveBytes);
}
