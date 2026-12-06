/** Install a complete Unix bundle for the current user without changing user data. */
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const payload = [
  "codant",
  "native",
  "checker-runtime",
  "build-provenance.json",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "THIRD_PARTY_JS_NOTICES.txt",
  "third-party-licenses",
  "launcher.sh",
];
const permittedLinkRoots = new Set([
  "codant",
  "native",
  "checker-runtime",
  "build-provenance.json",
]);
const hex = /^[a-f0-9]{64}$/u;
const npmInstall = !!process.argv[3] && hex.test(process.argv[3]);
let interrupted = false;
const stopNpmInstall = () => {
  interrupted = true;
};
const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
if (npmInstall) for (const signal of signals) process.on(signal, stopNpmInstall);
const id = () => randomBytes(16).toString("hex");
const inside = (root, path) => {
  const part = relative(root, path);
  return part === "" || (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part));
};
const identity = (a, b) =>
  ["dev", "ino", "mode", "nlink", "size", "mtimeMs", "ctimeMs"].every((key) => a[key] === b[key]);

async function directBytes(path, limit) {
  const before = await lstat(path);
  assert.ok(
    before.isFile() && !before.isSymbolicLink() && before.size <= limit,
    "文件不可用：" + path,
  );
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    assert.ok(identity(before, await handle.stat()), "文件打开前已变化：" + path);
    const bytes = await handle.readFile();
    assert.ok(
      identity(before, await handle.stat()) && identity(before, await lstat(path)),
      "文件读取时已变化：" + path,
    );
    return bytes;
  } finally {
    await handle.close();
  }
}

async function shellScript(path) {
  const bytes = await directBytes(path, 64 * 1024);
  assert.ok(((await lstat(path)).mode & 0o400) !== 0, "启动脚本不可读：" + path);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("启动脚本不是有效 UTF-8：" + path);
  }
  assert.ok(
    text.startsWith("#!/bin/sh\n") && text.length > "#!/bin/sh\n".length && !text.includes("\0"),
    "启动脚本为空或格式无效：" + path,
  );
  return bytes;
}

async function digestFile(path) {
  const before = await lstat(path);
  assert.ok(
    before.isFile() && !before.isSymbolicLink() && before.nlink === 1,
    "包内文件不安全：" + path,
  );
  assert.equal(before.mode & 0o7000, 0, "包内文件包含特殊权限：" + path);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    assert.ok(identity(before, await handle.stat()), "包内文件打开前已变化：" + path);
    const hash = createHash("sha256");
    let count = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      count += chunk.length;
      hash.update(chunk);
    }
    assert.ok(
      count === before.size &&
        identity(before, await handle.stat()) &&
        identity(before, await lstat(path)),
      "包内文件读取时已变化：" + path,
    );
    return { bytes: count, mode: before.mode & 0o777, sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

/** Enumerate the same complete runtime before and after copying. */
async function inventory(root) {
  const rows = [];
  let count = 0;
  async function visit(path, name) {
    assert.ok(++count <= 200_000, "归档包含过多文件");
    assert.ok(!/[\u0000-\u001f\u007f\\]/u.test(name), "归档路径包含不支持的字符");
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      const target = await readlink(path);
      assert.ok(
        !isAbsolute(target) && !/[\u0000-\u001f\u007f\\]/u.test(target),
        "归档链接不是安全的相对路径：" + name,
      );
      const actual = await realpath(path);
      const top = relative(root, actual).split(sep)[0];
      assert.ok(inside(root, actual) && permittedLinkRoots.has(top), "归档链接指向包外：" + name);
      assert.equal(await readlink(path), target, "归档链接读取时已变化：" + name);
      rows.push({ path: name, type: "link", target });
    } else if (info.isDirectory()) {
      assert.equal(info.mode & 0o7000, 0, "归档目录包含特殊权限：" + name);
      rows.push({ path: name, type: "directory", mode: info.mode & 0o777 });
      for (const child of (await readdir(path)).sort())
        await visit(join(path, child), name + "/" + child);
      assert.ok(identity(info, await lstat(path)), "归档目录读取时已变化：" + name);
    } else {
      rows.push({ path: name, type: "file", ...(await digestFile(path)) });
    }
  }
  for (const name of payload) await visit(join(root, name), name);
  return rows;
}

function checkChecker(rows, checker) {
  assert.ok(
    checker && checker.schemaVersion === 1 && checker.source === "codant-checker-runtime",
    "checker 清单格式无效",
  );
  assert.equal(checker.platform, process.platform, "checker 系统不匹配");
  assert.equal(checker.arch, process.arch, "checker 架构不匹配");
  assert.ok(
    Array.isArray(checker.files) && checker.files.length >= 12 && checker.files.length <= 100_000,
    "checker 文件清单无效",
  );
  assert.ok(Array.isArray(checker.links) && checker.links.length <= 20_000, "checker 链接清单无效");
  const actual = new Map(
    rows
      .filter((row) => row.path.startsWith("checker-runtime/") && row.type !== "directory")
      .map((row) => [row.path.slice("checker-runtime/".length), row]),
  );
  actual.delete("manifest.json");
  const seen = new Set();
  const modes = new Map();
  for (const entry of checker.files) {
    assert.ok(
      entry &&
        typeof entry.path === "string" &&
        !entry.path.split("/").some((part) => !part || part === "." || part === "..") &&
        !entry.path.includes("\\") &&
        !seen.has(entry.path),
      "checker 文件路径无效或重复",
    );
    seen.add(entry.path);
    const row = actual.get(entry.path);
    assert.ok(
      row?.type === "file" &&
        Number.isSafeInteger(entry.bytes) &&
        entry.bytes === row.bytes &&
        hex.test(entry.sha256) &&
        entry.sha256 === row.sha256 &&
        Number.isSafeInteger(entry.mode) &&
        (entry.mode & 0o170000) === 0o100000 &&
        (entry.mode & 0o7000) === 0 &&
        (row.mode & ~(entry.mode & 0o777)) === 0,
      "checker 文件不匹配：" + entry.path,
    );
    modes.set("checker-runtime/" + entry.path, entry.mode & 0o777);
  }
  for (const entry of checker.links) {
    assert.ok(
      entry &&
        typeof entry.path === "string" &&
        !entry.path.split("/").some((part) => !part || part === "." || part === "..") &&
        !entry.path.includes("\\") &&
        !seen.has(entry.path),
      "checker 链接路径无效或重复",
    );
    seen.add(entry.path);
    const row = actual.get(entry.path);
    assert.ok(
      row?.type === "link" && row.target === entry.target,
      "checker 链接不匹配：" + entry.path,
    );
  }
  assert.equal(actual.size, seen.size, "checker 含清单未记录的文件");
  assert.ok(seen.has("runtime/node"), "checker 未记录配套 Node");
  return modes;
}

/** Reuse the product inspectors from the already checked, bundled checker tree. */
async function checkNative(bundle, rows) {
  const entries = new Map(rows.map((row) => [row.path, row]));
  const required = (path, executable = false) => {
    const row = entries.get(path);
    assert.ok(row?.type === "file" && row.bytes > 0, "缺少原生组件：" + path);
    if (executable) assert.ok((row.mode & 0o100) !== 0, "原生组件不可执行：" + path);
    return row;
  };
  const load = (path) => import(pathToFileURL(join(bundle, "checker-runtime", "dist", path)).href);
  const { inspectClipboardArtifact } = await load("clipboard-artifact.js");
  const { inspectDesktopArtifact } = await load("desktop/artifact.js");
  for (const [name, inspect] of [
    ["clipboard", inspectClipboardArtifact],
    ["desktop", inspectDesktopArtifact],
  ]) {
    const directory = `native/${name}-${process.platform}-${process.arch}`;
    required(`${directory}/manifest.json`);
    required(`${directory}/codant-${name}`, true);
    inspect(join(bundle, directory), process.platform, process.arch);
  }
  if (process.platform === "linux") {
    const { LINUX_BWRAP_PINS } = await load("sandbox/linux-bwrap-artifact.js");
    const pin = LINUX_BWRAP_PINS[process.arch];
    assert.ok(pin, "不支持的 bubblewrap 架构");
    for (const prefix of ["native", "checker-runtime/dist/native"]) {
      const bwrap = required(`${prefix}/bubblewrap-linux-${process.arch}/bwrap`, true);
      assert.equal(bwrap.bytes, pin.bytes, "bubblewrap 大小不匹配");
      assert.equal(bwrap.sha256, pin.sha256, "bubblewrap 校验失败");
    }
    const directory = `native/linux-${process.arch}`;
    required(`${directory}/manifest.json`);
    required(`${directory}/codant-linux-network`, true);
    const { inspectLinuxNativeArtifact } = await load("sandbox/linux-network-artifact.js");
    const artifact = inspectLinuxNativeArtifact(join(bundle, directory), process.arch);
    artifact.close();
    return;
  }

  const directory = `native/macos-git-darwin-${process.arch}`;
  required(`${directory}/manifest.json`);
  required(`${directory}/codant-macos-git-read`, true);
  const { inspectMacosGitArtifact } = await load("sandbox/macos-git-artifact.js");
  const git = inspectMacosGitArtifact(join(bundle, directory), process.arch);
  try {
    git.assertCurrent();
  } finally {
    git.close();
  }

  const treeDirectory = `native/macos-tree-darwin-${process.arch}`;
  if (entries.has(treeDirectory)) {
    assert.equal(entries.get(treeDirectory)?.type, "directory", "macOS tree 组件目录无效");
    const { inspectMacosTreeArtifact } = await load("sandbox/macos-tree-artifact.js");
    const tree = inspectMacosTreeArtifact(join(bundle, treeDirectory), process.arch);
    try {
      tree.assertCurrent();
    } finally {
      tree.close();
    }
  }

  const koffiPath = "native/koffi-manifest.json";
  const koffiRow = required(koffiPath);
  const bytes = await directBytes(join(bundle, koffiPath), 1024 * 1024);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    koffiRow.sha256,
    "Koffi 清单已变化",
  );
  const koffi = JSON.parse(bytes.toString("utf8"));
  assert.ok(
    koffi &&
      koffi.version === 1 &&
      koffi.source === "locked-installed-package" &&
      koffi.packageVersion === "3.3.1" &&
      koffi.platform === process.platform &&
      koffi.arch === process.arch &&
      Array.isArray(koffi.files) &&
      koffi.files.length <= 100_000,
    "Koffi 清单不匹配",
  );
  const seen = new Set();
  for (const row of koffi.files) {
    assert.ok(
      row &&
        typeof row.path === "string" &&
        !row.path.split("/").some((part) => !part || part === "." || part === "..") &&
        !row.path.includes("\\") &&
        !seen.has(row.path),
      "Koffi 路径无效或重复",
    );
    seen.add(row.path);
    const entry = required("native/" + row.path);
    assert.ok(
      entry.bytes === row.bytes && hex.test(row.sha256) && entry.sha256 === row.sha256,
      "Koffi 文件不匹配：" + row.path,
    );
  }
  for (const path of [
    "node_modules/koffi/package.json",
    "node_modules/koffi/LICENSE.txt",
    "node_modules/koffi/README.md",
    "node_modules/koffi/index.cjs",
    "node_modules/koffi/index.js",
    "node_modules/koffi/indirect.cjs",
    "node_modules/koffi/indirect.js",
    "node_modules/koffi/src/koffi/index.cjs",
    "node_modules/koffi/src/koffi/index.js",
    "node_modules/koffi/src/koffi/indirect.cjs",
    "node_modules/koffi/src/koffi/indirect.js",
    "node_modules/koffi/src/koffi/src/static.cjs",
    "node_modules/koffi/src/koffi/src/static.js",
    `node_modules/@koromix/koffi-darwin-${process.arch}/package.json`,
    `node_modules/@koromix/koffi-darwin-${process.arch}/index.js`,
    `node_modules/@koromix/koffi-darwin-${process.arch}/README.md`,
    `node_modules/@koromix/koffi-darwin-${process.arch}/darwin_${process.arch}/koffi.node`,
  ])
    assert.ok(seen.has(path), "缺少 Koffi 运行文件：" + path);
}

async function ownedDirectory(path, create = true, privateDirectory = false) {
  if (create) {
    try {
      await mkdir(path, { mode: privateDirectory ? 0o700 : 0o755 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  const facts = await lstat(path);
  assert.ok(facts.isDirectory() && !facts.isSymbolicLink(), "安装目录必须是直接目录：" + path);
  assert.equal(facts.uid, process.getuid(), "安装目录不属于当前用户：" + path);
  assert.equal(facts.mode & 0o022, 0, "安装目录可被其他用户写入：" + path);
  if (privateDirectory) assert.equal(facts.mode & 0o077, 0, "Codant 安装目录不是用户私有：" + path);
}

async function existing(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function removeOwnStage({ path, stat }) {
  const latest = await lstat(path, { bigint: true });
  assert.ok(
    latest.isDirectory() &&
      !latest.isSymbolicLink() &&
      latest.uid === BigInt(process.getuid()) &&
      latest.dev === stat.dev &&
      latest.ino === stat.ino &&
      (await realpath(path)) === path,
    "npm 暂存目录身份变化",
  );
  await rm(path, { recursive: true });
}

async function initializeNpmRoot(root, markerText, publish, lock) {
  const path = await mkdtemp(join(dirname(root), ".codant-init-"));
  const stat = await lstat(path, { bigint: true });
  let published = false;
  try {
    await writeFile(join(path, ".codant-unix-install-v1"), markerText, {
      flag: "wx",
      mode: 0o600,
    });
    await mkdir(join(path, "versions"), { mode: 0o700 });
    await lock.assertCurrent();
    assert.ok(!interrupted, "npm 安装已中断");
    published = await publish(path, root, stat);
  } finally {
    if (!published) await removeOwnStage({ path, stat });
  }
}

async function currentSnapshot(path) {
  const info = await existing(path);
  if (!info) return undefined;
  assert.ok(
    info.isFile() && !info.isSymbolicLink() && info.uid === process.getuid(),
    "现有版本记录不可安全更新",
  );
  const text = (await directBytes(path, 64)).toString("utf8");
  assert.match(text, /^[a-f0-9]{32}\n$/u, "现有版本记录无效");
  assert.ok(identity(info, await lstat(path)), "现有版本记录读取时已变化");
  return { info, text };
}

async function main() {
  assert.ok(
    ["linux", "darwin"].includes(process.platform) && ["x64", "arm64"].includes(process.arch),
    "只支持 Linux/macOS x64 或 arm64",
  );
  const npmDigest = process.argv[3];
  assert.ok(
    process.argv.length === 3 || (process.argv.length === 4 && hex.test(npmDigest)),
    "请从解压目录运行 sh install.sh",
  );
  const log = npmDigest ? process.stderr : process.stdout;
  const requestedHome = process.env.HOME;
  assert.ok(
    typeof requestedHome === "string" && requestedHome.length > 0 && isAbsolute(requestedHome),
    "HOME 未设置或不是绝对路径，请先设置 HOME 后重新运行安装器。",
  );
  log.write("正在检查归档和运行环境，文件较多，请稍候…\n");
  const bundle = await realpath(process.argv[2]);
  const bundleInfo = await lstat(bundle);
  assert.ok(
    bundleInfo.isDirectory() &&
      bundleInfo.uid === process.getuid() &&
      (bundleInfo.mode & 0o022) === 0,
    "解压目录必须属于当前用户且不能被其他用户写入",
  );
  const node = join(bundle, "checker-runtime", "runtime", "node");
  assert.equal(await realpath(process.execPath), node, "必须使用归档自带的 Node");

  const buildBytes = await directBytes(join(bundle, "build-provenance.json"), 16 * 1024);
  const build = JSON.parse(buildBytes.toString("utf8"));
  assert.ok(
    build &&
      build.schemaVersion === 1 &&
      build.source === "local-bun-build" &&
      hex.test(build.codantSHA256) &&
      hex.test(build.checkerManifestSHA256),
    "构建记录无效",
  );
  assert.equal(build.platform, process.platform, "程序系统与本机不匹配");
  assert.equal(build.arch, process.arch, "程序架构与本机不匹配");
  const manifestBytes = await directBytes(
    join(bundle, "checker-runtime", "manifest.json"),
    32 * 1024 * 1024,
  );
  assert.equal(
    createHash("sha256").update(manifestBytes).digest("hex"),
    build.checkerManifestSHA256,
    "checker 清单摘要不匹配",
  );
  const checker = JSON.parse(manifestBytes.toString("utf8"));
  const bootstrapBytes = await shellScript(join(bundle, "bootstrap.sh"));
  const versionLauncherBytes = await shellScript(join(bundle, "launcher.sh"));
  const rows = await inventory(bundle);
  for (const name of ["native", "checker-runtime", "third-party-licenses"])
    assert.equal(
      rows.find((row) => row.path === name)?.type,
      "directory",
      "包内目录必须是直接目录：" + name,
    );
  for (const name of [
    "build-provenance.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "THIRD_PARTY_JS_NOTICES.txt",
    "launcher.sh",
  ])
    assert.equal(
      rows.find((row) => row.path === name)?.type,
      "file",
      "包内文件必须是直接文件：" + name,
    );
  assert.equal(
    rows.find((row) => row.path === "build-provenance.json")?.sha256,
    createHash("sha256").update(buildBytes).digest("hex"),
    "构建记录读取后已变化",
  );
  assert.equal(
    rows.find((row) => row.path === "checker-runtime/manifest.json")?.sha256,
    createHash("sha256").update(manifestBytes).digest("hex"),
    "checker 清单读取后已变化",
  );
  assert.equal(
    rows.find((row) => row.path === "launcher.sh")?.sha256,
    createHash("sha256").update(versionLauncherBytes).digest("hex"),
    "启动脚本读取后已变化",
  );
  const executable = rows.find((row) => row.path === "codant");
  assert.ok(
    executable?.type === "file" &&
      (executable.mode & 0o100) !== 0 &&
      executable.sha256 === build.codantSHA256,
    "程序与构建记录不匹配",
  );
  const checkerModes = checkChecker(rows, checker);
  const runtime = rows.find((row) => row.path === "checker-runtime/runtime/node");
  assert.ok(runtime?.type === "file" && (runtime.mode & 0o100) !== 0, "配套 Node 不可执行");

  const home = await realpath(requestedHome);
  assert.ok(isAbsolute(home) && !/[\u0000-\u001f\u007f]/u.test(home), "HOME 路径不受支持");
  const local = join(home, ".local"),
    bin = join(local, "bin"),
    share = join(local, "share");
  await ownedDirectory(local);
  if (!npmDigest) await ownedDirectory(bin);
  await ownedDirectory(share);
  const root = join(share, "codant"),
    versions = join(root, "versions");
  const marker = join(root, ".codant-unix-install-v1");
  const markerText = "Codant Unix user installation v1\n";
  const lock = join(root, ".install.lock");
  let npmLock;
  let lockInfo;
  let stage;
  try {
    let publish;
    if (npmDigest) {
      const { tryUnixInstallationLock, exclusivePublisher } = await import("./install-lock.mjs");
      const path = join(share, ".codant-npm-install-v2.lock");
      const deadline = Date.now() + 300000;
      let waiting = false;
      do {
        assert.ok(!interrupted, "npm 安装已中断");
        npmLock = await tryUnixInstallationLock(path);
        if (npmLock) break;
        if (Date.now() >= deadline)
          throw new Error("Codant 安装仍在等待其他进程，请稍后重试：" + root);
        if (!waiting) {
          waiting = true;
          log.write("另一个 Codant 进程正在发布安装，请稍候…\n");
        }
        await delay(500);
      } while (!npmLock);
      publish = exclusivePublisher(bundle, checkerModes);
      if (!(await existing(root))) await initializeNpmRoot(root, markerText, publish, npmLock);
      await ownedDirectory(root, false, true);
    } else {
      const previousRoot = await existing(root);
      await ownedDirectory(root, true, true);
      if (!previousRoot) await writeFile(marker, markerText, { flag: "wx", mode: 0o600 });
    }
    assert.equal(
      (await directBytes(marker, 128)).toString("utf8"),
      markerText,
      "现有安装目录不属于此安装器",
    );
    await ownedDirectory(versions, true, true);
    if (!npmLock) {
      try {
        await mkdir(lock, { mode: 0o700 });
      } catch (error) {
        if (error?.code === "EEXIST")
          throw new Error("其他安装正在进行或上次安装中断，未切换版本；锁：" + lock);
        throw error;
      }
      lockInfo = await lstat(lock);
    }
    const launcherBytes = bootstrapBytes;
    const launcher = join(bin, "codant");
    async function checkLauncher() {
      const info = await existing(launcher);
      if (!info) return false;
      assert.ok(
        info.isFile() &&
          !info.isSymbolicLink() &&
          info.uid === process.getuid() &&
          (info.mode & 0o022) === 0,
        "已有 codant 命令不属于此安装器，未覆盖：" + launcher,
      );
      assert.ok(
        (await directBytes(launcher, 64 * 1024)).equals(launcherBytes),
        "已有 codant 命令不属于此安装器，未覆盖：" + launcher,
      );
      assert.ok((info.mode & 0o100) !== 0, "已安装的 Codant 入口不可执行：" + launcher);
      return true;
    }
    let hasLauncher = !npmDigest && (await checkLauncher());
    const current = join(root, "current");
    const oldCurrent = npmDigest ? undefined : await currentSnapshot(current);

    const version = npmDigest?.slice(0, 32) ?? id();
    const installed = join(versions, version);
    const npmReceipt = ".npm-release-sha256";
    const expectedRows = rows.map((row) =>
      row.type === "link" ? row : { ...row, mode: checkerModes.get(row.path) ?? row.mode },
    );
    async function verifyPublishedVersion() {
      await ownedDirectory(installed, false, true);
      assert.equal(
        (await directBytes(join(installed, npmReceipt), 128)).toString("utf8"),
        npmDigest + "\n",
        "npm 版本回执不匹配：" + installed,
      );
      assert.deepEqual((await readdir(installed)).sort(), [...payload, npmReceipt].sort());
      assert.deepEqual(await inventory(installed), expectedRows, "现有安装与当前归档不一致");
    }
    if (npmDigest && (await existing(installed))) {
      await verifyPublishedVersion();
      return;
    }
    const destination = npmDigest ? join(versions, ".npm-stage-" + id()) : installed;
    for (const source of [join(bundle, "native"), join(bundle, "checker-runtime")])
      assert.ok(!inside(source, destination), "不能安装到归档运行时目录内部");
    log.write("正在复制完整程序和运行组件…\n");
    assert.ok(!interrupted, "npm 安装已中断");
    await mkdir(destination, { mode: 0o700 });
    if (npmDigest) stage = { path: destination, stat: await lstat(destination, { bigint: true }) };
    for (const name of payload) {
      assert.ok(!interrupted, "npm 安装已中断");
      await cp(join(bundle, name), join(destination, name), {
        recursive: true,
        force: false,
        errorOnExist: true,
        verbatimSymlinks: true,
      });
    }
    log.write("正在核对安装副本，请稍候…\n");
    for (const row of expectedRows) {
      if (row.type === "link") continue;
      const path = join(destination, row.path);
      const info = await lstat(path);
      assert.ok(
        !info.isSymbolicLink() && (row.type === "file" ? info.isFile() : info.isDirectory()),
        "安装副本类型变化：" + row.path,
      );
      if ((info.mode & 0o777) !== row.mode) await chmod(path, row.mode);
    }
    assert.deepEqual(
      await inventory(destination),
      expectedRows,
      "安装副本与归档不一致；旧入口保持不变",
    );
    await checkNative(destination, expectedRows);
    if (npmDigest) {
      assert.ok(!interrupted, "npm 安装已中断");
      await writeFile(join(destination, npmReceipt), npmDigest + "\n", { flag: "wx", mode: 0o600 });
      await npmLock.assertCurrent();
      assert.ok(!interrupted, "npm 安装已中断");
      if (await publish(destination, installed, stage.stat)) stage = undefined;
      else await verifyPublishedVersion();
      return;
    }
    hasLauncher = await checkLauncher();
    process.stdout.write("正在准备启动入口并切换版本…\n");
    if (!hasLauncher) {
      let handle;
      try {
        handle = await open(
          launcher,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
          0o600,
        );
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        assert.ok(await checkLauncher(), "入口已发生变化，请重新安装");
      }
      if (handle) {
        const created = await handle.stat();
        let complete = false;
        try {
          await handle.writeFile(launcherBytes);
          await handle.sync();
          await handle.chmod(0o700);
          await handle.sync();
          assert.ok(await checkLauncher(), "启动入口未准备好");
          complete = true;
        } finally {
          try {
            if (!complete) {
              const now = await existing(launcher);
              if (
                now &&
                now.isFile() &&
                !now.isSymbolicLink() &&
                now.dev === created.dev &&
                now.ino === created.ino
              )
                await unlink(launcher);
            }
          } finally {
            await handle.close();
          }
        }
      }
    }
    assert.ok(await checkLauncher(), "启动入口未准备好，未切换版本");
    const temporaryCurrent = join(root, ".current-" + id());
    await writeFile(temporaryCurrent, version + "\n", { flag: "wx", mode: 0o600 });
    const currentBeforeSwitch = await currentSnapshot(current);
    assert.ok(
      oldCurrent === undefined
        ? currentBeforeSwitch === undefined
        : currentBeforeSwitch !== undefined &&
            identity(oldCurrent.info, currentBeforeSwitch.info) &&
            oldCurrent.text === currentBeforeSwitch.text,
      "安装期间版本记录发生变化，未切换版本",
    );
    await rename(temporaryCurrent, current);
    process.stdout.write(`Codant 已安装：${destination}\n启动入口：${launcher}\n`);
    const pathEntries = (process.env.PATH ?? "").split(":");
    let onPath = false;
    for (const entry of pathEntries) {
      if (!entry || !isAbsolute(entry)) continue;
      try {
        if ((await realpath(entry)) === bin) onPath = true;
      } catch {
        // Missing PATH entries do not prevent installation.
      }
    }
    if (!onPath) {
      const quotedLauncher = "'" + launcher.replaceAll("'", "'\\''") + "'";
      process.stdout.write(
        `当前 PATH 不含 ${bin}。\nbash/zsh 用户可在当前终端执行：\n  case ":\${PATH-}:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:\${PATH:-/usr/bin:/bin}" ;; esac\n之后进入项目目录运行 codant。新终端也需使用时，将这一行加入当前 shell 的启动文件。\nfish 用户可运行：fish_add_path ~/.local/bin\n系统基础工具可用时，也可直接使用启动入口：\n  ${quotedLauncher}\n如果存在同名命令，可运行 command -v codant 检查优先级。\n`,
      );
    } else
      process.stdout.write(
        "请在项目目录运行 codant；若命中其他同名命令，运行 command -v codant 检查优先级。\n",
      );
    process.stdout.write(
      "升级不会停止已有后台服务。若旧服务仍在运行，请等待任务结束后按需执行 codant stop，确认停止后再启动新版。配置与历史保留。\n",
    );
  } finally {
    try {
      if (stage) await removeOwnStage(stage);
    } finally {
      if (npmLock) await npmLock.close();
      else if (lockInfo) {
        const latest = await lstat(lock);
        assert.ok(
          latest.isDirectory() &&
            !latest.isSymbolicLink() &&
            latest.dev === lockInfo.dev &&
            latest.ino === lockInfo.ino,
          "安装锁身份变化，请检查安装状态",
        );
        await rmdir(lock);
      }
    }
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `Codant 安装失败：${error instanceof Error ? error.message : String(error)}\n旧版本和用户数据已保留；若新版本目录已创建，也会保留供排查。\n`,
  );
  process.exitCode = 1;
} finally {
  if (npmInstall) for (const signal of signals) process.off(signal, stopNpmInstall);
}
