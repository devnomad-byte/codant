/** Attachment provenance stays in host history; pixels are loaded only for selected requests. */
import { mkdir, lstat, realpath } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute, sep } from "node:path";
import type { Stats } from "node:fs";

import type { ImagePart } from "../model/image.js";
import { mimeExtension } from "../model/image.js";
import { validateImage } from "../model/image-validation.js";
import { imageReferenceSchema } from "../context/image-reference-schema.js";
import type { ImageReference } from "../context/image-reference-schema.js";
import { ImageFiles } from "./image-files.js";

/** Legacy callers retain their three factual fields; newly saved images have explicit provenance. */
export interface StoredImage {
  readonly file: string;
  readonly mime: string;
  readonly sizeBytes: number;
}
export interface ImageAttachmentOwner {
  readonly files: ImageFiles;
  readonly scope: object;
  readonly signal?: AbortSignal;
}
function ownerOrNew(owner?: ImageAttachmentOwner): ImageAttachmentOwner {
  return owner ?? { files: new ImageFiles(), scope: {} };
}
function inside(root: string, path: string): boolean {
  const value = relative(root, path);
  return value !== ".." && !value.startsWith(".." + sep) && !isAbsolute(value);
}

export function attachmentsDir(sessionId: string, historyDirectory?: string): string {
  imageReferenceSchema.parse({
    version: 0,
    sourceSessionId: sessionId,
    file: "00000000.png",
    mime: "image/png",
    sizeBytes: 1,
  });
  const base =
    historyDirectory !== undefined
      ? resolve(historyDirectory, "attachments")
      : resolve(process.env.CODANT_DATA_DIR ?? join(homedir(), ".codant"), "attachments");
  return join(base, sessionId);
}

interface AttachmentDirectory {
  readonly path: string;
  readonly rootStat: Stats;
  readonly directoryStat: Stats;
}
async function ordinaryDirectory(path: string, create: boolean): Promise<Stats> {
  let current: Stats | undefined;
  try {
    current = await lstat(path);
  } catch (cause) {
    if (
      cause === null ||
      typeof cause !== "object" ||
      !("code" in cause) ||
      cause.code !== "ENOENT"
    )
      throw cause;
  }
  if (current !== undefined) {
    if (!current.isDirectory() || current.isSymbolicLink())
      throw new Error("图片目录不是原普通目录，不允许沿链接创建附件。");
    return current;
  }
  if (!create) throw new Error("图片附件目录不存在：" + path);
  const parent = dirname(path);
  if (parent === path) throw new Error("可信图片根目录不存在。");
  const originalParent = await ordinaryDirectory(parent, true);
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (cause) {
    if (
      cause === null ||
      typeof cause !== "object" ||
      !("code" in cause) ||
      cause.code !== "EEXIST"
    )
      throw cause;
  }
  const afterParent = await ordinaryDirectory(parent, false);
  if (originalParent.dev !== afterParent.dev || originalParent.ino !== afterParent.ino)
    throw new Error("原图片父目录在创建期间变化，未采用附件来源。");
  return ordinaryDirectory(path, false);
}
async function attachmentDirectory(
  sessionId: string,
  historyDirectory: string | undefined,
  create: boolean,
): Promise<AttachmentDirectory> {
  const requested = attachmentsDir(sessionId, historyDirectory);
  const base = dirname(requested);
  await ordinaryDirectory(dirname(base), create);
  const rootStat = await ordinaryDirectory(base, create),
    directoryStat = await ordinaryDirectory(requested, create);
  if (
    !rootStat.isDirectory() ||
    rootStat.isSymbolicLink() ||
    !directoryStat.isDirectory() ||
    directoryStat.isSymbolicLink()
  )
    throw new Error("图片附件目录须为原普通目录，不允许链接来源。");
  const root = await realpath(base),
    directory = await realpath(requested);
  if (!inside(root, directory)) throw new Error("图片附件来源越过原attachments目录。");
  return { path: directory, rootStat, directoryStat };
}
function sameDirectory(before: AttachmentDirectory, after: AttachmentDirectory): boolean {
  return (
    before.path === after.path &&
    before.rootStat.dev === after.rootStat.dev &&
    before.rootStat.ino === after.rootStat.ino &&
    before.directoryStat.dev === after.directoryStat.dev &&
    before.directoryStat.ino === after.directoryStat.ino
  );
}

/** Exclusive publication, durable bytes, original close, then a factual reference. */
export async function persistImage(
  sessionId: string,
  image: ImagePart,
  historyDirectory?: string,
  originalOwner?: ImageAttachmentOwner,
): Promise<Extract<ImageReference, { version: 1 }>> {
  const owner = ownerOrNew(originalOwner);
  owner.signal?.throwIfAborted();
  owner.files.assertSettled(owner.scope);
  const bytes = validateImage(image);
  const file = randomUUID() + "." + mimeExtension(image.mime);
  const directory = await attachmentDirectory(sessionId, historyDirectory, true);
  await owner.files.write(join(directory.path, file), bytes, owner.scope, owner.signal);
  if (!sameDirectory(directory, await attachmentDirectory(sessionId, historyDirectory, false)))
    throw new Error("图片附件目录在保存期间变化；本轮未采用附件引用。");
  const reference = {
    version: 1 as const,
    sourceSessionId: sessionId,
    file,
    mime: image.mime,
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    ...(image.detail !== undefined ? { detail: image.detail } : {}),
  };
  imageReferenceSchema.parse(reference);
  return Object.freeze(reference);
}

/** Missing or damaged selected images are explicit failures, never a claim that pixels were seen. */
export async function loadImage(
  sessionId: string,
  stored: StoredImage | ImageReference,
  historyDirectory?: string,
  originalOwner?: ImageAttachmentOwner,
): Promise<ImagePart> {
  const reference = imageReferenceSchema.parse(
    "version" in stored
      ? stored
      : {
          ...stored,
          version: 0,
          sourceSessionId: sessionId,
          ...(historyDirectory !== undefined ? { storage: "history" } : {}),
        },
  );
  const owner = ownerOrNew(originalOwner);
  owner.signal?.throwIfAborted();
  const legacyDirectory =
    reference.version === 0 && reference.storage !== "history"
      ? historyDirectory === undefined
        ? undefined
        : resolve(historyDirectory, "..")
      : historyDirectory;
  const directory =
    reference.version === 0 && reference.storage !== "history" && legacyDirectory !== undefined
      ? await attachmentDirectory(reference.sourceSessionId, legacyDirectory, false)
      : await attachmentDirectory(reference.sourceSessionId, historyDirectory, false);
  const path = join(directory.path, reference.file);
  const actual = await realpath(path);
  if (actual !== path || !inside(directory.path, actual))
    throw new Error("图片附件链接或来源不匹配：" + reference.file);
  const bytes = await owner.files.read(path, owner.scope, owner.signal);
  if (
    bytes.byteLength !== reference.sizeBytes ||
    (reference.version === 1 &&
      createHash("sha256").update(bytes).digest("hex") !== reference.sha256)
  )
    throw new Error("图片附件大小或摘要不符，模型未见图：" + reference.file);
  if (
    !sameDirectory(
      directory,
      await attachmentDirectory(reference.sourceSessionId, legacyDirectory, false),
    )
  )
    throw new Error("图片附件来源在读取期间变化：" + reference.file);
  const image: ImagePart = {
    type: "image",
    mime: reference.mime,
    dataB64: bytes.toString("base64"),
    ...(reference.detail !== undefined ? { detail: reference.detail } : {}),
  };
  validateImage(image);
  return image;
}

export function persistedText(text: string, images: readonly StoredImage[]): string {
  if (images.length === 0) return text;
  return (
    text +
    "\n" +
    images
      .map((image) => {
        const size =
          image.sizeBytes < 1024
            ? `${image.sizeBytes}B`
            : `${Math.round(image.sizeBytes / 1024)}KB`;
        return `[图片：${image.file}（${size}）]`;
      })
      .join("\n")
  );
}
