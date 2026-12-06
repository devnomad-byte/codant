/** Check a local build record and matching upstream reference materials, not their legal sufficiency. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

export const BUN_REFERENCE_DIRECTORY = "third-party-licenses/bun-1.4.3";
export const BUN_REFERENCE_FILES = Object.freeze([
  Object.freeze({
    name: "SOURCE.json",
    sha256: "81fa335e47dc014c1262949f9f70e4750adbee3c0de78a6eb3fdea8909667c14",
  }),
  Object.freeze({
    name: "LICENSE.md",
    sha256: "056696884250b0d682365260cf1487a6501b1665a343ec60e23a1e647043c572",
  }),
  Object.freeze({
    name: "JavaScriptCore-COPYING.LIB",
    sha256: "5094ecb9c9dcd0eadc34f3c11511d9b5535063032bc150164ecd1a5d5a445547",
  }),
  Object.freeze({
    name: "TinyCC-COPYING",
    sha256: "512d2d21b6b3384ba64781abb0208a1b87740bc31e2df48e2b206ddb7e4d5779",
  }),
  Object.freeze({
    name: "TinyCC-tcc.h.patch",
    sha256: "5233fc1dd66f8738a8656b220d4bc3713a83594124dac6a12837ed5a9c277254",
  }),
]);
export const BUN_REFERENCE_NOTICE =
  "Bun identity is self-reported by the local build. Included Bun documents are upstream reference materials only; they do not establish an official binary, complete third-party notices, or LGPL relinking compliance.";

const same = (a, b) =>
  ["dev", "ino", "mode", "nlink", "size", "mtimeMs", "ctimeMs"].every((key) => a[key] === b[key]);
const samePath = (a, b) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Hash one direct file through its original handle; capture only bounded metadata. */
async function observe(path, maximum, capture = false) {
  assert.ok(isAbsolute(path) && samePath(resolve(path), path), "Reference path must be absolute");
  const before = await lstat(path);
  assert.ok(
    before.isFile() &&
      !before.isSymbolicLink() &&
      before.nlink === 1 &&
      Number.isSafeInteger(before.size) &&
      before.size > 0 &&
      before.size <= maximum,
    "Reference input must be a bounded, unshared direct file: " + path,
  );
  assert.ok(samePath(await realpath(path), path), "Reference input path is redirected: " + path);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let result, failure;
  try {
    assert.ok(same(before, await file.stat()), "Reference input changed before reading");
    const hash = createHash("sha256");
    const parts = [];
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let offset = 0;
    while (offset < before.size) {
      const { bytesRead } = await file.read(
        buffer,
        0,
        Math.min(buffer.length, before.size - offset),
        offset,
      );
      assert.ok(bytesRead > 0, "Reference input was truncated");
      hash.update(buffer.subarray(0, bytesRead));
      if (capture) parts.push(Buffer.from(buffer.subarray(0, bytesRead)));
      offset += bytesRead;
    }
    assert.ok(
      same(before, await file.stat()) &&
        same(before, await lstat(path)) &&
        samePath(await realpath(path), path),
      "Reference input changed while reading",
    );
    result = {
      bytes: before.size,
      sha256: hash.digest("hex"),
      ...(capture ? { content: Buffer.concat(parts) } : {}),
    };
  } catch (cause) {
    failure = cause;
  }
  try {
    await file.close();
  } catch (cause) {
    throw new AggregateError(
      failure === undefined ? [cause] : [failure, cause],
      "Reference input close failed",
    );
  }
  if (failure !== undefined) throw failure;
  return result;
}

/** The returned record is evidence of observed bytes, not a Bun origin attestation. */
export async function inspectBunReleaseReference({
  bundle,
  repository,
  executable,
  platform,
  arch,
}) {
  assert.ok(["codant", "codant.exe"].includes(executable), "Unexpected product executable");
  assert.ok(
    ["win32", "linux", "darwin"].includes(platform) && ["x64", "arm64"].includes(arch),
    "Unsupported package target",
  );
  const record = await observe(join(bundle, "build-provenance.json"), 16 * 1024, true);
  const provenance = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(record.content));
  assert.ok(
    provenance && typeof provenance === "object" && !Array.isArray(provenance),
    "Invalid build provenance",
  );
  assert.deepEqual(
    Object.keys(provenance).sort(),
    [
      "schemaVersion",
      "source",
      "bunVersion",
      "bunRevision",
      "bunExecutableSHA256",
      "platform",
      "arch",
      "codantSHA256",
      "checkerManifestSHA256",
    ].sort(),
    "Unexpected build provenance fields",
  );
  assert.equal(provenance.schemaVersion, 1);
  assert.equal(provenance.source, "local-bun-build");
  assert.equal(
    provenance.bunVersion,
    "1.4.3",
    "No matching Bun reference materials; obtain matching materials before packaging",
  );
  assert.match(provenance.bunRevision, /^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/u);
  assert.equal(provenance.platform, platform);
  assert.equal(provenance.arch, arch);
  for (const key of ["bunExecutableSHA256", "codantSHA256", "checkerManifestSHA256"])
    assert.match(provenance[key], /^[a-f0-9]{64}$/u);
  const product = await observe(join(bundle, executable), Number.MAX_SAFE_INTEGER);
  assert.equal(product.sha256, provenance.codantSHA256, "Product differs from build provenance");
  const checker = await observe(
    join(bundle, "checker-runtime", "manifest.json"),
    32 * 1024 * 1024,
    true,
  );
  assert.equal(
    checker.sha256,
    provenance.checkerManifestSHA256,
    "Checker differs from build provenance",
  );
  const checkerData = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(checker.content));
  assert.equal(checkerData.platform, platform, "Checker platform differs");
  assert.equal(checkerData.arch, arch, "Checker architecture differs");

  const reference = [];
  for (const item of BUN_REFERENCE_FILES) {
    const path = join(repository, BUN_REFERENCE_DIRECTORY, item.name);
    const observed = await observe(path, 1024 * 1024, item.name === "SOURCE.json");
    assert.equal(observed.sha256, item.sha256, "Bun reference bytes differ: " + item.name);
    if (item.name === "SOURCE.json") {
      const source = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(observed.content));
      assert.equal(source.component, "Bun");
      assert.equal(source.version, provenance.bunVersion);
      assert.equal(
        source.upstreamSource?.bun,
        "https://github.com/oven-sh/bun/tree/" + provenance.bunRevision,
        "Bun build revision does not match the fixed source materials",
      );
      assert.deepEqual(
        source.materials.map((entry) => ({ file: entry.file, sha256: entry.sha256 })),
        BUN_REFERENCE_FILES.filter(({ name }) => name !== "SOURCE.json").map(
          ({ name, sha256 }) => ({
            file: name,
            sha256,
          }),
        ),
      );
    }
    reference.push({
      path: BUN_REFERENCE_DIRECTORY + "/" + item.name,
      bytes: observed.bytes,
      sha256: observed.sha256,
    });
  }
  return {
    provenanceSHA256: record.sha256,
    bunVersion: provenance.bunVersion,
    bunRevision: provenance.bunRevision,
    bunExecutableSHA256: provenance.bunExecutableSHA256,
    codantSHA256: product.sha256,
    checkerManifestSHA256: checker.sha256,
    platform,
    arch,
    reference,
    notice: BUN_REFERENCE_NOTICE,
  };
}

/** Read the recorded files from the archive without extracting to disk. */
export async function verifyBunReleaseArchive({
  archive,
  archivedEntries,
  bundle,
  repository,
  reference,
  tarEnvironment,
}) {
  const expectedHashes = new Map([
    ["build-provenance.json", reference.provenanceSHA256],
    ...reference.reference.map((entry) => [entry.path, entry.sha256]),
  ]);
  const selected = archivedEntries.filter((entry) => expectedHashes.has(entry));
  assert.equal(selected.length, expectedHashes.size, "Archive lacks Bun reference files");
  const contents = [];
  for (const entry of selected) {
    const source =
      entry === "build-provenance.json" ? join(bundle, entry) : join(repository, entry);
    const observed = await observe(source, 1024 * 1024, true);
    assert.equal(
      observed.sha256,
      expectedHashes.get(entry),
      "Bun reference changed before archive verification",
    );
    contents.push(observed.content);
  }
  const archived = execFileSync("tar", ["-xOzf", archive, ...selected], {
    cwd: repository,
    env: tarEnvironment,
    shell: false,
    timeout: 300000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.ok(archived.equals(Buffer.concat(contents)), "Archived Bun reference bytes differ");
}
