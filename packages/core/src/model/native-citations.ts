/** Public Markdown projection only; opaque source fields are retained separately. */
export function publicSourceLink(value: unknown): { url: string; markdown: string } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as { url?: unknown; title?: unknown };
  if (typeof raw.url !== "string" || /[\u0000-\u0020\u007f-\u009f]/u.test(raw.url))
    return undefined;
  try {
    const url = new URL(raw.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      return undefined;
    const href = url.href.replace(/[<>]/g, (character) => encodeURIComponent(character));
    const title = Array.from(typeof raw.title === "string" ? raw.title : url.host)
      .slice(0, 256)
      .join("")
      .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ")
      .replace(/[\\[\]*_`<>]/g, "\\$&");
    return { url: href, markdown: `[${title || url.host}](<${href}>)` };
  } catch {
    return undefined;
  }
}
