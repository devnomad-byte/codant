/** DDD31 S5: fixed runtime payloads, read and validate before any output exists. */
import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const targets = {
  "win32-x64": { platform: "win32", arch: "x64", package: "win32-x64", triplets: ["win32_x64"] },
  "win32-arm64": {
    platform: "win32",
    arch: "arm64",
    package: "win32-arm64",
    triplets: ["win32_arm64"],
  },
  "darwin-x64": {
    platform: "darwin",
    arch: "x64",
    package: "darwin-x64",
    triplets: ["darwin_x64"],
  },
  "darwin-arm64": {
    platform: "darwin",
    arch: "arm64",
    package: "darwin-arm64",
    triplets: ["darwin_arm64"],
  },
  "linux-x64": {
    platform: "linux",
    arch: "x64",
    package: "linux-x64",
    triplets: ["linux_x64", "musl_x64"],
  },
  "linux-arm64": {
    platform: "linux",
    arch: "arm64",
    package: "linux-arm64",
    triplets: ["linux_arm64", "musl_arm64"],
  },
  "alpine-x64": {
    platform: "linux",
    arch: "x64",
    package: "linux-x64",
    triplets: ["linux_x64", "musl_x64"],
  },
  "alpine-arm64": {
    platform: "linux",
    arch: "arm64",
    package: "linux-arm64",
    triplets: ["linux_arm64", "musl_arm64"],
  },
};
const koffiFiles = [
  "package.json",
  "index.js",
  "index.cjs",
  "src/koffi/index.js",
  "src/koffi/index.cjs",
  "src/koffi/src/static.js",
  "src/koffi/src/static.cjs",
  "LICENSE.txt",
];
const wsFiles = [
  "package.json",
  "index.js",
  "wrapper.mjs",
  "browser.js",
  "LICENSE",
  ...[
    "buffer-util",
    "constants",
    "event-target",
    "extension",
    "limiter",
    "permessage-deflate",
    "receiver",
    "sender",
    "stream",
    "subprotocol",
    "validation",
    "websocket",
    "websocket-server",
  ].map((name) => "lib/" + name + ".js"),
];
export const deliveryTargets = Object.freeze(Object.keys(targets));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function captureDeliveryFile(root, name) {
  const base = await realpath(root);
  const path = resolve(base, name);
  const inside = relative(base, path);
  if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep))
    throw new Error("Asset outside package");
  const original = await lstat(path, { bigint: true });
  if (!original.isFile() || original.isSymbolicLink() || original.size > 16n * 1024n * 1024n)
    throw new Error("Delivery asset must be an existing bounded ordinary file: " + name);
  if ((await realpath(path)) !== path)
    throw new Error("Delivery asset alias is not accepted: " + name);
  const same = (other) =>
    original.dev === other.dev &&
    original.ino === other.ino &&
    original.size === other.size &&
    original.mtimeNs === other.mtimeNs &&
    original.ctimeNs === other.ctimeNs;
  const file = await open(path, "r");
  let bytes, failure;
  try {
    if (!same(await file.stat({ bigint: true })))
      throw new Error("Delivery source changed before read");
    bytes = Buffer.alloc(Number(original.size));
    let offset = 0;
    while (offset < bytes.length) {
      const result = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) throw new Error("Delivery source was truncated");
      offset += result.bytesRead;
    }
    const tail = await file.read(Buffer.alloc(1), 0, 1, bytes.length);
    if (
      tail.bytesRead ||
      !same(await file.stat({ bigint: true })) ||
      !same(await lstat(path, { bigint: true })) ||
      (await realpath(path)) !== path
    )
      throw new Error("Delivery asset changed during capture: " + name);
  } catch (error) {
    failure = error;
  }
  const firstClose = file.close();
  try {
    await firstClose;
  } catch (cause) {
    const error = new Error("Delivery source close is unknown; build stopped", {
      cause: failure ? new AggregateError([failure, cause], "Read and close failed") : cause,
    });
    error.captureOwner = { file, firstClose, source: path };
    throw error;
  }
  if (failure) throw failure;
  return { bytes, source: path, sha256: sha(bytes) };
}

async function packageRoot(requireFrom, name, expected) {
  const entry = requireFrom.resolve(name);
  let current = dirname(entry);
  for (let depth = 0; depth < 5; depth += 1) {
    let bytes;
    try {
      bytes = await captureDeliveryFile(current, "package.json");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      current = dirname(current);
      continue;
    }
    const manifest = JSON.parse(bytes.bytes.toString("utf8"));
    if (manifest.name === name) {
      if (manifest.version !== expected)
        throw new Error("Locked delivery dependency differs: " + name);
      return { root: await realpath(current), manifest };
    }
    current = dirname(current);
  }
  throw new Error("Cannot identify installed delivery package: " + name);
}

function assertNative(bytes, target) {
  let arch;
  if (target.platform === "win32") {
    if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d)
      throw new Error("Invalid PE payload");
    const offset = bytes.readUInt32LE(0x3c);
    if (offset > bytes.length - 24 || bytes.readUInt32LE(offset) !== 0x4550)
      throw new Error("Invalid PE header");
    arch = new Map([
      [0x8664, "x64"],
      [0xaa64, "arm64"],
    ]).get(bytes.readUInt16LE(offset + 4));
  } else if (target.platform === "linux") {
    if (
      bytes.length < 64 ||
      bytes.readUInt32BE(0) !== 0x7f454c46 ||
      bytes[4] !== 2 ||
      bytes[5] !== 1
    )
      throw new Error("Invalid ELF64 payload");
    arch = new Map([
      [62, "x64"],
      [183, "arm64"],
    ]).get(bytes.readUInt16LE(18));
  } else {
    if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf)
      throw new Error("Invalid Mach-O64 payload");
    arch = new Map([
      [0x01000007, "x64"],
      [0x0100000c, "arm64"],
    ]).get(bytes.readUInt32LE(4));
  }
  if (arch !== target.arch) throw new Error("Native payload CPU does not match declared target");
}

/** No install script or native module is loaded; every asset retains its original byte provenance. */
export async function prepareDeliveryAssets(extensionRoot, targetName, publisher) {
  if (
    typeof targetName !== "string" ||
    !Object.hasOwn(targets, targetName) ||
    typeof publisher !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(publisher)
  )
    throw new Error("Specify supported --target and explicit local --publisher");
  const target = targets[targetName];
  if (typeof extensionRoot !== "string")
    throw new Error("Specify supported --target and explicit local --publisher");
  const requireFrom = createRequire(join(extensionRoot, "package.json"));
  const nativeName = "@koromix/koffi-" + target.package;
  const koffi = await packageRoot(requireFrom, "koffi", "3.3.1");
  const ws = await packageRoot(requireFrom, "ws", "8.21.3");
  let native;
  try {
    native = await packageRoot(
      createRequire(join(koffi.root, "package.json")),
      nativeName,
      "3.3.1",
    );
  } catch (cause) {
    throw new Error("Missing installed target payload; no output created: " + targetName, {
      cause,
    });
  }
  if (
    native.manifest.os?.length !== 1 ||
    native.manifest.os[0] !== target.platform ||
    native.manifest.cpu?.length !== 1 ||
    native.manifest.cpu[0] !== target.arch ||
    native.manifest.main !== "./index.js" ||
    native.manifest.license !== "MIT"
  )
    throw new Error("Native package identity does not match target");
  const files = [];
  const add = async (packagePath, sourceName, path) => {
    const captured = await captureDeliveryFile(packagePath, sourceName);
    files.push({ path, ...captured });
    return captured;
  };
  for (const path of koffiFiles) await add(koffi.root, path, "dist/node_modules/koffi/" + path);
  for (const path of wsFiles) await add(ws.root, path, "dist/node_modules/ws/" + path);
  const prefix = "dist/node_modules/" + nativeName + "/";
  await add(native.root, "package.json", prefix + "package.json");
  const index = await add(native.root, "index.js", prefix + "index.js");
  const declared = [
    ...index.bytes.toString("utf8").matchAll(/require\(["']\.\/([a-z0-9_]+)\/koffi\.node["']\)/gu),
  ].map((match) => match[1]);
  if (!declared.length || declared.some((triplet) => !target.triplets.includes(triplet)))
    throw new Error("Installed native index differs from target payload whitelist");
  for (const triplet of target.triplets) {
    const captured = await add(
      native.root,
      triplet + "/koffi.node",
      prefix + triplet + "/koffi.node",
    );
    assertNative(captured.bytes, target);
  }
  // Platform package and loader have the same upstream MIT copyright and license.
  await add(koffi.root, "LICENSE.txt", prefix + "LICENSE.txt");
  const repoRoot = resolve(extensionRoot, "../..");
  const zod = await packageRoot(
    createRequire(join(repoRoot, "packages/api/package.json")),
    "zod",
    "4.6.5",
  );
  await add(zod.root, "LICENSE", "THIRD_PARTY_LICENSES/zod-MIT.txt");
  await add(koffi.root, "LICENSE.txt", "THIRD_PARTY_LICENSES/koffi-MIT.txt");
  await add(ws.root, "LICENSE", "THIRD_PARTY_LICENSES/ws-MIT.txt");
  await add(repoRoot, "LICENSE", "LICENSE");
  await add(extensionRoot, "resources/ant.svg", "resources/ant.svg");
  await add(extensionRoot, "README.md", "README.md");
  const manifestSource = await captureDeliveryFile(extensionRoot, "package.json");
  const manifest = JSON.parse(manifestSource.bytes.toString("utf8"));
  if (
    manifest.name !== "codant-vscode" ||
    manifest.type !== "module" ||
    manifest.main !== "./dist/extension.js" ||
    manifest.engines?.vscode !== "^1.113.0" ||
    manifest.dependencies?.koffi !== "3.3.1" ||
    manifest.dependencies?.ws !== "8.21.3"
  )
    throw new Error("Extension delivery prerequisites differ");
  manifest.publisher = publisher;
  manifest.license = "Apache-2.0";
  manifest.extensionKind = ["workspace"];
  delete manifest.scripts;
  delete manifest.devDependencies;
  delete manifest.dependencies;
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  files.push({
    path: "package.json",
    bytes: manifestBytes,
    source: manifestSource.source,
    sourceSha256: manifestSource.sha256,
    sha256: sha(manifestBytes),
  });
  const total = files.reduce((sum, file) => sum + file.bytes.length, 0);
  if (total > 64 * 1024 * 1024 || new Set(files.map((file) => file.path)).size !== files.length)
    throw new Error("Runtime delivery whitelist exceeds budget or contains duplicate paths");
  return { files, manifest, target: targetName };
}
