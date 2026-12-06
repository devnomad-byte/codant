/** Node returns a Dirent; Bun's raw-name read returns the original bytes directly. */
export function originalDirectoryNameBytes(item: unknown): Buffer | undefined {
  if (Buffer.isBuffer(item)) return item;
  if (item instanceof Uint8Array) return Buffer.from(item.buffer, item.byteOffset, item.byteLength);
  if (item === null || typeof item !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(item, "name");
  const name: unknown =
    descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  return Buffer.isBuffer(name) ? name : undefined;
}
