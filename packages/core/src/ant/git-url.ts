/** Display recognized network remotes only, without userinfo, query, fragment or helper syntax. */
export function sanitizeGitUrl(input: string): string {
  const raw = input.trim();
  if (raw.length === 0 || /[\u0000-\u001f\u007f-\u009f]/u.test(raw)) return "";
  let result = "";
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) {
    try {
      const url = new URL(raw);
      if (!url.hostname || !["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return "";
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      result = url.protocol + "//" + url.host + url.pathname;
    } catch {
      return "";
    }
  } else {
    const scp = /^(?:[^@:\s/]+@)?(\[[^\]\s]+\]|[^@:\s/]+):([^:\s].*)$/u.exec(raw);
    if (scp === null || /^[a-z]:/iu.test(raw) || raw.startsWith("\\")) return "";
    result = (scp[1] ?? "") + ":" + (scp[2] ?? "").split(/[?#]/u)[0];
  }
  return result !== "" && Buffer.byteLength(result) <= 1024 ? result : "";
}
