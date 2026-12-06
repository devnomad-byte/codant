/** Pure edits of owned fields; unknown frontmatter is never reserialized. */
export const MEMORY_RAW_BYTES = 16 * 1024 * 1024;
export const MEMORY_EDIT_FIELDS = ["type", "title", "importance", "modified", "content"] as const;
export type MemoryEditField = (typeof MEMORY_EDIT_FIELDS)[number];
interface HeaderLine {
  raw: string;
  key?: string;
  prefix?: string;
  value?: string;
}
interface ParsedCard {
  opening: string;
  closing: string;
  eol: string;
  lines: HeaderLine[];
  fields: Map<string, HeaderLine>;
  body: string;
}
const owned = new Set<string>(["id", ...MEMORY_EDIT_FIELDS.filter((field) => field !== "content")]);

function parseCard(raw: Buffer): ParsedCard {
  if (raw.length > MEMORY_RAW_BYTES) throw new Error("记忆原文超过16MiB，未截断修改");
  const text = raw.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(raw)) throw new Error("记忆原文不是合法UTF8");
  const opening = /^(?:\uFEFF)?---(\r?\n)/u.exec(text);
  if (opening === null) throw new Error("记忆缺少明确的frontmatter边界");
  const lines: HeaderLine[] = [],
    fields = new Map<string, HeaderLine>();
  let offset = opening[0].length;
  let scalar: string | undefined;
  let unknownBlock = false;
  while (offset < text.length) {
    const end = text.indexOf("\n", offset);
    const line = text.slice(offset, end < 0 ? text.length : end + 1);
    offset += line.length;
    const plain = line.replace(/\r?\n$/u, "");
    if (plain === "---") {
      if (!fields.get("id")?.value) throw new Error("记忆缺少稳定ID");
      return {
        opening: opening[0],
        closing: line,
        eol: opening[1]!,
        lines,
        fields,
        body: text.slice(offset),
      };
    }
    const match = /^(\s*)([A-Za-z_][A-Za-z0-9_-]*)([ \t]*:[ \t]*)([\s\S]*)$/u.exec(plain);
    if (
      scalar !== undefined &&
      plain.trim() !== "" &&
      !plain.trimStart().startsWith("#") &&
      (match === null || match[1] !== "")
    )
      throw new Error(`记忆已知字段${scalar}包含续行，未猜测修改`);
    if (match !== null && match[1] === "") {
      scalar = owned.has(match[2]!) ? match[2] : undefined;
      unknownBlock = scalar === undefined && /^[|>](?:[+\-0-9]|\s|$)/u.test(match[4]!.trim());
    }
    const entry: HeaderLine = { raw: line };
    if (match !== null && owned.has(match[2]!) && !(unknownBlock && match[1] !== "")) {
      const key = match[2]!,
        value = match[4]!.trim();
      if (
        match[1] !== "" ||
        fields.has(key) ||
        /^[|>](?:[+\-0-9]|\s|$)/u.test(value) ||
        (value.startsWith('"') && !/^"(?:[^"\\]|\\.)*"$/u.test(value)) ||
        (value.startsWith("'") && !/^'(?:[^']|'')*'$/u.test(value))
      )
        throw new Error(`记忆已知字段${key}重复、嵌套或为多行，未猜测修改`);
      entry.key = key;
      entry.prefix = match[2]! + match[3]!;
      entry.value = value;
      fields.set(key, entry);
    }
    lines.push(entry);
  }
  throw new Error("记忆frontmatter未闭合");
}

export function readMemoryEditFields(raw: Buffer): {
  id: string;
  fields: Record<MemoryEditField, string | undefined>;
} {
  const card = parseCard(raw);
  return {
    id: card.fields.get("id")!.value!,
    fields: {
      type: card.fields.get("type")?.value,
      title: card.fields.get("title")?.value,
      importance: card.fields.get("importance")?.value,
      modified: card.fields.get("modified")?.value,
      content: card.body,
    },
  };
}

export function changedMemoryFields(before: Buffer, after: Buffer): MemoryEditField[] {
  const a = readMemoryEditFields(before),
    b = readMemoryEditFields(after);
  if (a.id !== b.id) throw new Error("记忆字段修改不能改变稳定ID");
  return MEMORY_EDIT_FIELDS.filter((field) => a.fields[field] !== b.fields[field]);
}

export function assertMemoryFieldEdit(before: Buffer, after: Buffer): void {
  const a = parseCard(before),
    b = parseCard(after),
    changed = changedMemoryFields(before, after);
  const untouched = (card: ParsedCard) =>
    card.opening +
    card.lines
      .filter((line) => line.key === undefined || !changed.includes(line.key as MemoryEditField))
      .map((line) => line.raw)
      .join("");
  if (untouched(a) !== untouched(b)) throw new Error("记忆字段计划改变了无关原文，未接受");
  if (
    a.closing !== b.closing &&
    !(changed.includes("content") && a.closing === "---" && b.closing === "---" + a.eol)
  )
    throw new Error("记忆字段计划改变了原frontmatter结束边界");
  for (const field of changed) {
    if (field === "content") continue;
    const x = a.fields.get(field),
      y = b.fields.get(field);
    if (
      x !== undefined &&
      y !== undefined &&
      (x.prefix !== y.prefix || x.raw.match(/\r?\n$/u)?.[0] !== y.raw.match(/\r?\n$/u)?.[0])
    )
      throw new Error("记忆字段计划改变了无关字段排版");
  }
}

export function patchMemoryCard(
  raw: Buffer,
  input: { type: string; title: string; importance: number; modified: string; content: string },
): Buffer {
  const card = parseCard(raw);
  const replacements = new Map<HeaderLine, string>();
  const extra: string[] = [];
  for (const field of MEMORY_EDIT_FIELDS) {
    if (field === "content") continue;
    const value = String(input[field]);
    if (/[\r\n\0]/u.test(value)) throw new Error(`记忆字段${field}包含无效换行`);
    const previous = card.fields.get(field);
    if (
      previous?.value === value ||
      (field === "importance" &&
        previous !== undefined &&
        Number(previous.value) === input.importance)
    )
      continue;
    if (previous !== undefined) {
      replacements.set(
        previous,
        previous.prefix! + value + (previous.raw.endsWith("\r\n") ? "\r\n" : "\n"),
      );
    } else extra.push(`${field}: ${value}${card.eol}`);
  }
  const content = input.content.trim();
  const body =
    card.body.replace(/\r\n/g, "\n").trim() === content.replace(/\r\n/g, "\n")
      ? card.body
      : card.eol + content.replace(/\r?\n/g, card.eol) + card.eol;
  const closing =
    body !== "" && !card.closing.endsWith("\n") ? card.closing + card.eol : card.closing;
  const result = Buffer.from(
    card.opening +
      card.lines.map((line) => replacements.get(line) ?? line.raw).join("") +
      extra.join("") +
      closing +
      body,
    "utf8",
  );
  assertMemoryFieldEdit(raw, result);
  return result;
}

/** Compare only this operation's fields; later unrelated metadata remains byte-for-byte. */
export function restoreMemoryCardFields(current: Buffer, before: Buffer, after: Buffer): Buffer {
  assertMemoryFieldEdit(before, after);
  const old = parseCard(before),
    expected = parseCard(after),
    now = parseCard(current);
  if (
    old.fields.get("id")!.value !== expected.fields.get("id")!.value ||
    now.fields.get("id")!.value !== expected.fields.get("id")!.value
  )
    throw new Error("记忆撤销目标稳定ID不一致");
  const changed = changedMemoryFields(before, after);
  for (const field of changed) {
    const actual = field === "content" ? now.body : now.fields.get(field)?.value;
    const value = field === "content" ? expected.body : expected.fields.get(field)?.value;
    if (actual !== value) throw new Error(`记忆${field}已被后续修改，未覆盖撤销`);
  }
  if (current.equals(after)) return Buffer.from(before);
  const replacements = new Map<HeaderLine, string>(),
    extra: string[] = [];
  for (const field of changed) {
    if (field === "content") continue;
    const previous = old.fields.get(field),
      actual = now.fields.get(field);
    if (previous === undefined) {
      if (actual !== undefined) replacements.set(actual, "");
    } else if (actual === undefined) extra.push(previous.raw);
    else
      replacements.set(
        actual,
        actual.prefix! +
          previous.raw.slice(previous.prefix!.length).replace(/\r?\n$/u, "") +
          (actual.raw.match(/\r?\n$/u)?.[0] ?? ""),
      );
  }
  const result = Buffer.from(
    now.opening +
      now.lines.map((line) => replacements.get(line) ?? line.raw).join("") +
      extra.join("") +
      now.closing +
      (changed.includes("content") ? old.body : now.body),
    "utf8",
  );
  parseCard(result);
  return result;
}
