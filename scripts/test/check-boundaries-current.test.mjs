import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const repository = fileURLToPath(new URL("../../", import.meta.url));
const checker = await readFile(new URL("../check-boundaries.mjs", import.meta.url), "utf8");
const rootDeclaration = 'const root = fileURLToPath(new URL("../", import.meta.url));';
assert.equal(checker.split(rootDeclaration).length, 2);
const dependencies = {
  core: [],
  api: ["@codant/core"],
  cli: ["@codant/api"],
  ui: ["@codant/api"],
  sdk: ["@codant/api"],
  vscode: ["@codant/api"],
};
const coreExports = {
  "./schema": { types: "./dist/schema.d.ts", import: "./dist/schema.js" },
};
const frozenPaths = ["eslint", "typescript", "vitest"].map(
  (name) => `packages/core/src/ant/hunt-check-${name}.ts`,
);
const frozenSources = Object.fromEntries(
  await Promise.all(
    frozenPaths.map(async (path) => [path, await readFile(join(repository, path), "utf8")]),
  ),
);

async function checkFixture(context, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "Codant-WIKI022-current-"));
  context.diagnostic(`Retained fixture: ${root}`);
  const files = {
    "packages/api/src/protocol.ts":
      'export { marker } from "./leaf.js"; export const bytes = new TextEncoder().encode("中文").length;',
    "packages/api/src/leaf.ts": 'export { marker } from "@codant/core/schema";',
    "packages/core/src/schema.ts":
      'export type { HostOnly } from "./host-only.js"; export const marker = 1;',
    "packages/core/src/host-only.ts":
      'export { readFile } from "node:fs"; export type HostOnly = string;',
    "packages/vscode/src/index.ts": 'import "node:path"; export const host = true;',
    "packages/vscode/src/webview/main.js": 'export { label } from "./label.js";',
    "packages/vscode/src/webview/label.js": 'export const label = "browser";',
    // Only TypeScript's declaration resolution uses this mirror. Runtime analysis follows src.
    "node_modules/@codant/core/package.json": JSON.stringify({
      name: "@codant/core",
      type: "module",
      exports: coreExports,
    }),
    "node_modules/@codant/core/dist/schema.d.ts": "export declare const marker: number;",
  };
  for (const [name, allowed] of Object.entries(dependencies)) {
    files[`packages/${name}/package.json`] = JSON.stringify({
      name: name === "cli" ? "codant" : `@codant/${name}`,
      type: "module",
      dependencies: Object.fromEntries(allowed.map((dependency) => [dependency, "workspace:*"])),
      ...(name === "core" ? { exports: coreExports } : {}),
    });
    files[`packages/${name}/tsconfig.json`] = JSON.stringify(
      name === "vscode"
        ? {}
        : {
            references: allowed.map((dependency) => ({ path: "../" + dependency.split("/")[1] })),
          },
    );
    files[`packages/${name}/src/index.ts`] ??= "export const marker = 1;";
  }
  for (const [path, source] of Object.entries({ ...files, ...overrides })) {
    const destination = join(root, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, source, { flag: "wx" });
  }
  // Execute the checker only: it reads/parses source and runs noEmit compilation.
  // Fixture business modules and reviewed dynamic loaders are never imported or executed.
  const isolated = checker.replace(rootDeclaration, `const root = ${JSON.stringify(root)};`);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME)$/i.test(name),
    ),
  );
  return execute(process.execPath, ["--input-type=module", "--eval", isolated], {
    cwd: repository,
    env,
    windowsHide: true,
    timeout: 20_000,
    maxBuffer: 1024 * 1024,
  });
}

async function expectBoundaryFailure(context, overrides, reason) {
  await assert.rejects(checkFixture(context, overrides), (error) => {
    assert.equal(error.code, 1);
    const diagnostic = error.stderr
      .split(/\r?\n/)
      .find((line) => line.startsWith("AssertionError [ERR_ASSERTION]:"));
    assert(diagnostic, "Expected a boundary assertion, not a subprocess/setup failure");
    assert.match(diagnostic, reason);
    return true;
  });
}

test("accepts six packages, pure protocol leaves, webview JS and the three exact frozen loaders", async (context) => {
  const result = await checkFixture(context, {
    ...frozenSources,
    [frozenPaths[0]]: frozenSources[frozenPaths[0]]
      .replaceAll("\r\n", "\n")
      .replaceAll("\n", "\r\n"),
  });
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "Six package boundaries and browser protocol compilation passed.\n");
});

test("rejects a sixth-package JavaScript import that skips api", async (context) => {
  await expectBoundaryFailure(
    context,
    {
      "packages/vscode/src/webview/main.js": 'import "@codant/core/schema";',
    },
    /forbidden dependency @codant\/core\/schema/,
  );
});

test("rejects Node behind a protocol leaf even when its declaration mirror is browser-safe", async (context) => {
  await expectBoundaryFailure(
    context,
    {
      "packages/core/src/schema.ts": 'export { readFile } from "node:fs";',
    },
    /Node dependency in browser graph/,
  );
});

test("rejects webview JavaScript reaching a Node host module indirectly", async (context) => {
  await expectBoundaryFailure(
    context,
    {
      "packages/vscode/src/webview/main.js": 'export { host } from "../index.js";',
    },
    /Node dependency in browser graph/,
  );
});

test("rejects unreviewed external runtime imports in the webview", async (context) => {
  await expectBoundaryFailure(
    context,
    {
      "packages/vscode/src/webview/main.js": 'import "unreviewed-runtime";',
    },
    /unreviewed external browser dependency/,
  );
});

test("rejects a modified frozen loader at its approved path", async (context) => {
  await expectBoundaryFailure(
    context,
    {
      [frozenPaths[0]]: frozenSources[frozenPaths[0]] + "\n// changed source\n",
    },
    /frozen loader changed/,
  );
});

test("rejects the same dynamic loader when copied outside its exact approved path", async (context) => {
  await expectBoundaryFailure(
    context,
    {
      "packages/core/src/ant/copied-check.ts": frozenSources[frozenPaths[0]],
    },
    /non-literal module import cannot be checked/,
  );
});

test("still rejects ambient Node Buffer in the browser protocol", async (context) => {
  await expectBoundaryFailure(
    context,
    {
      "packages/api/src/protocol.ts": 'export const bytes = Buffer.byteLength("中文");',
    },
    /Cannot find name 'Buffer'/,
  );
});
