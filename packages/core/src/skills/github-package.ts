import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { z } from "zod";

import {
  makeSkillBundle,
  SKILL_PACKAGE_LIMITS,
  skillAssetDigest,
  skillBundleDocument,
  SkillPackageError,
  validSkillPackagePath,
} from "./bundle.js";
import type { SkillBundle, SkillPackageEntry } from "./bundle.js";

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const relativePath = z.string().refine(validSkillPackagePath);
const sourcePath = z.string().refine((value) => value === "" || validSkillPackagePath(value));
const repository = z
  .string()
  .max(201)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const reference = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value));

export const GithubSkillImportInputSchema = z
  .object({
    version: z.literal(1),
    actionId: uuid,
    workspaceRoot: z.string().min(1).max(4096),
    repo: repository,
    ref: reference,
    path: sourcePath,
    // Host-issued descriptive identity; the original parent OS binding grants access.
    network: z
      .object({ mode: z.enum(["proxy", "full"]), ownerId: uuid, policyId: digest })
      .strict()
      .optional(),
    token: z
      .string()
      .min(1)
      .max(16384)
      .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value))
      .optional(),
  })
  .strict();
export type GithubSkillImportInput = z.infer<typeof GithubSkillImportInputSchema>;

export const GithubSkillImportManifestSchema = z
  .object({
    version: z.literal(1),
    actionId: uuid,
    repo: repository,
    ref: reference,
    path: sourcePath,
    commit: sha,
    bundleVersion: digest,
    entries: z
      .array(
        z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("directory"), path: relativePath }).strict(),
          z
            .object({
              kind: z.literal("file"),
              path: relativePath,
              bytes: z.number().int().min(0).max(SKILL_PACKAGE_LIMITS.fileBytes),
              digest,
              executable: z.boolean(),
              gitSha: sha,
            })
            .strict(),
        ]),
      )
      .min(1)
      .max(SKILL_PACKAGE_LIMITS.entries),
  })
  .strict();
export type GithubSkillImportManifest = z.infer<typeof GithubSkillImportManifestSchema>;
export const GithubSkillImportReceiptSchema = z
  .object({
    version: z.literal(1),
    actionId: uuid,
    commit: sha,
    manifestDigest: digest,
    count: z.number().int().min(1).max(SKILL_PACKAGE_LIMITS.entries),
    bytes: z.number().int().min(0).max(SKILL_PACKAGE_LIMITS.totalBytes),
    stageRelativePath: z.string().regex(/^\.codant-skill-imports\/[0-9a-f-]{36}\/package$/),
  })
  .strict()
  .refine(
    (value) => value.stageRelativePath === ".codant-skill-imports/" + value.actionId + "/package",
  );
export type GithubSkillImportReceipt = z.infer<typeof GithubSkillImportReceiptSchema>;
export interface GithubSkillPackage {
  readonly bundle: SkillBundle;
  readonly manifest: GithubSkillImportManifest;
}

const TreeSchema = z.object({
  sha,
  truncated: z.literal(false),
  tree: z
    .array(
      z.object({
        path: z.string().min(1).max(1024),
        mode: z.string(),
        type: z.string(),
        sha,
        size: z.number().int().nonnegative().optional(),
      }),
    )
    .max(4096),
});
const CommitSchema = z.object({ sha, commit: z.object({ tree: z.object({ sha }) }) });
const BlobSchema = z.object({
  sha,
  size: z.number().int().nonnegative().max(SKILL_PACKAGE_LIMITS.fileBytes),
  encoding: z.literal("base64"),
  content: z.string(),
});

/** This validates the original sandbox's loopback HTTP CONNECT proxy, never an arbitrary endpoint. */
export function skillImportProxy(environment: NodeJS.ProcessEnv): string {
  if (
    Object.entries(environment).some(
      ([key, value]) => /^NO_PROXY$/i.test(key) && value !== undefined && value !== "",
    )
  )
    throw new SkillPackageError("proxy-bypass");
  const proxy = environment.HTTPS_PROXY;
  if (
    !proxy ||
    environment.HTTP_PROXY !== proxy ||
    Object.entries(environment).some(
      ([key, value]) =>
        /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)$/i.test(key) && value !== undefined && value !== proxy,
    )
  )
    throw new SkillPackageError("proxy-unavailable");
  const parsed = new URL(proxy);
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    !parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  )
    throw new SkillPackageError("proxy-invalid");
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new SkillPackageError("proxy-invalid");
  return parsed.origin;
}

class GithubTransfer {
  private requests = 0;
  private transferred = 0;
  constructor(
    private readonly input: GithubSkillImportInput,
    private readonly proxy: string | undefined,
    private readonly signal: AbortSignal,
  ) {}
  async json(path: string): Promise<unknown> {
    this.signal.throwIfAborted();
    if (++this.requests > 512) throw new SkillPackageError("request-limit");
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new SkillPackageError("request-timeout")), 15000);
    const signal = AbortSignal.any([this.signal, timeout.signal]);
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let primary: unknown;
    try {
      const options: RequestInit & { proxy?: string; verbose?: boolean; keepalive?: boolean } = {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "codant-skill-importer-v1",
          "Accept-Encoding": "identity",
          Connection: "close",
          ...(this.input.token ? { Authorization: "Bearer " + this.input.token } : {}),
        },
        ...(process.versions["bun"] !== undefined
          ? {
              ...(this.proxy === undefined ? {} : { proxy: this.proxy }),
              verbose: false,
              keepalive: false,
            }
          : {}),
      };
      response = await fetch("https://api.github.com" + path, options);
      signal.throwIfAborted();
      if (response.status !== 200)
        throw new SkillPackageError(
          response.status === 401
            ? "github-unauthorized"
            : response.status === 403
              ? "github-forbidden"
              : response.status >= 300 && response.status < 400
                ? "github-redirect"
                : "github-http",
        );
      if (
        response.headers.get("content-encoding") &&
        response.headers.get("content-encoding") !== "identity"
      )
        throw new SkillPackageError("response-encoding");
      const declared = response.headers.get("content-length");
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > 2 * 1024 * 1024))
        throw new SkillPackageError("response-limit");
      if (response.body === null) throw new SkillPackageError("response-incomplete");
      reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let bytes = 0;
      for (;;) {
        signal.throwIfAborted();
        const part = await reader.read();
        signal.throwIfAborted();
        if (part.done) break;
        bytes += part.value.byteLength;
        this.transferred += part.value.byteLength;
        if (bytes > 2 * 1024 * 1024 || this.transferred > 16 * 1024 * 1024)
          throw new SkillPackageError("transfer-limit");
        chunks.push(Buffer.from(part.value));
      }
      if (declared !== null && Number(declared) !== bytes)
        throw new SkillPackageError("response-incomplete");
      return JSON.parse(
        new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
          Buffer.concat(chunks, bytes),
        ),
      ) as unknown;
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      clearTimeout(timer);
      try {
        if (reader !== undefined) await reader.cancel();
        else if (response?.body !== null && response?.body !== undefined)
          await response.body.cancel();
      } catch (closeError) {
        if (primary !== undefined)
          throw new AggregateError([primary, closeError], "GitHub response close unconfirmed");
        throw closeError;
      } finally {
        reader?.releaseLock();
      }
    }
  }
}

/** Called only by the fixed sandbox entry; no host fetch fallback or executable repository content. */
export async function fetchGithubSkillPackage(
  input: GithubSkillImportInput,
  proxy: string | undefined,
  signal: AbortSignal,
): Promise<GithubSkillPackage> {
  if ((proxy === undefined) !== (input.network?.mode === "full"))
    throw new SkillPackageError("network-mode-mismatch");
  const transfer = new GithubTransfer(input, proxy, signal);
  const repositoryPath = "/repos/" + input.repo.split("/").map(encodeURIComponent).join("/");
  const commitResult = CommitSchema.safeParse(
    await transfer.json(repositoryPath + "/commits/" + encodeURIComponent(input.ref)),
  );
  if (!commitResult.success) throw new SkillPackageError("commit-invalid");
  const commit = commitResult.data.sha;
  let observedEntries = 0;
  async function tree(object: string) {
    const result = TreeSchema.safeParse(
      await transfer.json(repositoryPath + "/git/trees/" + object),
    );
    if (!result.success || result.data.sha !== object)
      throw new SkillPackageError("tree-invalid-or-truncated");
    observedEntries += result.data.tree.length;
    if (observedEntries > 4096) throw new SkillPackageError("tree-limit");
    const names = new Set<string>();
    for (const entry of result.data.tree) {
      if (
        entry.path.includes("/") ||
        /[\p{Cc}\p{Cs}]/u.test(entry.path) ||
        Buffer.byteLength(entry.path) > 1024 ||
        names.has(entry.path)
      )
        throw new SkillPackageError("tree-path-invalid");
      names.add(entry.path);
    }
    return result.data.tree;
  }
  let root = commitResult.data.commit.tree.sha;
  for (const component of input.path === "" ? [] : input.path.split("/")) {
    const selected = (await tree(root)).find((entry) => entry.path === component);
    if (!selected || selected.mode !== "040000" || selected.type !== "tree")
      throw new SkillPackageError("source-directory-invalid");
    root = selected.sha;
  }
  const entries: SkillPackageEntry[] = [];
  const gitShas = new Map<string, string>();
  let bytes = 0;
  async function visit(object: string, prefix: string): Promise<void> {
    for (const entry of await tree(object)) {
      signal.throwIfAborted();
      const path = prefix + entry.path;
      if (!validSkillPackagePath(path) || entries.length >= SKILL_PACKAGE_LIMITS.entries)
        throw new SkillPackageError("entry-or-path-limit");
      if (entry.type === "tree" && entry.mode === "040000") {
        entries.push({ kind: "directory", path });
        await visit(entry.sha, path + "/");
      } else if (entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755")) {
        if (
          entry.size === undefined ||
          entry.size > SKILL_PACKAGE_LIMITS.fileBytes ||
          bytes + entry.size > SKILL_PACKAGE_LIMITS.totalBytes
        )
          throw new SkillPackageError("package-limit");
        const blob = BlobSchema.safeParse(
          await transfer.json(repositoryPath + "/git/blobs/" + entry.sha),
        );
        if (!blob.success || blob.data.sha !== entry.sha || blob.data.size !== entry.size)
          throw new SkillPackageError("blob-invalid");
        const encoded = blob.data.content.replace(/[\r\n]/g, "");
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
          throw new SkillPackageError("blob-base64-invalid");
        const content = Buffer.from(encoded, "base64");
        const objectSha = createHash("sha1")
          .update("blob " + content.length + "\0")
          .update(content)
          .digest("hex");
        if (
          content.length !== entry.size ||
          content.toString("base64") !== encoded ||
          objectSha !== entry.sha
        )
          throw new SkillPackageError("blob-identity-invalid");
        bytes += content.length;
        entries.push({ kind: "file", path, content, executable: entry.mode === "100755" });
        gitShas.set(path, entry.sha);
      } else throw new SkillPackageError("unsupported-git-entry");
    }
  }
  await visit(root, "");
  signal.throwIfAborted();
  const bundle = makeSkillBundle(entries);
  if (!skillBundleDocument(bundle).ok) throw new SkillPackageError("skill-document-invalid");
  const manifest = GithubSkillImportManifestSchema.parse({
    version: 1,
    actionId: input.actionId,
    repo: input.repo,
    ref: input.ref,
    path: input.path,
    commit,
    bundleVersion: bundle.version,
    entries: bundle.entries.map((entry) =>
      entry.kind === "directory"
        ? { kind: entry.kind, path: entry.path }
        : {
            kind: entry.kind,
            path: entry.path,
            bytes: entry.content.length,
            digest: skillAssetDigest(entry.content),
            executable: entry.executable,
            gitSha: gitShas.get(entry.path),
          },
    ),
  });
  return Object.freeze({ bundle, manifest });
}

/** The fixed child writes only its new action directory. Failed or cancelled materials remain. */
export async function materializeGithubSkillPackage(
  input: GithubSkillImportInput,
  result: GithubSkillPackage,
  signal: AbortSignal,
): Promise<GithubSkillImportReceipt> {
  signal.throwIfAborted();
  if (!isAbsolute(input.workspaceRoot)) throw new SkillPackageError("workspace-invalid");
  const root = await realpath(input.workspaceRoot);
  signal.throwIfAborted();
  const current = await realpath(process.cwd());
  signal.throwIfAborted();
  if (root !== current) throw new SkillPackageError("workspace-mismatch");
  const directories = new Map<string, BigIntStats>();
  async function remember(path: string): Promise<void> {
    signal.throwIfAborted();
    const stat = await lstat(path, { bigint: true });
    signal.throwIfAborted();
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new SkillPackageError("stage-boundary");
    const canonical = await realpath(path);
    signal.throwIfAborted();
    if (canonical !== path) throw new SkillPackageError("stage-boundary");
    directories.set(path, stat);
  }
  async function guard(): Promise<void> {
    for (const [path, identity] of directories) {
      signal.throwIfAborted();
      const actual = await lstat(path, { bigint: true });
      signal.throwIfAborted();
      if (
        !actual.isDirectory() ||
        actual.isSymbolicLink() ||
        actual.dev !== identity.dev ||
        actual.ino !== identity.ino
      )
        throw new SkillPackageError("stage-changed");
    }
  }
  await remember(root);
  const base = join(root, ".codant-skill-imports");
  await guard();
  try {
    await mkdir(base, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  await guard();
  await remember(base);
  const action = join(base, input.actionId);
  await guard();
  await mkdir(action, { mode: 0o700 });
  await guard();
  await remember(action);
  const packageRoot = join(action, "package");
  await guard();
  await mkdir(packageRoot, { mode: 0o700 });
  await guard();
  await remember(packageRoot);
  for (const entry of result.bundle.entries) {
    if (entry.kind !== "directory") continue;
    const target = join(packageRoot, ...entry.path.split("/"));
    await guard();
    await mkdir(target, { mode: 0o700 });
    await guard();
    await remember(target);
  }
  async function writeExclusive(path: string, bytes: Buffer, executable: boolean): Promise<void> {
    await guard();
    let handle: FileHandle | undefined;
    let primary: unknown;
    let identity: BigIntStats | undefined;
    try {
      handle = await open(path, "wx", executable ? 0o700 : 0o600);
      signal.throwIfAborted();
      await guard();
      identity = await handle.stat({ bigint: true });
      signal.throwIfAborted();
      if (!identity.isFile()) throw new SkillPackageError("stage-file-invalid");
      let offset = 0;
      while (offset < bytes.length) {
        await guard();
        const target = await lstat(path, { bigint: true });
        signal.throwIfAborted();
        if (
          !target.isFile() ||
          target.isSymbolicLink() ||
          target.dev !== identity.dev ||
          target.ino !== identity.ino
        )
          throw new SkillPackageError("stage-file-changed");
        const written = await handle.write(
          bytes,
          offset,
          Math.min(8192, bytes.length - offset),
          offset,
        );
        signal.throwIfAborted();
        await guard();
        if (written.bytesWritten <= 0) throw new SkillPackageError("stage-write-incomplete");
        offset += written.bytesWritten;
      }
      await guard();
      const observed = await handle.stat({ bigint: true });
      signal.throwIfAborted();
      if (
        observed.dev !== identity.dev ||
        observed.ino !== identity.ino ||
        observed.size !== BigInt(bytes.length)
      )
        throw new SkillPackageError("stage-write-incomplete");
      identity = observed;
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      if (handle !== undefined) {
        try {
          await handle.close();
        } catch (closeError) {
          if (primary !== undefined)
            throw new AggregateError([primary, closeError], "Skill import close unconfirmed");
          throw closeError;
        }
      }
    }
    await guard();
    const after = await lstat(path, { bigint: true });
    signal.throwIfAborted();
    if (
      identity === undefined ||
      !after.isFile() ||
      after.isSymbolicLink() ||
      after.dev !== identity.dev ||
      after.ino !== identity.ino ||
      after.size !== identity.size ||
      after.mtimeNs !== identity.mtimeNs ||
      after.ctimeNs !== identity.ctimeNs
    )
      throw new SkillPackageError("stage-file-changed");
  }
  for (const entry of result.bundle.entries) {
    if (entry.kind === "file")
      await writeExclusive(
        join(packageRoot, ...entry.path.split("/")),
        entry.content,
        entry.executable,
      );
  }
  const manifest = Buffer.from(JSON.stringify(result.manifest) + "\n");
  if (manifest.length > 512 * 1024) throw new SkillPackageError("manifest-limit");
  await writeExclusive(join(action, "manifest.json"), manifest, false);
  await guard();
  return GithubSkillImportReceiptSchema.parse({
    version: 1,
    actionId: input.actionId,
    commit: result.manifest.commit,
    manifestDigest: skillAssetDigest(manifest),
    count: result.bundle.entries.length,
    bytes: result.bundle.bytes,
    stageRelativePath: ".codant-skill-imports/" + input.actionId + "/package",
  });
}

async function importStdin(signal: AbortSignal): Promise<GithubSkillImportInput> {
  if (process.stdin.isTTY) throw new SkillPackageError("stdin-required");
  const chunks: Buffer[] = [];
  let bytes = 0;
  const aborted = () => process.stdin.destroy(new SkillPackageError("import-timeout"));
  signal.addEventListener("abort", aborted, { once: true });
  try {
    for await (const part of process.stdin) {
      signal.throwIfAborted();
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part as string);
      bytes += chunk.length;
      if (bytes > 65536) throw new SkillPackageError("stdin-limit");
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    const text = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(chunks, bytes),
    );
    if (text.includes("\0")) throw new SkillPackageError("stdin-invalid");
    const result = GithubSkillImportInputSchema.safeParse(JSON.parse(text) as unknown);
    if (!result.success) throw new SkillPackageError("stdin-invalid");
    return result.data;
  } finally {
    signal.removeEventListener("abort", aborted);
  }
}

/** Safe to import. Only the exact Node sidecar or the explicitly wired Bun CLI invokes this entry. */
export async function runSkillGithubImporterEntry(): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new SkillPackageError("import-timeout")), 120000);
  try {
    if (
      process.env.CODEANT_HOOK_EVENT !== "skill-import" ||
      !process.env.CODEANT_SESSION_ID ||
      process.env.NODE_OPTIONS ||
      process.env.NODE_TLS_REJECT_UNAUTHORIZED ||
      process.env.NODE_DEBUG ||
      process.env.BUN_OPTIONS
    )
      throw new SkillPackageError("entry-untrusted");
    const bun = process.versions["bun"] !== undefined;
    const version = process.versions.node.split(".").map(Number);
    if (
      !bun &&
      (!process.execArgv.includes("--use-env-proxy") ||
        version[0] === undefined ||
        version[1] === undefined ||
        version[2] === undefined ||
        version[0] < 22 ||
        version[0] >= 25 ||
        (version[0] === 22 && (version[1] < 22 || (version[1] === 22 && version[2] < 1))))
    )
      throw new SkillPackageError("node-proxy-unavailable");
    const input = await importStdin(controller.signal);
    let proxy: string | undefined;
    if (input.network?.mode === "full") {
      if (
        Object.entries(process.env).some(
          ([key, value]) =>
            /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key) &&
            value !== undefined &&
            value !== "",
        )
      )
        throw new SkillPackageError("proxy-conflict");
    } else proxy = skillImportProxy(process.env);
    if (!isAbsolute(input.workspaceRoot)) throw new SkillPackageError("workspace-invalid");
    const workspace = await realpath(input.workspaceRoot);
    controller.signal.throwIfAborted();
    const current = await realpath(process.cwd());
    controller.signal.throwIfAborted();
    if (workspace !== current) throw new SkillPackageError("workspace-mismatch");
    const result = await fetchGithubSkillPackage(input, proxy, controller.signal);
    const receipt = await materializeGithubSkillPackage(input, result, controller.signal);
    controller.signal.throwIfAborted();
    const output = JSON.stringify(receipt) + "\n";
    if (Buffer.byteLength(output) > 8192) throw new SkillPackageError("receipt-limit");
    await new Promise<void>((resolve, reject) =>
      process.stdout.write(output, (error) =>
        error ? reject(new SkillPackageError("stdout-unconfirmed")) : resolve(),
      ),
    );
  } catch (error) {
    process.exitCode = 1;
    const code =
      error instanceof SkillPackageError
        ? error.code
        : controller.signal.aborted
          ? "import-timeout"
          : "import-unconfirmed";
    await new Promise<void>((resolve, reject) =>
      process.stderr.write("Skill import refused: " + code + "\n", (failure) =>
        failure ? reject(new SkillPackageError("stderr-unconfirmed")) : resolve(),
      ),
    );
  } finally {
    clearTimeout(timer);
  }
}
