import { TaskHistoryEncodedPathRedactor } from "@codant/core/ant";

const SECRET_MARKER = "[REDACTED_SECRET]";
const SENSITIVE_QUERY =
  /^(?:api[-_]?key|key|(?:access|refresh|security)[-_]?token|token|secret|password|passwd|signature|sig|credential|authorization|x-amz-(?:credential|signature|security-token))$/i;

/** Defense for declared complete credential shapes, not arbitrary or split secrets. */
export function redactEventText(text: string): string {
  const safeText = new TaskHistoryEncodedPathRedactor().push(text, true);
  const pattern = /\b[a-z][a-z0-9+.-]*:\/\//gi;
  const parts: string[] = [];
  let cursor = 0;
  for (let match = pattern.exec(safeText); match !== null; match = pattern.exec(safeText)) {
    const start = match.index;
    const quote = safeText[start - 1];
    let end = pattern.lastIndex;
    let escaped = false;
    for (; end < safeText.length; end++) {
      const char = safeText[end] ?? "";
      if (/\s|[<>]/.test(char)) break;
      if ((quote === '"' || quote === "'") && char === quote && !escaped) break;
      escaped = char === "\\" ? !escaped : false;
    }
    const candidate = safeText.slice(start, end);
    let redacted = candidate;
    try {
      const url = new URL(candidate);
      let changed = url.username !== "" || url.password !== "";
      url.username = "";
      url.password = "";
      for (const key of new Set(url.searchParams.keys())) {
        if (!SENSITIVE_QUERY.test(key)) continue;
        url.searchParams.set(key, SECRET_MARKER);
        changed = true;
      }
      if (changed) redacted = url.toString();
    } catch {
      // Never echo an unparseable candidate containing userinfo.
      redacted = SECRET_MARKER;
    }
    parts.push(safeText.slice(cursor, start), redacted);
    cursor = end;
    pattern.lastIndex = end;
  }
  parts.push(safeText.slice(cursor));
  const urls = parts.join("");
  const authorization = urls.replace(
    /(\bAuthorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+)[^\s"'`,;]+/gi,
    "$1" + SECRET_MARKER,
  );
  const assignments = authorization.replace(
    /(\b(?:[a-z][\w-]*[_-])?(?:api[-_]?key|(?:access|refresh)[-_]?token|token|secret|password|passwd)["']?\s*[:=]\s*)("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"'`,;&]+)/gi,
    (_match: string, prefix: string, value: string) => {
      const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
      return `${prefix}${quote}${SECRET_MARKER}${quote}`;
    },
  );
  const flags = assignments.replace(
    /(--(?:api[-_]?key|(?:access|refresh)[-_]?token|token|secret|password|passwd)\s+)("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s"'`,;&]+)/gi,
    (_match: string, prefix: string) => `${prefix}${SECRET_MARKER}`,
  );
  return flags.replace(/\b(?:sk|rk)-[a-z0-9_-]{16,}/gi, SECRET_MARKER);
}
