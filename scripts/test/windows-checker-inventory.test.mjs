import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertWindowsCheckerInventory,
  assertWindowsCheckerPackages,
} from "../windows-checker-inventory.mjs";

const sha = "a".repeat(64);
const libraries = {
  typescript: {
    entry: "node_modules/typescript/lib.js",
    package: "node_modules/typescript/package.json",
  },
  eslint: { entry: "node_modules/eslint/lib.js", package: "node_modules/eslint/package.json" },
  vitest: { entry: "node_modules/vitest/lib.js", package: "node_modules/vitest/package.json" },
};
const paths = [
  "package.json",
  "runtime/node.exe",
  "runtime/node_modules/npm/bin/npm-cli.js",
  "runtime/node_modules/npm/package.json",
  "dist/platform.js",
  ...[
    "hunt-check-bootstrap.js",
    "hunt-check-typescript.js",
    "hunt-check-eslint.js",
    "hunt-check-vitest.js",
    "hunt-check-artifact.js",
    "hunt-check-dependency-hook.js",
    "hunt-check-vitest-setup.js",
    "hunt-check-adapter-files.js",
  ].map((name) => "dist/ant/" + name),
  ...Object.values(libraries).flatMap((library) => [library.entry, library.package]),
  "runtime/empty.txt",
];
const createFixture = () => {
  const files = paths.map((path) => ({
    path,
    bytes: path.endsWith("empty.txt") ? 0 : 3,
    sha256: sha,
    mode: 0o100666,
  }));
  return {
    manifest: {
      files,
      links: [],
      libraries,
      packageVersion: "0.0.1",
      npmVersion: "10.9.0",
      nodeVersion: "v22.23.4",
    },
    inventory: files.map((file) => ({ ...file, type: "file" })),
  };
};

test("Windows checker inventory rejects missing, altered or unexpected packaged files", () => {
  const { manifest, inventory } = createFixture();
  assert.doesNotThrow(() => assertWindowsCheckerInventory(manifest, inventory));
  for (const path of ["runtime/node.exe", "node_modules/eslint/lib.js"]) {
    assert.throws(
      () =>
        assertWindowsCheckerInventory(
          manifest,
          inventory.filter((entry) => entry.path !== path),
        ),
      /Checker file is missing/u,
    );
  }
  const altered = inventory.map((entry) =>
    entry.path === "node_modules/vitest/lib.js" ? { ...entry, sha256: "b".repeat(64) } : entry,
  );
  assert.doesNotThrow(() => assertWindowsCheckerInventory(manifest, altered, false));
  assert.throws(() => assertWindowsCheckerInventory(manifest, altered), /digest differs/u);
  const resized = inventory.map((entry) =>
    entry.path === "runtime/node.exe" ? { ...entry, bytes: entry.bytes + 1 } : entry,
  );
  assert.throws(() => assertWindowsCheckerInventory(manifest, resized), /size differs/u);
  const linked = inventory.map((entry) =>
    entry.path === "runtime/node.exe" ? { ...entry, type: "symlink" } : entry,
  );
  assert.throws(() => assertWindowsCheckerInventory(manifest, linked), /not a regular file/u);
  const readonly = inventory.map((entry) =>
    entry.path === "runtime/node.exe" ? { ...entry, mode: 0o100444 } : entry,
  );
  assert.throws(() => assertWindowsCheckerInventory(manifest, readonly), /mode differs/u);
  const readonlyManifest = manifest.files.map((entry) =>
    entry.path === "runtime/node.exe" ? { ...entry, mode: 0o100444 } : entry,
  );
  assert.throws(
    () => assertWindowsCheckerInventory({ ...manifest, files: readonlyManifest }, readonly),
    /Unsupported Windows checker file mode/u,
  );
  assert.throws(
    () =>
      assertWindowsCheckerInventory(manifest, [
        ...inventory,
        { path: "extra.js", type: "file", bytes: 0, sha256: sha },
      ]),
    /Unexpected packaged checker file/u,
  );
});

test("Windows checker inventory rejects unsafe, ambiguous and linked paths", () => {
  const { manifest, inventory } = createFixture();
  assert.throws(
    () =>
      assertWindowsCheckerInventory(
        { ...manifest, files: [...manifest.files, { path: "../outside", bytes: 0, sha256: sha }] },
        inventory,
      ),
    /Unsafe checker path/u,
  );
  assert.throws(
    () =>
      assertWindowsCheckerInventory(
        {
          ...manifest,
          files: [...manifest.files, { ...manifest.files[0], path: "RUNTIME/NODE.EXE" }],
        },
        inventory,
      ),
    /Duplicate checker path|Conflicting Windows checker target path/u,
  );
  assert.throws(
    () =>
      assertWindowsCheckerInventory(
        { ...manifest, links: [{ path: "link", target: "runtime" }] },
        inventory,
      ),
    /links are not supported/u,
  );
  const missingEntry = manifest.files.filter((file) => file.path !== libraries.eslint.entry);
  assert.throws(
    () => assertWindowsCheckerInventory({ ...manifest, files: missingEntry }, inventory),
    /manifest lacks required file/u,
  );
  const mismatchedCase = {
    ...libraries,
    vitest: { ...libraries.vitest, entry: "node_modules/Vitest/lib.js" },
  };
  assert.throws(
    () => assertWindowsCheckerInventory({ ...manifest, libraries: mismatchedCase }, inventory),
    /manifest lacks required file/u,
  );
  const missingAdapter = manifest.files.filter(
    (file) => file.path !== "dist/ant/hunt-check-vitest.js",
  );
  assert.throws(
    () => assertWindowsCheckerInventory({ ...manifest, files: missingAdapter }, inventory),
    /manifest lacks required file/u,
  );
  assert.throws(
    () => assertWindowsCheckerInventory({ ...manifest, nodeVersion: "v22.22.0" }, inventory),
    /Unsupported checker Node version/u,
  );
  const conflictingDirectories = [
    { path: "Foo/one.js", bytes: 0, sha256: sha, mode: 0o100666 },
    { path: "foo/two.js", bytes: 0, sha256: sha, mode: 0o100666 },
  ];
  assert.throws(
    () =>
      assertWindowsCheckerInventory(
        { ...manifest, files: [...manifest.files, ...conflictingDirectories] },
        inventory,
      ),
    /Conflicting Windows checker target path/u,
  );
  const conflictingKinds = [
    { path: "same", bytes: 0, sha256: sha, mode: 0o100666 },
    { path: "same/child.js", bytes: 0, sha256: sha, mode: 0o100666 },
  ];
  assert.throws(
    () =>
      assertWindowsCheckerInventory(
        { ...manifest, files: [...manifest.files, ...conflictingKinds] },
        inventory,
      ),
    /Conflicting Windows checker target path/u,
  );
});

test("Windows checker package identities must match their manifest", () => {
  const { manifest } = createFixture();
  const core = { name: "@codant/core", version: "0.0.1" };
  const npm = { name: "npm", version: "10.9.0" };
  assert.doesNotThrow(() => assertWindowsCheckerPackages(manifest, core, npm));
  assert.throws(
    () => assertWindowsCheckerPackages(manifest, core, { ...npm, version: "9.0.0" }),
    /npm version differs/u,
  );
});
