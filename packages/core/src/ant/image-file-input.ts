import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import type { ImagePart } from "../model/image.js";
import { detectImageMime } from "../model/image-validation.js";
import type { ImageFiles } from "./image-files.js";

class ImageWorkspaceBoundaryError extends Error {
  constructor(
    message: string,
    readonly asciiMessage: string,
  ) {
    super(message);
  }
}

function inside(root: string, path: string): boolean {
  const name = relative(root, path);
  return name.length > 0 && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}

/** Windows Explorer's copied path may include one pair of surrounding quotes. */
export function imageCommandPath(source: string): string {
  if (process.platform !== "win32" || !source.includes('"')) return source;
  if (
    source.length < 3 ||
    !source.startsWith('"') ||
    !source.endsWith('"') ||
    source.slice(1, -1).includes('"')
  )
    throw new Error("图片路径的双引号不完整或位置无效；请检查路径，原稿保留。");
  return source.slice(1, -1);
}

/** Local client acquisition only; the original session still performs model and attachment checks. */
export async function readWorkspaceImage(
  files: ImageFiles,
  scope: object,
  workspaceRoot: string,
  source: string,
  signal?: AbortSignal,
): Promise<ImagePart> {
  signal?.throwIfAborted();
  if (!source || source.includes("\0")) throw new Error("请输入当前工作区内的图片路径。");
  const root = await realpath(workspaceRoot);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("图片工作区来源无效。");
  const candidate = resolve(root, source);
  if (!inside(root, candidate))
    throw new ImageWorkspaceBoundaryError(
      "图片路径必须在当前工作区内。",
      "The image path must be inside the current workspace.",
    );
  const target = await realpath(candidate);
  if (!inside(root, target))
    throw new ImageWorkspaceBoundaryError(
      "图片链接目标越出当前工作区。",
      "The image link target must be inside the current workspace.",
    );
  const expected = await lstat(target, { bigint: true });
  if (!expected.isFile() || expected.isSymbolicLink()) throw new Error("图片来源必须为普通文件。");
  if ((await realpath(workspaceRoot)) !== root || (await realpath(candidate)) !== target)
    throw new Error("图片工作区或路径来源已变化，请重试。");
  const raw = await files.read(target, scope, signal, expected);
  if ((await realpath(workspaceRoot)) !== root || (await realpath(candidate)) !== target)
    throw new Error("图片读取期间路径来源已变化；本轮未添加图片。");
  signal?.throwIfAborted();
  const mime = detectImageMime(raw);
  if (mime === undefined)
    throw new Error("只支持有效 PNG/JPEG/静态GIF/WebP图片，不能按扩展名猜测。");
  return { type: "image", mime, dataB64: raw.toString("base64") };
}
