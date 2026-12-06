/** Git 2.55 byte semantics; independently written finite state matcher, not a C port. */
export type GitConditionFlags = Readonly<{
  pathname: boolean;
  caseFold: boolean;
  /** The physical origin prefix inserted for ./ is compared literally before wildcards. */
  literalPrefix: number;
}>;

export type GitConditionWork = Readonly<{
  /** Original preparation owner, source/ENV version and deadline guard. */
  guard: () => void;
  /** Same finite work allowance across both graph passes and every candidate URL/path. */
  consume: (units: number) => void;
}>;

type Token =
  | { kind: "literal"; byte: number }
  | { kind: "one" }
  | { kind: "star"; slash: boolean; skipSlash: boolean }
  | { kind: "set"; bytes: Uint8Array };

function upper(byte: number): boolean {
  return byte >= 65 && byte <= 90;
}

function lower(byte: number): boolean {
  return byte >= 97 && byte <= 122;
}

function fold(byte: number): number {
  return upper(byte) ? byte + 32 : byte;
}

function charge(work: GitConditionWork, units: number): void {
  work.guard();
  work.consume(units);
}

/** Git sane-ctype is ASCII; its space set is tab, LF, CR and space, not JS whitespace. */
function classMember(name: string, byte: number, caseFold: boolean): boolean | undefined {
  const alpha = upper(byte) || lower(byte);
  const digit = byte >= 48 && byte <= 57;
  switch (name) {
    case "alnum":
      return alpha || digit;
    case "alpha":
      return alpha;
    case "blank":
      return byte === 9 || byte === 32;
    case "cntrl":
      return byte < 32 || byte === 127;
    case "digit":
      return digit;
    case "graph":
      return byte >= 33 && byte <= 126;
    case "lower":
      return lower(byte);
    case "print":
      return byte >= 32 && byte <= 126;
    case "punct":
      return byte >= 33 && byte <= 126 && !alpha && !digit;
    case "space":
      return byte === 9 || byte === 10 || byte === 13 || byte === 32;
    case "upper":
      return upper(byte) || (caseFold && lower(byte));
    case "xdigit":
      return digit || (byte >= 65 && byte <= 70) || (byte >= 97 && byte <= 102);
    default:
      return undefined;
  }
}

function markLiteral(bytes: Uint8Array, byte: number, caseFold: boolean): void {
  // Escaped and bracket literals remain raw even when text is ASCII-folded.
  if (caseFold && upper(byte)) return;
  bytes[byte] = 1;
  if (caseFold && lower(byte)) bytes[byte - 32] = 1;
}

function markSet(
  bytes: Uint8Array,
  member: (byte: number) => boolean,
  caseFold: boolean,
  work: GitConditionWork,
): void {
  charge(work, 256);
  for (let byte = 1; byte < 256; byte++) {
    if (member(caseFold ? fold(byte) : byte)) bytes[byte] = 1;
  }
}

function readSet(
  pattern: Buffer,
  start: number,
  flags: GitConditionFlags,
  work: GitConditionWork,
): { token: Token; end: number } | undefined {
  charge(work, 256);
  const bytes = new Uint8Array(256);
  let index = start + 1;
  const negate = pattern[index] === 33 || pattern[index] === 94;
  if (negate) index++;
  let previous = 0;
  let classClose = -1;
  // The initial ] is an item; only a ] following an item closes the set.
  while (index < pattern.length) {
    charge(work, 1);
    let byte = pattern[index] ?? 0;
    if (byte === 92) {
      byte = pattern[++index] ?? 0;
      if (byte === 0) return undefined;
      markLiteral(bytes, byte, flags.caseFold);
      previous = byte;
      index++;
    } else if (
      byte === 45 &&
      previous !== 0 &&
      (pattern[index + 1] ?? 0) !== 0 &&
      pattern[index + 1] !== 93
    ) {
      byte = pattern[++index] ?? 0;
      if (byte === 92) byte = pattern[++index] ?? 0;
      if (byte === 0) return undefined;
      const first = previous;
      const last = byte;
      markSet(
        bytes,
        (text) =>
          (text >= first && text <= last) ||
          (flags.caseFold && lower(text) && text - 32 >= first && text - 32 <= last),
        flags.caseFold,
        work,
      );
      previous = 0;
      index++;
    } else if (byte === 91 && pattern[index + 1] === 58) {
      let end = classClose;
      if (end < index + 2) {
        end = index + 2;
        while (end < pattern.length && pattern[end] !== 93) {
          charge(work, 1);
          end++;
        }
        classClose = end;
      }
      if (end === pattern.length) return undefined;
      if (end > index + 2 && pattern[end - 1] === 58) {
        const name = pattern.subarray(index + 2, end - 1).toString("latin1");
        if (classMember(name, 0, flags.caseFold) === undefined) return undefined;
        markSet(
          bytes,
          (text) => classMember(name, text, flags.caseFold) === true,
          flags.caseFold,
          work,
        );
        previous = 0;
        index = end + 1;
      } else {
        // An incomplete [:name] is an ordinary [, then the subsequent raw set items.
        markLiteral(bytes, 91, flags.caseFold);
        previous = 91;
        index++;
      }
    } else {
      markLiteral(bytes, byte, flags.caseFold);
      previous = byte;
      index++;
    }
    if (pattern[index] === 93) {
      charge(work, 256);
      for (let value = 1; value < 256; value++) {
        if (negate) bytes[value] = bytes[value] === 1 ? 0 : 1;
      }
      if (flags.pathname) bytes[47] = 0;
      return { token: { kind: "set", bytes }, end: index + 1 };
    }
  }
  return undefined;
}

function tokenize(
  pattern: Buffer,
  flags: GitConditionFlags,
  work: GitConditionWork,
): Token[] | undefined {
  const tokens: Token[] = [];
  for (let index = 0; index < pattern.length;) {
    // Reserve a bounded allowance for the next token's RAM as well as scan work.
    charge(work, 64);
    const byte = pattern[index] ?? 0;
    if (byte === 92) {
      const escaped = pattern[index + 1] ?? 0;
      if (escaped === 0) return undefined;
      tokens.push({ kind: "literal", byte: escaped });
      index += 2;
    } else if (byte === 63) {
      tokens.push({ kind: "one" });
      index++;
    } else if (byte === 91) {
      const set = readSet(pattern, index, flags, work);
      if (set === undefined) return undefined;
      tokens.push(set.token);
      index = set.end;
    } else if (byte === 42) {
      const start = index++;
      while (pattern[index] === 42) {
        charge(work, 1);
        index++;
      }
      const boundary =
        (start === 0 || pattern[start - 1] === 47) &&
        (index === pattern.length ||
          pattern[index] === 47 ||
          (pattern[index] === 92 && pattern[index + 1] === 47));
      const globstar = flags.pathname && index - start > 1 && boundary;
      tokens.push({
        kind: "star",
        slash: !flags.pathname || globstar,
        // Escaped / is a boundary but cannot use Git's zero-directory shortcut.
        skipSlash: globstar && pattern[index] === 47,
      });
    } else {
      tokens.push({
        kind: "literal",
        byte: flags.caseFold ? fold(byte) : byte,
      });
      index++;
    }
  }
  return tokens;
}

function epsilon(states: Uint8Array, tokens: readonly Token[], work: GitConditionWork): void {
  charge(work, tokens.length);
  for (let index = 0; index < tokens.length; index++) {
    if ((index & 255) === 0) work.guard();
    const token = tokens[index];
    if (states[index] === 1 && token?.kind === "star") {
      states[index + 1] = 1;
      if (token.skipSlash) states[index + 2] = 1;
    }
  }
}

/**
 * RAM-only. No global cache, regexp, Unicode folding, recursion, handles or audit values.
 * Work is linear in pattern bytes to compile and O(tokens * text bytes) to match, stopped
 * by the graph's shared finite consume port. Two state rows replace exponential search.
 */
export function matchGitConditionBytes(
  pattern: Buffer,
  text: Buffer,
  flags: GitConditionFlags,
  work: GitConditionWork,
): boolean {
  charge(work, pattern.length + text.length);
  // Native wildmatch consumes C strings; bytes after their first NUL are not characters.
  const patternZero = pattern.indexOf(0);
  const textZero = text.indexOf(0);
  const patternEnd = patternZero < 0 ? pattern.length : patternZero;
  const textEnd = textZero < 0 ? text.length : textZero;
  const prefix = flags.literalPrefix;
  if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix > patternEnd)
    throw new Error("Git 条件原literal前缀能力无效");
  if (textEnd < prefix) return false;
  charge(work, prefix);
  for (let index = 0; index < prefix; index++) {
    if ((index & 255) === 0) work.guard();
    const patternByte = pattern[index] ?? 0;
    const textByte = text[index] ?? 0;
    if (
      (flags.caseFold ? fold(patternByte) : patternByte) !==
      (flags.caseFold ? fold(textByte) : textByte)
    )
      return false;
  }
  const tokens = tokenize(pattern.subarray(prefix, patternEnd), flags, work);
  if (tokens === undefined) return false;
  const count = tokens.length;
  charge(work, 2 * (count + 1));
  let current = new Uint8Array(count + 1);
  let next = new Uint8Array(count + 1);
  current[0] = 1;
  for (let offset = prefix; ; offset++) {
    epsilon(current, tokens, work);
    if (offset === textEnd) {
      work.guard();
      return current[count] === 1;
    }
    charge(work, 2 * count + 1);
    next.fill(0);
    const raw = text[offset] ?? 0;
    const byte = flags.caseFold ? fold(raw) : raw;
    let active = false;
    for (let index = 0; index < count; index++) {
      if ((index & 255) === 0) work.guard();
      if (current[index] !== 1) continue;
      const token = tokens[index];
      if (token === undefined) throw new Error("Git 条件原状态能力缺失");
      if (token.kind === "star") {
        if (token.slash || raw !== 47) {
          next[index] = 1;
          active = true;
        }
      } else if (
        (token.kind === "literal" && token.byte === byte) ||
        (token.kind === "one" && (!flags.pathname || raw !== 47)) ||
        (token.kind === "set" && token.bytes[raw] === 1)
      ) {
        next[index + 1] = 1;
        active = true;
      }
    }
    if (!active) return false;
    const previous = current;
    current = next;
    next = previous;
  }
}
