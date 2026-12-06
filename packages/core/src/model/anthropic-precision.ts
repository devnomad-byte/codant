import { jsonNumbersRoundTrip } from "./json-number.js";

type Span = { start: number; end: number };
const lossyBlocks = new WeakSet<object>();
const inputBytes = new WeakMap<object, number>();

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function whitespace(source: string, index: number): number {
  while (index < source.length && /[\t\n\r ]/u.test(source.charAt(index))) index++;
  return index;
}

function stringEnd(source: string, start: number): number {
  let index = start + 1;
  while (index < source.length && source[index] !== '"') {
    if (source[index] === "\\") index++;
    index++;
  }
  return index + 1;
}

/** JSON syntax was already checked. Iterative scanning keeps unrelated deep data off the JS stack. */
function valueEnd(source: string, start: number): number {
  const first = source[start];
  if (first === '"') return stringEnd(source, start);
  if (first !== "{" && first !== "[") {
    let index = start;
    while (index < source.length && !/[\t\n\r ,}\]]/u.test(source.charAt(index))) index++;
    return index;
  }
  let depth = 0;
  let index = start;
  while (index < source.length) {
    const char = source[index];
    if (char === '"') {
      index = stringEnd(source, index);
      continue;
    }
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") {
      depth--;
      if (depth === 0) return index + 1;
    }
    index++;
  }
  return index;
}

/** Match JSON.parse's last-wins rule, including escaped spellings of property names. */
function member(source: string, span: Span | undefined, wanted: string): Span | undefined {
  if (span === undefined || source[span.start] !== "{") return undefined;
  let index = whitespace(source, span.start + 1);
  let found: Span | undefined;
  while (index < span.end && source[index] !== "}") {
    if (source[index] !== '"') return undefined;
    const keyEnd = stringEnd(source, index);
    const key: unknown = JSON.parse(source.slice(index, keyEnd));
    index = whitespace(source, keyEnd);
    if (source[index++] !== ":") return undefined;
    const start = whitespace(source, index);
    const end = valueEnd(source, start);
    if (key === wanted) found = { start, end };
    index = whitespace(source, end);
    if (source[index] === ",") index = whitespace(source, index + 1);
  }
  return found;
}

function* elements(source: string, span: Span | undefined): Generator<Span> {
  if (span === undefined || source[span.start] !== "[") return;
  let index = whitespace(source, span.start + 1);
  while (index < span.end && source[index] !== "]") {
    const start = index;
    const end = valueEnd(source, start);
    yield { start, end };
    index = whitespace(source, end);
    if (source[index] === ",") index = whitespace(source, index + 1);
  }
}

function markInput(source: string, block: unknown, span: Span | undefined): void {
  if (!object(block) || !["tool_use", "server_tool_use"].includes(String(block.type))) return;
  if (!Object.hasOwn(block, "input")) return;
  let exact = false;
  try {
    const raw = member(source, span, "input");
    if (raw !== undefined) {
      const input = source.slice(raw.start, raw.end);
      inputBytes.set(block, Buffer.byteLength(input));
      exact = jsonNumbersRoundTrip(input);
    }
  } catch {
    // A source span that cannot be confirmed must never authorize an input.
  }
  if (!exact) lossyBlocks.add(block);
}

/** Preserve normal parsed values, but mark only the original selected tool inputs that would round. */
export function parseAnthropicJson(source: string): unknown {
  const value: unknown = JSON.parse(source);
  if (!object(value)) return value;
  const root = { start: whitespace(source, 0), end: source.length };
  if (value.type === "content_block_start" && object(value.content_block))
    markInput(source, value.content_block, member(source, root, "content_block"));
  if (Array.isArray(value.content)) {
    const relevant = value.content.some(
      (block) => object(block) && ["tool_use", "server_tool_use"].includes(String(block.type)),
    );
    if (relevant) {
      const spans = elements(source, member(source, root, "content"));
      for (const block of value.content) markInput(source, block, spans.next().value);
    }
  }
  return value;
}

export function hasLossyAnthropicBlock(value: unknown): boolean {
  return value !== null && typeof value === "object" && lossyBlocks.has(value);
}

export function anthropicInputBytes(value: object): number {
  return inputBytes.get(value) ?? 0;
}
