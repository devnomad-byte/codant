/** Node owns checker runtime identity; Bun only compiles the already staged application. */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { lstat, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageCheckerRuntime } from "./package-checker-runtime.mjs";
import { stageJavascriptLicenses } from "./package-js-licenses.mjs";
import { preflightKoffi } from "./koffi-preflight.mjs";

if (process.versions.bun !== undefined) throw new Error("Run the standalone driver with Node");
const args = process.argv.slice(2);
const options = new Map();
for (let index = 0; index < args.length; index += 2) {
  const name = args[index];
  const value = args[index + 1];
  if (
    !["--node-distribution", "--output-root", "--native-root"].includes(name) ||
    !value ||
    value.startsWith("--") ||
    options.has(name)
  )
    throw new Error(
      "Usage: pnpm build:binary [--node-distribution <Node distribution>] " +
        "[--output-root <existing absolute directory>] [--native-root <existing absolute directory>]",
    );
  options.set(name, value);
}
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
await preflightKoffi(root);
const node = await realpath(process.execPath);
const distribution =
  options.get("--node-distribution") ??
  (process.platform === "win32" ? dirname(node) : dirname(dirname(node)));
let windowsGit;
if (process.platform === "win32") {
  try {
    const inventory = await import("./windows-git-source-inventory.mjs");
    const { readPackagingFile } = await import("./package-native-dependencies.mjs");
    const { requireWindowsGitSourcePin } =
      await import("../packages/core/dist/sandbox/windows-git-source.js");
    const pinPath = join(root, "packages/core/dist/sandbox/windows-git-source.js");
    const pinBytes = await readPackagingFile(pinPath, 1024 * 1024);
    const crate = join(root, "packages/core/native/windows-git-wasi");
    const sourcePin = requireWindowsGitSourcePin();
    const snapshot = await inventory.captureWindowsGitSources(crate);
    inventory.assertWindowsGitSourceSnapshot(snapshot, sourcePin);
    windowsGit = {
      inventory,
      readPackagingFile,
      crate,
      sourcePin,
      pinPath,
      pinBytes,
      sources: snapshot.sources,
    };
  } catch (cause) {
    throw new Error("Windows Git source preflight failed; review sources and rebuild the helper", {
      cause,
    });
  }
}
const outputRoot = options.get("--output-root") ?? join(root, "dist");
const nativeRoot = options.get("--native-root") ?? join(root, "packages/core/dist/native");
// Validate every supplied root before creating any build output. No ACL repair or fallback.
for (const [name, path] of [
  ["native", nativeRoot],
  ["output", outputRoot],
]) {
  if (!isAbsolute(path)) throw new Error("Standalone " + name + " root must be absolute");
  if (name === "output" && !options.has("--output-root")) await mkdir(path, { recursive: true });
  const facts = await lstat(path);
  if (!facts.isDirectory() || facts.isSymbolicLink() || (await realpath(path)) !== resolve(path))
    throw new Error("Standalone " + name + " root must be a canonical non-link directory");
}
const actualOutputRoot = await realpath(outputRoot);
const actualNativeRoot = await realpath(nativeRoot);
const output = await realpath(await mkdtemp(join(actualOutputRoot, "codant-binary-")));
try {
  const checkerSHA256 = await stageCheckerRuntime(root, output, distribution, actualNativeRoot);
  const licenseReport = await stageJavascriptLicenses(root, output, node, process.env.npm_execpath);
  process.stdout.write(
    `JavaScript license materials: ${licenseReport.packages} packages; ${licenseReport.missing.length} require source review.\n`,
  );
  const require = createRequire(join(root, "packages/core/package.json"));
  const which = require("which"); // Existing locked which@2.0.2 build-host lookup only.
  const bun = await which("bun", { path: process.env.PATH });
  const env = Object.fromEntries(
    Object.entries({
      ...process.env,
      TEMP: join(output, "checker-build-tmp"),
      TMP: join(output, "checker-build-tmp"),
    }).filter(
      ([name]) =>
        !["NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "BUN_BE_BUN"].includes(name.toUpperCase()),
    ),
  );
  await new Promise((resolveBuild, reject) => {
    const child = spawn(
      bun,
      [
        join(root, "scripts/build-binary.mjs"),
        output,
        checkerSHA256,
        actualOutputRoot,
        actualNativeRoot,
      ],
      {
        cwd: root,
        env,
        stdio: ["ignore", "inherit", "inherit"],
        windowsHide: true,
        shell: false,
      },
    );
    let failure;
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code, signal) => {
      if (failure !== undefined) reject(failure);
      else if (code !== 0 || signal !== null)
        reject(new Error(`Bun binary compilation failed (${code}, ${signal})`));
      else resolveBuild();
    });
  });
  if (windowsGit !== undefined) {
    const snapshot = await windowsGit.inventory.captureWindowsGitSources(windowsGit.crate);
    windowsGit.inventory.assertWindowsGitSourceSnapshot(snapshot, windowsGit.sourcePin);
    if (JSON.stringify(snapshot.sources) !== JSON.stringify(windowsGit.sources))
      throw new Error("Windows Git sources changed during the standalone build");
    if (
      !windowsGit.pinBytes.equals(
        await windowsGit.readPackagingFile(windowsGit.pinPath, 1024 * 1024),
      )
    )
      throw new Error("Windows Git source pin changed during the standalone build");
    if (
      !windowsGit.pinBytes.equals(
        await windowsGit.readPackagingFile(
          join(output, "checker-runtime", "dist", "sandbox", "windows-git-source.js"),
          1024 * 1024,
        ),
      )
    )
      throw new Error("Windows Git checker pin differs from the checked source pin");
    for (const directory of [
      join(output, "native"),
      join(output, "checker-runtime", "dist", "native"),
    ]) {
      const manifest = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          await windowsGit.readPackagingFile(
            join(directory, `windows-git-win32-${process.arch}`, "manifest.json"),
            512 * 1024,
          ),
        ),
      );
      if (manifest?.sourceSha256 !== windowsGit.sourcePin)
        throw new Error("Windows Git bundled helper does not match the checked source pin");
    }
  }
  process.stdout.write("Binary output directory: " + output + "\n");
} catch (cause) {
  throw new Error("Standalone build failed; output retained: " + output, { cause });
}
