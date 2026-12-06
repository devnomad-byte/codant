import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Mutable user preferences only. Store owns the write queue; audit history is separate. */
export class MemorySettings {
  #write = true;
  #read = true;

  constructor(private readonly root: string) {}

  get writeEnabled(): boolean {
    return this.#write && process.env.CODANT_MEMORY !== "off";
  }

  get readEnabled(): boolean {
    return this.#read && process.env.CODANT_MEMORY !== "off";
  }

  restore(): void {
    let raw: string;
    try {
      raw = readFileSync(join(this.root, "settings.json"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error("记忆设置 settings.json 必须是对象");
    const settings = value as { write?: unknown; read?: unknown };
    if (
      (settings.write !== undefined && typeof settings.write !== "boolean") ||
      (settings.read !== undefined && typeof settings.read !== "boolean")
    )
      throw new Error("记忆设置 settings.json 的 write/read 必须是 boolean");
    this.#write = settings.write ?? true;
    this.#read = settings.read ?? true;
  }

  async save(write?: boolean, read?: boolean): Promise<void> {
    const next = { write: write ?? this.#write, read: read ?? this.#read };
    await mkdir(this.root, { recursive: true });
    const temporary = join(this.root, `settings-${randomUUID()}.json`);
    await writeFile(temporary, JSON.stringify(next), { encoding: "utf8", flag: "wx" });
    await rename(temporary, join(this.root, "settings.json"));
    this.#write = next.write;
    this.#read = next.read;
  }
}
