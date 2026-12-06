import type { ImageMime, ImagePart } from "./image.js";

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_BASE64 = 4 * Math.ceil(MAX_BYTES / 3);

function uint32(bytes: Uint8Array, at: number, little = false): number {
  return little
    ? (bytes[at] as number) +
        (bytes[at + 1] as number) * 256 +
        (bytes[at + 2] as number) * 65536 +
        (bytes[at + 3] as number) * 16777216
    : (bytes[at] as number) * 16777216 +
        (bytes[at + 1] as number) * 65536 +
        (bytes[at + 2] as number) * 256 +
        (bytes[at + 3] as number);
}
function ascii(bytes: Uint8Array, at: number, size: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + size));
}

function png(bytes: Uint8Array): boolean {
  if (bytes.length < 57 || ![137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n))
    return false;
  if (uint32(bytes, 8) !== 13 || ascii(bytes, 12, 4) !== "IHDR") return false;
  if (!uint32(bytes, 16) || !uint32(bytes, 20)) return false;
  const depths: Readonly<Record<number, readonly number[]>> = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  };
  if (
    !depths[bytes[25] as number]?.includes(bytes[24] as number) ||
    bytes[26] !== 0 ||
    bytes[27] !== 0 ||
    (bytes[28] !== 0 && bytes[28] !== 1)
  )
    return false;
  let data = 0;
  let palette = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const size = uint32(bytes, at);
    const type = ascii(bytes, at + 4, 4);
    if (size > bytes.length - at - 12 || !/^[A-Za-z]{4}$/.test(type)) return false;
    if ((at !== 8 && type === "IHDR") || type === "acTL") return false;
    if (type === "PLTE") {
      if (!size || size > 768 || size % 3 !== 0 || data) return false;
      palette = true;
    }
    if (type === "IDAT") data += size;
    if (type === "IEND")
      return size === 0 && at + 12 === bytes.length && data > 0 && (bytes[25] !== 3 || palette);
    at += size + 12;
  }
  return false;
}

function jpeg(bytes: Uint8Array): boolean {
  if (
    bytes.length < 16 ||
    bytes[0] !== 255 ||
    bytes[1] !== 216 ||
    bytes.at(-2) !== 255 ||
    bytes.at(-1) !== 217
  )
    return false;
  let frame = false;
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at++] !== 255) return false;
    while (bytes[at] === 255) at++;
    const marker = bytes[at++];
    if (marker === undefined || marker === 0 || marker === 216 || marker === 217) return false;
    if (marker === 1) continue;
    const size = (bytes[at] as number) * 256 + (bytes[at + 1] as number);
    if (size < 2 || at + size > bytes.length - 2) return false;
    if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
      const components = bytes[at + 7] as number;
      if (
        size !== 8 + 3 * components ||
        !components ||
        components > 4 ||
        ![8, 12, 16].includes(bytes[at + 2] as number) ||
        !((bytes[at + 3] as number) * 256 + (bytes[at + 4] as number)) ||
        !((bytes[at + 5] as number) * 256 + (bytes[at + 6] as number))
      )
        return false;
      frame = true;
    }
    if (marker === 218)
      return frame && size === 6 + 2 * (bytes[at + 2] as number) && at + size < bytes.length - 2;
    at += size;
  }
  return false;
}

function gif(bytes: Uint8Array): boolean {
  if (
    bytes.length < 20 ||
    !["GIF87a", "GIF89a"].includes(ascii(bytes, 0, 6)) ||
    !((bytes[6] as number) + (bytes[7] as number) * 256) ||
    !((bytes[8] as number) + (bytes[9] as number) * 256)
  )
    return false;
  let at = 13 + ((bytes[10] as number) & 128 ? 3 * (1 << (((bytes[10] as number) & 7) + 1)) : 0);
  let frames = 0;
  const blocks = (): boolean => {
    while (at < bytes.length) {
      const size = bytes[at++] as number;
      if (!size) return true;
      if (size > bytes.length - at) return false;
      at += size;
    }
    return false;
  };
  while (at < bytes.length) {
    const type = bytes[at++] as number;
    if (type === 59) return frames === 1 && at === bytes.length;
    if (type === 33) {
      if (at >= bytes.length) return false;
      at++;
      if (!blocks()) return false;
    } else if (type === 44) {
      if (
        ++frames > 1 ||
        at + 9 > bytes.length ||
        !((bytes[at + 4] as number) + (bytes[at + 5] as number) * 256) ||
        !((bytes[at + 6] as number) + (bytes[at + 7] as number) * 256)
      )
        return false;
      const packed = bytes[at + 8] as number;
      at += 9 + (packed & 128 ? 3 * (1 << ((packed & 7) + 1)) : 0);
      if (!((bytes[10] as number) & 128) && !(packed & 128)) return false;
      const minimumCodeSize = bytes[at++];
      if (
        minimumCodeSize === undefined ||
        minimumCodeSize < 2 ||
        minimumCodeSize > 8 ||
        bytes[at] === 0 ||
        !blocks()
      )
        return false;
    } else return false;
  }
  return false;
}

function webp(bytes: Uint8Array): boolean {
  if (
    bytes.length < 26 ||
    ascii(bytes, 0, 4) !== "RIFF" ||
    ascii(bytes, 8, 4) !== "WEBP" ||
    uint32(bytes, 4, true) !== bytes.length - 8
  )
    return false;
  let image = false;
  for (let at = 12; at + 8 <= bytes.length;) {
    const type = ascii(bytes, at, 4);
    const size = uint32(bytes, at + 4, true);
    const start = at + 8;
    if (size > bytes.length - start) return false;
    if (type === "ANIM" || type === "ANMF") return false;
    if (type === "VP8X") {
      if (at !== 12 || size !== 10 || (bytes[start] as number) & 2) return false;
    } else if (type === "VP8 " || type === "VP8L") {
      if (image) return false;
      if (
        type === "VP8 " &&
        (size <= 10 ||
          (bytes[start] as number) & 1 ||
          ![157, 1, 42].every((n, i) => bytes[start + 3 + i] === n) ||
          !(((bytes[start + 6] as number) + (bytes[start + 7] as number) * 256) & 16383) ||
          !(((bytes[start + 8] as number) + (bytes[start + 9] as number) * 256) & 16383))
      )
        return false;
      if (
        type === "VP8L" &&
        (size <= 5 || bytes[start] !== 47 || (bytes[start + 4] as number) & 224)
      )
        return false;
      image = true;
    }
    at = start + size + (size % 2);
    if (at > bytes.length) return false;
    if (at === bytes.length) return image;
  }
  return false;
}

/** Signatures and bounded container structure, not pixel decoding or a provider quality check. */
export function detectImageMime(bytes: Uint8Array): ImageMime | undefined {
  if (!bytes.length || bytes.length > MAX_BYTES) return undefined;
  if (png(bytes)) return "image/png";
  if (jpeg(bytes)) return "image/jpeg";
  if (gif(bytes)) return "image/gif";
  if (webp(bytes)) return "image/webp";
  return undefined;
}

/** Decode only after the exact encoded ceiling; reject noncanonical aliases and mismatched MIME. */
export function validateImage(image: ImagePart): Uint8Array {
  if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.mime))
    throw new Error("图片须声明受支持的真实MIME。");
  const text = image.dataB64;
  if (
    typeof text !== "string" ||
    !text.length ||
    text.length > MAX_BASE64 ||
    text.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(text)
  )
    throw new Error("图片须为非空 canonical base64，单图 decoded 上限为 5MiB。");
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const size = (text.length / 4) * 3 - padding;
  if (size < 1 || size > MAX_BYTES) throw new Error("图片 decoded 超过 5MiB；请压缩后重试。");
  if (image.detail !== undefined && !["auto", "low", "high", "original"].includes(image.detail))
    throw new Error("图片 detail 仅支持 auto、low、high、original。");
  const bytes = Buffer.from(text, "base64");
  if (bytes.length !== size || bytes.toString("base64") !== text)
    throw new Error("图片 base64 padding 或末尾位不合法。");
  if (detectImageMime(bytes) !== image.mime)
    throw new Error("图片 MIME 与完整签名或必要容器结构不符；只支持 PNG/JPEG/静态 GIF/WebP。");
  return bytes;
}
