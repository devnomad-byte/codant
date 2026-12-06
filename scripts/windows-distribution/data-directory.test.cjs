"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { containsDirectory, dataDirectory } = require("./start-codant.cjs");

test("data root resolution is read-only for existing and missing directories", async (t) => {
  const tempRoot = await realpath(tmpdir());
  const fixture = await mkdtemp(path.join(tempRoot, "codant-data-root-"));
  const original = await lstat(fixture, { bigint: true });
  const originalPath = await realpath(fixture);
  t.diagnostic("fixture: " + fixture);
  if (process.env.CODANT_KEEP_STARTUP_FIXTURE !== "1") {
    t.after(async () => {
      const current = await lstat(fixture, { bigint: true });
      const currentPath = await realpath(fixture);
      const relative = path.relative(tempRoot, currentPath);
      assert.ok(path.isAbsolute(tempRoot) && path.isAbsolute(currentPath));
      assert.ok(relative && relative !== ".." && !relative.startsWith(".." + path.sep));
      assert.equal(path.isAbsolute(relative), false);
      assert.ok(original.isDirectory() && !original.isSymbolicLink());
      assert.ok(current.isDirectory() && !current.isSymbolicLink());
      assert.equal(current.dev, original.dev);
      assert.equal(current.ino, original.ino);
      assert.equal(currentPath, originalPath);
      assert.equal(await realpath(tmpdir()), tempRoot);
      await rm(fixture, { recursive: true });
    });
  }

  const existing = path.join(fixture, "existing");
  const sentinel = path.join(existing, "history.txt");
  await mkdir(existing);
  await writeFile(sentinel, "retained history\n", { flag: "wx" });
  const canonical = await realpath(existing);

  assert.deepEqual(await dataDirectory(existing), { root: canonical, existed: true });
  const missing = path.join(existing, "missing", "nested", "root");
  assert.deepEqual(await dataDirectory(missing), {
    root: path.join(canonical, "missing", "nested", "root"),
    existed: false,
  });
  await assert.rejects(lstat(path.join(existing, "missing")), { code: "ENOENT" });
  assert.deepEqual(await readdir(existing), ["history.txt"]);
  assert.equal(await readFile(sentinel, "utf8"), "retained history\n");
  await assert.rejects(dataDirectory("relative-root"), /绝对路径/u);

  assert.equal(containsDirectory(existing, existing), true);
  assert.equal(containsDirectory(existing, missing), true);
  assert.equal(containsDirectory(missing, existing), false);
  assert.equal(containsDirectory(existing, existing + "-sibling"), false);
  assert.equal(containsDirectory(existing.toUpperCase(), missing.toLowerCase()), true);
});
