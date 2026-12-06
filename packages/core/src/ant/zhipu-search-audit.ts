import { zhipuSearchObservationSchema } from "../model/zhipu-search-observation.js";
import type { ZhipuSearchObservation } from "../model/zhipu-search-observation.js";
import type { NeutralMessage } from "../model/types.js";
import { isSensitiveHistoryUrlKey, TaskHistoryRedactor } from "./task-history-redaction.js";

// Sources are host audit metadata, not another model message or replayable tool call.
// Keeping them off the wire also preserves the existing strict model-view format.
const observations = new WeakMap<object, ZhipuSearchObservation>();

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const sourceFields = [
  "refer",
  "link",
  "title",
  "media",
  "publish_date",
  "content",
  "icon",
] as const;
const MAX_AUDIT_ENTRY_BYTES = 128 * 1024;

// A source URL can hide credentials inside an encoded redirect, including in
// a title that happens to contain a URL. Such nested values are not needed to
// identify the source, so omit the whole field rather than persisting them.
function hasUnsafeUrlParameters(value: string): boolean {
  for (const match of value.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/giu)) {
    let url: URL;
    try {
      url = new URL(match[0]);
    } catch {
      return true;
    }
    if (url.username || url.password || url.hash) return true;
    for (const [key, parameter] of url.searchParams) {
      for (const [original, isKey] of [
        [key, true],
        [parameter, false],
      ] as const) {
        let decoded = original;
        for (let depth = 0; ; depth++) {
          const probe = isKey ? `${decoded}=fixture` : decoded;
          if (
            /[\u0000-\u001f\u007f-\u009f#]/u.test(decoded) ||
            /\b[a-z][a-z0-9+.-]*:\/\//iu.test(decoded) ||
            (isKey && isSensitiveHistoryUrlKey(decoded)) ||
            [
              ...decoded.matchAll(/(?:^|[?&;,\s{])["']?([a-z][a-z0-9_-]{0,80})["']?\s*[:=]/giu),
            ].some((part) => isSensitiveHistoryUrlKey(part[1] ?? "")) ||
            new TaskHistoryRedactor(16 * 1024).push(probe, true) !== probe
          )
            return true;
          if (!/%[0-9a-f]{2}/iu.test(decoded)) break;
          if (depth >= 3) return true;
          try {
            decoded = decodeURIComponent(decoded);
          } catch {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/** Shared by audit and historical display; neither path opens the returned URL. */
export function isSafeZhipuSourceField(field: string, value: string): boolean {
  if (
    !sourceFields.some((name) => name === field) ||
    field === "content" ||
    Buffer.byteLength(value, "utf8") > 16 * 1024 ||
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(value) ||
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']*#/iu.test(value) ||
    hasUnsafeUrlParameters(value) ||
    new TaskHistoryRedactor(field === "link" || field === "icon" ? 16 * 1024 : 8192).push(
      value,
      true,
    ) !== value
  )
    return false;
  if (field !== "link" && field !== "icon") return true;
  try {
    const url = new URL(value);
    return (
      !/[\u0000-\u0020\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value) &&
      ["http:", "https:"].includes(url.protocol) &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.hash.length === 0
    );
  } catch {
    return false;
  }
}

/** Preserve only source fields that can be safely projected to persistent audit. */
function auditObservation(observation: ZhipuSearchObservation): ZhipuSearchObservation {
  let entryBytes = 0;
  return {
    ...observation,
    batches: observation.batches.map((batch) => {
      const entries: typeof batch.entries = [];
      for (const entry of batch.entries) {
        const fields: typeof entry.fields = {};
        let issues = [...entry.issues];
        for (const field of sourceFields) {
          const value = entry.fields[field];
          if (value === undefined) continue;
          if (!isSafeZhipuSourceField(field, value)) {
            issues = [
              ...issues.filter((issue) => issue.field !== field),
              { field, reason: "privacy" },
            ];
          } else fields[field] = value;
        }
        const projected = { ...entry, fields, issues };
        const bytes = Buffer.byteLength(JSON.stringify(projected), "utf8");
        if (entryBytes + bytes > MAX_AUDIT_ENTRY_BYTES) break;
        entryBytes += bytes;
        entries.push(projected);
      }
      return {
        ...batch,
        entries,
        omittedEntries: Math.min(
          Number.MAX_SAFE_INTEGER,
          batch.omittedEntries + batch.entries.length - entries.length,
        ),
      };
    }),
  };
}

export function attachZhipuSearchObservation(
  message: Extract<NeutralMessage, { role: "assistant" | "system" }>,
  observation: ZhipuSearchObservation,
): void {
  const checked = zhipuSearchObservationSchema.parse(observation);
  observations.set(message, freeze(zhipuSearchObservationSchema.parse(auditObservation(checked))));
}

export function zhipuSearchObservationOf(
  message: NeutralMessage,
): ZhipuSearchObservation | undefined {
  return message.role === "assistant" || message.role === "system"
    ? observations.get(message)
    : undefined;
}

/** A protected, incomplete response keeps only the fact that source data was withheld. */
export function withheldZhipuSearchObservation(
  observation: ZhipuSearchObservation,
): ZhipuSearchObservation {
  const omittedBatches = Math.min(
    Number.MAX_SAFE_INTEGER,
    observation.omittedBatches + observation.batches.length,
  );
  return {
    version: 1,
    state: observation.state,
    responseComplete: false,
    batches: [],
    omittedBatches,
  };
}
