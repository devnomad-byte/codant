import { redactEventText } from "./event-redaction.js";

/** Presentation only. Original errors and physical resource ownership remain untouched. */
export function summarizeScoutFailure(error: unknown): Readonly<{
  summary: string;
  truncated: boolean;
}> {
  const queue = [{ value: error, path: "root", depth: 0 }];
  const seen = new Set<object>();
  const lines: string[] = [];
  let truncated = false,
    used = 0,
    visited = 0;
  const own = (value: object, key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) return undefined;
    if (!("value" in descriptor)) {
      truncated = true;
      return undefined;
    }
    return descriptor.value as unknown;
  };
  const text = (value: string): string => {
    if (value.length > 8192) {
      truncated = true;
      return "[oversized message omitted]";
    }
    // Redact a complete credential shape before applying any display limit.
    const safe = redactEventText(value).replace(/[\p{Cc}\p{Cf}]/gu, " ");
    if (safe.length <= 400) return safe;
    truncated = true;
    return safe.slice(0, 380) + " [truncated]";
  };
  const append = (line: string): void => {
    const remaining = 2400 - used - (lines.length === 0 ? 0 : 1);
    if (remaining <= 0) {
      truncated = true;
      return;
    }
    const output = line.slice(0, remaining);
    if (output.length < line.length) truncated = true;
    lines.push(output);
    used += output.length + (lines.length === 1 ? 0 : 1);
  };
  while (queue.length > 0 && visited < 16 && used < 2400) {
    const entry = queue.shift();
    if (entry === undefined) break;
    visited++;
    const { value, path, depth } = entry;
    try {
      if (typeof value !== "object" || value === null) {
        append(`${path}: ${typeof value === "string" ? text(value) : `[${typeof value}]`}`);
        continue;
      }
      if (seen.has(value)) {
        append(`${path}: [repeated/cyclic source]`);
        continue;
      }
      seen.add(value);
      let description = "[non-Error object]";
      if (value instanceof Error) {
        const name = own(value, "name"),
          message = own(value, "message");
        description = `${typeof name === "string" ? text(name) : value instanceof AggregateError ? "AggregateError" : "Error"}: ${typeof message === "string" ? text(message) : "[message omitted]"}`;
      }
      for (const key of ["code", "reason"]) {
        const scalar = own(value, key);
        if (typeof scalar === "string" || typeof scalar === "number")
          description += ` ${key}=${text(String(scalar))}`;
      }
      append(`${path}: ${text(description)}`);
      const errors = own(value, "errors"),
        cause = own(value, "cause");
      if (depth >= 4) {
        if (errors !== undefined || cause !== undefined) truncated = true;
        continue;
      }
      const enqueue = (child: unknown, label: string): void => {
        if (queue.length >= 32) {
          truncated = true;
          return;
        }
        queue.push({ value: child, path: label, depth: depth + 1 });
      };
      if (Array.isArray(errors)) {
        const length = own(errors, "length");
        if (typeof length === "number" && Number.isSafeInteger(length) && length >= 0) {
          // Breadth first, with the first and final aggregate causes before middle entries.
          const indices =
            length <= 1
              ? Array.from({ length }, (_unused, index) => index)
              : [
                  0,
                  length - 1,
                  ...Array.from({ length: Math.min(6, length - 2) }, (_unused, index) => index + 1),
                ];
          if (length > 8) truncated = true;
          for (const index of indices) {
            const child = own(errors, String(index));
            if (child !== undefined) enqueue(child, `${path}.errors[${index}]`);
          }
        } else truncated = true;
      }
      if (cause !== undefined) enqueue(cause, `${path}.cause`);
    } catch {
      // Diagnostic observation cannot replace the original business failure.
      truncated = true;
      append(`${path}: [diagnostic omitted]`);
    }
  }
  if (queue.length > 0) truncated = true;
  return Object.freeze({ summary: lines.join("\n"), truncated });
}
