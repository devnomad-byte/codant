export const MAX_FRAME_BYTES = 64 * 1024;

export class JsonLineDecoder {
  private pending: Buffer = Buffer.alloc(0);
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });

  push(chunk: Uint8Array): string[] {
    const bytes = Buffer.from(chunk);
    const frames: string[] = [];
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      const end = newline < 0 ? bytes.length : newline;
      const part = bytes.subarray(offset, end);
      if (this.pending.length + part.length > MAX_FRAME_BYTES) {
        throw new Error("JSONL frame exceeds 64 KiB");
      }
      this.pending = Buffer.concat([this.pending, part]);
      if (newline < 0) break;
      frames.push(this.decoder.decode(this.pending));
      this.pending = Buffer.alloc(0);
      offset = newline + 1;
    }
    return frames;
  }
}
