interface MockIO {
  readonly written: Map<string, Buffer>;
  readFile(...args: unknown[]): Promise<unknown>;
  writeFile(...args: unknown[]): Promise<unknown>;
  rename(...args: unknown[]): Promise<unknown>;
  rm(...args: unknown[]): Promise<unknown>;
  stat(...args: unknown[]): Promise<unknown>;
}

/** Complete descriptor seam for existing in-memory safety tests; no native FS fallback. */
export function withFileHandles(io: MockIO) {
  const bytes = async (path: string): Promise<Buffer> => {
    const written = io.written.get(path);
    if (written !== undefined) return Buffer.from(written);
    const value = await io.readFile(path);
    if (typeof value !== "string" && !(value instanceof Uint8Array))
      throw new Error("Virtual file must contain text or bytes");
    return Buffer.from(value);
  };
  const metadata = async (path: string) => {
    const value = (await io.stat(path)) as { mtimeMs: number; ctimeMs?: number };
    let content: Buffer;
    try {
      content = await bytes(path);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      content = Buffer.alloc(0); // Preserve old virtual stat-only fixtures, never host IO.
    }
    return {
      ...value,
      dev: 1n,
      ino: 1n,
      size: BigInt(content.length),
      mtimeNs: BigInt(Math.round(value.mtimeMs * 1e6)),
      ctimeNs: BigInt(Math.round((value.ctimeMs ?? value.mtimeMs) * 1e6)),
      isFile: () => true,
    };
  };
  return {
    ...io,
    stat: metadata,
    open: async (path: string) => {
      const content = await bytes(path);
      let cursor = 0;
      return {
        stat: () => metadata(path),
        readFile: () => Promise.resolve(Buffer.from(content)),
        read: (buffer: Buffer, offset: number, length: number) => {
          const count = Math.min(length, content.length - cursor);
          content.copy(buffer, offset, cursor, cursor + count);
          cursor += count;
          return Promise.resolve({ bytesRead: count, buffer });
        },
        close: () => Promise.resolve(),
      };
    },
    writeFile: async (path: string, content: string | Uint8Array) => {
      await io.writeFile(path, content);
      io.written.set(path, Buffer.from(content));
    },
    rename: async (from: string, to: string) => {
      await io.rename(from, to);
      const content = io.written.get(from);
      if (content === undefined) throw new Error("Missing virtual temporary file");
      io.written.set(to, content);
      io.written.delete(from);
    },
    rm: async (path: string, ...args: unknown[]) => {
      await io.rm(path, ...args);
      io.written.delete(path);
    },
  };
}
