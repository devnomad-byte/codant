/** Build the exact public IDE graph in memory; no product source or native payload is evaluated. */
import { build, version } from "esbuild";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { builtinModules } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { captureDeliveryFile } from "./delivery-assets.mjs";

const coreLeaves = new Set([
  "./runtime-paths",
  "./file-attachment",
  "./history-attachment",
  "./memory-usage",
  "./file-suggestion",
  "./workspace-diff",
  "./model-request-log",
  "./task-history",
  "./task-change",
  "./permission-mode",
  "./command-rules/schema",
  "./session-model/schema",
  "./desktop/grant-schema",
]);
const coreFiles = new Set([
  "ant/permission.ts",
  "ant/safe-command.ts",
  "runtime-paths.ts",
  "runtime-privacy-win32.ts",
  "runtime-privacy-darwin.ts",
  "sandbox/win32-ffi.ts",
  "sandbox/win32-abi.ts",
  "sandbox/windows-checker-input.ts",
  "sandbox/windows-private-directory.ts",
  "sandbox/sandbox-process-owner.ts",
  "sandbox/linux-network-artifact.ts",
  "sandbox/windows-native-artifact.ts",
  "sandbox/linux-network-source.ts",
  "sandbox/windows-native-source.ts",
  "context/file-attachment-schema.ts",
  "context/history-attachment-schema.ts",
  "context/memory-usage-schema.ts",
  "context/file-suggestion-schema.ts",
  "context/workspace-diff-schema.ts",
  "context/task-history-schema.ts",
  "context/task-change-schema.ts",
  "context/session-model-selection-schema.ts",
  "model/request-log.ts",
  "model/types.ts",
  "model/model-endpoint.ts",
  "native-koffi.ts",
  "sandbox/command-rule-schema.ts",
  "desktop/grant-schema.ts",
]);
const apiFiles = new Set([
  "protocol.ts",
  "command-rule-protocol.ts",
  "desktop-protocol.ts",
  "session-history-protocol.ts",
  "history-attachment-protocol.ts",
  "memory-usage-protocol.ts",
  "history-attachment-client.ts",
  "protocol-initialization.ts",
  "feature-protocol-registry.ts",
  "session-event-protocol.ts",
  "session-output-protocol.ts",
  "file-suggestion-protocol.ts",
  "daily-input-protocol.ts",
  "hunt-protocol.ts",
  "skills-protocol.ts",
  "submission-protocol.ts",
  "scheduler-protocol.ts",
  "exec-protocol.ts",
  "session-input-protocol.ts",
  "session-input-view-protocol.ts",
  "session-input-view-client.ts",
  "network-protocol.ts",
  "daily-protocol.ts",
  "permission-ceiling-protocol.ts",
  "image-input-protocol.ts",
  "task-plan-protocol.ts",
  "session-plan-protocol.ts",
  "task-observe-protocol.ts",
  "session-usage-protocol.ts",
  "workspace-diff-protocol.ts",
  "mcp-protocol.ts",
  "hunt-artifact-protocol.ts",
  "framing.ts",
  "approval-notice-protocol.ts",
  "ide-record-reader.ts",
  "session-handshake.ts",
  "session-queue-protocol.ts",
  "session-queue-client.ts",
  "session-queue-body-client.ts",
  "client-outbox-schema.ts",
  "sqlite-outbox.ts",
  "sqlite-outbox-contract.ts",
  "sqlite-outbox-runtime.ts",
  "sqlite-outbox-worker.ts",
  "sqlite-outbox-store.ts",
  "sqlite-outbox-schema.ts",
  "sqlite-outbox-privacy.ts",
  "hook-diagnostic-protocol.ts",
  "model-list-protocol.ts",
  "model-setup-protocol.ts",
  "session-model-protocol.ts",
  "session-image-client.ts",
  "plan-client.ts",
  "usage-client.ts",
  "file-suggestion-client.ts",
  "workspace-diff-client.ts",
  "workspace-diff-decoder.ts",
  "sandbox-protocol.ts",
  "log-protocol.ts",
  "task-history-protocol.ts",
  "task-change-protocol.ts",
  "model-discovery-protocol.ts",
  "model-capacity-protocol.ts",
  "model-capacity-client.ts",
]);
const builtins = new Set(builtinModules.flatMap((name) => [name, "node:" + name]));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
function child(root, path) {
  const name = relative(root, path);
  return name && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}
export async function bundleExtensionSources(extensionRoot) {
  if (version !== "0.24.2")
    throw new Error("Expected installed esbuild 0.24.2; do not install during build");
  const repo = await realpath(resolve(extensionRoot, "../.."));
  const api = join(repo, "packages/api"),
    core = join(repo, "packages/core");
  const capturedManifests = await Promise.all([
    captureDeliveryFile(api, "package.json"),
    captureDeliveryFile(core, "package.json"),
  ]);
  const manifests = new Map(
    capturedManifests.map((file, index) => [
      index === 0 ? "api" : "core",
      JSON.parse(file.bytes.toString("utf8")),
    ]),
  );
  const zod = await realpath(join(repo, "node_modules/.pnpm/zod@4.6.5/node_modules/zod"));
  const zodManifest = await captureDeliveryFile(zod, "package.json");
  const zodIdentity = JSON.parse(zodManifest.bytes.toString("utf8"));
  if (zodIdentity.name !== "zod" || zodIdentity.version !== "4.6.5")
    throw new Error("Unexpected installed pure schema dependency");
  const sources = new Map();
  let sourceBytes = 0;
  const permitted = (path) => {
    const leaf = (base) => relative(base, path).replaceAll("\\", "/");
    return child(join(core, "src"), path)
      ? coreFiles.has(leaf(join(core, "src")))
      : child(join(api, "src"), path)
        ? apiFiles.has(leaf(join(api, "src")))
        : child(join(extensionRoot, "src"), path) || child(zod, path);
  };
  const fixedSources = {
    name: "codant-approved-public-source-leaves",
    setup(builder) {
      builder.onResolve({ filter: /^@codant\/(api|core)(?:\/|$)/ }, async (args) => {
        const match = /^@codant\/(api|core)\/(.+)$/u.exec(args.path);
        if (!match) throw new Error("Package root is not an approved IDE dependency: " + args.path);
        const packageName = match[1],
          key = "./" + match[2];
        if (packageName === "core" && !coreLeaves.has(key))
          throw new Error(
            "IDE graph must use API and precise core schema/privacy leaves: " + args.path,
          );
        const exported = manifests.get(packageName).exports?.[key]?.import;
        if (typeof exported !== "string" || !/^\.\/dist\/[a-z0-9/-]+\.js$/u.test(exported))
          throw new Error("No exact existing public import export: " + args.path);
        const base = packageName === "api" ? api : core;
        const source = resolve(
          base,
          exported.replace("./dist/", "./src/").replace(/\.js$/u, ".ts"),
        );
        const actual = await realpath(source);
        if (!child(join(base, "src"), actual) || actual !== source || !permitted(actual))
          throw new Error("Public source is outside the approved exact graph");
        return { path: actual };
      });
      builder.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async (args) => {
        const actual = await realpath(args.path);
        if (!permitted(actual)) throw new Error("Unexpected source dependency: " + args.path);
        let captured = sources.get(actual);
        if (captured === undefined) {
          captured = await captureDeliveryFile(dirname(actual), basename(actual));
          sourceBytes += captured.bytes.length;
          if (sources.size >= 1024 || sourceBytes > 64 * 1024 * 1024)
            throw new Error("Captured public source graph exceeds fixed budget");
          sources.set(actual, captured);
        }
        const ext = actual.slice(actual.lastIndexOf(".") + 1);
        return {
          contents: new TextDecoder("utf-8", { fatal: true }).decode(captured.bytes),
          loader: ext === "ts" || ext === "tsx" ? ext : ext === "jsx" ? "jsx" : "js",
        };
      });
    },
  };
  const common = {
    absWorkingDir: extensionRoot,
    bundle: true,
    write: false,
    metafile: true,
    minify: true,
    sourcemap: false,
    legalComments: "inline",
    logLevel: "silent",
    plugins: [fixedSources],
  };
  const extension = await build({
    ...common,
    entryPoints: ["src/extension.ts"],
    outfile: "dist/extension.js",
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["vscode", "ws", "koffi"],
  });
  const webview = await build({
    ...common,
    entryPoints: ["src/webview/main.js"],
    outfile: "dist/webview.js",
    platform: "browser",
    format: "iife",
    target: "es2022",
  });
  const worker = await build({
    ...common,
    entryPoints: [join(api, "src/sqlite-outbox-worker.ts")],
    outfile: "dist/sqlite-outbox-worker.js",
    platform: "node",
    format: "esm",
    target: "node22",
    external: ["koffi"],
  });
  const graphs = [extension.metafile, webview.metafile, worker.metafile];
  for (const graph of graphs) {
    for (const input of Object.keys(graph.inputs)) {
      const actual = await realpath(resolve(extensionRoot, input));
      if (!permitted(actual) || !sources.has(actual))
        throw new Error("Compiler used a source outside the captured public graph: " + input);
    }
    for (const output of Object.values(graph.outputs))
      for (const dependency of output.imports) {
        if (
          dependency.external &&
          !builtins.has(dependency.path) &&
          !["vscode", "ws", "koffi"].includes(dependency.path)
        )
          throw new Error("Unshipped external runtime dependency: " + dependency.path);
      }
  }
  const files = [];
  for (const result of [extension, webview, worker]) {
    if (result.outputFiles.length !== 1) throw new Error("Unexpected compiler output set");
    const output = result.outputFiles[0],
      name = relative(extensionRoot, output.path).replaceAll("\\", "/");
    if (
      !["dist/extension.js", "dist/webview.js", "dist/sqlite-outbox-worker.js"].includes(name) ||
      !output.contents.length ||
      output.contents.length > 16 * 1024 * 1024
    )
      throw new Error("IDE bundle violates output whitelist/budget");
    const bytes = Buffer.from(output.contents);
    files.push({
      path: name,
      bytes,
      sha256: sha(bytes),
      source: "esbuild 0.24.2 actual captured public graph",
    });
  }
  return {
    files,
    graphs,
    sources: [...sources.values()].map(({ source, sha256, bytes }) => ({
      source,
      sha256,
      bytes: bytes.length,
    })),
    manifests: [...capturedManifests, zodManifest].map(({ source, sha256 }) => ({
      source,
      sha256,
    })),
    compiler: { version, format: "esm", target: "node22", write: false },
  };
}
