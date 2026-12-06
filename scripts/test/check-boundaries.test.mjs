import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const repository = fileURLToPath(new URL("../../", import.meta.url));
const checker = await readFile(new URL("../check-boundaries.mjs", import.meta.url), "utf8");
const dependencies = {
  core: [],
  api: ["@codant/core"],
  cli: ["@codant/api"],
  ui: ["@codant/api"],
  sdk: ["@codant/api"],
  vscode: ["@codant/api"],
};

async function checkFixture({
  name = "core",
  source = "",
  field,
  specifier = "workspace:*",
  dependency = "@codant/api",
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "codant-boundaries-"));
  for (const [entry, allowed] of Object.entries(dependencies)) {
    const directory = join(root, "packages", entry);
    await mkdir(join(directory, "src"), { recursive: true });
    const metadata = {
      name: entry === "cli" ? "codant" : `@codant/${entry}`,
      type: "module",
      dependencies: Object.fromEntries(allowed.map((dependency) => [dependency, "workspace:*"])),
    };
    if (entry === name && field) metadata[field] = { ...metadata[field], [dependency]: specifier };
    await writeFile(join(directory, "package.json"), JSON.stringify(metadata), { flag: "wx" });
    await writeFile(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        references:
          entry === "vscode"
            ? []
            : allowed.map((dependency) => ({ path: "../" + dependency.split("/")[1] })),
      }),
      { flag: "wx" },
    );
    await writeFile(
      join(directory, "src", entry === "api" ? "protocol.ts" : "index.ts"),
      entry === name
        ? source.replaceAll(
            "FIXTURE_API_URL",
            pathToFileURL(join(root, "packages/api/dist/daemon.js")).href,
          )
        : "export type Marker = string;",
      { flag: "wx" },
    );
  }
  // Run the real script with only its workspace location redirected into the fixture.
  const isolated = checker.replace(
    'const root = fileURLToPath(new URL("../", import.meta.url));',
    `const root = ${JSON.stringify(root)};`,
  );
  assert.notEqual(isolated, checker);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME)$/i.test(name),
    ),
  );
  const pending = execute(process.execPath, ["--input-type=module", "--eval", isolated], {
    cwd: repository,
    env,
    windowsHide: true,
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
  });
  const closed = new Promise((resolve) => pending.child.once("close", resolve));
  try {
    return await pending;
  } finally {
    // Retain the exact fixture on either outcome; close means the original child's stdio ended.
    await closed;
  }
}

test("accepts six correctly directed packages and browser-only protocol", async () => {
  const result = await checkFixture();
  assert.match(result.stdout, /Six package boundaries/);
});

async function expectBoundaryFailure(fixture, reason) {
  await assert.rejects(checkFixture(fixture), (error) => {
    assert.equal(error.code, 1);
    const diagnostic = error.stderr
      .split(/\r?\n/)
      .find((line) => line.startsWith("AssertionError [ERR_ASSERTION]:"));
    assert(diagnostic, "Expected a boundary assertion, not an unrelated subprocess failure");
    assert.match(diagnostic, reason);
    return true;
  });
}

for (const source of [
  'export * as daemon from "../../api/dist/daemon.js";',
  'export { startDaemon } from "../../api/dist/daemon.js";',
  'type Daemon = import("../../api/dist/daemon.js").Daemon;',
  'await import("../../api/dist/daemon.js");',
  'const daemon = require("../../api/dist/daemon.js");',
  'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); load("../../api/dist/daemon.js");',
  'import { createRequire as factory } from "node:module"; const load = factory(import.meta.url); load("../../api/dist/daemon.js");',
  'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); const target = "FIXTURE_API_URL"; load(target);',
  'const target = "FIXTURE_API_URL"; await import(target);',
  'await import("FIXTURE_API_URL");',
  'import cli from "codant";',
]) {
  test(`rejects an out-of-boundary module: ${source}`, async () => {
    await expectBoundaryFailure({ source }, /forbidden|cross-package|non-literal/);
  });
}

for (const field of [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
]) {
  for (const specifier of ["workspace:*", "0.0.1"]) {
    test(`rejects a reverse dependency in ${field} with ${specifier}`, async () => {
      await expectBoundaryFailure({ field, specifier }, /dependencies|forbidden/);
    });
  }
}

test("rejects Node builtins in UI even without node: prefix", async () => {
  await expectBoundaryFailure({ name: "ui", source: 'import fs from "fs";' }, /Node import in UI/);
});

test("ignores comments and ordinary strings containing import-like text", async () => {
  const result = await checkFixture({
    source:
      '// export * as daemon from "../../api/dist/daemon.js";\nconst text = "import(target)";',
  });
  assert.match(result.stdout, /Six package boundaries/);
});

test("accepts a literal package-local createRequire loader", async () => {
  const result = await checkFixture({
    source:
      'import { createRequire as factory } from "node:module"; const load = factory(import.meta.url); load("./local.js");',
  });
  assert.match(result.stdout, /Six package boundaries/);
});

test("rejects a namespace createRequire cross-package loader", async () => {
  await expectBoundaryFailure(
    {
      source:
        'import * as nodeModule from "node:module"; const load = nodeModule.createRequire(import.meta.url); load("../../api/dist/daemon.js");',
    },
    /cross-package/,
  );
});

test("accepts a namespace createRequire package-local loader", async () => {
  const result = await checkFixture({
    source:
      'import * as nodeModule from "node:module"; const load = nodeModule.createRequire(import.meta.url); load("./local.js");',
  });
  assert.match(result.stdout, /Six package boundaries/);
});

test("rejects workspace dependencies outside the declared six packages", async () => {
  await expectBoundaryFailure(
    { field: "dependencies", dependency: "undeclared-workspace-package" },
    /forbidden/,
  );
});
