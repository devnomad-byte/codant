import { randomUUID } from "node:crypto";
import { open, rename } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

import { z } from "zod";

import { ModelFailure } from "./types.js";

const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
function validGroupId(id: string): boolean {
  if (/^user:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id))
    return !["constructor", "prototype", "__proto__"].includes(id.slice(5));
  if (!id.startsWith("origin:")) return false;
  try {
    const url = new URL(id.slice(7));
    return ["http:", "https:"].includes(url.protocol) && url.origin === id.slice(7);
  } catch {
    return false;
  }
}
const groupSchema = z
  .strictObject({
    id: z.string().min(1).max(512).refine(validGroupId),
    identity: z.strictObject({
      scope: z.enum(["account", "product", "model", "endpoint"]),
      fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    }),
    blockedReason: z.enum(["authentication", "balance", "quota", "expired"]).optional(),
    cooldown: z
      .strictObject({
        reason: z.enum(["rate-limit", "overloaded", "transient-failures"]),
        notBefore: timestamp.nullable(),
      })
      .optional(),
    recordedAt: timestamp,
  })
  .refine((group) => group.blockedReason !== undefined || group.cooldown !== undefined);
const snapshotSchema = z
  .strictObject({
    version: z.literal(1),
    recordedAt: timestamp,
    groups: z
      .array(groupSchema)
      .max(128)
      .refine((groups) => new Set(groups.map((group) => group.id)).size === groups.length),
  })
  .refine((snapshot) => snapshot.groups.every((group) => group.recordedAt <= snapshot.recordedAt));
export type CapacitySnapshot = z.infer<typeof snapshotSchema>;
export type CapacityStoredGroup = CapacitySnapshot["groups"][number];

/** One original daemon writer. Failed candidates and unconfirmed file owners are retained. */
export class CapacityStateFile {
  #file: FileHandle | undefined;
  #closing: Promise<void> | undefined;
  #reading = false;
  #writing = false;
  #original: Promise<void> = Promise.resolve();
  #pending: string | undefined;
  #failure: ModelFailure | undefined;

  constructor(
    private readonly path: string,
    private readonly failed: (failure: ModelFailure) => void,
    private readonly changed: () => void,
  ) {}

  #fail(): ModelFailure {
    this.#failure ??= new ModelFailure("INVALID", "模型容量状态未能可靠读取或保存；新请求已停止");
    this.failed(this.#failure);
    return this.#failure;
  }

  async #closeFile(): Promise<void> {
    if (this.#file === undefined) return;
    this.#closing ??= this.#file.close();
    await this.#closing;
    this.#file = undefined;
    this.#closing = undefined;
  }

  async load(): Promise<CapacitySnapshot | undefined> {
    this.#reading = true;
    try {
      this.#file = await open(this.path, "r").catch((error: unknown) => {
        if (
          error !== null &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        )
          return undefined;
        throw error;
      });
      if (this.#file === undefined) return undefined;
      const buffer = Buffer.alloc(262_145);
      let length = 0;
      try {
        while (length < buffer.length) {
          const { bytesRead } = await this.#file.read(buffer, length, buffer.length - length, null);
          if (bytesRead === 0) break;
          length += bytesRead;
        }
      } finally {
        await this.#closeFile();
      }
      if (length > 262_144) throw new RangeError("容量状态超过256KiB");
      return snapshotSchema.parse(
        JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)),
        ) as unknown,
      );
    } catch {
      throw this.#fail();
    } finally {
      this.#reading = false;
      this.changed();
    }
  }

  publish(snapshot: CapacitySnapshot): void {
    try {
      const content = JSON.stringify(snapshotSchema.parse(snapshot));
      if (Buffer.byteLength(content) > 262_144) throw new RangeError("容量状态超过256KiB");
      this.#pending = content;
    } catch {
      this.#fail();
      return;
    }
    if (this.#writing || this.#failure !== undefined) return;
    this.#writing = true;
    this.#original = (async () => {
      try {
        while (this.#pending !== undefined && this.#failure === undefined) {
          const content = this.#pending;
          this.#pending = undefined;
          const candidate = `${this.path}.${randomUUID()}.tmp`;
          this.#file = await open(candidate, "wx", 0o600);
          try {
            await this.#file.writeFile(content, "utf8");
            await this.#file.sync();
          } finally {
            await this.#closeFile();
          }
          await rename(candidate, this.path);
        }
      } catch {
        this.#fail();
      } finally {
        this.#writing = false;
        this.changed();
      }
    })();
  }

  get hasActiveWork(): boolean {
    return this.#reading || this.#writing || this.#file !== undefined;
  }

  async drain(): Promise<void> {
    while (this.#writing) await this.#original;
    if (this.#failure !== undefined) throw this.#failure;
  }
}
