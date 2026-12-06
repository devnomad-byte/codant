import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { retainWindowsCheckerZodTests } from "../package-checker-runtime.mjs";

const portable = (path) => path.split(sep).join("/");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const testRoots = [
  "src/v3/tests/",
  "src/v4/classic/tests/",
  "src/v4/core/tests/",
  "src/v4/mini/tests/",
];
const isReviewedTest = (name) =>
  testRoots.some((root) => name.startsWith(root)) && name !== "src/v3/tests/Mocker.ts";

async function snapshot(root) {
  const files = new Map();
  const visit = async (path) => {
    const facts = await lstat(path);
    if (facts.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await visit(join(path, name));
    } else {
      assert.ok(facts.isFile() && facts.nlink === 1);
      const bytes = await readFile(path);
      files.set(portable(relative(root, path)), { bytes: bytes.length, sha256: hash(bytes) });
    }
  };
  await visit(root);
  return files;
}

test("only the reviewed Zod tests leave a fresh Windows checker payload", async () => {
  const requireCore = createRequire(new URL("../../packages/core/package.json", import.meta.url));
  const original = dirname(requireCore.resolve("zod/package.json"));
  const fixture = await mkdtemp(join(tmpdir(), "codant-checker-zod-"));
  const deployment = join(fixture, "checker-runtime");
  const temporary = join(fixture, "checker-build-tmp");
  const zod = join(deployment, "node_modules", "zod");
  await mkdir(dirname(zod), { recursive: true });
  await mkdir(temporary);
  await cp(original, zod, { recursive: true, errorOnExist: true, force: false });
  const before = await snapshot(zod);
  assert.equal(before.size, 840);

  const metadataPath = join(zod, "package.json");
  const originalMetadata = await readFile(metadataPath);
  const metadata = JSON.parse(originalMetadata.toString("utf8"));
  assert.equal(metadata.version, "4.6.5");
  await writeFile(metadataPath, JSON.stringify({ ...metadata, version: "4.6.6" }));
  await retainWindowsCheckerZodTests(deployment, temporary);
  assert.equal((await snapshot(zod)).size, before.size);
  await assert.rejects(lstat(join(temporary, "zod-test-sources")), { code: "ENOENT" });
  await writeFile(metadataPath, originalMetadata);

  const futureTest = join(zod, "src", "v3", "tests", "future.test.ts");
  await writeFile(futureTest, "unreviewed fixture\n", { flag: "wx" });
  await retainWindowsCheckerZodTests(deployment, temporary);
  assert.equal((await snapshot(zod)).size, before.size + 1);
  await assert.rejects(lstat(join(temporary, "zod-test-sources")), { code: "ENOENT" });
  await rename(futureTest, join(temporary, "future.test.ts"));

  await retainWindowsCheckerZodTests(deployment, temporary);
  const actual = await snapshot(zod);
  const retained = await snapshot(join(temporary, "zod-test-sources"));
  const expectedTests = [...before].filter(([name]) => isReviewedTest(name));
  const expectedPayload = [...before].filter(([name]) => !isReviewedTest(name));
  assert.equal(expectedTests.length, 197);
  assert.equal(
    expectedTests.reduce((sum, [, facts]) => sum + facts.bytes, 0),
    1_714_918,
  );
  assert.deepEqual([...retained], expectedTests);
  assert.deepEqual([...actual], expectedPayload);
  assert.ok(actual.has("src/v3/tests/Mocker.ts"));
  assert.ok(actual.has("LICENSE"));

  const requirePayload = createRequire(join(deployment, "package.json"));
  assert.equal(requirePayload("zod").string().parse("ok"), "ok");
  assert.equal(requirePayload("zod/v3").number().parse(7), 7);
  assert.equal(requirePayload("zod/v4").string().parse("ok"), "ok");
});
