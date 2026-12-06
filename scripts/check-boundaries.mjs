import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const allowed = {
  core: [],
  api: ["@codant/core"],
  cli: ["@codant/api"],
  ui: ["@codant/api"],
  sdk: ["@codant/api"],
  vscode: ["@codant/api"],
};
const manifests = new Map();
const packageDirectories = new Map();
for (const name of Object.keys(allowed)) {
  const metadata = JSON.parse(await readFile(join(root, "packages", name, "package.json"), "utf8"));
  manifests.set(metadata.name, metadata);
  packageDirectories.set(metadata.name, join(root, "packages", name));
}

// DDD01 §12 / DDD29: reviewed frozen-library entry points, never a directory-wide exception.
// Review source changes before updating these LF-normalized digests.
const frozenLoaders = {
  "packages/core/src/ant/hunt-check-eslint.ts": {
    expression: "pathToFileURL(check.runtime.library.entry.path).href",
    sha256: "f82bfc73b686d1aabeeb24e219c2804ab4a0cad9c334bbfca3aae8ce0d0b5f97",
  },
  "packages/core/src/ant/hunt-check-typescript.ts": {
    expression: "pathToFileURL(runtime.entry.path).href",
    sha256: "b3b6404722f4e538e5b2b88196885e15931c73d7637c8449a062a23c9eb4934e",
  },
  "packages/core/src/ant/hunt-check-vitest.ts": {
    expression: "pathToFileURL(check.runtime.library.entry.path).href",
    sha256: "d2cc8d91774b7a3a8feb90f91e1c722b418f32da602c33243fcd1baf22facd0e",
  },
};

function moduleTargets(path, source, runtimeOnly = false) {
  const targets = [];
  const exception = runtimeOnly
    ? undefined
    : frozenLoaders[relative(root, path).split(sep).join("/")];
  if (exception)
    assert.equal(
      createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex"),
      exception.sha256,
      `${path}: frozen loader changed; review DDD29 identity checks before updating the exception`,
    );
  let frozenImports = 0;
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const factories = new Set(["createRequire"]);
  const moduleBindings = new Set();
  const loaders = new Set(["require"]);
  function collectFactories(node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      ["node:module", "module"].includes(node.moduleSpecifier.text)
    ) {
      const bindings = node.importClause?.namedBindings;
      if (node.importClause?.name) moduleBindings.add(node.importClause.name.text);
      if (bindings && ts.isNamespaceImport(bindings)) moduleBindings.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const binding of bindings.elements) {
          if ((binding.propertyName ?? binding.name).text === "createRequire")
            factories.add(binding.name.text);
        }
      }
    }
    ts.forEachChild(node, collectFactories);
  }
  collectFactories(tree);
  function isRequireFactory(expression) {
    return (
      (ts.isIdentifier(expression) && factories.has(expression.text)) ||
      (ts.isPropertyAccessExpression(expression) &&
        expression.name.text === "createRequire" &&
        ts.isIdentifier(expression.expression) &&
        moduleBindings.has(expression.expression.text))
    );
  }
  function collectLoaders(node) {
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isCallExpression(node.initializer) &&
      isRequireFactory(node.initializer.expression)
    ) {
      assert(ts.isIdentifier(node.name), `${path}: unsupported module loader binding`);
      loaders.add(node.name.text);
    }
    ts.forEachChild(node, collectLoaders);
  }
  collectLoaders(tree);
  function add(node) {
    assert(
      node && ts.isStringLiteralLike(node),
      `${path}: non-literal module import cannot be checked`,
    );
    targets.push(node.text);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      add(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node)) {
      assert(ts.isLiteralTypeNode(node.argument), `${path}: non-literal import type`);
      add(node.argument.literal);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && loaders.has(node.expression.text)) ||
        (ts.isCallExpression(node.expression) && isRequireFactory(node.expression.expression)))
    ) {
      const argument = node.arguments[0];
      if (
        exception &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        argument?.getText(tree) === exception.expression
      ) {
        frozenImports += 1;
      } else add(argument);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (exception) assert.equal(frozenImports, 1, `${path}: expected one reviewed frozen import`);
  return targets;
}

const sourceFiles = new Map();
const browserEntries = [join(root, "packages/api/src/protocol.ts")];
for (const [name, dependencies] of Object.entries(allowed)) {
  const directory = join(root, "packages", name);
  const metadata = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const [dependency, version] of Object.entries(metadata[field] ?? {})) {
      if (
        manifests.has(dependency) ||
        dependency.startsWith("@codant/") ||
        version.startsWith("workspace:")
      ) {
        assert(
          dependencies.includes(dependency),
          `${name}: forbidden ${field} dependency ${dependency}`,
        );
        assert(
          version.startsWith("workspace:"),
          `${name}: internal dependencies must use workspace: ${dependency}`,
        );
      }
    }
  }
  const workspace = Object.keys(metadata.dependencies ?? {}).filter((dependency) =>
    manifests.has(dependency),
  );
  assert.deepEqual(workspace.sort(), dependencies, `${name}: workspace dependencies`);
  const references =
    JSON.parse(await readFile(join(directory, "tsconfig.json"), "utf8")).references ?? [];
  assert.deepEqual(
    references.map(({ path }) => path),
    name === "vscode" ? [] : dependencies.map((dependency) => "../" + dependency.split("/")[1]),
    `${name}: project references (VS Code is bundled without composite references)`,
  );
  for (const entry of await readdir(join(directory, "src"), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const source = await readFile(path, "utf8");
    sourceFiles.set(path, source);
    for (const target of moduleTargets(path, source)) {
      const packageName = target.startsWith("@")
        ? target.split("/").slice(0, 2).join("/")
        : target.split("/")[0];
      if (manifests.has(packageName) || target.startsWith("@codant/")) {
        assert(dependencies.includes(packageName), `${path}: forbidden dependency ${target}`);
      }
      if (target.startsWith(".") || isAbsolute(target) || target.startsWith("file:"))
        assert(
          resolve(
            dirname(path),
            target.startsWith("file:") ? fileURLToPath(target) : target,
          ).startsWith(directory + sep),
          `${path}: cross-package relative import`,
        );
      if (
        name === "ui" ||
        (name === "vscode" && path.startsWith(join(directory, "src/webview") + sep))
      )
        assert(
          !target.startsWith("node:") && !builtinModules.includes(target),
          `${path}: Node import in UI/webview`,
        );
    }
    if (name === "vscode" && path.startsWith(join(directory, "src/webview") + sep))
      browserEntries.push(path);
    if (name !== "core")
      assert(!source.includes("process.platform"), `${path}: platform branch outside core`);
  }
}

// Follow emitted runtime imports through current workspace sources, not stale dist files.
// Ambient type checks alone can miss Node code behind declaration files / barrel exports.
const browserVisited = new Set();
function checkBrowserSource(path, chain = []) {
  if (browserVisited.has(path)) return;
  browserVisited.add(path);
  const source = sourceFiles.get(path);
  assert(source !== undefined, `${path}: browser source is missing`);
  const trace = [...chain, relative(root, path)];
  const runtime = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      verbatimModuleSyntax: true,
    },
  }).outputText;
  for (const target of moduleTargets(path, runtime, true)) {
    if (target === "zod") continue; // Existing locked browser dependency.
    const label = `${trace.join(" -> ")} -> ${target}`;
    assert(
      !target.startsWith("node:") && !builtinModules.includes(target),
      `${label}: Node dependency in browser graph`,
    );
    let selected;
    if (target.startsWith(".")) {
      selected = resolve(dirname(path), target);
    } else {
      const packageName = target.startsWith("@")
        ? target.split("/").slice(0, 2).join("/")
        : target.split("/")[0];
      const metadata = manifests.get(packageName);
      assert(metadata, `${label}: unreviewed external browser dependency`);
      const key = "." + target.slice(packageName.length);
      const exported = metadata.exports?.[key];
      const entry = typeof exported === "string" ? exported : exported?.import;
      assert(
        typeof entry === "string" && entry.startsWith("./dist/"),
        `${label}: browser dependency lacks an explicit source export`,
      );
      const directory = packageDirectories.get(packageName);
      selected = resolve(directory, entry.replace(/^\.\/dist\//u, "./src/"));
      assert(selected.startsWith(join(directory, "src") + sep), `${label}: invalid source export`);
    }
    const resolved = [
      selected,
      selected.replace(/\.js$/u, ".ts"),
      selected.replace(/\.js$/u, ".tsx"),
      selected.replace(/\.mjs$/u, ".mts"),
      selected.replace(/\.cjs$/u, ".cts"),
    ].find((candidate) => sourceFiles.has(candidate));
    assert(resolved, `${label}: browser dependency has no current source`);
    checkBrowserSource(resolved, trace);
  }
}
for (const path of browserEntries) checkBrowserSource(path);

// Compile the protocol with browser libraries and no ambient Node types.
const program = ts.createProgram([join(root, "packages/api/src/protocol.ts")], {
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  types: [],
  target: ts.ScriptTarget.ES2023,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
});
const errors = ts.getPreEmitDiagnostics(program);
assert.equal(
  errors.length,
  0,
  errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"),
);
process.stdout.write("Six package boundaries and browser protocol compilation passed.\n");
