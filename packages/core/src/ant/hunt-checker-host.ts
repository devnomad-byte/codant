import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { HuntCheckInput } from "./hunt-check-files.js";
import type { WindowsCheckerCodeLease } from "../sandbox/windows-checker-code.js";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const fileSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  bytes: z
    .int()
    .min(0)
    .max(2 * 1024 * 1024 * 1024),
  sha256,
  mode: z.int().min(0).max(0o177777),
});
const librarySchema = z.strictObject({
  entry: z.string().min(1).max(4096),
  package: z.string().min(1).max(4096),
});
/** Packaging provenance, not a claim that every unread dependency was rehashed at runtime. */
export const huntCheckerManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  source: z.literal("codant-checker-runtime"),
  packageVersion: z.string().min(1).max(128),
  platform: z.enum(["linux", "darwin", "win32"]),
  arch: z.enum(["x64", "arm64"]),
  nodeVersion: z.string().regex(/^v(?:22|24)\.\d+\.\d+$/u),
  npmVersion: z.string().regex(/^\d+\.\d+\.\d+$/u),
  packageManager: z.literal("pnpm@10.34.5"),
  lockfileSHA256: sha256,
  libraries: z.strictObject({
    typescript: librarySchema,
    eslint: librarySchema,
    vitest: librarySchema,
  }),
  files: z.array(fileSchema).min(12).max(100_000),
  links: z
    .array(z.strictObject({ path: z.string().min(1), target: z.string().min(1) }))
    .max(20_000),
});
const issued = new WeakSet<HuntCheckerHost>();
const token = Symbol("original-checker-host");
const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
};
const identity = (facts: BigIntStats): string =>
  [
    facts.dev,
    facts.ino,
    facts.uid,
    facts.gid,
    facts.mode,
    facts.nlink,
    facts.size,
    facts.mtimeNs,
    facts.ctimeNs,
  ]
    .map(String)
    .join(":");
const direct = (path: string): BigIntStats => {
  const facts = lstatSync(path, { bigint: true });
  if (facts.isSymbolicLink() || realpathSync.native(path) !== path)
    throw new Error("固定checker布局不是同原直接实体");
  return facts;
};
async function read(path: string, maximum: number): Promise<{ bytes: Buffer; facts: string }> {
  const before = await lstat(path, { bigint: true });
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.size < 1n ||
    before.size > BigInt(maximum)
  )
    throw new Error("固定checker元数据不是有界原文件");
  const file = await open(path, "r");
  let failure: unknown;
  try {
    if (identity(await file.stat({ bigint: true })) !== identity(before))
      throw new Error("固定checker元数据原FD身份变化");
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead < 1) throw new Error("固定checker元数据未完整读取");
      offset += bytesRead;
    }
    if (
      identity(await file.stat({ bigint: true })) !== identity(before) ||
      identity(await lstat(path, { bigint: true })) !== identity(before)
    )
      throw new Error("固定checker元数据读取期间变化");
    return { bytes, facts: identity(before) };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await file.close();
    } catch (close) {
      throw failure === undefined
        ? close
        : new AggregateError([failure, close], "固定checker元数据读取及首次关闭未确认", {
            cause: failure,
          });
    }
  }
}

/** Only the original executable's fixed sibling deployment can issue this internal host. */
export class HuntCheckerHost {
  readonly nodePath: string;
  readonly adapterRoot: string;
  readonly packageAnchor: string;
  readonly npmCli: string;
  readonly libraries: Readonly<
    Record<
      "typescript" | "eslint" | "vitest",
      Readonly<{
        entry: string;
        package: string;
      }>
    >
  >;
  readonly #facts: ReadonlyMap<string, string>;
  readonly #files: ReadonlyMap<string, z.infer<typeof fileSchema>>;
  private constructor(
    original: symbol,
    readonly root: string,
    readonly manifestSHA256: string,
    readonly nodeVersion: string,
    facts: ReadonlyMap<string, string>,
    files: ReadonlyMap<string, z.infer<typeof fileSchema>>,
    libraries: z.infer<typeof huntCheckerManifestSchema>["libraries"],
    private readonly lease?: Readonly<{
      assertCurrent: () => void;
      codeLease?: WindowsCheckerCodeLease;
    }>,
  ) {
    if (original !== token) throw new Error("checker host缺同原宿主issuer");
    this.nodePath = join(root, "runtime", process.platform === "win32" ? "node.exe" : "node");
    this.adapterRoot = join(root, "dist", "ant");
    this.packageAnchor = join(root, "package.json");
    this.npmCli = join(root, "runtime", "node_modules", "npm", "bin", "npm-cli.js");
    const paths = (name: keyof typeof libraries): Readonly<{ entry: string; package: string }> =>
      Object.freeze({
        entry: join(root, libraries[name].entry),
        package: join(root, libraries[name].package),
      });
    this.libraries = Object.freeze({
      typescript: paths("typescript"),
      eslint: paths("eslint"),
      vitest: paths("vitest"),
    });
    this.#facts = facts;
    this.#files = files;
    issued.add(this);
    Object.freeze(this);
  }
  static async open(
    expectedManifestSHA256: string,
    lease?: Readonly<{ assertCurrent: () => void; codeLease?: WindowsCheckerCodeLease }>,
  ): Promise<HuntCheckerHost> {
    lease?.assertCurrent();
    if (!sha256.safeParse(expectedManifestSHA256).success)
      throw new Error("固定checker缺构建绑定的manifest身份");
    const executable = realpathSync.native(process.execPath);
    const root = join(dirname(executable), "checker-runtime");
    if (!isAbsolute(executable) || !direct(root).isDirectory())
      throw new Error("固定checker旁置目录未确认");
    const facts = new Map<string, string>([[root, identity(direct(root))]]);
    const manifestPath = join(root, "manifest.json"),
      original = await read(manifestPath, 32 * 1024 * 1024);
    if (createHash("sha256").update(original.bytes).digest("hex") !== expectedManifestSHA256)
      throw new Error("固定checker manifest不属于该构建");
    const manifest = huntCheckerManifestSchema.parse(JSON.parse(original.bytes.toString("utf8")));
    if (manifest.platform !== process.platform || manifest.arch !== process.arch)
      throw new Error("固定checker目标OS/架构不匹配");
    const [major, minor, patch] = manifest.nodeVersion.slice(1).split(".").map(Number);
    if (!(
      major === 24 ||
      (major === 22 &&
        minor !== undefined &&
        patch !== undefined &&
        (minor > 22 || (minor === 22 && patch >= 1)))
    ))
      throw new Error("固定checker Node版本不受支持");
    const files = new Map<string, z.infer<typeof fileSchema>>();
    for (const row of manifest.files) {
      if (
        row.path.includes("\\") ||
        row.path.split("/").some((part) => !part || part === "." || part === "..") ||
        isAbsolute(row.path) ||
        !inside(root, resolve(root, row.path)) ||
        files.has(row.path)
      )
        throw new Error("固定checker文件清单路径非法或重复");
      files.set(row.path, Object.freeze(row));
    }
    const links = new Set<string>();
    for (const row of manifest.links) {
      const path = resolve(root, row.path);
      if (
        row.path.includes("\\") ||
        row.path.split("/").some((part) => !part || part === "." || part === "..") ||
        isAbsolute(row.path) ||
        !inside(root, path) ||
        path === root ||
        files.has(row.path) ||
        links.has(row.path) ||
        isAbsolute(row.target) ||
        !inside(root, resolve(dirname(path), row.target))
      )
        throw new Error("固定checker内部链接越出原部署或重复");
      links.add(row.path);
    }
    facts.set(manifestPath, original.facts);
    for (const library of Object.values(manifest.libraries))
      if (!files.has(library.entry) || !files.has(library.package))
        throw new Error("固定checker库入口不属于同原构建文件清单");
    const host = new HuntCheckerHost(
      token,
      root,
      expectedManifestSHA256,
      manifest.nodeVersion,
      facts,
      files,
      manifest.libraries,
      lease,
    );
    for (const [name, expectedName, expectedVersion] of [
      [host.packageAnchor, "@codant/core", manifest.packageVersion],
      [join(root, "runtime", "node_modules", "npm", "package.json"), "npm", manifest.npmVersion],
    ] as const) {
      direct(name);
      const metadata = await read(name, 1024 * 1024);
      host.assertFile({
        path: name,
        bytes: metadata.bytes.length,
        sha256: createHash("sha256").update(metadata.bytes).digest("hex"),
      });
      const pkg: unknown = JSON.parse(metadata.bytes.toString("utf8"));
      if (
        pkg === null ||
        typeof pkg !== "object" ||
        !("name" in pkg) ||
        pkg.name !== expectedName ||
        !("version" in pkg) ||
        pkg.version !== expectedVersion
      )
        throw new Error("固定checker部署包身份不匹配");
      facts.set(name, metadata.facts);
    }
    for (const path of [
      host.nodePath,
      host.adapterRoot,
      host.npmCli,
      ...[
        "hunt-check-bootstrap.js",
        "hunt-check-typescript.js",
        "hunt-check-eslint.js",
        "hunt-check-vitest.js",
        "hunt-check-artifact.js",
        "hunt-check-dependency-hook.js",
        "../platform.js",
        "hunt-check-vitest-setup.js",
        "hunt-check-adapter-files.js",
      ].map((name) => join(host.adapterRoot, name)),
    ]) {
      const current = direct(path);
      if (path === host.adapterRoot ? !current.isDirectory() : !current.isFile())
        throw new Error("固定checker必要实体布局缺失");
      if (path !== host.adapterRoot && !files.has(relative(root, path).split(sep).join("/")))
        throw new Error("固定checker必要实体未绑定构建来源");
      if (path === host.nodePath && process.platform !== "win32" && (current.mode & 0o111n) === 0n)
        throw new Error("固定checker Node不可执行");
      facts.set(path, identity(current));
    }
    host.assertCurrent();
    return host;
  }
  static assert(host: HuntCheckerHost): void {
    if (!issued.has(host)) throw new Error("checker host不是原宿主发行对象");
    host.assertCurrent();
  }
  assertCurrent(): void {
    if (!issued.has(this)) throw new Error("checker host缺原发行身份");
    this.lease?.assertCurrent();
    this.lease?.codeLease?.assertCurrent();
    for (const [path, expected] of this.#facts)
      if (identity(direct(path)) !== expected) throw new Error("固定checker原布局/元数据已变化");
  }
  originalWindowsCodeLease(): WindowsCheckerCodeLease | undefined {
    this.assertCurrent();
    const original = this.lease?.codeLease;
    if (original !== undefined) {
      original.assertCurrent();
      const domain = original.describe();
      if (domain.root !== this.root || domain.manifestSHA256 !== this.manifestSHA256)
        throw new Error("checker Host与原生代码域不是同一构建来源");
    }
    return original;
  }
  assertFile(fact: Pick<HuntCheckInput, "path" | "bytes" | "sha256">): void {
    this.assertCurrent();
    const key = relative(this.root, fact.path).split(sep).join("/"),
      expected = this.#files.get(key);
    if (
      !inside(this.root, fact.path) ||
      expected === undefined ||
      expected.bytes !== fact.bytes ||
      expected.sha256 !== fact.sha256 ||
      Number(direct(fact.path).mode) !== expected.mode
    )
      throw new Error("固定checker实际文件与构建来源清单不匹配");
  }
}
