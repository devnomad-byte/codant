import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspectLinuxNativeArtifact,
  LINUX_NETWORK_NAME,
  readNativeMetadata,
  requireLinuxNetworkArch,
} from "../packages/core/dist/sandbox/linux-network-artifact.js";
import {
  stageNativeDependencies,
  readPackagingFile,
  stageLinuxBwrap,
} from "./package-native-dependencies.mjs";
import { stageClipboard } from "./package-clipboard.mjs";
import { stageDesktop } from "./package-desktop.mjs";
import { stageMacosGit } from "./package-macos-git.mjs";
import { stageMacosTree } from "./package-macos-tree.mjs";

// This entry only builds: it never starts the product, a Worker or any cleanup.
if (typeof Bun === "undefined" || typeof Bun.build !== "function")
  throw new Error("Run pnpm build:binary through its Node outer driver");

const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const packageMetadata = JSON.parse(await readFile(join(root, "packages/cli/package.json"), "utf8"));
if (
  !packageMetadata ||
  typeof packageMetadata !== "object" ||
  typeof packageMetadata.version !== "string" ||
  packageMetadata.version.length === 0
)
  throw new Error("Invalid CLI package version for the standalone build");
const entrypoints = [
  join(root, "packages/cli/dist/index.js"),
  join(root, "packages/core/dist/mcp/schema-worker.js"),
  join(root, "packages/api/dist/sqlite-outbox-worker.js"),
];
for (const entry of entrypoints) {
  if (!(await lstat(entry)).isFile())
    throw new Error("Binary build entry must be a regular file: " + entry);
  const inside = relative(root, await realpath(entry));
  if (inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside))
    throw new Error("Binary build entry resolves outside the repository: " + entry);
}

const [outputDirectory, checkerSHA256, outputRoot, nativeRoot, extra] = process.argv.slice(2);
if (!outputDirectory || !/^[a-f0-9]{64}$/u.test(checkerSHA256 ?? "") || extra !== undefined)
  throw new Error("The Node outer driver must provide staged output, checker identity and roots");
for (const path of [outputRoot, nativeRoot, outputDirectory]) {
  if (!path || !isAbsolute(path)) throw new Error("Build directories must be absolute");
  const facts = await lstat(path);
  if (!facts.isDirectory() || facts.isSymbolicLink() || (await realpath(path)) !== path)
    throw new Error("Build directories must be canonical non-link directories");
}
if (
  dirname(outputDirectory) !== outputRoot ||
  !/^codant-binary-[A-Za-z0-9_-]+$/u.test(basename(outputDirectory))
)
  throw new Error("Staged checker output must be a direct, unique build subdirectory");
const checkerManifest = await readPackagingFile(
  join(outputDirectory, "checker-runtime/manifest.json"),
  32 * 1024 * 1024,
);
if (createHash("sha256").update(checkerManifest).digest("hex") !== checkerSHA256)
  throw new Error("Staged checker manifest changed before compilation");

// Bun's built-in ws replacement lacks the pause/resume contract required by the IDE relay.
const require = createRequire(join(root, "packages/api/package.json"));
const wsDirectory = dirname(await realpath(require.resolve("ws/package.json")));
const wsRelative = relative(join(root, "node_modules"), wsDirectory);
if (wsRelative === ".." || wsRelative.startsWith(".." + sep) || isAbsolute(wsRelative))
  throw new Error("WebSocket runtime must be an installed repository dependency");
const wsManifest = JSON.parse(await readPackagingFile(join(wsDirectory, "package.json"), 8192));
if (wsManifest.name !== "ws" || wsManifest.version !== "8.21.3")
  throw new Error("Standalone WebSocket runtime must match locked ws 8.21.3");
const wsEntry = join(wsDirectory, "wrapper.mjs");
if ((await realpath(wsEntry)) !== wsEntry)
  throw new Error("WebSocket runtime entry must stay in its original package");
const wsSource = await readPackagingFile(wsEntry, 32768);
const wsImporter = join(root, "packages/api/dist/ide-bridge-owner.js");
let wsImports = 0,
  wsLoaded = false;

// Bind provenance to the running Bun's original executable, not a separately
// downloaded cross-compilation runtime or an environment-supplied path.
const bunVersion = Bun.version;
const bunRevision = Bun.revision;
if (
  !isAbsolute(process.execPath) ||
  typeof bunVersion !== "string" ||
  bunVersion.length > 128 ||
  !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(bunVersion) ||
  typeof bunRevision !== "string" ||
  !/^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/u.test(bunRevision)
)
  throw new Error("Bun executable, version or revision cannot be identified");
const bunInputPath = process.execPath;
const bunInputIdentity = await lstat(bunInputPath);
const bunPath = await realpath(bunInputPath);
const bunIdentity = await lstat(bunPath);
if (
  !bunIdentity.isFile() ||
  bunIdentity.isSymbolicLink() ||
  !Number.isSafeInteger(bunIdentity.size) ||
  bunIdentity.size < 1
)
  throw new Error("The running Bun executable is not a readable regular file");
const sameFile = (left, right) =>
  ["dev", "ino", "mode", "nlink", "size", "mtimeMs", "ctimeMs"].every(
    (key) => left[key] === right[key],
  );
const bunFile = await open(bunPath, "r");
async function hashOpenFile(file, size) {
  const digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(
      buffer,
      0,
      Math.min(buffer.length, size - offset),
      offset,
    );
    if (bytesRead === 0) throw new Error("Observed executable changed while hashing");
    digest.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return digest.digest("hex");
}
async function inspectBun() {
  if (
    !sameFile(bunInputIdentity, await lstat(bunInputPath)) ||
    (await realpath(bunInputPath)) !== bunPath ||
    !sameFile(bunIdentity, await lstat(bunPath)) ||
    !sameFile(bunIdentity, await bunFile.stat())
  )
    throw new Error("Bun original executable identity changed");
  const sha256 = await hashOpenFile(bunFile, bunIdentity.size);
  if (
    !sameFile(bunInputIdentity, await lstat(bunInputPath)) ||
    (await realpath(bunInputPath)) !== bunPath ||
    !sameFile(bunIdentity, await lstat(bunPath)) ||
    !sameFile(bunIdentity, await bunFile.stat())
  )
    throw new Error("Bun original executable changed while hashing");
  return sha256;
}
const executable = join(outputDirectory, process.platform === "win32" ? "codant.exe" : "codant");
let bunSHA256, codantSHA256, buildFailure;
let linuxNetworkSHA256 = null;
let failed = false;
try {
  bunSHA256 = await inspectBun();
  if (process.platform === "linux") {
    const arch = requireLinuxNetworkArch(process.arch);
    const original = inspectLinuxNativeArtifact(join(nativeRoot, "linux-" + arch), arch);
    let copyFailure;
    try {
      const native = join(outputDirectory, "native");
      await mkdir(native, { mode: 0o700 });
      await stageLinuxBwrap(root, native, arch);
      const sidecar = join(native, "linux-" + arch);
      await mkdir(sidecar, { mode: 0o700 });
      const bytes = Buffer.alloc(original.manifest.bytes);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(original.fd, bytes, offset, bytes.length - offset, offset);
        if (count === 0)
          throw new Error("Original native artifact changed during binary packaging");
        offset += count;
      }
      await writeFile(join(sidecar, LINUX_NETWORK_NAME), bytes, { flag: "wx", mode: 0o700 });
      for (const name of ["manifest.json", "source-provenance.json", "LICENSE", "NOTICE"])
        await writeFile(
          join(sidecar, name),
          readNativeMetadata(join(original.directory, name), 16384),
          { flag: "wx", mode: 0o600 },
        );
      const copied = inspectLinuxNativeArtifact(sidecar, arch);
      copied.close();
      if (copied.manifest.binarySha256 !== original.manifest.binarySha256)
        throw new Error("Staged Linux network helper differs from the verified original");
      linuxNetworkSHA256 = copied.manifest.binarySha256;
    } catch (cause) {
      copyFailure = cause;
      throw cause;
    } finally {
      try {
        original.close();
      } catch (closeCause) {
        throw new AggregateError(
          copyFailure === undefined ? [closeCause] : [copyFailure, closeCause],
          "Binary sidecar packaging and original FD close failed",
        );
      }
    }
  }
  await stageNativeDependencies(root, outputDirectory, nativeRoot);
  await stageClipboard(
    join(nativeRoot, `clipboard-${process.platform}-${process.arch}`),
    join(outputDirectory, "native", `clipboard-${process.platform}-${process.arch}`),
  );
  await stageDesktop(
    join(nativeRoot, `desktop-${process.platform}-${process.arch}`),
    join(outputDirectory, "native", `desktop-${process.platform}-${process.arch}`),
  );
  if (process.platform === "darwin")
    await stageMacosGit(
      join(nativeRoot, `macos-git-darwin-${process.arch}`),
      join(outputDirectory, "native", `macos-git-darwin-${process.arch}`),
    );
  if (process.platform === "darwin") {
    const name = `macos-tree-darwin-${process.arch}`;
    const source = join(nativeRoot, name);
    let present = true;
    try {
      await lstat(source);
    } catch (cause) {
      if (cause?.code !== "ENOENT") throw cause;
      present = false;
    }
    if (present) await stageMacosTree(source, join(outputDirectory, "native", name));
  }
  if ((await inspectBun()) !== bunSHA256)
    throw new Error("Bun executable changed before compilation");
  try {
    await lstat(executable);
    throw new Error("Standalone output already exists");
  } catch (cause) {
    if (cause?.code !== "ENOENT") throw cause;
  }
  const result = await Bun.build({
    entrypoints,
    target: "bun",
    define: {
      __CODANT_CLI_VERSION__: JSON.stringify(packageMetadata.version),
      __CODANT_STANDALONE__: "true",
      __CODANT_CHECKER_MANIFEST_SHA256__: JSON.stringify(checkerSHA256),
      __CODANT_LINUX_NETWORK_SHA256__: JSON.stringify(linuxNetworkSHA256),
    },
    plugins: [
      {
        name: "locked-websocket-runtime",
        setup(build) {
          build.onLoad({ filter: /[\\/]ide-bridge-owner\.js$/ }, async ({ path }) => {
            if ((await realpath(path)) !== wsImporter)
              throw new Error("Compiler selected a different IDE bridge owner");
            const contents = (await readPackagingFile(path, 32768)).toString("utf8");
            const original = 'import { WebSocketServer } from "ws";';
            if (contents.split(original).length !== 2)
              throw new Error("IDE WebSocket import changed; review the release build transform");
            wsImports++;
            return {
              contents: contents.replace(
                original,
                "import { WebSocketServer } from " + JSON.stringify(wsEntry) + ";",
              ),
              loader: "js",
            };
          });
          build.onLoad({ filter: /[\\/]ws[\\/]wrapper\.mjs$/ }, async ({ path }) => {
            if ((await realpath(path)) !== wsEntry)
              throw new Error("Compiler selected a different WebSocket runtime");
            wsLoaded = true;
            return { contents: wsSource.toString("utf8"), loader: "js" };
          });
        },
      },
      {
        name: "ink-release-devtools",
        setup(build) {
          build.onLoad({ filter: /[\\/]ink[\\/]build[\\/]reconciler\.js$/ }, async ({ path }) => {
            const contents = await readFile(path, "utf8");
            // Bun's define does not replace Ink's imported process binding. Keep its optional
            // debugger out of releases without hoisting a missing external peer to startup.
            const guard =
              /if \(process\.env\['DEV'\] === 'true'\) \{(?=\r?\n    \/\/ Intentionally no warning when the package is missing\.)/g;
            if ([...contents.matchAll(guard)].length !== 1)
              throw new Error("Ink DevTools guard changed; review the release build transform");
            return { contents: contents.replace(guard, "if (false) {"), loader: "js" };
          });
        },
      },
    ],
    // Koffi's platform loader stays with its actual native package beside the executable.
    external: ["koffi", "@koromix/koffi-*"],
    // Embedded modules are siblings, matching the workers' fixed URLs.
    naming: "[name].[ext]",
    compile: {
      outfile: executable,
      executablePath: bunPath,
      autoloadTsconfig: false,
      autoloadPackageJson: false,
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
  });
  if (!result.success) throw new AggregateError(result.logs, "Bun binary build did not succeed");
  if (wsImports !== 1 || !wsLoaded)
    throw new Error("Compiler did not load the locked WebSocket runtime");
  if ((await inspectBun()) !== bunSHA256)
    throw new Error("Bun executable changed during compilation");
  if (Bun.version !== bunVersion || Bun.revision !== bunRevision)
    throw new Error("Bun version or revision changed during compilation");
  const outputIdentity = await lstat(executable);
  if (
    !outputIdentity.isFile() ||
    outputIdentity.isSymbolicLink() ||
    !Number.isSafeInteger(outputIdentity.size) ||
    outputIdentity.size < 1
  )
    throw new Error("Standalone output is not a regular executable file");
  const outputFile = await open(executable, "r");
  let outputFailure;
  try {
    if (!sameFile(outputIdentity, await outputFile.stat()))
      throw new Error("Standalone output changed before hashing");
    codantSHA256 = await hashOpenFile(outputFile, outputIdentity.size);
    if (
      !sameFile(outputIdentity, await outputFile.stat()) ||
      !sameFile(outputIdentity, await lstat(executable))
    )
      throw new Error("Standalone output changed while hashing");
  } catch (cause) {
    outputFailure = cause;
  }
  try {
    await outputFile.close();
  } catch (cause) {
    throw new AggregateError(
      outputFailure === undefined ? [cause] : [outputFailure, cause],
      "Standalone output hash or original file close failed",
    );
  }
  if (outputFailure !== undefined) throw outputFailure;
  const finalCheckerManifest = await readPackagingFile(
    join(outputDirectory, "checker-runtime/manifest.json"),
    32 * 1024 * 1024,
  );
  if (createHash("sha256").update(finalCheckerManifest).digest("hex") !== checkerSHA256)
    throw new Error("Staged checker manifest changed during compilation");
} catch (cause) {
  failed = true;
  buildFailure = cause;
}
try {
  await bunFile.close();
} catch (cause) {
  throw new AggregateError(
    failed ? [buildFailure, cause] : [cause],
    "Binary build or original Bun file close failed; output retained: " + outputDirectory,
  );
}
if (failed)
  throw new Error("Binary build failed; output directory retained: " + outputDirectory, {
    cause: buildFailure,
  });
try {
  await writeFile(
    join(outputDirectory, "build-provenance.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        source: "local-bun-build",
        bunVersion,
        bunRevision,
        bunExecutableSHA256: bunSHA256,
        platform: process.platform,
        arch: process.arch,
        codantSHA256,
        checkerManifestSHA256: checkerSHA256,
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
} catch (cause) {
  throw new Error("Binary provenance write failed; output directory retained: " + outputDirectory, {
    cause,
  });
}
process.stdout.write(
  "WebSocket runtime: " +
    JSON.stringify({
      version: wsManifest.version,
      entry: wsEntry,
      sha256: createHash("sha256").update(wsSource).digest("hex"),
      imports: wsImports,
      loaded: wsLoaded,
    }) +
    "\n",
);
