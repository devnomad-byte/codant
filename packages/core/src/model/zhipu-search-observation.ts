import { z } from "zod";

const MAX_BATCHES = 8;
const MAX_ENTRIES = 50;
const MAX_FIELD_BYTES = 16 * 1024;
const MAX_ENTRY_BYTES = 192 * 1024;
const MAX_OBSERVATION_BYTES = 256 * 1024;
const fields = ["refer", "link", "title", "media", "publish_date", "content", "icon"] as const;
const fieldName = z.enum(fields);
const value = z.string().refine((item) => Buffer.byteLength(item, "utf8") <= MAX_FIELD_BYTES);
const sourceFields = z
  .object({
    refer: value.optional(),
    link: value.optional(),
    title: value.optional(),
    media: value.optional(),
    publish_date: value.optional(),
    content: value.optional(),
    icon: value.optional(),
  })
  .strict();
const entrySchema = z
  .object({
    kind: z.enum(["source", "malformed"]),
    fields: sourceFields,
    issues: z
      .array(
        z
          .object({
            field: fieldName,
            reason: z.enum(["missing", "invalid", "size_limit", "privacy"]),
          })
          .strict(),
      )
      .max(fields.length),
  })
  .strict();
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** A response observation only: neither a search call nor proof of remote execution. */
export const zhipuSearchObservationSchema = z
  .object({
    version: z.literal(1),
    state: z.enum(["observed", "unconfirmed"]),
    responseComplete: z.boolean(),
    batches: z
      .array(
        z
          .object({
            kind: z.enum(["array", "malformed"]),
            entries: z.array(entrySchema).max(MAX_ENTRIES),
            omittedEntries: count,
          })
          .strict(),
      )
      .max(MAX_BATCHES),
    omittedBatches: count,
  })
  .strict()
  .refine((observation) => Buffer.byteLength(JSON.stringify(observation)) <= MAX_OBSERVATION_BYTES);

export type ZhipuSearchObservation = z.infer<typeof zhipuSearchObservationSchema>;
type Entry = z.infer<typeof entrySchema>;
type Field = (typeof fields)[number];

function entryOf(input: unknown): Entry {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { kind: "malformed", fields: {}, issues: [] };
  }
  const source = input as Record<string, unknown>;
  const captured: Partial<Record<Field, string>> = {};
  const issues: Entry["issues"] = [];
  for (const field of fields) {
    if (!Object.hasOwn(source, field)) issues.push({ field, reason: "missing" });
    else if (typeof source[field] !== "string") issues.push({ field, reason: "invalid" });
    else if (Buffer.byteLength(source[field], "utf8") > MAX_FIELD_BYTES)
      issues.push({ field, reason: "size_limit" });
    else captured[field] = source[field];
  }
  return { kind: "source", fields: captured, issues };
}

/** Preserve response frame order, including repetitions; never merge by refer or link. */
export class ZhipuSearchObservationTracker {
  #batches: ZhipuSearchObservation["batches"] = [];
  #omittedBatches = 0;
  #entryBytes = 0;

  get omittedBatches(): number {
    return this.#omittedBatches;
  }

  /** Whether this frame changed retained content (as opposed to the omission count). */
  observe(input: unknown): boolean {
    if (this.#batches.length >= MAX_BATCHES) {
      this.#omittedBatches = Math.min(Number.MAX_SAFE_INTEGER, this.#omittedBatches + 1);
      return false;
    }
    if (!Array.isArray(input)) {
      this.#batches.push({ kind: "malformed", entries: [], omittedEntries: 0 });
      return true;
    }
    const entries: Entry[] = [];
    for (const item of input) {
      if (entries.length >= MAX_ENTRIES) break;
      const entry = entryOf(item);
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      if (this.#entryBytes + bytes > MAX_ENTRY_BYTES) break;
      entries.push(entry);
      this.#entryBytes += bytes;
    }
    this.#batches.push({ kind: "array", entries, omittedEntries: input.length - entries.length });
    return true;
  }

  snapshot(responseComplete: boolean): ZhipuSearchObservation {
    return {
      version: 1,
      state: this.#batches.length > 0 || this.#omittedBatches > 0 ? "observed" : "unconfirmed",
      responseComplete,
      batches: this.#batches.map((batch) => ({
        ...batch,
        entries: batch.entries.map((entry) => ({
          ...entry,
          fields: { ...entry.fields },
          issues: entry.issues.map((issue) => ({ ...issue })),
        })),
      })),
      omittedBatches: this.#omittedBatches,
    };
  }
}
