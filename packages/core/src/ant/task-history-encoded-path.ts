const PREFIX = "codant-path-v1:";
const MARKER = "[REDACTED_PATH]";
type Unit = { readonly value: string; readonly raw: string };

/** Hide reversible path tokens even when an inner JSON string escapes their characters. */
export class TaskHistoryEncodedPathRedactor {
  #input = "";
  #candidate: Unit[] = [];
  #masking = false;

  push(text: string, end = false): string {
    this.#input += text;
    let output = "";
    let offset = 0;
    while (offset < this.#input.length) {
      const char = this.#input[offset] as string;
      let raw = char;
      let value = char;
      if (char === "\\") {
        const remaining = this.#input.length - offset;
        if (remaining < 2 && !end) break;
        const next = this.#input[offset + 1];
        if (next === "u") {
          if (remaining < 6 && !end) break;
          const hex = this.#input.slice(offset + 2, offset + 6);
          if (/^[0-9a-f]{4}$/iu.test(hex)) {
            raw = this.#input.slice(offset, offset + 6);
            value = String.fromCharCode(Number.parseInt(hex, 16));
          }
        } else {
          const escapes: Record<string, string> = {
            '"': '"',
            "\\": "\\",
            "/": "/",
            b: "\b",
            f: "\f",
            n: "\n",
            r: "\r",
            t: "\t",
          };
          if (next !== undefined && Object.hasOwn(escapes, next)) {
            raw = this.#input.slice(offset, offset + 2);
            value = escapes[next] as string;
          }
        }
      }
      output += this.#unit({ raw, value });
      offset += raw.length;
    }
    this.#input = this.#input.slice(offset);
    if (end) {
      output += this.#candidate.map((unit) => unit.raw).join("");
      this.#candidate = [];
    }
    return output;
  }

  #unit(unit: Unit): string {
    if (this.#masking) {
      if (/^[A-Za-z0-9+/=]$/u.test(unit.value)) return "";
      this.#masking = false;
    }
    this.#candidate.push(unit);
    let output = "";
    let value = this.#candidate
      .map((item) => item.value)
      .join("")
      .toLowerCase();
    while (this.#candidate.length > 0 && !PREFIX.startsWith(value)) {
      output += (this.#candidate.shift() as Unit).raw;
      value = this.#candidate
        .map((item) => item.value)
        .join("")
        .toLowerCase();
    }
    if (value === PREFIX) {
      this.#candidate = [];
      this.#masking = true;
      output += MARKER;
    }
    return output;
  }
}
