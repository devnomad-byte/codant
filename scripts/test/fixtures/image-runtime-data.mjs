import assert from "node:assert/strict";

// Ordinary one-pixel containers; these are input data, not a second image validator.
export const tinyImages = Object.freeze([
  Object.freeze({
    type: "image",
    mime: "image/png",
    dataB64:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yB1kAAAAASUVORK5CYII=",
  }),
  Object.freeze({
    type: "image",
    mime: "image/jpeg",
    dataB64: Buffer.from([
      255,
      216,
      255,
      224,
      0,
      16,
      74,
      70,
      73,
      70,
      0,
      1,
      1,
      0,
      0,
      1,
      0,
      1,
      0,
      0,
      255,
      219,
      0,
      67,
      0,
      ...Array(64).fill(1),
      255,
      192,
      0,
      11,
      8,
      0,
      1,
      0,
      1,
      1,
      1,
      17,
      0,
      255,
      196,
      0,
      38,
      0,
      1,
      ...Array(15).fill(0),
      0,
      16,
      1,
      ...Array(15).fill(0),
      0,
      255,
      218,
      0,
      8,
      1,
      1,
      0,
      0,
      63,
      0,
      63,
      255,
      217,
    ]).toString("base64"),
  }),
  Object.freeze({
    type: "image",
    mime: "image/gif",
    dataB64: "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==",
  }),
  Object.freeze({
    type: "image",
    mime: "image/webp",
    dataB64: "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
  }),
]);

// Add one legal ancillary tEXt chunk to the complete PNG. Pixel data stays unchanged.
// CRC belongs to fixture construction and is independent of the production signature gate.
export function sizedPng(size) {
  assert.ok(Number.isInteger(size) && size >= 128 && size <= 5 * 1024 * 1024 + 1);
  const original = Buffer.from(tinyImages[0].dataB64, "base64");
  const chunk = Buffer.alloc(size - original.length);
  const dataBytes = chunk.length - 12;
  chunk.writeUInt32BE(dataBytes, 0);
  chunk.write("tEXt", 4, "ascii");
  chunk.write("Comment\0", 8, "ascii");
  chunk.fill(65, 16, chunk.length - 4);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, chunk.length - 4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return {
    type: "image",
    mime: "image/png",
    dataB64: Buffer.concat([
      original.subarray(0, original.length - 12),
      chunk,
      original.subarray(original.length - 12),
    ]).toString("base64"),
  };
}

export function modelConfig(capabilities = ["vision", "vision_detail", "vision_original"]) {
  assert.ok(capabilities.length <= 8 && capabilities.every((name) => /^[a-z_]{1,32}$/.test(name)));
  return `default_model = "chat"
[providers.chat]
type = "openai-chat-completions"
base_url = "https://image.invalid/v1"
auth = "none"
request_max_retries = 0
[providers.responses]
type = "openai-responses"
base_url = "https://image.invalid/v1"
auth = "none"
request_max_retries = 0
[providers.anthropic]
type = "anthropic-messages"
base_url = "https://image.invalid/v1"
auth = "none"
request_max_retries = 0
[models.chat]
provider = "chat"
model = "ordinary"
capabilities = ${JSON.stringify(capabilities)}
[models.responses]
provider = "responses"
model = "ordinary"
capabilities = ${JSON.stringify(capabilities)}
[models.anthropic]
provider = "anthropic"
model = "ordinary"
capabilities = ${JSON.stringify(capabilities)}
`;
}
