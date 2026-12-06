import { describe, expect, it } from "vitest";

import { JsonLineDecoder, MAX_FRAME_BYTES } from "../src/framing.js";

describe("JSONL byte framing", () => {
  it("preserves a multibyte character split across chunks and multiple frames", () => {
    const decoder = new JsonLineDecoder();
    const bytes = Buffer.from('{"value":"码蚁"}\r\n{}\n');
    const split = bytes.indexOf(Buffer.from("码")) + 1;
    expect(decoder.push(bytes.subarray(0, split))).toEqual([]);
    expect(decoder.push(bytes.subarray(split))).toEqual(['{"value":"码蚁"}\r', "{}"]);
  });

  it("rejects oversized incomplete input before waiting for LF", () => {
    const decoder = new JsonLineDecoder();
    decoder.push(Buffer.alloc(MAX_FRAME_BYTES, 32));
    expect(() => decoder.push(Buffer.from("x"))).toThrow(/64 KiB/);
  });

  it("rejects an oversized complete frame and malformed UTF-8", () => {
    expect(() => new JsonLineDecoder().push(Buffer.alloc(MAX_FRAME_BYTES + 2, 10))).not.toThrow();
    expect(() =>
      new JsonLineDecoder().push(
        Buffer.concat([Buffer.alloc(MAX_FRAME_BYTES + 1, 32), Buffer.from("\n")]),
      ),
    ).toThrow(/64 KiB/);
    expect(() => new JsonLineDecoder().push(Uint8Array.of(0xff, 10))).toThrow();
  });
});
