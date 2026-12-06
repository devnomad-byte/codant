/** Compare decimal spellings without first rounding their significant digits to a double. */
function decimalValue(input: string): string | undefined {
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(input);
  if (!match || match[2] === undefined) return undefined;
  const fraction = match[3] ?? "";
  const digits = (match[2] + fraction).replace(/^0+/u, "");
  if (digits.length === 0) return match[1] === "-" ? undefined : "0";
  const exponent = match[4] ?? "0";
  const sign = exponent.startsWith("-") ? -1 : 1;
  const magnitude = exponent.replace(/^[+-]?0*/u, "");
  if (magnitude.length > 6) return undefined;
  const base = sign * Number(magnitude || "0");
  const trimmed = digits.replace(/0+$/u, "");
  return `${match[1]}${trimmed}e${base - fraction.length + digits.length - trimmed.length}`;
}

/** The caller first validates JSON syntax; quoted strings are never interpreted as numbers. */
export function jsonNumbersRoundTrip(source: string): boolean {
  type Frame =
    | { kind: "array"; lossy: boolean }
    | { kind: "object"; values: Map<string, boolean>; key?: string; nextKey: boolean };
  const frames: Frame[] = [];
  const token = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/uy;
  let index = 0;
  let rootLossy = false;
  const accept = (lossy: boolean): void => {
    const frame = frames.at(-1);
    if (frame === undefined) rootLossy = lossy;
    else if (frame.kind === "array") frame.lossy ||= lossy;
    else {
      if (frame.key === undefined) throw new Error("Validated JSON object lost its key");
      // JSON.parse uses the last occurrence of a duplicate key.
      frame.values.set(frame.key, lossy);
      delete frame.key;
    }
  };
  while (index < source.length) {
    const char = source[index];
    if (char === '"') {
      const start = index++;
      while (index < source.length && source[index] !== '"') {
        if (source[index] === "\\") index++;
        index++;
      }
      index++;
      const frame = frames.at(-1);
      if (frame?.kind === "object" && frame.nextKey) {
        frame.key = JSON.parse(source.slice(start, index)) as string;
        frame.nextKey = false;
      } else accept(false);
      continue;
    }
    if (char === "{" || char === "[") {
      frames.push(
        char === "{"
          ? { kind: "object", values: new Map(), nextKey: true }
          : { kind: "array", lossy: false },
      );
      index++;
      continue;
    }
    if (char === "}" || char === "]") {
      const frame = frames.pop();
      if (frame === undefined) return false;
      accept(frame.kind === "array" ? frame.lossy : [...frame.values.values()].some(Boolean));
      index++;
      continue;
    }
    if (char === ",") {
      const frame = frames.at(-1);
      if (frame?.kind === "object") frame.nextKey = true;
      index++;
      continue;
    }
    if (char === "-" || (char !== undefined && char >= "0" && char <= "9")) {
      token.lastIndex = index;
      const match = token.exec(source);
      if (!match) return false;
      const raw = match[0];
      const value = Number(raw);
      const original = decimalValue(raw);
      accept(
        !Number.isFinite(value) ||
          original === undefined ||
          original !== decimalValue(String(value)),
      );
      index = token.lastIndex;
      continue;
    }
    if (char === "t" || char === "f" || char === "n") {
      index += char === "f" ? 5 : 4;
      accept(false);
      continue;
    }
    index++;
  }
  return !rootLossy && frames.length === 0;
}
