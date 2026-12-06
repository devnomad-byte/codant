/**
 * 图片输入 IR：文字/图片按原顺序保留；纯字符串快路径零破坏。
 * 真实性与预算校验在采集/整组护栏及真实 wire 派发前复用。
 */
import { detectImageMime, validateImage } from "./image-validation.js";

export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export type ImageDetail = "auto" | "low" | "high" | "original";

export interface ImagePart {
  readonly type: "image";
  readonly mime: ImageMime;
  /** 裸 base64；无 data: 前缀，wire 层各自包装。 */
  readonly dataB64: string;
  /** wire 原生 detail；不支持的厂商明确拒绝非 auto。 */
  readonly detail?: ImageDetail;
}

export interface TextPart {
  readonly type: "text";
  readonly text: string;
}

export type UserContent = string | readonly (TextPart | ImagePart)[];

export const MAX_IMAGES_PER_MESSAGE = 4;
/** decoded 字节口径；base64 上限须包含 padding。 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES_BYTES = MAX_IMAGES_PER_MESSAGE * MAX_IMAGE_BYTES;
export const MAX_IMAGE_B64_CHARS = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);

export function isImagePart(part: TextPart | ImagePart): part is ImagePart {
  return part.type === "image";
}

/** 纯文本投影：图片像素没有由该投影解读。 */
export function contentText(content: UserContent): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "[图片]")).join("\n");
}

/** 原顺序完整提取；预算与验证由 guardImages/派发门负责。 */
export function contentImages(content: UserContent): readonly ImagePart[] {
  if (typeof content === "string") return [];
  return content.filter(isImagePart);
}

export function imageDataUri(image: ImagePart): string {
  return "data:" + image.mime + ";base64," + image.dataB64;
}

export function mimeExtension(mime: ImageMime): string {
  if (mime === "image/png") return "png";
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/gif") return "gif";
  return "webp";
}

/** 保原 filename 形参；识别只依据真实字节，不以扩展名授予格式。 */
export function inferImageMime(bytes: Uint8Array, filename: string): ImageMime | undefined {
  void filename;
  return detectImageMime(bytes);
}

/** 原返回形状兼容；任何错误都拒绝整组，不生成少图请求。 */
export function guardImages(images: readonly ImagePart[]): {
  readonly kept: readonly ImagePart[];
  readonly errors: string[];
} {
  if (images.length > MAX_IMAGES_PER_MESSAGE)
    return { kept: [], errors: ["单轮最多 " + MAX_IMAGES_PER_MESSAGE + " 张图片；整组未发送。"] };
  const errors: string[] = [];
  let total = 0;
  for (const [index, image] of images.entries()) {
    try {
      total += validateImage(image).byteLength;
    } catch (error) {
      errors.push(
        "图片 " + (index + 1) + "：" + (error instanceof Error ? error.message : "图片校验失败"),
      );
    }
  }
  if (total > MAX_IMAGES_BYTES) errors.push("整组 decoded 超过 20MiB；整组未发送。");
  return { kept: errors.length ? [] : [...images], errors };
}
