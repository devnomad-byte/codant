import type { ImageMime } from "../model/image.js";

// Limit the actual decoded surface, not merely the compressed file or CSS thumbnail.
const MAX_PREVIEW_EDGE = 16_384;
// Match the existing desktop capture budget without importing desktop protocol into history.
const MAX_PREVIEW_PIXELS = 16_777_216;

function dimensions(width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_PREVIEW_EDGE ||
    height > MAX_PREVIEW_EDGE ||
    width * height > MAX_PREVIEW_PIXELS
  )
    throw new Error("图片尺寸过大或无法确认，无法安全预览；原图片和历史均已保留。");
}

function jpegDimensions(bytes: Buffer): void {
  let offset = 2,
    found = false;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset++] !== 0xff) break;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0 || marker === 0xd8 || marker === 0xd9) break;
    if (marker === 1) continue;
    if (offset + 2 > bytes.length) break;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length - 2) break;
    if (
      [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
        marker,
      )
    ) {
      if (size < 8) break;
      dimensions(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
      found = true;
    }
    if (marker === 0xda) {
      if (found) return;
      break;
    }
    offset += size;
  }
  throw new Error("JPEG 的原始显示尺寸无法确认，无法安全预览。");
}

function gifDimensions(bytes: Buffer): void {
  const width = bytes.readUInt16LE(6),
    height = bytes.readUInt16LE(8);
  dimensions(width, height);
  const flags = bytes.readUInt8(10);
  let offset = 13 + (flags & 0x80 ? 3 * (1 << ((flags & 7) + 1)) : 0);
  while (offset < bytes.length) {
    const kind = bytes[offset++];
    if (kind === 0x21) {
      if (offset >= bytes.length) break;
      offset++; // Extension label, followed by size-prefixed data blocks.
      let ended = false;
      while (offset < bytes.length) {
        const length = bytes.readUInt8(offset++);
        if (length === 0) {
          ended = true;
          break;
        }
        if (offset + length > bytes.length) break;
        offset += length;
      }
      if (!ended) break;
    } else if (kind === 0x2c) {
      if (offset + 9 > bytes.length) break;
      const left = bytes.readUInt16LE(offset),
        top = bytes.readUInt16LE(offset + 2),
        frameWidth = bytes.readUInt16LE(offset + 4),
        frameHeight = bytes.readUInt16LE(offset + 6);
      dimensions(frameWidth, frameHeight);
      dimensions(Math.max(width, left + frameWidth), Math.max(height, top + frameHeight));
      return;
    } else break;
  }
  throw new Error("GIF 的原始显示尺寸无法确认，无法安全预览。");
}

function webpDimensions(bytes: Buffer): void {
  let offset = 12,
    found = false;
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString("ascii", offset, offset + 4),
      size = bytes.readUInt32LE(offset + 4),
      start = offset + 8;
    if (size > bytes.length - start) break;
    if (kind === "VP8X") {
      if (size !== 10) break;
      dimensions(bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1);
    } else if (kind === "VP8 ") {
      if (size < 10) break;
      dimensions(bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff);
      found = true;
    } else if (kind === "VP8L") {
      if (size < 5) break;
      const bits = bytes.readUInt32LE(start + 1);
      dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
      found = true;
    }
    offset = start + size + (size % 2);
  }
  if (!found || offset !== bytes.length)
    throw new Error("WebP 的原始显示尺寸无法确认，无法安全预览。");
}

/** Call only after the original file's MIME, container and digest were validated. */
export function assertHistoryImageDimensions(bytes: Buffer, mime: ImageMime): void {
  if (mime === "image/png") dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  else if (mime === "image/jpeg") jpegDimensions(bytes);
  else if (mime === "image/gif") gifDimensions(bytes);
  else webpDimensions(bytes);
}
