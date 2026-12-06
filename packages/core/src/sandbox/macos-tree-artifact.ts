/** Fixed, source-pinned macOS descendant observer. Inspection never executes it. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { LinuxNativeCloseError, OriginalNativeFd } from "./linux-network-artifact.js";
import { MACOS_TREE_SOURCES } from "./macos-tree-source.js";

declare const __CODANT_STANDALONE__: boolean;
export const MACOS_TREE_NAME = "codant-macos-tree";
export const MACOS_TREE_IDENTIFIER = "org.codant.macos-tree";
export const MACOS_TREE_ENTITLEMENT = "com.apple.developer.endpoint-security.client";
export const MACOS_TREE_APP = `${MACOS_TREE_NAME}.app`;
export const MACOS_TREE_BINARY = `${MACOS_TREE_APP}/Contents/MacOS/${MACOS_TREE_NAME}`;
export const MACOS_TREE_PROFILE = `${MACOS_TREE_APP}/Contents/embedded.provisionprofile`;
export const MACOS_TREE_INFO = `${MACOS_TREE_APP}/Contents/Info.plist`;
export const MACOS_TREE_RESOURCES = `${MACOS_TREE_APP}/Contents/_CodeSignature/CodeResources`;
export const MACOS_TREE_DIRECTORIES = Object.freeze([
  MACOS_TREE_APP,
  `${MACOS_TREE_APP}/Contents`,
  `${MACOS_TREE_APP}/Contents/MacOS`,
  `${MACOS_TREE_APP}/Contents/_CodeSignature`,
]);
export const MACOS_TREE_SIDECARS = Object.freeze([
  MACOS_TREE_BINARY,
  MACOS_TREE_INFO,
  MACOS_TREE_PROFILE,
  MACOS_TREE_RESOURCES,
  "manifest.json",
  "LICENSE",
  "NOTICE",
  "source-provenance.json",
  "entitlements.plist",
]);
export const MACOS_TREE_SOURCE_SHA256 = createHash("sha256")
  .update(JSON.stringify(MACOS_TREE_SOURCES))
  .digest("hex");
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  name: z.literal(MACOS_TREE_NAME),
  version: z.literal("1.0.0"),
  minimumMacos: z.literal(27),
  signingIdentifier: z.literal(MACOS_TREE_IDENTIFIER),
  platform: z.literal("darwin"),
  arch: z.enum(["x64", "arm64"]),
  target: z.string(),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  profileSha256: z.string().regex(/^[a-f0-9]{64}$/),
  resourcesSha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z
    .number()
    .int()
    .min(32)
    .max(32 * 1024 * 1024),
});
export interface MacosTreeArtifact {
  readonly binary: string;
  readonly manifest: Readonly<z.infer<typeof manifestSchema>>;
  assertCurrent(): void;
  close(): void;
}

export function macosTreeTarget(arch: string = process.arch): string {
  if (arch !== "x64" && arch !== "arm64") throw new Error("macOS tree helper 架构不受支持");
  return `${arch === "x64" ? "x86_64" : "aarch64"}-apple-darwin`;
}
export function macosTreeDirectory(): string {
  macosTreeTarget();
  const name = `macos-tree-darwin-${process.arch}`;
  return typeof __CODANT_STANDALONE__ !== "undefined" && __CODANT_STANDALONE__
    ? join(dirname(process.execPath), "native", name)
    : fileURLToPath(new URL(`../native/${name}/`, import.meta.url));
}

function same(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.nlink === b.nlink &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}
function trusted(info: Stats): boolean {
  const uid = process.getuid?.();
  return uid !== undefined && (info.uid === 0 || info.uid === uid) && (info.mode & 0o022) === 0;
}
function ancestors(directory: string): void {
  let path = directory;
  for (;;) {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink() || !trusted(info))
      throw new Error("macOS tree helper 安装祖先允许非可信身份修改");
    const parent = dirname(path);
    if (parent === path) return;
    path = parent;
  }
}

/** These fixed OS tools inspect bytes/signatures only; they never launch the helper.
 * Apple authorization and API availability still require the original runtime handshake. */
function readOnlyInspector() {
  const deadline = performance.now() + 3000;
  const unavailable = () =>
    new Error("macOS tree 静态签名检查超过三秒，增强后端暂不可用；未启动助手");
  const inspect = (tool: string, args: readonly string[], input?: string): string => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw unavailable();
    const result = spawnSync(tool, args, {
      shell: false,
      windowsHide: true,
      timeout: Math.max(1, Math.floor(remaining)),
      maxBuffer: 512 * 1024,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
      ...(input === undefined ? {} : { input }),
    });
    if (performance.now() >= deadline) throw unavailable();
    if (result.error || result.signal !== null || result.status !== 0)
      throw new Error("macOS tree 签名或签名内授权检查失败；未启动助手", { cause: result.error });
    return result.stdout;
  };
  return inspect;
}

function profileDetails(profile: string, inspect: ReturnType<typeof readOnlyInspector>) {
  const xml = inspect("/usr/bin/security", ["cms", "-D", "-i", profile]);
  const field = (name: string, format = "json") =>
    inspect("/usr/bin/plutil", ["-extract", name, format, "-o", "-", "-"], xml);
  const entitlements: unknown = JSON.parse(field("Entitlements"));
  const teams: unknown = JSON.parse(field("TeamIdentifier"));
  const prefixes: unknown = JSON.parse(field("ApplicationIdentifierPrefix"));
  const expiry = /<date>\s*([^<]+)\s*<\/date>/u.exec(field("ExpirationDate", "xml1"))?.[1];
  const creation = /<date>\s*([^<]+)\s*<\/date>/u.exec(field("CreationDate", "xml1"))?.[1];
  const expiresAt = expiry === undefined ? NaN : Date.parse(expiry);
  const createdAt = creation === undefined ? NaN : Date.parse(creation);
  if (
    typeof entitlements !== "object" ||
    entitlements === null ||
    !(MACOS_TREE_ENTITLEMENT in entitlements) ||
    entitlements[MACOS_TREE_ENTITLEMENT] !== true ||
    !("com.apple.application-identifier" in entitlements) ||
    !("com.apple.developer.team-identifier" in entitlements)
  )
    throw new Error("macOS tree profile 缺少 ES、AppID 或 team 授权");
  const applicationIdentifier = entitlements["com.apple.application-identifier"];
  const teamIdentifier = entitlements["com.apple.developer.team-identifier"];
  if (
    typeof teamIdentifier !== "string" ||
    !/^[A-Z0-9]{10}$/u.test(teamIdentifier) ||
    typeof applicationIdentifier !== "string" ||
    !Array.isArray(prefixes) ||
    !prefixes.some(
      (prefix: unknown) =>
        typeof prefix === "string" &&
        /^[A-Z0-9]{10}$/u.test(prefix) &&
        applicationIdentifier === `${prefix}.${MACOS_TREE_IDENTIFIER}`,
    ) ||
    !Array.isArray(teams) ||
    !teams.includes(teamIdentifier) ||
    !Number.isFinite(createdAt) ||
    createdAt > Date.now() ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now()
  )
    throw new Error("macOS tree profile 的 AppID/team 不匹配或已过期");
  const certificates = [
    ...field("DeveloperCertificates", "xml1").matchAll(/<data>([A-Za-z0-9+/=\s]+)<\/data>/gu),
  ].map((match) => {
    const encoded = match[1];
    if (encoded === undefined) throw new Error("macOS tree profile 证书缺失");
    return createHash("sha1")
      .update(Buffer.from(encoded.replace(/\s/gu, ""), "base64"))
      .digest("hex");
  });
  if (certificates.length === 0 || certificates.length > 16)
    throw new Error("macOS tree profile 缺少有界签名证书授权");
  return { applicationIdentifier, teamIdentifier, expiresAt, certificates };
}

/** Inspect only the explicitly supplied provisioning profile; no key or helper access. */
export function inspectMacosTreeProfile(profile: string) {
  if (process.platform !== "darwin") throw new Error("macOS profile 只能由系统工具核验");
  return profileDetails(profile, readOnlyInspector());
}

function assertSignature(bundle: string): void {
  const inspect = readOnlyInspector();
  const profile = profileDetails(join(bundle, "Contents", "embedded.provisionprofile"), inspect);
  inspect("/usr/bin/codesign", [
    "--verify",
    "--strict",
    "--test-requirement",
    `=anchor apple generic and anchor trusted and identifier "${MACOS_TREE_IDENTIFIER}" and certificate leaf[subject.OU] = "${profile.teamIdentifier}" and (${profile.certificates.map((sha) => `certificate leaf = H"${sha}"`).join(" or ")})`,
    bundle,
  ]);
  const xml = inspect("/usr/bin/codesign", ["--display", "--entitlements", "-", "--xml", bundle]);
  const value: unknown = JSON.parse(
    inspect("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], xml),
  );
  if (
    typeof value !== "object" ||
    value === null ||
    !(MACOS_TREE_ENTITLEMENT in value) ||
    value[MACOS_TREE_ENTITLEMENT] !== true ||
    !("com.apple.application-identifier" in value) ||
    value["com.apple.application-identifier"] !== profile.applicationIdentifier ||
    !("com.apple.developer.team-identifier" in value) ||
    value["com.apple.developer.team-identifier"] !== profile.teamIdentifier ||
    ("com.apple.security.get-task-allow" in value &&
      value["com.apple.security.get-task-allow"] !== false) ||
    ("get-task-allow" in value && value["get-task-allow"] !== false)
  )
    throw new Error("macOS tree 缺少签名内真实 Endpoint Security entitlement");
}

/** Retains the original opened files even if validation and close both fail. */
export function inspectMacosTreeArtifact(
  directory = macosTreeDirectory(),
  arch: string = process.arch,
): MacosTreeArtifact {
  const target = macosTreeTarget(arch);
  if (process.platform !== "darwin") throw new Error("macOS tree helper 只能在 macOS 核验安装权限");
  const original = realpathSync.native(directory);
  if (resolve(directory) !== original) throw new Error("macOS tree helper 安装路径含重定向");
  ancestors(original);
  const rootIdentity = lstatSync(original);
  const directories = MACOS_TREE_DIRECTORIES.map((name) => {
    const path = join(original, name);
    ancestors(path);
    if (realpathSync.native(path) !== path) throw new Error("macOS tree bundle 目录重定向");
    return { path, identity: lstatSync(path) };
  });
  const files: { path: string; fd: number; owner: OriginalNativeFd; identity?: Stats }[] = [];
  let closed = false;
  let closeAttempted = false;
  const close = (): void => {
    if (closed) return;
    closeAttempted = true;
    const failures: unknown[] = [];
    for (const file of files) {
      try {
        file.owner.close();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length) throw new LinuxNativeCloseError(failures, close);
    closed = true;
  };
  const assertCurrent = (): void => {
    if (closeAttempted) throw new Error("macOS tree helper 原产物已经开始关闭");
    ancestors(original);
    const root = lstatSync(original);
    if (
      root.dev !== rootIdentity.dev ||
      root.ino !== rootIdentity.ino ||
      realpathSync.native(original) !== original
    )
      throw new Error("macOS tree helper 安装目录改变");
    for (const directory of directories) {
      const current = lstatSync(directory.path);
      if (
        !current.isDirectory() ||
        current.isSymbolicLink() ||
        !trusted(current) ||
        current.dev !== directory.identity.dev ||
        current.ino !== directory.identity.ino ||
        realpathSync.native(directory.path) !== directory.path
      )
        throw new Error("macOS tree 原 bundle 目录改变");
    }
    for (const file of files) {
      if (
        !file.identity ||
        !same(file.identity, fstatSync(file.fd)) ||
        !same(file.identity, lstatSync(file.path)) ||
        realpathSync.native(file.path) !== file.path
      )
        throw new Error("macOS tree helper 原文件改变");
    }
  };
  const read = (name: string, maximum: number): Buffer => {
    const path = join(original, name);
    const before = lstatSync(path);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      !trusted(before) ||
      before.size < 1 ||
      before.size > maximum
    )
      throw new Error("macOS tree helper 产物文件不可信或超过预算");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const held = { path, fd, owner: new OriginalNativeFd(fd, before), identity: before };
    files.push(held);
    if (!same(before, fstatSync(fd))) throw new Error("macOS tree helper 原 FD 身份改变");
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== before.size) throw new Error("macOS tree helper 读取长度改变");
    assertCurrent();
    return bytes.subarray(0, offset);
  };
  try {
    const manifest = manifestSchema.parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(read("manifest.json", 16384)),
      ) as unknown,
    );
    if (
      manifest.arch !== arch ||
      manifest.target !== target ||
      manifest.sourceSha256 !== MACOS_TREE_SOURCE_SHA256
    )
      throw new Error("macOS tree helper 来源或架构不匹配");
    for (const name of ["LICENSE", "NOTICE", "source-provenance.json", "entitlements.plist"]) {
      const pinned = MACOS_TREE_SOURCES.find(([source]) => source === name)?.[1];
      if (createHash("sha256").update(read(name, 32768)).digest("hex") !== pinned)
        throw new Error("macOS tree helper 来源说明改变");
    }
    const infoPin = MACOS_TREE_SOURCES.find(([name]) => name === "Info.plist")?.[1];
    if (
      createHash("sha256").update(read(MACOS_TREE_INFO, 32768)).digest("hex") !== infoPin ||
      createHash("sha256")
        .update(read(MACOS_TREE_PROFILE, 256 * 1024))
        .digest("hex") !== manifest.profileSha256 ||
      createHash("sha256")
        .update(read(MACOS_TREE_RESOURCES, 256 * 1024))
        .digest("hex") !== manifest.resourcesSha256
    )
      throw new Error("macOS tree bundle/profile/resource 摘要不匹配");
    const bytes = read(MACOS_TREE_BINARY, 32 * 1024 * 1024);
    const binaryIdentity = files.at(-1)?.identity;
    const cpu = arch === "x64" ? 0x01000007 : 0x0100000c;
    if (
      bytes.length < 32 ||
      binaryIdentity === undefined ||
      bytes.length !== manifest.bytes ||
      bytes.readUInt32LE(0) !== 0xfeedfacf ||
      bytes.readUInt32LE(4) !== cpu ||
      bytes.readUInt32LE(12) !== 2 ||
      createHash("sha256").update(bytes).digest("hex") !== manifest.sha256 ||
      (binaryIdentity.mode & 0o111) === 0
    )
      throw new Error("macOS tree helper Mach-O 或摘要不匹配");
    assertCurrent();
    assertSignature(join(original, MACOS_TREE_APP));
    assertCurrent();
    return Object.freeze({
      binary: join(original, MACOS_TREE_BINARY),
      manifest: Object.freeze(manifest),
      assertCurrent,
      close,
    });
  } catch (cause) {
    try {
      close();
    } catch (closeCause) {
      throw new LinuxNativeCloseError([cause, closeCause], close);
    }
    throw cause;
  }
}

export function openInstalledMacosTree(workspaceRoot: string): MacosTreeArtifact {
  const directory = macosTreeDirectory();
  const actual = realpathSync.native(directory);
  for (const root of [workspaceRoot, process.cwd()]) {
    const rel = relative(realpathSync.native(root), actual);
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)))
      throw new Error("拒绝从项目或当前工作目录加载 macOS tree helper");
  }
  return inspectMacosTreeArtifact(directory);
}
