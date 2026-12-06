/** Manual hosted-CI packaging only. Copies source bytes; never edits ACLs or runs the product. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { homedir, machine } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.env.GITHUB_ACTIONS, "true", "Use the manual hosted packaging workflow");
if (process.env.GITHUB_EVENT_NAME === "push") {
  assert.match(
    process.env.GITHUB_REF ?? "",
    /^refs\/heads\/private-build\/macos-[0-9a-f]{16,64}$/u,
  );
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  assert.equal(event.repository?.private, true, "Push packaging requires a private repository");
  assert.equal(event.repository?.full_name, process.env.GITHUB_REPOSITORY);
  assert.equal(event.ref, process.env.GITHUB_REF);
  assert.equal(event.after, process.env.GITHUB_SHA);
  assert.equal(event.deleted, false);
} else assert.equal(process.env.GITHUB_EVENT_NAME, "workflow_dispatch");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
assert.equal(root, await realpath(process.env.GITHUB_WORKSPACE));
const platform = process.env.CODANT_PACKAGE_PLATFORM;
const arch = process.env.CODANT_PACKAGE_ARCH;
if (process.env.GITHUB_EVENT_NAME === "push") assert.equal(platform, "darwin");
assert.equal(process.platform, platform, "Node platform differs from the matrix");
assert.equal(process.arch, arch, "Node architecture differs from the matrix");
assert.equal(
  process.env.RUNNER_OS,
  { win32: "Windows", linux: "Linux", darwin: "macOS" }[platform],
);
assert.equal(process.env.RUNNER_ARCH, { x64: "X64", arm64: "ARM64" }[arch]);
assert.ok(
  ({ x64: ["x86_64", "AMD64"], arm64: ["aarch64", "arm64", "ARM64"] }[arch] ?? []).includes(
    machine(),
  ),
  "Emulated or unsupported runner architecture",
);
const node = (await readFile(join(root, ".node-version"), "utf8")).trim();
assert.equal(process.versions.node, node, "Node must match .node-version");
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
assert.match(manifest.packageManager, /^pnpm@\d+\.\d+\.\d+$/);
const pnpm = manifest.packageManager.slice(5);
assert.equal(process.env.CODANT_PACKAGE_PNPM_VERSION, pnpm, "pnpm must match packageManager");
const run = (file, args) =>
  execFileSync(file, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    shell: false,
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
  });
const bun = JSON.parse(
  run("bun", [
    "-e",
    "process.stdout.write(JSON.stringify({version:Bun.version,platform:process.platform,arch:process.arch}))",
  ]),
);
assert.deepEqual(
  bun,
  { version: "1.4.3", platform, arch },
  "Bun must match the actual target and pinned version",
);
const commit = run("git", ["rev-parse", "HEAD"]).trim();
assert.match(commit, /^[a-f0-9]{40}$/);
assert.equal(commit, process.env.GITHUB_SHA);
run("git", ["diff", "--quiet", "HEAD", "--"]);
let buildRoot = root;
if (platform === "win32") {
  // Merely changing cwd would still put script-relative outputs under the original checkout.
  const home = await realpath(homedir());
  buildRoot = await mkdtemp(join(home, "codant-package-"));
  const entries = run("git", ["ls-files", "--stage", "-z"]).split("\0").filter(Boolean);
  for (const entry of entries) {
    const matched = /^(100644|100755) [a-f0-9]{40} 0\t(.+)$/.exec(entry);
    assert.ok(matched, "Only original regular tracked files may enter the private build copy");
    const name = matched[2];
    assert.ok(!/[\r\n\\]/.test(name) && !isAbsolute(name));
    const source = join(root, name),
      target = join(buildRoot, name);
    const within = relative(root, source);
    assert.ok(within !== ".." && !within.startsWith(".." + sep) && !isAbsolute(within));
    const info = await lstat(source);
    assert.ok(info.isFile() && !info.isSymbolicLink());
    assert.equal(await realpath(source), source, "Source must not traverse a reparse directory");
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target, constants.COPYFILE_EXCL);
  }
}
const dist = join(buildRoot, "dist");
await mkdir(dist, { recursive: true, mode: 0o700 });
const nodePackages = await mkdtemp(join(dist, "node-packages-"));
const facts = {
  version: 1,
  commit,
  platform,
  arch,
  runner: process.env.CODANT_PACKAGE_RUNNER,
  runnerImage: { os: process.env.ImageOS ?? null, version: process.env.ImageVersion ?? null },
  node,
  pnpm,
  bun: bun.version,
  rustTarget: process.env.CODANT_PACKAGE_RUST_TARGET,
  privateSourceCopy: platform === "win32",
  nodePackages,
};
await writeFile(join(dist, "package-input.json"), JSON.stringify(facts, null, 2) + "\n", {
  flag: "wx",
  mode: 0o600,
});
assert.ok(!/[\r\n]/.test(buildRoot + nodePackages));
await appendFile(process.env.GITHUB_OUTPUT, `root=${buildRoot}\nnode-packages=${nodePackages}\n`);
process.stdout.write(
  `Verified ${platform}/${arch} source ${commit}; build directory ${buildRoot}\n`,
);
