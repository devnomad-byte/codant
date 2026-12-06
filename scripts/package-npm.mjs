/** Build the npm selector and requested platform tarballs from release archives. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const targets = {
  "win32-x64": ["win32", "x64", "Windows x64"],
  "linux-x64": ["linux", "x64", "Linux x64"],
  "darwin-x64": ["darwin", "x64", "macOS Intel"],
  "darwin-arm64": ["darwin", "arm64", "macOS Apple silicon"],
};
const [spec, output, npm] = process.argv.slice(2);
assert.equal(
  process.argv.length,
  5,
  "Usage: node scripts/package-npm.mjs ABSOLUTE_SPEC_JSON ABSOLUTE_OUTPUT_DIR ABSOLUTE_NPM_CLI_JS",
);
for (const path of [spec, output, npm]) assert.ok(isAbsolute(path));
assert.ok((await lstat(output)).isDirectory());
assert.equal(await realpath(output), output, "Output directory must be canonical");
const input = JSON.parse(await readFile(spec, "utf8"));
const { version } = input;
assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
assert.ok(input.targets && typeof input.targets === "object" && !Array.isArray(input.targets));
const selectedTargets = Object.entries(targets).filter(([key]) =>
  Object.hasOwn(input.targets, key),
);
assert.ok(
  selectedTargets.length > 0 && selectedTargets.length === Object.keys(input.targets).length,
  "Select at least one supported npm release target",
);

const root = fileURLToPath(new URL("../", import.meta.url));
const project = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const gitUrl = project.repository.url.replace(/^git\+/u, "");
const homepage = gitUrl.replace(/\.git$/u, "");
const repository = { type: "git", url: "git+" + gitUrl };
const work = await mkdtemp(join(output, "npm-stage-"));
const artifacts = join(work, "packages");
await mkdir(artifacts);
const tar =
  process.platform === "win32"
    ? join(process.env.SystemRoot, "System32", "tar.exe")
    : "/usr/bin/tar";
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        ![
          "TAR_OPTIONS",
          "TAR_READER_OPTIONS",
          "GZIP",
          "GZIP_OPT",
          "BZIP",
          "BZIP2",
          "XZ_OPT",
          "XZ_DEFAULTS",
          "POSIXLY_CORRECT",
          "NODE_OPTIONS",
          "NODE_PATH",
        ].includes(name.toUpperCase()),
    ),
  ),
  COPYFILE_DISABLE: "1",
};
function tarList(archive, verbose) {
  return execFileSync(tar, [verbose ? "-tvzf" : "-tzf", archive], {
    env,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 90000,
  })
    .trimEnd()
    .split(/\r?\n/u);
}

function normalizeEntry(entry, windows = false) {
  if (entry === "." || entry === "./") return "";
  const path = entry.replace(/^\.\//u, "").replace(/\/$/u, "");
  assert.ok(!/[\x00-\x1f\x7f\\:*?"<>|]/u.test(path));
  assert.ok(!path.split("/").some((part) => !part || part === ".." || part === "."));
  if (windows)
    assert.ok(
      !path
        .split("/")
        .some(
          (part) =>
            /[. ]$/u.test(part) ||
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part),
        ),
    );
  return path;
}

function archiveMembers(archive, windows) {
  const paths = tarList(archive, false);
  const types = tarList(archive, true);
  assert.equal(paths.length, types.length);
  const entries = new Map();
  const symlinks = new Map();
  const names = new Set();
  for (const [i, raw] of paths.entries()) {
    const name = normalizeEntry(raw, windows);
    const kind = types[i][0];
    if (name === "" || name === ".") {
      assert.equal(kind, "d");
      assert.ok(raw === "./" || raw === ".");
      continue;
    }
    const key = windows ? name.toLowerCase() : name;
    assert.ok(
      /^[dl-]$/u.test(kind) &&
        !/[sStT]/u.test(types[i].slice(1, 10)) &&
        !(windows && kind === "l") &&
        !names.has(key),
      "Unsafe, linked Windows, or duplicate archive entry " + name,
    );
    names.add(key);
    entries.set(name, { raw, kind });
    if (kind === "l") {
      const destination = types[i].split(" -> ");
      assert.equal(destination.length, 2);
      assert.ok(destination[0].endsWith(raw) && !destination[1].startsWith("/"));
      symlinks.set(
        name,
        normalizeEntry(posix.normalize(posix.join(posix.dirname(name), destination[1]))),
      );
    }
  }
  for (const [name, destination] of symlinks) {
    assert.equal(
      entries.get(destination)?.kind,
      "-",
      "Linked release entry must point to a direct archive file",
    );
    for (const path of entries.keys())
      assert.ok(!path.startsWith(name + "/"), "Archive writes under a link");
  }
  return entries;
}

async function digest(stream) {
  const hash = createHash("sha256");
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

async function memberHash(archive, name, entries) {
  const entry = entries.get(name);
  assert.equal(entry?.kind, "-", "Required archive file is missing " + name);
  const proc = spawn(tar, ["-xOzf", archive, entry.raw], {
    env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const finished = new Promise((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error("Cannot read " + name)),
    );
  });
  const [hash] = await Promise.all([digest(proc.stdout), finished]);
  return hash;
}

async function writeJSON(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
}
function pack(dir) {
  const raw = execFileSync(
    process.execPath,
    [npm, "pack", "--ignore-scripts", "--offline", "--json", "--pack-destination", artifacts],
    {
      cwd: dir,
      env,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 300000,
      maxBuffer: 1024 * 1024,
    },
  );
  const [result] = JSON.parse(raw);
  return {
    archive: join(artifacts, basename(result.filename)),
    files: result.files.map(({ path }) => path).sort(),
  };
}

const release = { targets: {} };
const optionalDependencies = {};
const outputs = [];
for (const [key, [os, cpu, label]] of selectedTargets) {
  const source = input.targets[key];
  assert.ok(isAbsolute(source.archive) && /^[a-f0-9]{64}$/u.test(source.sha256));
  const inputFiles = await lstat(source.archive);
  assert.ok(inputFiles.isFile() && !inputFiles.isSymbolicLink());
  const name = "codant-" + key;
  const dir = join(work, name);
  await mkdir(dir);
  const archive = join(dir, "payload.tar.gz");
  await copyFile(source.archive, archive, constants.COPYFILE_EXCL);
  assert.equal(
    await digest(createReadStream(archive)),
    source.sha256,
    "Payload digest differs " + key,
  );
  const members = archiveMembers(archive, os === "win32");
  const metadata = { version, bytes: (await lstat(archive)).size, sha256: source.sha256 };
  const prefix = os === "win32" ? "payload/" : "";
  const provenance = members.get(prefix + "build-provenance.json");
  assert.equal(provenance?.kind, "-");
  const build = JSON.parse(
    execFileSync(tar, ["-xOzf", archive, provenance.raw], {
      env,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 90000,
      maxBuffer: 64 * 1024,
    }),
  );
  assert.equal(build.schemaVersion, 1);
  assert.equal(build.source, "local-bun-build");
  assert.equal(build.platform, os, "Wrong archive platform " + key);
  assert.equal(build.arch, cpu, "Wrong archive architecture " + key);
  const executable = prefix + (os === "win32" ? "codant.exe" : "codant");
  const [programHash, checkerHash] = await Promise.all([
    memberHash(archive, executable, members),
    memberHash(archive, prefix + "checker-runtime/manifest.json", members),
  ]);
  assert.equal(programHash, build.codantSHA256);
  assert.equal(checkerHash, build.checkerManifestSHA256);
  for (const license of ["LICENSE", "THIRD_PARTY_NOTICES.md", "THIRD_PARTY_JS_NOTICES.txt"])
    assert.equal(members.get(license)?.kind, "-");
  if (os === "win32") {
    metadata.manifest = await memberHash(archive, "distribution.json", members);
    for (const required of [
      "msi-launcher.cjs",
      "package-id.txt",
      "payload/codant.exe",
      "payload/checker-runtime/runtime/node.exe",
    ])
      assert.equal(members.get(required)?.kind, "-", "Windows archive is missing " + required);
  } else {
    metadata.executable = programHash;
    metadata.launcher = await memberHash(archive, "launcher.sh", members);
    assert.equal(members.get("checker-runtime/runtime/node")?.kind, "-");
  }
  await copyFile(join(root, "LICENSE"), join(dir, "LICENSE"), constants.COPYFILE_EXCL);
  await writeJSON(join(dir, "package.json"), {
    name,
    version,
    description: `Codant CLI for ${label}`,
    license: "Apache-2.0",
    repository,
    os: [os],
    cpu: [cpu],
    files: ["payload.tar.gz"],
  });
  release.targets[key] = metadata;
  optionalDependencies[name] = version;
  const packed = pack(dir);
  assert.deepEqual(packed.files, ["LICENSE", "package.json", "payload.tar.gz"]);
  assert.equal(
    await memberHash(
      packed.archive,
      "package/payload.tar.gz",
      archiveMembers(packed.archive, false),
    ),
    source.sha256,
  );
  outputs.push(packed.archive);
  await unlink(archive);
}

const selector = join(work, "codant");
await mkdir(join(selector, "bin"), { recursive: true });
for (const [source, file] of [
  ["npm-distribution/codant.mjs", "codant.mjs"],
  ["npm-distribution/install-lock.mjs", "install-lock.mjs"],
  ["unix-distribution/install.mjs", "install-unix.mjs"],
  ["windows-distribution/start-codant.cjs", "install-windows.cjs"],
])
  await copyFile(
    join(root, "scripts", source),
    join(selector, "bin", file),
    constants.COPYFILE_EXCL,
  );
await copyFile(join(root, "LICENSE"), join(selector, "LICENSE"), constants.COPYFILE_EXCL);
await writeFile(
  join(selector, "README.md"),
  [
    "# Codant · 码蚁",
    "",
    "Codant is an open-source CLI for swarm-based coding agents.",
    "",
    "## Install",
    "",
    `This release supports ${selectedTargets.map(([, [, , label]]) => label).join(", ")}. Use Node.js 22 or later.`,
    "",
    "```sh",
    "npm install -g codant",
    "codant --help",
    "```",
    "",
    `[Source code and usage guide](${homepage})`,
    "",
  ].join("\n"),
  { flag: "wx" },
);
await writeJSON(join(selector, "release.json"), release);
await writeJSON(join(selector, "package.json"), {
  name: "codant",
  version,
  description: project.description,
  license: "Apache-2.0",
  repository,
  homepage,
  bugs: { url: homepage + "/issues" },
  engines: { node: ">=22" },
  bin: { codant: "./bin/codant.mjs" },
  files: ["bin", "release.json"],
  optionalDependencies,
});
const packed = pack(selector);
assert.deepEqual(packed.files, [
  "LICENSE",
  "README.md",
  "bin/codant.mjs",
  "bin/install-lock.mjs",
  "bin/install-unix.mjs",
  "bin/install-windows.cjs",
  "package.json",
  "release.json",
]);
outputs.push(packed.archive);
await writeJSON(join(artifacts, "packed.json"), { archives: outputs, targets: release.targets });
process.stdout.write(JSON.stringify({ directory: artifacts, archives: outputs }) + "\n");
